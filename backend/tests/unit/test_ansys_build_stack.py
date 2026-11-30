"""ansys_build on a chip stack (stack_sim.py) against the fake AEDT: a flip chip - Level 1 face up, Level 2 face down
12 um above it - is built as one design. Each chip gets its substrate at its own height and of its own material, the
vacuum box surrounds the whole stack, each chip's metal is imported at its face (the flip chip's hanging below its
face), the bumps become metal posts from one chip's metal to the other's joined to what they touch, a dielectric gap
fill has the metal carved out of it, junction sheets and lumped ports lie on the exposed face of their chip's metal,
and Q3D puts the two grounds joined by bumps into one ground net. A single chip builds as a one-chip design."""
import pytest
from fake_aedt import GDS, default_model, design_settings, install, make_builder

from backend.services import gds_export
from backend.services.layout import stack
from backend.tests.unit import stack_case


def _model(**over):
    return default_model(layers=over.pop('layers', stack_case.layer_rows()), substrate_material='silicon', substrate_permittivity=11.45,
                         substrate_loss_tangent=1e-7, vacuum_below=300, vacuum_above=400, **over)


def _builder(monkeypatch, tmp_path, key='drivenmodal', model=None, design=None, **s):
    design = design or stack_case.merged()
    model = model or _model()
    _lib, summary = gds_export.build_library(design, model)
    world = install(monkeypatch)
    world.fragments_apart = True  # a pad inside its ground plane's box stays a body of its own
    for layer, bodies in summary['bodies'].items():
        world.gds[(GDS, int(layer))] = [tuple(b['bbox_um']) for b in bodies]
    b, logs = make_builder(tmp_path, model=model, design=design, gds=summary,
                           settings={key: design_settings(key, **s)})
    return world, b, logs


def _box(world, name):
    return [round(v * 1000, 4) for v in world.objects[name].bounding_box]  # um


def test_the_gds_has_each_chips_metal_on_its_own_layers():
    summary = gds_export.build_library(stack_case.merged(), _model())[1]
    assert sorted(int(k) for k in summary['layers']) == [1, 1001]
    grounds = {int(k): [b for b in v if b['is_ground']] for k, v in summary['bodies'].items()}
    assert len(grounds[1]) == 1 and len(grounds[1001]) == 1
    assert summary['offset_um'] == [0.0, 0.0]  # centered on the bottom chip


def test_each_chip_has_its_substrate_at_its_height_and_the_box_surrounds_the_stack(monkeypatch, tmp_path):
    world, b, _ = _builder(monkeypatch, tmp_path)
    b.build_driven('p', 'drivenmodal')
    assert _box(world, 'substrate_L1') == [-1000, -1000, -500, 1000, 1000, 0]
    assert _box(world, 'substrate_L2') == [-600, -800, 12.3, 1000, 800, 512.3]  # 12 um of vacuum between the two 0.15 um metals
    assert world.objects['substrate_L1'].material_name == 'cryo_silicon'
    assert world.objects['substrate_L2'].material_name == 'sapphire_chip'
    assert world.apps[0].materials['sapphire_chip'].permittivity == 10.0
    # 300 um below the bottom chip, 400 um above the top one
    assert _box(world, 'vacuum_box') == [-1000, -1000, -800, 1000, 1000, 912.3]
    (sub,) = [c for c in world.find('modeler.subtract') if c.args[0] == 'vacuum_box']
    assert sub.args[1] == ['substrate_L1', 'substrate_L2']


def test_each_chips_metal_is_imported_at_its_face(monkeypatch, tmp_path):
    world, b, _ = _builder(monkeypatch, tmp_path)
    b.build_driven('p', 'drivenmodal')
    imports = {list(c.args[1])[0]: c.args[1][list(c.args[1])[0]] for c in world.find('import_gds_3d')}
    assert imports[1] == (0.0, 0.15)
    assert imports[1001][0] == pytest.approx(12.15) and imports[1001][1] == 0.15


def test_bumps_are_posts_between_the_two_metals_joined_to_the_grounds(monkeypatch, tmp_path):
    world, b, logs = _builder(monkeypatch, tmp_path)
    b.build_driven('p', 'drivenmodal')
    (cyl,) = world.find('modeler.create_cylinder')
    assert cyl.kwargs['name'] == 'bump_B1' and cyl.kwargs['material'] == 'pec'
    assert cyl.kwargs['num_sides'] == stack.BUMP_VERTICES == 64  # a round bump: a regular 64-gon, never a true cylinder
    assert cyl.args[1] == pytest.approx([0.6, 0.5, 0.00015]) and cyl.args[2] == pytest.approx(0.0125)
    assert cyl.args[3] == pytest.approx(0.012)  # 0.15 .. 12.15 um: the gap, metal to metal
    assert 'bump_B2' in world.objects  # the square one: a box
    assert len(b.bump_touch['bump_B1']) == 2 and b.obj_body['bump_B1']['is_ground']
    assert b.metal['bumps'] == ['bump_B1', 'bump_B2']
    assert any('2 bump(s) as pec posts, 2 on ground' in line for line in logs)
    assert any('1 hardstop(s) left out' in line for line in logs)


def test_bumps_left_out_make_no_posts(monkeypatch, tmp_path):
    world, b, _ = _builder(monkeypatch, tmp_path, model=_model(bump_model='none'))
    b.build_driven('p', 'drivenmodal')
    assert not world.find('modeler.create_cylinder') and 'bumps' not in b.metal


