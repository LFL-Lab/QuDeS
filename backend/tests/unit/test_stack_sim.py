"""Chip stacks on the Simulate page (services/stack_sim.py): the Design tab saves a stack as one script per chip plus the
stack script <name>.py, which carries only the stack line; loading it runs every chip's script and merges them into one
simulation design - every chip moved into the frame the chips share (a flipped chip mirrored), its layers moved up by a
layer base so each chip has its own, clashing component names made unique - and the layer table's elevations (above a
chip's face) become absolute heights for the build: up from an upright chip's face, down from a flipped one's.
Bumps become metal posts from one chip's metal to the other's; a dielectric gap fill fills where two chips overlap."""
from pathlib import Path

import pytest

from backend.services import design_loader, stack_sim
from backend.services.layout import files, stack
from backend.tests.unit import stack_case


def test_the_merged_design_has_every_chip_in_the_shared_frame_with_its_own_layers():
    d = stack_case.merged()
    assert d['layers'] == [1, 1001]
    q1 = next(s for s in d['shapes'] if s['element'] == 'pad' and s['chip'] == 'chip1')
    r1 = next(s for s in d['shapes'] if s['element'] == 'pad' and s['chip'] == 'chip2')
    assert q1['layer'] == 1 and r1['layer'] == 1001
    xs = sorted({p[0] for p in r1['polygons'][0][0]})
    # flipped, 0.2 mm over: x_shared = 0.2 - x_chip, so the pad at 0.1..0.3 lands at -0.1..0.1
    assert xs == pytest.approx([-0.1, 0.1])
    assert [s['id'] for s in d['shapes']] == list(range(len(d['shapes'])))
    assert {g['layer']: g['chip'] for g in d['ground']} == {1: 'chip1', 1001: 'chip2'}


def test_a_flipped_chips_outline_pins_and_normals_are_mirrored():
    d = stack_case.merged()
    top = next(c for c in d['chips'] if c['name'] == 'chip2')
    assert top['bounds'] == pytest.approx([-0.6, -0.8, 1.0, 0.8])
    assert (top['flipped'], top['z_face'], top['label']) == (True, 0.012, 'Level 2 · readout')
    r1 = next(c for c in d['components'] if c['name'] == 'R1')
    assert r1['pins'][0]['middle'] == pytest.approx([-0.1, 0.0]) and r1['pins'][0]['normal'] == [-1.0, 0.0]
    q1 = next(c for c in d['components'] if c['name'] == 'Q1')
    assert q1['pins'][0]['normal'] == [1.0, 0.0] and q1['chip'] == 'chip1'
    assert d['bounds'][0] == pytest.approx(-1.0) and d['bounds'][2] == pytest.approx(1.0)


def test_a_component_name_used_on_a_lower_chip_gets_the_chip_after_it():
    d = stack_case.merged()
    names = [c['name'] for c in d['components']]
    assert names.count('qudes_flux_holes') == 1 and 'qudes_flux_holes_chip2' in names
    assert len(set(names)) == len(names)


def test_the_stack_info_keeps_each_chips_layer_map_and_the_fixtures_heights():
    st = stack_case.merged()['stack']
    assert st['whole'] and st['layer_base'] == 1000
    assert [c['layers'] for c in st['chips']] == [{'1': 1}, {'1': 1001}]
    b1 = next(f for f in st['fixtures'] if f['id'] == 'B1')
    assert (b1['z_bottom'], b1['z_top'], b1['to']) == (0.0, 0.012, 'chip2')
    assert stack_sim.is_stack(stack_case.merged()) and not stack_sim.is_stack({'stack': {'active': 'chip1', 'chips': [{}, {}]}})


def test_a_chip_with_a_layer_of_1000_or_more_moves_the_layers_ten_thousand_up():
    big = {**stack_case.BOTTOM, 'layers': [1, 1200]}
    assert stack_sim.layer_base([big, stack_case.TOP]) == 10000
    assert stack_sim.layer_base([stack_case.BOTTOM, stack_case.TOP]) == 1000


