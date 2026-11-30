"""The underbump metal of a chip stack on the Simulate page (stack_sim.with_underbumps, the Model & GDS tab's "Include
underbumps (UBM)", model['stack_underbumps']): off (the default) nothing changes; on, every bump's UBM square - a merged
group's rectangle - is metal of the chip the bump stands on, as thick as the user says (model['stack_ubm_thickness'], nm;
there is no built-in thickness: 120 nm in these tests) on top of the chip's metal, on a layer of its own
that clashes with no chip's (a block of the layer base past every chip's: Level 1 of 2 at 2072), in the GDS, the Ansys
build, the 3D preview and the mesh spec. An underbump is part of the conductor under it:
ground on the ground plane, the pad's net on a pad. The bump posts then start on the UBM."""
import copy

import pytest
from fake_aedt import GDS, default_model, design_settings, install, make_builder

from backend.services import gds_export, sim_scene, stack_sim
from backend.services.layout import stack
from backend.services.mesh import mesher
from backend.services.mesh import spec as ms
from backend.tests.unit import stack_case
from backend.tests.unit.stack_sizes import GAP, UBM_NM


def _model(**over):
    return default_model(layers=stack_case.layer_rows(), substrate_material='silicon', vacuum_below=300,
                         vacuum_above=400, **{'stack_ubm_thickness': UBM_NM, **over})


def _merged(**info):
    return stack_sim.merge({**copy.deepcopy(stack_case.INFO), **info},
                           {'chip1': copy.deepcopy(stack_case.BOTTOM), 'chip2': copy.deepcopy(stack_case.TOP)})


def _on_pad():
    """B3 stands on the pad Q1 (0.1 .. 0.3 x -0.1 .. 0.1 mm on Level 1): its underbumps are on a signal, not on ground."""
    fx = [*stack_case.INFO['fixtures'], {'id': 'B3', 'kind': 'bump', 'shape': 'round', 'x': 0.2, 'y': 0.0, 'size': 0.015,
                                          'chip': 'chip1'}]
    return _merged(fixtures=fx)


def _square(shape):
    ring = shape['polygons'][0][0]
    return [min(p[0] for p in ring), min(p[1] for p in ring), max(p[0] for p in ring), max(p[1] for p in ring)]


def test_off_by_default_nothing_changes():
    d, m = stack_case.merged(), _model()
    spaced = stack_sim.with_vacuum_gaps(d, m)  # only the gaps made metal to metal
    assert stack_sim.with_underbumps(d, m) == (spaced, m)
    assert stack_sim.with_underbumps(d, {**m, 'stack_underbumps': False})[0] == spaced
    single = copy.deepcopy(stack_case.BOTTOM)
    assert stack_sim.with_underbumps(single, {**m, 'stack_underbumps': True})[0] is single
    summary = gds_export.build_library(d, m)[1]
    assert sorted(int(k) for k in summary['layers']) == [1, 1001]


def test_on_each_bumps_ubm_square_is_metal_of_its_chip_on_a_layer_of_its_own():
    d, m = stack_sim.with_underbumps(stack_case.merged(), _model(stack_underbumps=True))
    ub = [s for s in d['shapes'] if s.get('underbump')]
    # every bump stands on Level 1 (its UBM on 2072) and lands on the flip chip Level 2 (its UBM on 3072); no outer square
    assert sorted({s['layer'] for s in ub}) == [2072, 3072] and d['layers'] == [1, 1001, 2072, 3072]
    assert {(s['component'], s['element'], s['layer']) for s in ub} == {(b, 'underbump', L) for b in ('B1', 'B2') for L in (2072, 3072)}
    b1 = {s['layer']: _square(s) for s in ub if s['component'] == 'B1'}
    assert b1[2072] == pytest.approx([0.583, 0.483, 0.617, 0.517]) == b1[3072]  # the 34 um UBM around (0.6, 0.5), the same on both
    assert {(s['layer'], s['on_layer'], s['chip']) for s in ub} == {(2072, 1, 'chip1'), (3072, 1001, 'chip2')}
    assert [s['id'] for s in d['shapes']] == list(range(len(d['shapes'])))
    assert d['stack']['chips'][0]['layers'] == {'1': 1, 'underbump': 2072}
    assert d['stack']['chips'][1]['layers'] == {'1': 1001, 'underbump': 3072}
    # the rows: like the chip's metal (solid, pec), the user's 120 nm thick, on the chip's 150 nm metal (towards the gap)
    rows = {r['layer']: r for r in m['layers']}
    assert (rows[2072]['name'], rows[2072]['elevation'], rows[2072]['thickness'], rows[2072]['model']) == ('L1_UBM', 0.15, UBM_NM, 'solid')
    assert (rows[3072]['name'], rows[3072]['elevation'], rows[3072]['thickness'], rows[3072]['model']) == ('L2_UBM', 0.15, UBM_NM, 'solid')
    assert 2073 not in rows
    # applied once
    assert stack_sim.with_underbumps(d, m) == (d, m)


