"""Flip-chip parts in a stack (services/layout/facing.py): a component with shapes on the facing chip gets a copy there,
drawing that chip's shapes, placed where the component is opposite it; the copy is folded back into the component.

Rules: the components are those their files list in QUDES_FACING (read from the source); the copy goes on the chip facing
the component's chip, at the component's built pose carried into that chip's mirrored frame (x mirrored, turn reversed,
flip kept); in the merged build its shapes are the component's, and it has no entry of its own.
"""
import pytest

from backend.services.layout import facing, manager
from backend.services.sketch import store
from backend.tests import sketch_cases as cases

STACK = [{'id': 'bottom', 'size_x': 3, 'size_y': 2, 'thickness': 0.5, 'material': 'silicon', 'flipped': False, 'dx': 0, 'dy': 0, 'gap': 0},
         {'id': 'top', 'size_x': 2, 'size_y': 2, 'thickness': 0.5, 'material': 'silicon', 'flipped': True, 'dx': 0.1, 'dy': -0.05, 'gap': 0.01}]


def test_the_components_are_read_from_qudes_facing_without_importing(tmp_path, monkeypatch):
    (tmp_path / 'a.py').write_text("raise SystemExit('not imported')\nQUDES_FACING = ['Mark', 'Pad']\n", encoding='utf-8')
    (tmp_path / 'b.py').write_text('QUDES_CELLS = ["x"]\n', encoding='utf-8')
    (tmp_path / '_hidden.py').write_text("QUDES_FACING = ['Hidden']\n", encoding='utf-8')
    (tmp_path / 'bad.py').write_text('QUDES_FACING = [oops]\n', encoding='utf-8')
    monkeypatch.setattr(facing, '_folders', lambda tool: [tmp_path])
    assert facing.faced('metal') == {'Mark', 'Pad'}


def test_the_copy_is_placed_in_the_facing_chips_mirrored_frame():
    bottom, top = STACK
    pose = facing.copy_pose(bottom, top, {'x': 0.5, 'y': 0.2, 'rotation': 90, 'mirror': True})
    # shared (0.5, 0.2) -> top's frame: x = dx - x = -0.4, y = y - dy = 0.25; turned the other way, still flipped
    assert pose == {'x': pytest.approx(-0.4), 'y': pytest.approx(0.25), 'rotation': 270, 'mirror': True}
    back = facing.copy_pose(top, bottom, {'x': -0.4, 'y': 0.25, 'rotation': 270, 'mirror': True})
    assert back == {'x': pytest.approx(0.5), 'y': pytest.approx(0.2), 'rotation': 90, 'mirror': True}


def test_copies_go_to_the_facing_chip_only_for_listed_components(monkeypatch):
    monkeypatch.setattr(facing, 'faced', lambda tool: frozenset({'Mark'}))
    doc = {'tool': 'metal', 'stack': STACK, 'instances': [
        {'id': 'M1', 'component': 'Mark', 'params': {'size': '30um'}, 'chip': 'bottom'},
        {'id': 'M2', 'component': 'Mark', 'params': {}, 'chip': 'top'},
        {'id': 'P1', 'component': 'Pad', 'params': {}, 'chip': 'bottom'}]}
    parts = {'bottom': {'instances': {'M1': {'x': 0.5, 'y': 0.2, 'rotation': 0, 'mirror': False}, 'P1': {'x': 0, 'y': 0}}},
             'top': {'instances': {'M2': {'x': 0.3, 'y': 0, 'rotation': 0, 'mirror': False}}}}
    out = facing.copies(doc, parts)
    assert [i['id'] for i in out['top']] == ['M1__facing'] and [i['id'] for i in out['bottom']] == ['M2__facing']
    assert out['top'][0]['params'] == {'size': '30um', 'chip_face': 'facing'}
    assert facing.any_faced(doc)
    sub = facing.with_copies({'instances': [{'id': 'R1'}], 'name': 'x'}, {'facing': out['top'], 'cutouts_um': []})
    assert [i['id'] for i in sub['instances']] == ['R1', 'M1__facing'] and 'facing' not in sub and sub['cutouts_um'] == []