def test_chips_in_different_units_are_refused():
    with pytest.raises(stack_sim.StackError, match='different units'):
        stack_sim.merge(stack_case.INFO, {'chip1': stack_case.BOTTOM, 'chip2': {**stack_case.TOP, 'units': 'um'}})


def test_the_elevations_become_heights_up_from_an_upright_face_and_down_from_a_flipped_one():
    d = stack_case.merged()
    m = stack_sim.resolve_model({'layers': stack_case.layer_rows()}, d)
    one, two = m['layers']
    assert (one['elevation'], one['down'], one['chip']) == (0.0, False, 'chip1')
    # the flip chip's face is at 12 um, its 150 nm metal hangs below it
    assert (two['elevation'], two['down'], two['face_um']) == (pytest.approx(11.85), True, pytest.approx(12.0))
    sheet = stack_sim.resolve_model({'layers': stack_case.layer_rows(thickness=0, model='sheet')}, d)['layers'][1]
    assert sheet['elevation'] == pytest.approx(12.0)
    raised = stack_sim.resolve_model({'layers': [{**stack_case.layer_rows()[1], 'elevation': 2}]}, d)['layers'][0]
    assert raised['elevation'] == pytest.approx(9.85)  # 2 um further from the face, towards the bottom chip
    # resolving twice changes nothing; a single chip is left alone
    assert stack_sim.resolve_model(m, d) is m
    single = {'layers': stack_case.layer_rows()}
    assert stack_sim.resolve_model(single, stack_case.BOTTOM) is single


def test_each_chip_has_its_substrate_at_its_height_and_of_its_material():
    d = stack_case.merged()
    subs = stack_sim.substrates(d, {'substrate_material': 'silicon', 'substrate_permittivity': 11.7})
    one, two = subs
    assert (one['z0_um'], one['z1_um'], one['material'], one['same_as_model'], one['permittivity']) == \
        (-500.0, 0.0, 'silicon', True, 11.7)
    assert (two['z0_um'], two['z1_um'], two['material'], two['same_as_model'], two['permittivity']) == \
        (12.0, 512.0, 'sapphire', False, 10.0)
    assert two['rect_um'] == pytest.approx([-600, -800, 1000, 800])
    picked = stack_sim.substrates(d, {'substrate_material': 'silicon', 'stack_chips': [{'key': 'chip2', 'material': 'silicon'}]})
    assert picked[1]['material'] == 'silicon' and picked[1]['same_as_model']


def test_bumps_are_posts_from_the_metal_below_to_the_metal_above():
    d = stack_case.merged()
    m = stack_sim.resolve_model({'layers': stack_case.layer_rows()}, d)
    b1, b2 = stack_sim.bumps(d, m)
    assert (b1['shape'], b1['center_um'], b1['size_um']) == ('round', [600.0, 500.0], 25.0)
    assert (b1['z0_um'], b1['z1_um']) == (pytest.approx(0.15), pytest.approx(11.85))  # touching both metals
    assert b2['shape'] == 'square'
    sheets = stack_sim.resolve_model({'layers': stack_case.layer_rows(thickness=0, model='sheet')}, d)
    assert stack_sim.bumps(d, sheets)[0]['z0_um'] == 0 and stack_sim.bumps(d, sheets)[0]['z1_um'] == pytest.approx(12)
    assert stack_sim.bumps(d, {**m, 'bump_model': 'none'}) == []


def test_a_post_without_its_size_or_shape_is_refused_not_given_one():
    # a stack script whose bumps carry no size: said what to do, never a built-in size
    info = {**stack_case.INFO, 'fixtures': [{k: v for k, v in f.items() if k != 'size'} for f in stack_case.INFO['fixtures']]}
    d = stack_sim.merge(info, {'chip1': stack_case.BOTTOM, 'chip2': stack_case.TOP})
    m = stack_sim.resolve_model({'layers': stack_case.layer_rows()}, d)
    with pytest.raises(ValueError, match='Bump B1 has no size or shape in the stack script'):
        stack_sim.bumps(d, m)


