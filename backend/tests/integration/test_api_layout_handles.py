"""Integration tests for POST /api/layout/sensitivity - drag handles for a placed component's parameters, measured on the real
engines (Qiskit Metal, gdsfactory, gdswell) and on a component made in the Component Builder.

For each numeric parameter the component is built again with the parameter nudged; where the outline moved, that is a handle,
with the displacement per unit of the parameter (mm). Drag distance / displacement = the change to make to the parameter.
"""

import math

import pytest

from backend.services import script_kind
from backend.services.layout import manager
from backend.tests import sketch_cases as cases

needs_layout_env = pytest.mark.skipif(script_kind.layout_python() is None, reason='layout environment not set up')


@pytest.fixture(autouse=True)
def _env(tmp_path, monkeypatch):
    monkeypatch.setenv('QUDES_SKETCH_DIR', str(tmp_path / 'qudes_components'))
    monkeypatch.setenv('QUDES_LAYOUT_DIR', str(tmp_path / 'layouts'))
    # every parameter probed, however busy the machine: the app stops after 20 s and leaves the rest out (partial); the engine
    # host started next inherits this
    monkeypatch.setenv('QUDES_HANDLE_BUDGET_S', '900')
    manager.shutdown()
    manager._SENSITIVITY_CACHE.clear()
    yield
    manager.shutdown()


@pytest.fixture(scope='module', autouse=True)
def _stop_hosts():
    yield
    manager.shutdown()


def doc(tool, component, params=None, **inst):
    return {'tool': tool, 'name': 'h', 'chip': {'size_x': 6, 'size_y': 4},
            'instances': [{'id': 'X1', 'component': component, 'params': params or {}, **inst}], 'connections': []}


def ask(client, tool, component, params=None, pose=None, **inst):
    res = client.post('/api/layout/sensitivity', json={'doc': doc(tool, component, params, **inst), 'instance': 'X1', 'pose': pose})
    assert res.status_code == 200, res.text
    return res.json()


def handles(body):
    return {(p['name'], p['index']): p for p in body['params']}


def test_a_metal_transmon_gets_one_handle_per_parameter_on_the_edge_it_moves(client):
    body = ask(client, 'metal', 'TransmonPocket')
    h = handles(body)
    height = h[('pad_height', None)]
    assert height['unit'] == 'um' and height['value'] == 90.0 and height['reason'] is None
    assert len(height['handles']) == 1  # not one on every element it moves
    only = height['handles'][0]
    assert (only['kind'], only['points']) == ('edge', 2) and only['vx'] == pytest.approx(0, abs=1e-12)
    assert abs(only['vy']) == pytest.approx(1e-3)  # 1 um of height = 1 um of edge
    assert only['shape'] in {'pad_top', 'pad_bot'}
    assert all(len(p['handles']) <= 1 for p in body['params'])


def test_the_handle_is_at_the_end_of_the_dimension_that_moves(client):
    width = handles(ask(client, 'metal', 'TransmonPocket'))[('pad_width', None)]
    only = width['handles'][0]
    d = width['dimension']
    moving = d['b'] if math.hypot(*d['vb']) >= math.hypot(*d['va']) else d['a']
    assert only['x'] == pytest.approx(moving[0], abs=1e-9)  # on the edge the drawn line ends at: the pad's right side
    assert only['vx'] != 0 and only['vy'] == pytest.approx(0, abs=1e-12)


def test_values_and_units_are_kept_for_strings_with_units(client):
    body = ask(client, 'metal', 'TransmonPocket', {'pad_width': '200um'})
    pad = handles(body)[('pad_width', None)]
    assert (pad['value'], pad['unit']) == (200.0, 'um') and pad['step'] == pytest.approx(10.0)


def test_parameters_that_are_not_numbers_are_not_probed(client):
    names = {p['name'] for p in ask(client, 'metal', 'TransmonPocket')['params']}
    assert 'connection_pads' not in names and 'chip' not in names


@needs_layout_env
def test_gdsfactory_pairs_give_a_handle_per_element(client):
    h = handles(ask(client, 'gdsfactory', 'double_pad_transmon'))
    assert {k for k in h if k[0] == 'pad_size'} == {('pad_size', 0), ('pad_size', 1)}
    width = h[('pad_size', 0)]['handles']
    assert sorted(round(x['vx'] * 1000, 3) for x in width) == [-1.0, 1.0]  # the two outer edges
    assert all(x['vy'] == pytest.approx(0, abs=1e-12) for x in width)
    assert 'layer_metal' not in {k[0] for k in h}  # a layer is not a number