def test_a_copy_is_folded_into_its_component():
    built = {'instances': {'R1': {}, 'M1__facing': {}}, 'errors': {'M1__facing': 'boom'},
             'design': {'shapes': [{'component': 'M1__facing', 'element': 'bar'}, {'component': 'R1', 'element': 'x'}],
                        'components': [{'name': 'R1'}, {'name': 'M1__facing'}]}}
    out = facing.fold(built)
    assert list(out['instances']) == ['R1'] and out['errors'] == {'M1': 'Its part on the facing chip: boom'}
    assert out['design']['shapes'][0] == {'component': 'M1', 'element': 'bar', 'facing': True}
    assert out['design']['components'] == [{'name': 'R1'}]


# --- built with Qiskit Metal ------------------------------------------------------------------------------------

@pytest.fixture
def sketch_dir(tmp_path, monkeypatch):
    monkeypatch.setenv('QUDES_SKETCH_DIR', str(tmp_path))
    manager.shutdown()
    yield tmp_path
    manager.shutdown()


def _shared(chip, x, y):
    return (chip['dx'] - x if chip['flipped'] else chip['dx'] + x, chip['dy'] + y)


def _bbox(shapes, chip):
    pts = [_shared(chip, x, y) for s in shapes for poly in s['polygons'] for ring in poly[:1] for x, y in ring]
    return (min(p[0] for p in pts), min(p[1] for p in pts), max(p[0] for p in pts), max(p[1] for p in pts))


def test_a_stack_builds_the_facing_part_on_the_flip_chip_opposite_the_component(sketch_dir):
    if not manager.status().get('metal', {}).get('available'):
        pytest.skip('Qiskit Metal is not installed')
    store.save(cases.flip_mark())
    inst = {'id': 'M1', 'component': 'FlipMark', 'params': {}, 'x': 0.5, 'y': 0.2, 'rotation': 90, 'mirror': False, 'chip': 'bottom'}
    body = manager.build({'tool': 'metal', 'name': 'fm', 'stack': STACK, 'instances': [inst], 'connections': []})
    assert body['errors'] == {}, body['errors']
    assert list(body['instances']) == ['M1']  # the copy is not a component of its own
    shapes = [s for s in body['design']['shapes'] if s['component'] == 'M1']
    own = [s for s in shapes if s['chip'] == 'bottom']
    far = [s for s in shapes if s['chip'] == 'top']
    assert sorted(s['element'] for s in own) == ['own_square'] and sorted(s['element'] for s in far) == ['bar', 'window']
    assert all(s.get('facing') for s in far)
    # in the shared frame the bar is where it was drawn, turned 90 degrees and moved to (0.5, 0.2): drawn at x 40..60,
    # y -5..5 um -> x 0.495..0.505, y 0.24..0.26 mm - right over the component, as seen through the flip chip
    bar = [s for s in far if s['element'] == 'bar' and not s['subtract']]
    x0, y0, x1, y1 = _bbox(bar, STACK[1])
    assert (x0, y0, x1, y1) == (pytest.approx(0.495), pytest.approx(0.24), pytest.approx(0.505), pytest.approx(0.26))
    assert any(s['subtract'] for s in far if s['element'] == 'window')
    sq = _bbox(own, STACK[0])
    assert sq == (pytest.approx(0.49), pytest.approx(0.21), pytest.approx(0.51), pytest.approx(0.23))
    assert [p['name'] for p in body['instances']['M1']['ports']] == ['a']


def test_a_placed_component_puts_its_shapes_on_their_own_gds_layer(sketch_dir):
    if not manager.status().get('metal', {}).get('available'):
        pytest.skip('Qiskit Metal is not installed')
    d = cases.flip_mark()
    d['shapes'][0]['gds'] = '20'  # the square on this chip: GDS layer 20 instead of the metal's
    store.save(d)
    inst = {'id': 'M1', 'component': 'FlipMark', 'params': {}, 'x': 0.5, 'y': 0.2, 'rotation': 0, 'mirror': False, 'chip': 'bottom'}
    body = manager.build({'tool': 'metal', 'name': 'fm', 'stack': STACK, 'instances': [inst], 'connections': []})
    assert body['errors'] == {}, body['errors']
    gds = {(s['chip'], s['element']): s.get('gds') for s in body['design']['shapes'] if s['component'] == 'M1'}
    assert gds[('bottom', 'own_square')] == [20, 0]
    assert all(v is None for (chip, elem), v in gds.items() if elem != 'own_square')