def test_a_dielectric_gap_fill_fills_where_the_chips_overlap_and_vacuum_fills_nothing():
    d = stack_case.merged()
    assert stack_sim.gap_fills(d, {}) == []
    (f,) = stack_sim.gap_fills(d, {'stack_gap_fill': 'dielectric', 'stack_gap_permittivity': 3.2})
    assert f['rect_um'] == pytest.approx([-600, -800, 1000, 800])
    assert (f['z0_um'], f['z1_um'], f['permittivity'], f['between']) == (0.0, 12.0, 3.2, ['chip1', 'chip2'])


def test_the_mesh_stack_lists_layers_substrates_bumps_and_the_box_extent():
    d = stack_case.merged()
    spec = stack_sim.mesh_stack(d, {'layers': stack_case.layer_rows(), 'substrate_material': 'silicon'})
    assert [(L['layer'], L['chip'], L['down'], L['elevation_um']) for L in spec['layers']] == \
        [(1, 'chip1', False, 0.0), (1001, 'chip2', True, pytest.approx(11.85))]
    assert len(spec['substrates']) == 2 and len(spec['bumps']) == 2
    assert spec['outline_um'] == pytest.approx([-1000, -1000, 1000, 1000]) and spec['z_range_um'] == [-500.0, 512.0]
    assert stack_sim.mesh_stack(stack_case.BOTTOM, {}) is None


# --- loading -------------------------------------------------------------------------------------------------------

def test_loading_a_stack_runs_every_chips_script_and_merges_them(tmp_path):
    for c in stack_case.INFO['chips']:
        (tmp_path / c['script']).write_text('# chip\n', encoding='utf-8')
    designs = {'flip_chip1.py': stack_case.BOTTOM, 'flip_chip2.py': stack_case.TOP}
    ran = []

    def run(p):
        ran.append(p.name)
        return {'ok': True, 'design': designs[p.name], 'log': 'built', 'elapsed_s': 1.5}

    res = stack_sim.load(tmp_path / 'flip.py', stack_case.INFO, run)
    assert res['ok'] and ran == ['flip_chip1.py', 'flip_chip2.py'] and res['elapsed_s'] == 3.0
    assert res['design']['layers'] == [1, 1001] and 'Level 2 · readout' in res['log']


def test_a_missing_or_failing_chip_script_fails_the_load_naming_the_chip(tmp_path):
    res = stack_sim.load(tmp_path / 'flip.py', stack_case.INFO, lambda p: {'ok': True})
    assert not res['ok'] and res['error'].startswith('Level 1: its script flip_chip1.py is not beside')
    for c in stack_case.INFO['chips']:
        (tmp_path / c['script']).write_text('# chip\n', encoding='utf-8')
    res = stack_sim.load(tmp_path / 'flip.py', stack_case.INFO,
                         lambda p: {'ok': p.name == 'flip_chip1.py', 'design': stack_case.BOTTOM, 'error': 'boom'})
    assert not res['ok'] and res['error'] == 'Level 2 · readout: boom'


def _doc():
    return {'tool': 'metal', 'name': 'flip', 'chip': {'size_x': 2, 'size_y': 2}, 'instances': [], 'connections': [],
            'stack': [{'id': 'chip1', 'name': '', 'size_x': 2, 'size_y': 2, 'thickness': 0.5, 'material': 'silicon',
                       'flipped': False, 'dx': 0, 'dy': 0, 'gap': 0},
                      {'id': 'chip2', 'name': 'readout', 'size_x': 1.6, 'size_y': 1.6, 'thickness': 0.5,
                       'material': 'sapphire', 'flipped': True, 'dx': 0.2, 'dy': 0, 'gap': 0.012}],
            'fixtures': [{'id': 'B1', 'kind': 'bump', 'shape': 'round', 'x': 0.6, 'y': 0.5, 'size': 0.025, 'chip': 'chip1'}],
            'bump_pads': {'middle': 0.034}}