@needs_layout_env
def test_gdswell_gets_handles_too(client):
    h = handles(ask(client, 'gdswell', 'straight'))
    length = h[('length', None)]['handles']
    assert length and all(x['vx'] == pytest.approx(1e-3) and x['vy'] == pytest.approx(0, abs=1e-12) for x in length)


@needs_layout_env
def test_a_parameter_that_changes_the_structure_is_reported_as_such(client):
    meanders = handles(ask(client, 'gdsfactory', 'resonator_quarter_wave'))[('meanders', None)]
    assert meanders['handles'] == [] and meanders['reason'] == 'changes the shape of the component'


def test_handles_are_where_the_component_is(client):
    at_origin = handles(ask(client, 'metal', 'TransmonPocket'))[('pad_height', None)]['handles'][0]
    moved = handles(ask(client, 'metal', 'TransmonPocket', x=1.0, y=2.0))[('pad_height', None)]['handles'][0]
    assert (moved['x'] - at_origin['x'], moved['y'] - at_origin['y']) == pytest.approx((1.0, 2.0), abs=1e-6)


def test_the_pose_that_a_snap_gave_the_component_is_used(client):
    plain = handles(ask(client, 'metal', 'TransmonPocket'))[('pad_height', None)]['handles'][0]
    posed = handles(ask(client, 'metal', 'TransmonPocket', pose={'x': 0.5, 'y': 0, 'rotation': 90.0, 'mirror': False}))[('pad_height', None)]['handles'][0]
    # turned a quarter: the edges that moved up now move sideways
    assert abs(posed['vx']) == pytest.approx(abs(plain['vy'])) and posed['vy'] == pytest.approx(0, abs=1e-12)


def test_selecting_the_same_component_again_is_answered_from_the_cache(client):
    first = ask(client, 'metal', 'TransmonPocket')
    manager.shutdown()  # if it were measured again the engine would have to start again
    again = ask(client, 'metal', 'TransmonPocket')
    assert again['params'] == first['params']
    changed = ask(client, 'metal', 'TransmonPocket', {'pad_height': '120um'})
    assert handles(changed)[('pad_height', None)]['value'] == 120.0  # different parameters, measured afresh


def test_a_component_made_in_the_builder_has_handles_on_its_options(client):
    from backend.services.sketch import store

    d = cases.launchpad()
    d['name'] = 'HandlePad'
    store.save(d)
    manager.shutdown()
    h = handles(ask(client, 'metal', 'HandlePad'))
    assert {k[0] for k in h if h[k]['handles']} >= {'pad_width', 'pad_height', 'lead_length', 'taper_height'}
    pad_width = h[('pad_width', None)]['handles']
    assert {x['kind'] for x in pad_width} <= {'edge', 'vertex', 'move'} and any(x['vy'] for x in pad_width)  # the pad's width runs along y
    # options that default to a design variable ('cpw_gap') are not numbers, so they are not probed
    assert {p['name'] for p in ask(client, 'metal', 'HandlePad')['params']} >= {'pad_gap_width', 'pad_gap_height'}
    assert 'trace_gap' not in {p['name'] for p in ask(client, 'metal', 'HandlePad')['params']}


def test_devicelayout_is_skipped_with_a_note(client):
    from backend.services.layout import engine_devicelayout

    if not engine_devicelayout.status()['available']:
        pytest.skip('Julia not set up')
    body = ask(client, 'devicelayout', 'CPWStraight')
    assert body['params'] == [] and 'DeviceLayout' in body['note']


def test_unknown_instance_and_bad_documents_are_errors(client):
    res = client.post('/api/layout/sensitivity', json={'doc': doc('metal', 'TransmonPocket'), 'instance': 'nope'})
    assert res.status_code == 502 and 'No component nope' in res.json()['detail']
    res = client.post('/api/layout/sensitivity', json={'doc': {'tool': 'klayout'}, 'instance': 'X1'})
    assert res.status_code == 400


def _dimension_um(p):
    d = p['dimension']
    return math.hypot(d['b'][0] - d['a'][0], d['b'][1] - d['a'][1]) * 1000