@pytest.mark.parametrize('thickness', [None, '', 0, -5, 'thin'])
def test_the_ubm_thickness_is_the_users_and_without_it_the_underbumps_are_refused(thickness):
    model = {k: v for k, v in _model(stack_underbumps=True).items() if k != 'stack_ubm_thickness'}
    if thickness is not None:
        model['stack_ubm_thickness'] = thickness
    with pytest.raises(ValueError, match=r'set the UBM thickness \(nm\) in Model & GDS'):
        stack_sim.with_underbumps(stack_case.merged(), model)
    # off, nothing is asked for
    assert stack_sim.with_underbumps(stack_case.merged(), {**model, 'stack_underbumps': False})[1] is not None


def test_the_scene_names_a_missing_ubm_thickness_as_a_scene_error():
    model = {k: v for k, v in _model(stack_underbumps=True).items() if k != 'stack_ubm_thickness'}
    with pytest.raises(sim_scene.SceneError, match=r'set the UBM thickness \(nm\)'):
        sim_scene.build(stack_case.merged(), model)


def test_a_stack_script_without_the_ubm_size_is_refused_when_the_underbumps_are_simulated():
    d = _merged(bump_pads=None)  # a script with no UBM square given, no IndiumBump shape
    with pytest.raises(ValueError, match='The bumps have no UBM square'):
        stack_sim.with_underbumps(d, _model(stack_underbumps=True))


def test_the_underbump_layers_clash_with_no_chips_layers_nor_the_junction_layer():
    d = stack_case.merged()
    assert stack_sim.underbump_layers(d, {}) == {'chip1': {'underbump': 2072}, 'chip2': {'underbump': 3072}}
    # Level 1's UBM layer moved up by the layer base would be Level 2's 1072: never used
    assert 1072 not in {v for x in stack_sim.underbump_layers(d, {}).values() for v in x.values()}
    assert stack_sim.underbump_layers(d, {'junction_layer': 2072})['chip1'] == {'underbump': 3072}
    big = {**d, 'stack': {**d['stack'], 'layer_base': 10000}, 'layers': [1, 1200, 10001, 11200]}
    assert stack_sim.underbump_layers(big, {})['chip2'] == {'underbump': 30072}


def test_a_merged_group_is_one_rectangle_and_the_square_sizes_come_from_the_stack_script():
    # a design's outer square size is ignored
    d = _merged(bump_pads={'middle': 0.022, 'outer': 0.05}, bump_groups=[{'id': 'G1', 'members': ['B1', 'B2']}])
    ub, _ = stack_sim.with_underbumps(d, _model(stack_underbumps=True))
    rects = {(s['component'], s['element']): _square(s) for s in ub['shapes'] if s.get('underbump')}
    assert set(rects) == {('G1', 'underbump')}
    assert rects[('G1', 'underbump')] == pytest.approx([-0.411, -0.511, 0.611, 0.511])
    # a group's margins (the Design tab's measure tools or stack panel) grow its rectangle
    d = _merged(bump_groups=[{'id': 'G1', 'members': ['B1', 'B2'], 'margin_x': 0.01}])
    ub, _ = stack_sim.with_underbumps(d, _model(stack_underbumps=True))
    rect = next(_square(s) for s in ub['shapes'] if s.get('underbump') and s['element'] == 'underbump')
    assert rect == pytest.approx([-0.427, -0.517, 0.627, 0.517])  # the stack script's 34 um squares, 10 um more in x


