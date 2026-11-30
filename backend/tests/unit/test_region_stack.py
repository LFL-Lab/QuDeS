"""A simulation region on a chip stack (region.py, stack_sim.py): the flip chip of stack_case.py (a 2 mm chip face up,
a 1.6 mm chip face down 12 um above it, shifted 0.2 mm in x; bumps B1, B2 and hardstop H1 between them).

Rules:
- a region (objects or cut) is cut through every chip at once: each chip keeps its outline inside the piece
- the extra ground is added on every chip's planes, on each side where the piece's edge cuts that chip; a chip's own
  edge inside the piece stays where it is
- a chip with none of its objects selected keeps a whole ground plane in the piece; the piece must lie on every chip
- the bumps in the piece are kept unless the region says otherwise; the hardstops only when it says so, and then they
  are silicon posts from the lower chip's substrate to the upper chip's metal (Ansys build, 3D preview, mesh spec)
- objects regions keep the flux holes (the hidden component that cuts the ground plane), on a single chip too
"""
import pytest
from fake_aedt import GDS, default_model, design_settings, install, make_builder
from shapely.geometry import box

from backend.services import design_loader, gds_export, region, sim_scene, stack_sim
from backend.services.geometry_export import geom_from_polygons
from backend.services.mesh import spec as ms
from backend.tests.unit import stack_case


def _apply(spec):
    return region.apply_region(stack_case.merged(), region.normalize(spec))


def _plane(design, chip):
    (g,) = [g for g in design['ground'] if g['chip'] == chip]
    return geom_from_polygons(g['polygons'])


def test_a_stack_accepts_a_region():
    design_loader._current = {'ok': True, 'design': stack_case.merged()}
    try:
        out = design_loader.set_region({'method': 'objects', 'components': ['Q1'], 'extend': {}})
        assert out['region']['method'] == 'objects' and len(out['design']['chips']) == 2
    finally:
        design_loader._current = None


def test_an_objects_region_cuts_every_chip_and_fills_the_unselected_chip_with_ground():
    out = _apply({'method': 'objects', 'components': ['R1'], 'extend': {'left': 100, 'top': 50}})
    # R1's gap on the flip chip: -0.12 .. 0.12 x -0.12 .. 0.12; 0.1 mm more on the left, 0.05 mm on top - on both chips
    assert [c['bounds'] for c in out['chips']] == [[-0.22, -0.12, 0.12, 0.17]] * 2
    assert out['bounds'] == out['region']['outer'] == [-0.22, -0.12, 0.12, 0.17]
    assert stack_sim.is_stack(out) and [c['z_face'] for c in out['chips']] == [0.0, 0.012]
    # no object of Level 1 selected: its plane is whole; Level 2's has R1's gap cut out
    assert _plane(out, 'chip1').area == pytest.approx(box(-0.22, -0.12, 0.12, 0.17).area)
    assert not _plane(out, 'chip2').contains(box(-0.11, -0.11, 0.11, 0.11).centroid)
    assert {s['component'] for s in out['shapes']} == {'R1'}


def test_the_extra_ground_is_on_every_chip_where_the_cut_crosses_it():
    out = _apply({'method': 'cut', 'rect': [-0.5, -1.0, 1.0, 1.0], 'extend': {'left': 100, 'bottom': 50}})
    one, two = (c['bounds'] for c in out['chips'])
    assert one == [-0.6, -1.05, 1.0, 1.0]  # the cut at x = -0.5 and the bottom edge: both extended
    assert two == [-0.6, -0.8, 1.0, 0.8]  # the flip chip's own bottom edge is inside the piece: not extended
    assert _plane(out, 'chip2').contains(box(-0.59, -0.5, -0.51, 0.5))  # the extra strip on the flip chip's plane
    assert _plane(out, 'chip1').contains(box(-0.59, -1.04, 0.0, -1.01))


def test_a_piece_off_a_chip_is_refused():
    pad = {**stack_case.BOTTOM['shapes'][0], 'id': 2, 'component': 'L1', 'polygons': [stack_case._rect(-0.9, 0, -0.8, 0.1)]}
    bottom = {**stack_case.BOTTOM, 'shapes': [*stack_case.BOTTOM['shapes'], pad],
              'components': [*stack_case.BOTTOM['components'], {**stack_case.BOTTOM['components'][0], 'name': 'L1'}]}
    d = stack_sim.merge(stack_case.INFO, {'chip1': bottom, 'chip2': stack_case.TOP})
    with pytest.raises(region.RegionError, match='does not reach Level 2'):
        region.apply_region(d, region.normalize({'method': 'objects', 'components': ['L1']}))