# these cover the kinds of geometry: a plus with a claw, a launch pad, pads in a pocket, a polygon measured from its center,
# and options written in mm
@pytest.mark.parametrize('component', ['TransmonCross', 'LaunchpadWirebond', 'TransmonPocket', 'NGon', 'ResonatorLumped'])
def test_every_dimension_of_a_metal_component_is_as_long_as_its_parameter(client, component):
    """The green line shows what a parameter measures, so its length must be the parameter's value (all of them, per component)."""
    body = ask(client, 'metal', component)
    found = {p['name']: p for p in body['params'] if p['dimension']}
    assert found, component
    for name, p in found.items():
        in_um = p['value'] * {'mm': 1000.0}.get(p['unit'], 1.0)
        assert _dimension_um(p) == pytest.approx(in_um, rel=1e-6), f'{component}.{name}'


def test_a_polygons_radius_is_drawn_from_its_center_to_a_corner(client):
    p = next(x for x in ask(client, 'metal', 'NGon')['params'] if x['name'] == 'radius')
    assert p['dimension'] and _dimension_um(p) == pytest.approx(30.0, rel=1e-6)
    ends = [p['dimension']['a'], p['dimension']['b']]
    assert any(e == pytest.approx([0, 0], abs=1e-9) for e in ends)  # one end is the center


def test_every_handle_sits_on_the_outline_of_the_component(client):
    """A handle on an L-shaped run (the inner corner of a gap) sits on the outline at the corner."""
    body = ask(client, 'metal', 'TransmonCross')
    built = client.post('/api/layout/build', json={'doc': doc('metal', 'TransmonCross')}).json()
    segments = []
    for s in built['design']['shapes']:
        for poly in s['polygons']:
            for ring in poly:
                segments += list(zip(ring, ring[1:]))

    def distance(pt, seg):
        (ax, ay), (bx, by) = seg
        dx, dy = bx - ax, by - ay
        t = 0 if dx == dy == 0 else max(0, min(1, ((pt[0] - ax) * dx + (pt[1] - ay) * dy) / (dx * dx + dy * dy)))
        return math.hypot(pt[0] - ax - t * dx, pt[1] - ay - t * dy)

    handles = [h for p in body['params'] for h in p['handles']]
    assert handles
    for h in handles:
        assert min(distance((h['x'], h['y']), seg) for seg in segments) < 1e-6, h


def test_the_claw_of_a_transmon_cross_has_handles_for_its_lengths(client):
    """The claw sizes live inside the connection_pads option; each is probed, with the pad it belongs to."""
    h = handles(ask(client, 'metal', 'TransmonCross'))
    claw = {name: p for (name, _), p in h.items() if name.startswith('connection_pads.')}
    assert {'connection_pads.a.claw_length', 'connection_pads.a.claw_width', 'connection_pads.a.claw_gap'} <= set(claw)
    length = claw['connection_pads.a.claw_length']
    assert length['path'] == ['connection_pads', 'a', 'claw_length'] and length['label'] == 'a: claw_length'
    assert (length['value'], length['unit']) == (30.0, 'um') and length['handles']
    assert length['dimension'] and _dimension_um(length) == pytest.approx(30.0, rel=1e-6)
    assert not [n for n in claw if n.endswith(('connector_location', 'connector_type'))]  # not lengths


def _ruler(client, component, points, tool='metal', params=None):
    body = {'doc': doc(tool, component, params), 'instance': 'X1', 'points': points, 'pose': None}
    res = client.post('/api/layout/ruler_params', json=body)
    assert res.status_code == 200, res.text
    return {(p['name'], p['index']): p for p in res.json()['params']}


def test_a_gap_measured_inside_a_coupler_tee_is_made_of_its_gap_parameter(client):
    """From the trace edge to the edge of the cut around it (6 um): second_gap changes that, second_width does not (both edges move together)."""
    found = _ruler(client, 'CoupledLineTee', [[0.045, -0.125], [0.039, -0.125]])
    assert ('second_gap', None) in found
    gap = found[('second_gap', None)]
    assert gap['rate'] == pytest.approx(1e-3, rel=1e-6)  # 1 um of gap = 1 um of ruler
    assert gap['unit'] == 'um' and gap['value'] == 6.0
    assert gap['d0'][0] == pytest.approx(0) and gap['d1'][0] == pytest.approx(-1e-3)  # along the ruler only the cut edge (the second end) moves, outwards
    assert ('second_width', None) not in found
    assert ('prime_gap', None) not in found