def test_the_stack_script_carries_the_square_sizes_and_the_groups():
    doc = {'stack': [{'id': 'a', 'size_x': 2, 'size_y': 2, 'thickness': 0.5, 'material': 'silicon', 'flipped': False,
                      'dx': 0, 'dy': 0, 'gap': 0},
                     {'id': 'b', 'size_x': 2, 'size_y': 2, 'thickness': 0.5, 'material': 'silicon', 'flipped': True,
                      'dx': 0, 'dy': 0, 'gap': GAP}],
           'fixtures': [], 'bump_pads': {'middle': 0.022, 'outer': 0.05}, 'bump_groups': [{'id': 'G1', 'members': ['x', 'y']}]}
    info = stack.read_stack_header(stack.stack_header(doc, 'n', None))
    assert info['bump_pads'] == {'middle': 0.022, 'outer': 0.05} and info['bump_groups'][0]['id'] == 'G1'
    plain = stack.read_stack_header(stack.stack_header({**doc, 'bump_pads': None, 'bump_groups': None}, 'n', None))
    assert 'bump_pads' not in plain and 'bump_groups' not in plain
    assert 'bump_pads' not in stack.read_stack_header(stack.stack_header(doc, 'n', 'a'))  # a chip's own line: no


def test_the_gds_has_the_underbumps_as_part_of_the_conductor_under_them(tmp_path):
    d, m = stack_sim.with_underbumps(_on_pad(), _model(stack_underbumps=True))
    summary = gds_export.build_library(d, m)[1]
    assert sorted(int(k) for k in summary['layers']) == [1, 1001, 2072, 3072]
    ubm = {tuple(b['bbox_um']): b for b in summary['bodies'][2072]}
    on_ground = ubm[(583.0, 483.0, 617.0, 517.0)]
    assert on_ground['is_ground'] and on_ground['on'][0] == 1
    on_pad = ubm[(183.0, -17.0, 217.0, 17.0)]
    assert not on_pad['is_ground'] and on_pad['components'] == ['Q1']
    assert summary['bodies'][1][on_pad['on'][1]]['components'] == ['Q1']
    # write_gds applies the setting itself (Export GDS, the AEDT build, the mesh)
    written = gds_export.write_gds(_on_pad(), _model(stack_underbumps=True), tmp_path / 'x.gds')
    assert sorted(int(k) for k in written['layers']) == [1, 1001, 2072, 3072]
    assert sorted(int(k) for k in gds_export.write_gds(_on_pad(), _model(), tmp_path / 'y.gds')['layers']) == [1, 1001]


def test_the_bumps_stand_on_the_ubm_and_the_scene_draws_the_underbumps():
    d, m = stack_sim.with_underbumps(stack_case.merged(), _model(stack_underbumps=True))
    posts = stack_sim.bumps(d, stack_sim.resolve_model(m, d))
    # from Level 1's UBM (150 nm metal + 120 nm) up to Level 2's (its metal's underside at 12.15 um, less 120 nm)
    assert [(p['id'], p['z0_um'], p['z1_um']) for p in posts] == [('B1', 0.27, pytest.approx(12.03)), ('B2', 0.27, pytest.approx(12.03))]
    sc = sim_scene.build(stack_case.merged(), _model(stack_underbumps=True))
    layers = {L['layer']: L for L in sc['layers']}
    assert (layers[2072]['z0'], layers[2072]['z1']) == (0.15, pytest.approx(0.27)) and 2073 not in layers
    assert (layers[3072]['z0'], layers[3072]['z1']) == (pytest.approx(12.03), pytest.approx(12.15))  # hanging under Level 2's metal
    assert 2072 not in {L['layer'] for L in sim_scene.build(stack_case.merged(), _model())['layers']}