def test_a_dielectric_gap_fill_has_the_metal_and_bumps_carved_out(monkeypatch, tmp_path):
    world, b, _ = _builder(monkeypatch, tmp_path, model=_model(stack_gap_fill='dielectric', stack_gap_permittivity=3.5))
    b.build_driven('p', 'drivenmodal')
    assert _box(world, 'gap_fill') == [-600, -800, 0, 1000, 800, 12.3]
    assert world.apps[0].materials['gap_fill'].permittivity == 3.5
    box_sub = next(c for c in world.find('modeler.subtract') if c.args[0] == 'vacuum_box')
    assert 'gap_fill' in box_sub.args[1]
    fill_sub = next(c for c in world.find('modeler.subtract') if c.args[0] == 'gap_fill')
    assert {'bump_B1', 'bump_B2'} <= set(fill_sub.args[1])
    assert not {'substrate_L1', 'substrate_L2', 'vacuum_box'} & set(fill_sub.args[1])


def test_a_lumped_port_on_the_flip_chip_lies_on_the_underside_of_its_metal(monkeypatch, tmp_path):
    design = stack_case.merged()
    design['ports'] = [{'name': 'P2', 'kind': 'lumped', 'layer': 1001, 'impedance_ohm': 50, 'deembed': False,
                        'renormalize': True, 'error': None,
                        'polygon': [[[-0.1, -0.005], [-0.12, -0.005], [-0.12, 0.005], [-0.1, 0.005], [-0.1, -0.005]]],
                        'line': [[-0.1, 0.0], [-0.12, 0.0]]}]
    world, b, _ = _builder(monkeypatch, tmp_path, design=design)
    b.build_driven('p', 'drivenmodal')
    sheet = next(c for c in world.find('modeler.create_polyline') if c.kwargs.get('name') == 'P2_sheet')
    assert {round(p[2] * 1000, 6) for p in sheet.args[0]} == {12.15}


def test_junctions_on_two_chips_are_imported_each_at_its_chips_height(monkeypatch, tmp_path):
    world, b, _ = _builder(monkeypatch, tmp_path, key='eigenmode')
    b.gds['junction_layer'] = 14
    b.gds['junctions'] = [
        {'key': 'jj/J1', 'row_key': 'J1', 'component': 'jj', 'element': 'J1', 'layer': 1, 'center_um': [-500, 0],
         'line_um': [[-505, 0], [-495, 0]]},
        {'key': 'jj/J2', 'row_key': 'J2', 'component': 'jj', 'element': 'J2', 'layer': 1001, 'center_um': [500, 0],
         'line_um': [[495, 0], [505, 0]]}]
    world.gds[(GDS, 14)] = [(-505, -5, -495, 5), (495, -5, 505, 5)]
    b.model['junctions'] = [{'key': 'J1', 'lj': '10nH'}, {'key': 'J2', 'lj': '12nH'}]
    res = b.build_eigenmode('p')
    jj_imports = [c.args[1][14] for c in world.find('import_gds_3d') if 14 in c.args[1]]
    assert jj_imports == [(0.15, 0), (pytest.approx(12.15), 0)]
    assert [j['sheet'] for j in res['junctions']] == ['JJ1_J1', 'JJ2_J2']
    assert _box(world, 'JJ1_J1')[2] == 0.15 and _box(world, 'JJ2_J2')[2] == pytest.approx(12.15)
    leftovers = [n for n in world.objects if n.startswith('design_L100')]
    assert leftovers == []  # each height's sheets of the other chip were deleted


def test_q3d_puts_the_grounds_joined_by_bumps_into_one_ground_net(monkeypatch, tmp_path):
    world, b, _ = _builder(monkeypatch, tmp_path, key='q3d')
    res = b.build_q3d('p')
    (gnd,) = [c for c in world.find('assign_net') if c.kwargs.get('net_type') == 'Ground']
    grounds = [n for n in gnd.args[0]]
    assert {'bump_B1', 'bump_B2'} <= set(grounds) and len([n for n in grounds if n.startswith('L')]) == 2
    assert sorted(x['net'] for x in res['nets']['signals']) == ['Q1', 'R1']


def test_bumps_on_sheet_metal_touch_the_sheets_at_their_ends(monkeypatch, tmp_path):
    # a sheet has no thickness: the bump ends on it, nothing lies 10 nm below or above that end
    model = _model(layers=stack_case.layer_rows(thickness=0, model='sheet'))
    world, b, logs = _builder(monkeypatch, tmp_path, key='q3d', model=model)
    res = b.build_q3d('p')
    assert all(len(b.bump_touch[n]) == 2 for n in ('bump_B1', 'bump_B2'))
    assert {'bump_B1', 'bump_B2'} <= set(res['nets']['ground'])
    assert sorted(x['net'] for x in res['nets']['signals']) == ['Q1', 'R1']
    assert not any('touch no metal' in line for line in logs)


def test_the_eigenmode_substrate_mesh_covers_every_chip(monkeypatch, tmp_path):
    world, b, _ = _builder(monkeypatch, tmp_path, key='eigenmode', mesh_substrate=50)
    b.build_eigenmode('p')
    assert world.meshes()['mesh_substrate'].args[0] == ['substrate_L1', 'substrate_L2']