def test_a_width_measured_across_a_trace_is_made_of_its_width_parameter(client):
    found = _ruler(client, 'CoupledLineTee', [[0.1, 0.005], [0.1, -0.005]])  # across the prime trace: 10 um
    assert found[('prime_width', None)]['rate'] == pytest.approx(1e-3, rel=1e-6)
    assert found[('prime_width', None)]['d0'][1] == pytest.approx(0.5e-3) and found[('prime_width', None)]['d1'][1] == pytest.approx(-0.5e-3)  # both sides grow


def test_a_ruler_to_a_fixed_point_moves_only_one_end(client):
    # from the middle of the trace's top edge to a point off the component: only the first end is on the outline
    found = _ruler(client, 'CoupledLineTee', [[0.0, 0.005], [0.0, 0.05]])
    p = found[('prime_width', None)]
    assert p['d1'] == pytest.approx([0, 0])
    assert abs(p['rate']) == pytest.approx(0.5e-3)


def test_only_the_x_part_of_a_slanted_ruler_is_the_length_of_a_launchpad_taper(client):
    """Cross measure across LaunchpadWirebond's taper, from where the pad ends to the tip: its x part is taper_height, one for
    one - the straight length would also change with pad_width, the x part does not."""
    params = {'lead_length': '0um', 'pad_width': '160um', 'pad_height': '200um', 'pad_gap': '100um', 'taper_height': '122um'}
    body = {'doc': doc('metal', 'LaunchpadWirebond', params), 'instance': 'X1', 'points': [[-0.122, 0.08], [0.0, 0.005]], 'pose': None}
    straight = {p['name'] for p in client.post('/api/layout/ruler_params', json=body).json()['params']}
    assert {'taper_height', 'pad_width'} <= straight
    across = client.post('/api/layout/ruler_params', json={**body, 'axis': 'x'}).json()['params']
    assert [p['name'] for p in across] == ['taper_height'] and across[0]['rate'] == pytest.approx(1e-3, rel=1e-6)


def test_a_ruler_with_no_end_on_the_component_finds_nothing(client):
    res = client.post('/api/layout/ruler_params', json={'doc': doc('metal', 'CoupledLineTee'), 'instance': 'X1', 'points': [[2, 2], [3, 2]], 'pose': None}).json()
    assert res['params'] == [] and 'Neither end' in res['note']


def test_a_ruler_needs_two_points_and_a_known_component(client):
    one = client.post('/api/layout/ruler_params', json={'doc': doc('metal', 'CoupledLineTee'), 'instance': 'X1', 'points': [[0, 0]]})
    assert one.status_code == 400
    unknown = client.post('/api/layout/ruler_params', json={'doc': doc('metal', 'CoupledLineTee'), 'instance': 'nope', 'points': [[0, 0], [1, 0]]})
    assert unknown.status_code == 502 and 'No component nope' in unknown.json()['detail']  # the same answer as for the handles


def test_the_coupler_tees_dots_sit_on_the_element_each_parameter_moves(client):
    """The gap's dot is on the edge of the gap (the cut), the width's on the trace itself - not the other way round."""
    h = {name: p['handles'][0] for (name, _), p in handles(ask(client, 'metal', 'CoupledLineTee')).items() if p['handles']}
    assert h['second_gap']['subtract'] is True and h['second_gap']['shape'] == 'second_cpw_sub'
    assert h['second_width']['subtract'] is False and h['second_width']['shape'] == 'second_cpw'
    assert h['prime_gap']['subtract'] is True and h['prime_width']['subtract'] is False
    assert h['coupling_length']['subtract'] is False  # the length of the line is the trace's end


def test_a_junction_in_a_gap_does_not_take_the_gaps_dot(client):
    """TransmonPocket's pad_gap is the space between the two pads; its dot is on a pad edge, not on the junction drawn across it."""
    h = {name: p['handles'][0] for (name, _), p in handles(ask(client, 'metal', 'TransmonPocket')).items() if p['handles']}
    assert h['pad_gap']['shape'] in ('pad_top', 'pad_bot')
    cross = {name: p['handles'][0] for (name, _), p in handles(ask(client, 'metal', 'TransmonCross')).items() if p['handles']}
    assert cross['cross_gap']['shape'] != 'rect_jj'