def _builder(monkeypatch, tmp_path, key, model, design):
    applied, m = stack_sim.with_underbumps(design, model)
    _lib, summary = gds_export.build_library(applied, m)
    world = install(monkeypatch)
    world.fragments_apart = True
    for layer, bodies in summary['bodies'].items():
        world.gds[(GDS, int(layer))] = [tuple(b['bbox_um']) for b in bodies]
    b, logs = make_builder(tmp_path, model=model, design=design, gds=summary, settings={key: design_settings(key)})
    return world, b


def test_the_ansys_build_imports_the_underbumps_on_the_chips_metal(monkeypatch, tmp_path):
    world, b = _builder(monkeypatch, tmp_path, 'drivenmodal', _model(stack_underbumps=True), stack_case.merged())
    b.build_driven('p', 'drivenmodal')
    imports = {list(c.args[1])[0]: c.args[1][list(c.args[1])[0]] for c in world.find('import_gds_3d')}
    assert imports[2072] == (0.15, 0.12) and 2073 not in imports
    (cyl,) = world.find('modeler.create_cylinder')
    assert cyl.args[1][2] == pytest.approx(0.00027)  # the bump post starts on the UBM
    off = _builder(monkeypatch, tmp_path, 'drivenmodal', _model(), stack_case.merged())[0]
    assert not any(2072 in c.args[1] or 2073 in c.args[1] for c in off.find('import_gds_3d'))


def test_q3d_puts_underbumps_into_the_net_of_the_metal_under_them(monkeypatch, tmp_path):
    # bumps left out: B3 would join Q1 to the upper chip's ground plane
    world, b = _builder(monkeypatch, tmp_path, 'q3d', _model(stack_underbumps=True, bump_model='none'), _on_pad())
    res = b.build_q3d('p')
    (gnd,) = [c for c in world.find('assign_net') if c.kwargs.get('net_type') == 'Ground']
    assert {n for n in gnd.args[0] if n.startswith('L1_UBM')}  # B1's and B2's on the plane
    q1 = next(x for x in res['nets']['signals'] if x['net'] == 'Q1')
    assert any(n.startswith('L1_UBM') for n in q1['objects'])
    assert sorted(x['net'] for x in res['nets']['signals']) == ['Q1', 'R1']


def test_the_mesh_spec_has_the_underbump_layers_and_joins_them_to_their_net(tmp_path):
    rows = stack_case.layer_rows(thickness=2000)
    settings = {'model': {'project_name': 'flip', 'layers': rows, 'vacuum_above': 100, 'vacuum_below': 100,
                          'stack_underbumps': True, 'stack_ubm_thickness': UBM_NM},
                'mesh': {'mesh_min_um': 20, 'mesh_max_um': 400, 'edge_cells': 1, 'growth': 1.0}}
    s = ms.build(_on_pad(), settings, str(tmp_path / ms.GDS_NAME))[0]
    layers = {r['layer']: r for r in s['layers']}
    assert layers[2072]['elevation_um'] == 2.0 and layers[2072]['chip'] == 'chip1' and 2073 not in layers
    q1 = next(n for n in s['nets']['signals'] if n['name'] == 'Q1')
    assert {a['layer'] for a in q1['also']} == {2072}
    assert 2072 in {g['layer'] for g in s['nets']['ground']}
    assert {b['id']: b['z_um'][0] for b in s['stack']['bumps']} == pytest.approx({'B1': 2.12, 'B2': 2.12, 'B3': 2.12})
    # the GDS bodies of the underbumps are found: the pad's go with its net
    names = mesher.match_bodies([(2072, (183.0, -17.0, 217.0, 17.0)), (2072, (583.0, 483.0, 617.0, 517.0))], s['nets'])
    assert names == ['Q1', 'ground']
    off = ms.build(_on_pad(), {**settings, 'model': {**settings['model'], 'stack_underbumps': False}},
                   str(tmp_path / ms.GDS_NAME))[0]
    assert {r['layer'] for r in off['layers']} == {1, 1001} and all('also' not in n for n in off['nets']['signals'])