def test_bumps_are_kept_and_hardstops_left_out_unless_the_region_says():
    whole = [-1.0, -1.0, 1.0, 1.0]
    plain = _apply({'method': 'cut', 'rect': whole})
    assert [f['id'] for f in plain['stack']['fixtures']] == ['B1', 'B2'] and not plain['stack']['model_hardstops']
    both = _apply({'method': 'cut', 'rect': whole, 'fixtures': {'hardstops': True}})
    assert [f['id'] for f in both['stack']['fixtures']] == ['B1', 'B2', 'H1'] and both['stack']['model_hardstops']
    none = _apply({'method': 'cut', 'rect': whole, 'fixtures': {'bumps': False}})
    assert none['stack']['fixtures'] == []
    # only those standing in the piece: B1 (0.6, 0.5) is cut away
    left = _apply({'method': 'cut', 'rect': [-1.0, -1.0, 0.3, 1.0], 'fixtures': {'hardstops': True}})
    assert [f['id'] for f in left['stack']['fixtures']] == ['B2', 'H1']


def _model(**over):
    return default_model(layers=stack_case.layer_rows(), substrate_material='silicon', substrate_permittivity=11.45,
                         substrate_loss_tangent=1e-7, vacuum_below=300, vacuum_above=400, **over)


def _kept():
    return _apply({'method': 'cut', 'rect': [-1.0, -1.0, 1.0, 1.0], 'fixtures': {'hardstops': True}})


def test_a_kept_hardstop_is_a_silicon_post_from_the_substrate_to_the_flip_chips_metal():
    d = _kept()
    m = stack_sim.resolve_model(_model(), stack_sim.with_vacuum_gaps(d, _model()))
    (h,) = stack_sim.hardstops(stack_sim.with_vacuum_gaps(d, _model()), m)
    assert h['id'] == 'H1' and h['shape'] == 'square' and h['size_um'] == 50.0 and h['material'] == 'silicon'
    assert (h['z0_um'], h['z1_um']) == (0.0, pytest.approx(12.15))  # Level 1's face to Level 2's metal underside
    assert stack_sim.hardstops(stack_case.merged(), m) == []  # the whole stack: left out
    scene = sim_scene.build(d, {'layers': stack_case.layer_rows(), 'substrate_material': 'silicon'})
    assert [(p['id'], p['z0']) for p in scene['hardstops']] == [('H1', 0.0)]


def test_the_ansys_build_draws_a_kept_hardstop_carved_out_of_the_box(monkeypatch, tmp_path):
    design, model = _kept(), _model()
    _lib, summary = gds_export.build_library(design, model)
    world = install(monkeypatch)
    world.fragments_apart = True
    for layer, bodies in summary['bodies'].items():
        world.gds[(GDS, int(layer))] = [tuple(b['bbox_um']) for b in bodies]
    b, logs = make_builder(tmp_path, model=model, design=design, gds=summary,
                           settings={'drivenmodal': design_settings('drivenmodal')})
    b.build_driven('p', 'drivenmodal')
    post = world.objects['hardstop_H1']
    assert post.material_name == 'hardstop_silicon'
    assert [round(v * 1000, 4) for v in post.bounding_box] == [-25, 575, 0, 25, 625, 12.15]
    assert any(c.args[0] == 'vacuum_box' and c.args[1] == ['hardstop_H1'] for c in world.find('modeler.subtract'))
    assert any('1 hardstop(s) as silicon posts' in line for line in logs)


def test_the_mesh_spec_has_a_kept_hardstop_as_a_silicon_block(tmp_path):
    settings = {'model': {'project_name': 'flip', 'layers': stack_case.layer_rows(thickness=2000), 'vacuum_above': 100,
                          'vacuum_below': 100}, 'mesh': {'mesh_min_um': 20, 'mesh_max_um': 400}}
    s = ms.build(_kept(), settings, str(tmp_path / ms.GDS_NAME))[0]
    blocks = {b['name']: b for b in s['stack']['blocks']}
    hard = blocks['hardstop_H1']
    assert hard['z_um'] == [0.0, 14.0] and hard['permittivity'] == 11.45
    xs = [p[0] for p in hard['footprint_um']['exterior']]
    assert (min(xs), max(xs)) == (-25.0, 25.0)


def test_an_objects_region_keeps_the_flux_holes():
    chip = {**stack_case.BOTTOM, 'shapes': [*stack_case.BOTTOM['shapes'], {
        'id': 2, 'component': 'qudes_flux_holes', 'element': 'holes', 'kind': 'poly', 'layer': 1, 'chip': 'main',
        'subtract': True, 'helper': False, 'polygons': [[[[0.0, 0.0], [0.01, 0.0], [0.01, 0.01], [0.0, 0.01], [0.0, 0.0]]]],
        'lines': []}]}
    out = region.apply_region(chip, region.normalize({'method': 'objects', 'components': ['Q1'],
                                                      'extend': {'left': 200}}))
    assert not _plane(out, 'main').contains(box(0.0, 0.0, 0.01, 0.01).centroid)