def test_saving_a_stack_also_writes_the_stack_script_which_simulate_loads_as_the_whole_stack(tmp_path, monkeypatch):
    out = files.save(_doc(), {'chip1': '# qudes: metal\n', 'chip2': '# qudes: metal\n'}, str(tmp_path))
    whole = Path(out['stack_script'])
    assert whole == tmp_path / 'flip.py'
    info = stack.read_stack_header(whole.read_text(encoding='utf-8'))
    assert stack_sim.is_stack_script(info) and info['fixtures'][0]['id'] == 'B1'
    assert info['fixtures'][0]['size'] == 0.025 and info['bump_pads'] == {'middle': 0.034}  # the design's sizes, for Simulate
    assert [c['script'] for c in info['chips']] == ['flip_chip1.py', 'flip_chip2.py']
    # a chip's own script names the stack script and is not one itself
    chip = stack.read_stack_header(Path(out['chip_scripts']['chip2']).read_text(encoding='utf-8'))
    assert chip['stack_script'] == 'flip.py' and not stack_sim.is_stack_script(chip)
    one = {'ok': True, 'design': {'shapes': []}}  # a chip loaded on its own knows where the whole stack is
    design_loader._attach_stack(Path(out['chip_scripts']['chip2']), one)
    assert one['design']['stack']['stack_script'] == str(whole) and not stack_sim.is_stack(one['design'])
    seen = []
    real = design_loader.run_script

    def fake_run(script, timeout_s=1.0):
        if script.name == 'flip.py':
            return real(script, timeout_s)
        seen.append(script.name)
        return {'ok': True, 'design': stack_case.BOTTOM if script.name.endswith('1.py') else stack_case.TOP}

    monkeypatch.setattr(design_loader, 'run_script', fake_run)
    res = design_loader.run_script(whole)
    assert res['ok'] and seen == ['flip_chip1.py', 'flip_chip2.py'] and res['script_path'] == str(whole)
    assert res['design']['stack']['whole'] and res['script_kind'] == 'stack'
    # deleting the design takes the stack script with it
    gone = files.delete_document('flip', str(tmp_path))
    assert str(whole) in gone


def test_a_paths_centerline_moves_with_its_chip():
    """A route's centerline lands in the shared frame with the route's
    outline: mirrored on a flipped chip, shifted by its offset; a shape without one gets none."""
    line = [[0.1, 0.0], [0.3, 0.0]]
    path = {'component': 'R1', 'element': 'trace', 'kind': 'path', 'subtract': False, 'layer': 1, 'lines': [],
            'polygons': [[[[0.1, -0.005], [0.3, -0.005], [0.3, 0.005], [0.1, 0.005], [0.1, -0.005]]]],
            'centerlines': [line], 'path_width': 0.01}
    top = {**stack_case.TOP, 'shapes': [*stack_case.TOP['shapes'], path]}
    d = stack_sim.merge(stack_case.INFO, {'chip1': stack_case.BOTTOM, 'chip2': top})
    moved = next(s for s in d['shapes'] if s['component'] == 'R1' and s['element'] == 'trace')
    # flipped, 0.2 mm over: x_shared = 0.2 - x_chip
    assert moved['centerlines'] == [[pytest.approx([0.1, 0.0]), pytest.approx([-0.1, 0.0])]]
    xs = sorted({p[0] for p in moved['polygons'][0][0]})
    assert xs == pytest.approx([-0.1, 0.1])  # the outline it is drawn around, in the same place
    assert all('centerlines' not in s for s in d['shapes'] if s['element'] == 'pad')
    assert path['centerlines'] == [line]  # the chip's own design is not changed
