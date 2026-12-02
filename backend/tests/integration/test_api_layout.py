"""Integration tests for /api/layout/* - the Design tab, with real engine host processes.

A design is placed instances plus pin-to-pin connections, built with the chosen
tool. Snap moves the second instance so the two ports meet, route draws a
waveguide between them. gdsfactory / gdswell run in the Python 3.13 layout
environment (skipped when it is not set up); Qiskit Metal runs in the app's own.
"""
import math

import pytest
from pathlib import Path

from backend.services import script_kind
from backend.services.layout import manager

needs_layout_env = pytest.mark.skipif(script_kind.layout_python() is None, reason='layout environment not set up')


@pytest.fixture(scope='module', autouse=True)
def _stop_hosts():
    yield
    manager.shutdown()


@pytest.fixture(autouse=True)
def _layouts_dir(tmp_path, monkeypatch):
    monkeypatch.setenv('QUDES_LAYOUT_DIR', str(tmp_path / 'layouts'))


def _conn(cid, a, pa, b, pb, kind='snap', **params):
    return {'id': cid, 'a': {'instance': a, 'port': pa}, 'b': {'instance': b, 'port': pb}, 'kind': kind, 'params': params}


def waveguide_doc(tool):
    """launcher -snap-> straight, then a route from that straight to a second, rotated one."""
    return {'tool': tool, 'name': 'demo', 'chip': {'size_x': 4, 'size_y': 3},
            'instances': [
                {'id': 'L1', 'component': 'launcher', 'x': -1.5, 'y': 0},
                {'id': 'S1', 'component': 'straight', 'params': {'length': 400.0}},
                {'id': 'S2', 'component': 'straight', 'params': {'length': 300.0}, 'x': 0.5, 'y': 0.6, 'rotation': 90}],
            'connections': [_conn('c1', 'L1', 'o1', 'S1', 'o1'), _conn('c2', 'S1', 'o2', 'S2', 'o1', 'route')]}


def metal_doc():
    pads = {'a': {'loc_W': 1, 'loc_H': 1}, 'b': {'loc_W': -1, 'loc_H': -1}}
    return {'tool': 'metal', 'name': 'demo', 'chip': {'size_x': 4, 'size_y': 3},
            'instances': [
                {'id': 'Q1', 'component': 'TransmonPocket', 'x': -1.0, 'params': {'connection_pads': {'a': pads['a']}}},
                {'id': 'Q2', 'component': 'TransmonPocket', 'x': 1.0, 'y': 0.3, 'rotation': 180,
                 'params': {'connection_pads': pads}},
                {'id': 'L1', 'component': 'LaunchpadWirebond', 'x': 1.8, 'y': 1.2}],
            'connections': [_conn('c1', 'Q1', 'a', 'Q2', 'a', 'route', style='meander', total_length='3mm'),
                            _conn('c2', 'Q2', 'b', 'L1', 'tie')]}


def _port(inst, name):
    return next(p for p in inst['ports'] if p['name'] == name)


# --- tools ------------------------------------------------------------------

def test_tools_lists_every_tool(client):
    body = client.get('/api/layout/tools').json()
    assert set(body) == {'gdsfactory', 'gdswell', 'metal', 'devicelayout'}
    assert body['metal']['available'] is True and 'qiskit-metal' in body['metal']['version']
    assert body['devicelayout']['label'] == 'DeviceLayout.jl'


@needs_layout_env  # DeviceLayout runs in the layout engine host: without that environment the note says so instead
def test_devicelayout_without_julia_is_unavailable_with_setup_help(client, monkeypatch):
    monkeypatch.setenv('QUDES_JULIA', str(Path('definitely') / 'missing' / 'julia.exe'))
    manager.shutdown()  # the engine host keeps the environment it was started with
    try:
        info = client.get('/api/layout/tools').json()['devicelayout']
        assert info['available'] is False and 'Julia' in info['note']
        res = client.post('/api/layout/build', json={'doc': {'tool': 'devicelayout', 'instances': []}})
        assert res.status_code == 409
    finally:
        monkeypatch.undo()
        manager.shutdown()


# --- library ----------------------------------------------------------------

@needs_layout_env
def test_gdsfactory_library_is_the_quantum_pdk(client):
    body = client.get('/api/layout/library/gdsfactory').json()
    names = {c['name'] for c in body['components']}
    assert {'double_pad_transmon', 'resonator', 'launcher', 'straight'} <= names
    transmon = next(c for c in body['components'] if c['name'] == 'double_pad_transmon')
    assert transmon['category'] == 'Qubits'
    assert {'name': 'pad_gap', 'type': 'number', 'default': 15.0} in transmon['params']
    assert 'radius' in {p['name'] for p in body['route_params']}


@needs_layout_env
def test_gdswell_library_is_built_from_gdswells_own_components(client):
    body = client.get('/api/layout/library/gdswell').json()
    names = {c['name'] for c in body['components']}
    assert {'straight', 'bend_circular', 'bend_s', 'coupler', 'launcher', 'rectangle', 'circle', 'text'} <= names
    straight = next(c for c in body['components'] if c['name'] == 'straight')
    assert straight['category'] == 'Waveguides'
    assert {'name': 'gap', 'type': 'number', 'default': 6.0} in straight['params']


def test_metal_library_has_qlibrary_classes_with_options(client):
    comps = {c['name']: c for c in client.get('/api/layout/library/metal').json()['components']}
    assert {'TransmonPocket', 'TransmonCross', 'LaunchpadWirebond'} <= set(comps)
    assert 'RouteMeander' not in comps  # routes are connections, not palette entries
    pocket = {p['name']: p for p in comps['TransmonPocket']['params']}
    assert pocket['connection_pads']['type'] == 'json' and pocket['pad_width']['type'] == 'string'


# --- build ------------------------------------------------------------------

@needs_layout_env
@pytest.mark.parametrize('tool', ['gdsfactory', 'gdswell'])
def test_snap_puts_the_second_port_on_the_first(client, tool):
    body = client.post('/api/layout/build', json={'doc': waveguide_doc(tool)}).json()
    assert body['errors'] == {} and all(c['ok'] for c in body['connections']), body['connections']
    inst = body['instances']
    l1_o1, s1_o1 = _port(inst['L1'], 'o1'), _port(inst['S1'], 'o1')
    assert (l1_o1['x'], l1_o1['y']) == (s1_o1['x'], s1_o1['y'])
    assert abs(l1_o1['angle'] - s1_o1['angle']) == 180  # facing each other
    assert inst['S1']['placed_by'] == 'c1' and inst['L1']['placed_by'] is None
    # moved: its own x / y in the document were ignored (qpdk's launcher port is 300 um from its origin, gdswell's at it)
    assert inst['S1']['x'] == pytest.approx({'gdsfactory': -1.2, 'gdswell': -1.5}[tool])


@needs_layout_env
@pytest.mark.parametrize('tool', ['gdsfactory', 'gdswell'])
def test_route_adds_a_component_and_the_design_matches_simulate_format(client, tool):
    body = client.post('/api/layout/build', json={'doc': waveguide_doc(tool)}).json()
    design = body['design']
    assert design['units'] == 'mm'
    assert {c['name'] for c in design['components']} == {'L1', 'S1', 'S2', 'c2_route'}
    assert design['chips'][0]['bounds'] == [-2.0, -1.5, 2.0, 1.5]
    assert any(s['subtract'] for s in design['shapes']) and any(not s['subtract'] for s in design['shapes'])
    assert design['ground'] and all(s['polygons'] for s in design['shapes'])


@needs_layout_env
@pytest.mark.parametrize('tool', ['gdsfactory', 'gdswell'])
def test_bad_instance_is_reported_and_the_rest_still_builds(client, tool):
    doc = waveguide_doc(tool)
    doc['instances'].append({'id': 'X1', 'component': 'no_such_component'})
    doc['instances'].append({'id': 'X2', 'component': 'straight', 'params': {'bogus': 1}})
    body = client.post('/api/layout/build', json={'doc': doc}).json()
    assert set(body['errors']) == {'X1', 'X2'}
    assert 'L1' in body['instances'] and 'X1' not in body['instances']


@needs_layout_env
def test_failed_connection_is_flagged_not_fatal(client):
    doc = waveguide_doc('gdsfactory')
    doc['connections'][0] = _conn('c1', 'L1', 'nope', 'S1', 'o1')
    body = client.post('/api/layout/build', json={'doc': doc}).json()
    c1 = next(c for c in body['connections'] if c['id'] == 'c1')
    assert c1['ok'] is False and c1['error']
    assert body['design']['components']  # the instances are still drawn


def test_metal_snap_meets_pins_with_opposite_normals(client):
    body = client.post('/api/layout/build', json={'doc': metal_doc()}).json()
    assert body['errors'] == {} and all(c['ok'] for c in body['connections']), body['connections']
    q2_b, l1_tie = _port(body['instances']['Q2'], 'b'), _port(body['instances']['L1'], 'tie')
    assert (q2_b['x'], q2_b['y']) == pytest.approx((l1_tie['x'], l1_tie['y']), abs=1e-9)
    assert (q2_b['angle'] - l1_tie['angle']) % 360 == pytest.approx(180)
    assert body['instances']['L1']['placed_by'] == 'c2'


def test_metal_route_is_a_route_component(client):
    design = client.post('/api/layout/build', json={'doc': metal_doc()}).json()['design']
    assert {c['name'] for c in design['components']} == {'Q1', 'Q2', 'L1', 'c1_route'}
    route = next(c for c in design['components'] if c['name'] == 'c1_route')
    assert route['class_name'] == 'RouteWaypoints'


def test_metal_mirrors_an_instance(client):
    doc = metal_doc()
    doc['instances'][0]['mirror'] = True
    body = client.post('/api/layout/build', json={'doc': doc}).json()
    assert 'Q1' not in body['errors'] and body['instances']['Q1']['mirror'] is True


# --- document errors ----------------------------------------------------------

def test_invalid_document_is_a_400_with_the_reason(client):
    doc = metal_doc()
    doc['connections'].append(_conn('c3', 'Q1', 'a', 'L1', 'tie'))  # Q1.a is already used by c1
    res = client.post('/api/layout/build', json={'doc': doc})
    assert res.status_code == 400 and 'already used' in res.json()['detail']


def test_unknown_tool_is_a_400(client):
    assert client.post('/api/layout/build', json={'doc': {'tool': 'klayout'}}).status_code == 400


# --- save / reopen -------------------------------------------------------------

def test_save_writes_the_script_and_the_document(client, tmp_path):
    res = client.post('/api/layout/save', json={'doc': metal_doc()})
    assert res.status_code == 200, res.text
    body = res.json()
    script = Path(body['script_path']).read_text(encoding='utf-8')
    assert script.startswith('# qudes: metal') and "TransmonPocket(design, 'Q1'" in script
    assert Path(body['document_path']).name == 'demo.design.json'
    listing = client.get('/api/layout/documents').json()
    assert [d['name'] for d in listing['documents']] == ['demo'] and listing['documents'][0]['tool'] == 'metal'
    reopened = client.post('/api/layout/documents/open', json={'path': body['document_path']}).json()
    assert [i['id'] for i in reopened['instances']] == ['Q1', 'Q2', 'L1']


def test_a_saved_design_is_deleted_with_its_scripts_and_nothing_else(client):
    body = client.post('/api/layout/save', json={'doc': metal_doc()}).json()
    folder = Path(body['document_path']).parent
    (folder / 'demo.gds').write_text('keep me')  # an export of it stays
    res = client.post('/api/layout/documents/delete', json={'name': 'demo', 'directory': str(folder)})
    assert res.status_code == 200, res.text
    assert sorted(Path(p).name for p in res.json()['deleted']) == ['demo.design.json', 'demo.py']
    assert not Path(body['document_path']).exists() and (folder / 'demo.gds').exists()
    assert client.get('/api/layout/documents').json()['documents'] == []
    assert client.post('/api/layout/documents/delete', json={'name': 'demo'}).status_code == 404
    assert client.post('/api/layout/documents/delete', json={'name': '../x'}).status_code == 400


def test_saved_metal_script_loads_in_simulate_with_the_same_components(client):
    """The hand-off: Design tab -> script -> the normal Simulate loader."""
    saved = client.post('/api/layout/save', json={'doc': metal_doc()}).json()
    body = client.post('/api/design/load', json={'path': saved['script_path']}).json()
    assert body['ok'] is True, (body['error'], body['traceback'])
    assert body['script_kind'] == 'metal'
    assert {c['name'] for c in body['design']['components']} == {'Q1', 'Q2', 'L1', 'c1_route'}


@needs_layout_env
@pytest.mark.parametrize('tool', ['gdsfactory', 'gdswell'])
def test_saved_layout_script_loads_in_simulate(client, tool):
    saved = client.post('/api/layout/save', json={'doc': waveguide_doc(tool)}).json()
    body = client.post('/api/design/load', json={'path': saved['script_path']}).json()
    assert body['ok'] is True, (body['error'], body['traceback'], body['log'])
    assert body['script_kind'] == 'layout'
    assert body['design']['chips'][0]['bounds'] == [-2.0, -1.5, 2.0, 1.5]  # QUDES_CHIP carried over
    assert {'L1', 'S1', 'S2'} <= {c['name'] for c in body['design']['components']}


def test_save_rejects_a_relative_folder(client):
    res = client.post('/api/layout/save', json={'doc': metal_doc(), 'directory': 'relative/path'})
    assert res.status_code == 400


def test_open_rejects_other_files(client, tmp_path):
    other = tmp_path / 'x.json'
    other.write_text('{}', encoding='utf-8')
    assert client.post('/api/layout/documents/open', json={'path': str(other)}).status_code == 400


def test_a_metal_transmon_cross_starts_with_a_claw_and_an_empty_pad_list_removes_it(client):
    lib = client.get('/api/layout/library/metal').json()
    cross = next(c for c in lib['components'] if c['name'] == 'TransmonCross')
    assert next(p for p in cross['params'] if p['name'] == 'connection_pads')['default'] == {'a': {'connector_location': '0'}}

    def build(params):
        doc = {'tool': 'metal', 'name': 'd', 'instances': [{'id': 'Q1', 'component': 'TransmonCross', 'params': params}], 'connections': []}
        return client.post('/api/layout/build', json={'doc': doc}).json()

    default = build({})
    assert {s['element'] for s in default['design']['shapes']} >= {'a_connector_arm', 'a_connector_etcher'}
    assert [p['name'] for p in default['instances']['Q1']['ports']] == ['a']
    bare = build({'connection_pads': {}})
    assert not {s['element'] for s in bare['design']['shapes']} & {'a_connector_arm'}
    assert bare['instances']['Q1']['ports'] == []


# --- a route through waypoints: no total length ----------------------------------------------------------------------------------

def _two_crosses(params, y=0.0):
    """Two transmon crosses with their connector pins facing each other, joined by one route."""
    return {'tool': 'metal', 'name': 'w', 'instances': [
        {'id': 'Q1', 'component': 'TransmonCross', 'params': {}, 'x': 0, 'y': 0, 'rotation': 180},
        {'id': 'Q2', 'component': 'TransmonCross', 'params': {}, 'x': 3, 'y': y}],
        'connections': [{'id': 'c1', 'kind': 'route', 'a': {'instance': 'Q1', 'port': 'a'}, 'b': {'instance': 'Q2', 'port': 'a'}, 'params': params}]}


def _route_points(body):
    return [pt for s in body['design']['shapes'] if s['component'] == 'c1_route' and not s['subtract']
            for poly in s['polygons'] for ring in poly for pt in ring]


def test_a_route_needs_no_total_length_and_is_straight_between_facing_pins(client):
    assert next(p for p in client.get('/api/layout/library/metal').json()['route_params'] if p['name'] == 'style')['default'] == 'path'
    body = client.post('/api/layout/build', json={'doc': _two_crosses({})}).json()
    assert body['connections'][0]['ok'], body['connections']
    ys = [p[1] for p in _route_points(body)]
    assert max(ys) - min(ys) == pytest.approx(0.01, abs=1e-6)  # one straight 10 um wide trace along y = 0


def test_waypoints_bend_the_route_through_each_point(client):
    body = client.post('/api/layout/build', json={'doc': _two_crosses({'anchors': [[1.5, 0.8], [2.2, -0.6]]})}).json()
    assert body['connections'][0]['ok'], body['connections']
    pts = _route_points(body)
    for wx, wy in ([1.5, 0.8], [2.2, -0.6]):
        assert min(math.hypot(x - wx, y - wy) for x, y in pts) < 0.12  # within the fillet of each waypoint


def test_a_bad_waypoint_is_reported_on_the_connection(client):
    body = client.post('/api/layout/build', json={'doc': _two_crosses({'anchors': [[1, 'x']]})}).json()
    assert body['connections'][0]['ok'] is False and 'anchor 1' in body['connections'][0]['error']


def test_the_script_carries_the_route_class_and_loads_in_the_simulate_loader(client, tmp_path):
    body = client.post('/api/layout/build', json={'doc': _two_crosses({'anchors': [[1.5, 0.8]]})}).json()
    script = body['script']
    assert 'class RouteWaypoints(QRoute)' in script and "'waypoints': [[1.5, 0.8]]" in script
    assert 'backend.services' not in script  # nothing of this app is needed to run it
    path = tmp_path / 'chip.py'
    path.write_text(script, encoding='utf-8')
    loaded = client.post('/api/design/load', json={'path': str(path)}).json()
    assert loaded['ok'] is True, (loaded['error'], loaded['traceback'])
    assert 'c1_route' in {c['name'] for c in loaded['design']['components']}


def test_pushing_a_vertical_route_sideways_extends_it_out_from_both_pins(client):
    """Two launchpads one above the other, pins facing right: waypoints out from each pin make the route a U that grows with the push."""
    doc = {'tool': 'metal', 'name': 'u', 'instances': [
        {'id': 'L1', 'component': 'LaunchpadWirebond', 'params': {}, 'x': 0, 'y': 2, 'rotation': 0},
        {'id': 'L2', 'component': 'LaunchpadWirebond', 'params': {}, 'x': 0, 'y': -2, 'rotation': 0}],
        'connections': [{'id': 'c1', 'kind': 'route', 'a': {'instance': 'L1', 'port': 'tie'}, 'b': {'instance': 'L2', 'port': 'tie'}, 'params': {}}]}

    def width(d):
        body = client.post('/api/layout/build', json={'doc': d}).json()
        assert body['connections'][0]['ok'], body['connections']
        xs = [p[0] for s in body['design']['shapes'] if s['component'] == 'c1_route' and not s['subtract'] for poly in s['polygons'] for ring in poly for p in ring]
        return max(xs) - min(xs), body['instances']['L1']['ports'][0]['x']

    doc['connections'][0]['params'] = {'start_lead': '0um', 'end_lead': '0um'}  # with no lead the route is a straight trace
    straight, pin_x = width(doc)
    doc['connections'][0]['params'] = {}
    assert width(doc)[0] > 0.03  # the default lead is the fillet radius: the route goes out of each pin before it turns
    assert straight == pytest.approx(0.01, abs=5e-4)  # one straight 10 um trace (the corners at the 5 um leads are rounded a little)
    for push in (0.6, 1.2):
        doc['connections'][0]['params'] = {'anchors': [[pin_x + push, 2.0], [pin_x + push, -2.0]]}
        wide, _ = width(doc)
        assert wide == pytest.approx(push + 0.005, abs=1e-6)  # from the pin out by the push, plus half the trace width


def test_a_locked_waypoint_builds_the_same_route(client):
    """The UI marks a waypoint as locked with a third number; the route is the same either way."""
    def trace(anchors):
        body = client.post('/api/layout/build', json={'doc': _two_crosses({'anchors': anchors})}).json()
        assert body['connections'][0]['ok'], body['connections']
        return sorted(tuple(round(v, 6) for v in pt) for pt in _route_points(body))

    assert trace([[1.5, 0.8, 1], [2.2, -0.6]]) == trace([[1.5, 0.8], [2.2, -0.6]])


def _route_vertices(client, params, **kw):
    body = client.post('/api/layout/build', json={'doc': _two_crosses(params, **kw)}).json()
    assert body['connections'][0]['ok'], body['connections']
    return len(_route_points(body)), body


def test_a_corner_can_have_its_own_fillet_and_the_rest_keep_the_route_fillet(client):
    bent = {'anchors': [[1.5, 0.8], [2.2, 0.8]]}
    default_n, _ = _route_vertices(client, bent)
    sharp_n, _ = _route_vertices(client, {**bent, 'fillet': '0um'})
    one_n, _ = _route_vertices(client, {'anchors': [[1.5, 0.8, 0, 0], [2.2, 0.8]]})  # corner 1 sharp, corner 2 the route's 90 um
    assert sharp_n < one_n < default_n  # round, round-except-one, sharp


def test_a_corner_with_its_own_radius_cuts_further_from_the_waypoint(client):
    def gap(params):
        _, body = _route_vertices(client, params)
        return min(math.hypot(x - 1.5, y - 0.8) for x, y in _route_points(body))  # how far the rounded corner stays from the waypoint

    small = gap({'anchors': [[1.5, 0.8]], 'fillet': '20um'})
    big = gap({'anchors': [[1.5, 0.8, 0, 300]], 'fillet': '20um'})
    assert big > small + 0.05


def test_a_lead_keeps_the_route_straight_out_of_the_pin(client):
    # the first waypoint is up and to the right of the pin: with a 100 um lead the route first runs straight out of it
    base = {'anchors': [[0.5, 0.5], [2.5, 0.5]], 'fillet': '0um'}
    _, plain = _route_vertices(client, base)
    _, led = _route_vertices(client, {**base, 'start_lead': '100um'})
    pin_x = led['instances']['Q1']['ports'][0]['x']
    straight_out = lambda body: [p for p in _route_points(body) if abs(p[1]) < 0.0051 and pin_x + 0.05 < p[0] < 1]  # noqa: E731
    assert straight_out(led) and not straight_out(plain)


def test_a_waypoint_with_a_lock_and_a_fillet_in_the_script(client):
    body = client.post('/api/layout/build', json={'doc': _two_crosses({'anchors': [[1.5, 0.8, 1, 250]], 'start_lead': '40um'})}).json()
    assert "'waypoints': [[1.5, 0.8, 0.25]]" in body['script']
    assert "'lead': {'start_straight': '40um', 'end_straight': '40um'}" in body['script']


# --- short to ground: the end of a trace joined to the ground ----------------------------------------------------------------------

def _tee_doc(method='extend', hint=(-0.05, -0.025), **inst):
    """A coupled line tee; (-50, -25) um is the middle of the end of its coupled arm - the end with the gap round it."""
    return {'tool': 'metal', 'name': 'sh', 'instances': [{'id': 'X1', 'component': 'CoupledLineTee', 'params': {}, 'x': 0, 'y': 0, **inst}], 'connections': [],
            'terminations': [{'id': 't1', 'instance': 'X1', 'hint': list(hint), 'method': method}]}


def _patch(body):
    return next((s for s in body['design']['shapes'] if s['element'] == 't1_short'), None)


def _span(shape):
    pts = [p for poly in shape['polygons'] for ring in poly for p in ring]
    xs, ys = [p[0] for p in pts], [p[1] for p in pts]
    return [round(v * 1000, 3) for v in (min(xs), min(ys), max(xs), max(ys))]


def test_extending_the_trace_across_the_end_gap_adds_a_gap_of_trace(client):
    body = client.post('/api/layout/build', json={'doc': _tee_doc('extend')}).json()
    t = body['terminations'][0]
    assert t['ok'] is True and t['gap'] == pytest.approx(0.006) and t['width'] == pytest.approx(0.01)
    assert _span(_patch(body)) == [-56.0, -30.0, -50.0, -20.0]  # as wide as the trace (10 um), as long as the gap (6 um)


def test_bringing_the_ground_to_the_trace_fills_the_whole_end_gap(client):
    body = client.post('/api/layout/build', json={'doc': _tee_doc('ground')}).json()
    assert body['terminations'][0]['ok'] is True
    assert _span(_patch(body)) == [-56.0, -36.0, -50.0, -14.0]  # the gap side to side (22 um) and its depth, none of it trace


def test_the_patch_belongs_to_the_component_and_is_metal(client):
    shape = _patch(client.post('/api/layout/build', json={'doc': _tee_doc()}).json())
    assert shape['component'] == 'X1' and shape['subtract'] is False and shape['helper'] is False


def test_the_termination_follows_the_component_when_it_is_moved_and_turned(client):
    base = _span(_patch(client.post('/api/layout/build', json={'doc': _tee_doc()}).json()))
    moved = _span(_patch(client.post('/api/layout/build', json={'doc': _tee_doc(x=1.0, y=2.0)}).json()))
    assert [round(a - b, 3) for a, b in zip(moved, base)] == [1000.0, 2000.0, 1000.0, 2000.0]
    turned = _span(_patch(client.post('/api/layout/build', json={'doc': _tee_doc(rotation=90)}).json()))
    assert [round(turned[2] - turned[0], 3), round(turned[3] - turned[1], 3)] == [10.0, 6.0]  # the same patch, turned a quarter


def test_the_end_follows_a_parameter_that_moves_it(client):
    doc = _tee_doc()
    doc['instances'][0]['params'] = {'coupling_length': '140um'}  # the coupled arm gets longer: its free end moves outwards
    doc['terminations'][0]['hint'] = [-0.07, -0.025]
    body = client.post('/api/layout/build', json={'doc': doc}).json()
    assert body['terminations'][0]['ok'] is True
    assert _span(_patch(body))[2] == pytest.approx(-70.0)


def test_a_click_that_is_not_an_end_is_reported_and_the_rest_still_builds(client):
    body = client.post('/api/layout/build', json={'doc': _tee_doc(hint=(0.0, 0.0))}).json()
    assert body['ok'] is True
    assert body['terminations'][0]['ok'] is False and body['terminations'][0]['error']
    assert _patch(body) is None


def test_a_design_without_terminations_reports_none(client):
    doc = _tee_doc()
    del doc['terminations']
    assert client.post('/api/layout/build', json={'doc': doc}).json()['terminations'] == []


def test_the_script_carries_the_patch_and_the_simulate_loader_sees_it(client, tmp_path):
    body = client.post('/api/layout/build', json={'doc': _tee_doc('extend')}).json()
    assert 'EndPatches' in body['script']
    path = tmp_path / 'short.py'
    path.write_text(body['script'], encoding='utf-8')
    loaded = client.post('/api/design/load', json={'path': str(path)}).json()
    assert loaded['ok'] is True, (loaded['error'], loaded['traceback'])
    assert 'X1_ends' in {c['name'] for c in loaded['design']['components']}
    shape = next(s for s in loaded['design']['shapes'] if s['component'] == 'X1_ends' and not s['subtract'])
    assert _span(shape) == [-56.0, -30.0, -50.0, -20.0]  # the same patch, written into the script and read back


def test_a_bad_termination_in_the_document_is_a_client_error(client):
    doc = _tee_doc()
    doc['terminations'][0]['method'] = 'wish'
    assert client.post('/api/layout/build', json={'doc': doc}).status_code == 400
    doc = _tee_doc()
    doc['terminations'][0]['instance'] = 'nope'
    assert client.post('/api/layout/build', json={'doc': doc}).status_code == 400


@pytest.mark.skipif(script_kind.layout_python() is None, reason='layout environment not set up')
@pytest.mark.parametrize('tool, component, hint, polygon_call', [
    ('gdsfactory', 'straight', [0.005, 0.005], 'design.add_polygon('),  # the straight is 10 x 10 um here: its top edge, with a 6 um gap beyond it
    ('gdswell', 'straight', [0.005, 0.005], 'gw.Layer('),  # the same 10 x 10 um straight in gdswell
])
def test_a_trace_end_of_the_layout_tools_can_be_shorted_too(client, tmp_path, tool, component, hint, polygon_call):
    params = {'length': 10.0} if tool == 'gdswell' else {}
    doc = {'tool': tool, 'name': 'sh', 'instances': [{'id': 'X1', 'component': component, 'params': params, 'x': 0, 'y': 0}], 'connections': [],
           'terminations': [{'id': 't1', 'instance': 'X1', 'hint': hint, 'method': 'ground'}]}
    body = client.post('/api/layout/build', json={'doc': doc}).json()
    t = body['terminations'][0]
    assert t['ok'] is True, t
    assert any(s['element'] == 't1_short' for s in body['design']['shapes'])
    assert 'add_polygon' in body['script']
    path = tmp_path / 'short.py'
    path.write_text(body['script'], encoding='utf-8')
    loaded = client.post('/api/design/load', json={'path': str(path)}).json()
    assert loaded['ok'] is True, (loaded['error'], loaded['traceback'])
    assert polygon_call in body['script']


def test_saving_a_design_with_a_short_writes_the_patch_into_the_script_and_the_document_keeps_it(client):
    saved = client.post('/api/layout/save', json={'doc': _tee_doc('ground')}).json()
    script = Path(saved['script_path']).read_text(encoding='utf-8')
    assert 'class EndPatches' in script and "EndPatches(design, 'X1_ends'" in script
    body = client.post('/api/design/load', json={'path': saved['script_path']}).json()
    assert body['ok'] is True, (body['error'], body['traceback'])
    assert 'X1_ends' in {c['name'] for c in body['design']['components']}
    reopened = client.post('/api/layout/documents/open', json={'path': saved['document_path']}).json()
    assert reopened['terminations'] == [{'id': 't1', 'instance': 'X1', 'hint': [-0.05, -0.025], 'method': 'ground'}]


def test_a_meander_takes_its_spacing_asymmetry_and_leads(client):
    doc = metal_doc()
    doc['connections'][0]['params'].update(meander_spacing='150um', meander_asymmetry='20um', start_lead='60um')
    body = client.post('/api/layout/build', json={'doc': doc}).json()
    assert body['ok'] is True and all(c['ok'] for c in body['connections']), body['connections']
    assert "'spacing': '150um'" in body['script'] and "'asymmetry': '20um'" in body['script']
    assert "'start_straight': '60um'" in body['script']
    names = {p['name'] for p in client.get('/api/layout/library/metal').json()['route_params']}
    assert {'meander_spacing', 'meander_asymmetry'} <= names


# --- a length for one piece of a route, and a waypoint with a direction -------------------------------------------------------------

def _route_length(client, params):
    """The length of the route as the generated script builds it (mm)."""
    doc = {'tool': 'metal', 'name': 'm', 'chip': {'size_x': 8, 'size_y': 4},
           'instances': [{'id': 'A', 'component': 'LaunchpadWirebond', 'x': -3, 'y': 0, 'rotation': 0},
                         {'id': 'B', 'component': 'LaunchpadWirebond', 'x': 3, 'y': 0, 'rotation': 180}],
           'connections': [{'id': 'c1', 'kind': 'route', 'a': {'instance': 'A', 'port': 'tie'}, 'b': {'instance': 'B', 'port': 'tie'}, 'params': params}]}
    body = client.post('/api/layout/build', json={'doc': doc}).json()
    assert body['connections'][0]['ok'], body['connections']
    ns = {}
    exec(body['script'].replace('gui.', '#gui.'), ns)  # noqa: S102 - the script is generated here
    return float(ns['design'].components['c1_route'].options._actual_length.split()[0])


SQUARE = [[-1, 0], [-1, 1], [1, 1], [1, 0]]


def test_a_piece_with_a_length_gets_a_meander_that_makes_that_piece_that_long(client):
    base = _route_length(client, {'style': 'path', 'anchors': SQUARE})
    longer = _route_length(client, {'style': 'path', 'anchors': [[-1, 0], [-1, 1, 0, None, None, 5], [1, 1], [1, 0]]})
    # the first piece of the square is 1 long (less half of its two corners); asking 5 adds 4 plus what the corners took
    assert longer - base == pytest.approx(4 + 2 * (2 - math.pi / 2) * 0.04 / 2, abs=0.005)


def test_several_pieces_can_each_have_their_own_length_and_the_last_one_too(client):
    base = _route_length(client, {'style': 'path', 'anchors': SQUARE})
    both = _route_length(client, {'style': 'path', 'anchors': [[-1, 0], [-1, 1, 0, None, None, 3], [1, 1, 0, None, None, 4], [1, 0]]})
    assert both - base == pytest.approx(2 + 2, abs=0.2)  # +2.04 and +2.04
    assert _route_length(client, {'style': 'path', 'anchors': SQUARE, 'last_piece_length': 3}) > base + 1


def test_a_total_length_goes_into_a_piece_without_its_own_length(client):
    anchors = [[-1, 0], [-1, 1, 0, None, None, 3], [1, 1], [1, 0]]
    assert _route_length(client, {'style': 'meander', 'total_length': '14mm', 'anchors': anchors}) == pytest.approx(14, abs=1e-4)


def test_a_last_piece_length_works_with_no_waypoints_too(client):
    assert _route_length(client, {'style': 'path', 'last_piece_length': 6}) == pytest.approx(6 + 2 * 0.04, abs=1e-3)  # the piece runs between the two 40 um leads


def test_a_waypoint_with_a_direction_is_passed_straight_through(client):
    plain = _route_length(client, {'style': 'path', 'anchors': SQUARE})
    through = _route_length(client, {'style': 'path', 'anchors': [[-1, 0], [-1, 1], [1, 1, 0, None, 90], [1, 0]]})
    assert through != pytest.approx(plain, abs=1e-6)  # the route now bends differently around that waypoint


def test_bad_piece_lengths_are_refused_with_the_reason(client):
    body = client.post('/api/layout/build', json={'doc': _two_crosses({'anchors': [[1.5, 0.8, 0, None, None, -2]]})}).json()
    assert 'piece length' in body['connections'][0]['error']
    body = client.post('/api/layout/build', json={'doc': _two_crosses({'last_piece_length': 'long'})}).json()
    assert 'last_piece_length' in body['connections'][0]['error']


# --- total length: leads and a coupled line tee's secondary trace count; a meander with no length -----------------------------------

def test_a_total_length_counts_the_leads(client):
    # pins in line, so the route is the leads plus the meandered piece between them; the whole thing is the length asked for
    assert _route_length(client, {'style': 'meander', 'total_length': '7mm'}) == pytest.approx(7, abs=1e-4)
    assert _route_length(client, {'style': 'meander', 'total_length': '7mm', 'start_lead': '300um', 'end_lead': '300um'}) == pytest.approx(7, abs=1e-4)


def _cpw_tee_doc(params, tee_options=None):
    return {'tool': 'metal', 'name': 'm', 'chip': {'size_x': 10, 'size_y': 6},
            'instances': [{'id': 'T', 'component': 'CoupledLineTee', 'params': tee_options or {}, 'x': -3, 'y': 0, 'rotation': 0},
                          {'id': 'B', 'component': 'LaunchpadWirebond', 'x': 3, 'y': 0, 'rotation': 180}],
            'connections': [{'id': 'c1', 'kind': 'route', 'a': {'instance': 'T', 'port': 'second_end'}, 'b': {'instance': 'B', 'port': 'tie'}, 'params': params}]}


def _tee_route(client, params, tee_options=None):
    body = client.post('/api/layout/build', json={'doc': _cpw_tee_doc(params, tee_options)}).json()
    assert body['connections'][0]['ok'], body['connections']
    ns = {}
    exec(body['script'].replace('gui.', '#gui.'), ns)  # noqa: S102 - the script is generated here
    return float(ns['design'].components['c1_route'].options._actual_length.split()[0]), body['connections'][0]


def test_the_secondary_trace_of_a_coupled_line_tee_counts_towards_the_total(client):
    length, conn = _tee_route(client, {'style': 'meander', 'total_length': '9mm'})
    secondary = 0.1 + 0.1 - (2 - math.pi / 2) * 0.025  # coupling_length + down_length, less the rounded corner (25 um fillet)
    assert conn['extra_length'] == pytest.approx(secondary, abs=1e-5)
    assert length + conn['extra_length'] == pytest.approx(9, abs=1e-4)  # the route and the secondary trace make the 9 mm


def test_a_longer_secondary_trace_leaves_less_for_the_route(client):
    short, _ = _tee_route(client, {'style': 'meander', 'total_length': '9mm'})
    long, conn = _tee_route(client, {'style': 'meander', 'total_length': '9mm'}, {'coupling_length': '600um', 'down_length': '400um'})
    assert long < short - 0.7 and conn['extra_length'] > 0.95


def test_only_the_secondary_pin_of_a_tee_adds_length_and_only_a_meander_asks_for_a_total(client):
    doc = _cpw_tee_doc({'style': 'meander', 'total_length': '9mm'})
    doc['connections'][0]['a']['port'] = 'prime_end'
    body = client.post('/api/layout/build', json={'doc': doc}).json()
    assert 'extra_length' not in body['connections'][0]
    _, conn = _tee_route(client, {'style': 'path'})
    assert 'extra_length' not in conn


def test_a_free_meander_has_no_length_to_reach(client):
    free = {'style': 'meander', 'meander_mode': 'free', 'meander_count': '5', 'meander_height': '0.8mm'}
    plain = _route_length(client, {'style': 'path'})
    assert _route_length(client, free) > plain + 5 * 0.8 * 0.9  # about five 0.8 mm swings more than the plain route
    assert _route_length(client, {**free, 'total_length': '1mm'}) == pytest.approx(_route_length(client, free), abs=1e-6)  # the total length is not used


def test_a_free_meander_needs_a_sensible_count(client):
    doc = _cpw_tee_doc({'style': 'meander', 'meander_mode': 'free', 'meander_count': '1'})
    assert 'at least 2 runs' in client.post('/api/layout/build', json={'doc': doc}).json()['connections'][0]['error']


# --- the route as drawn, for editing a meander piece by piece --------------------------------------------------------------------------

def _guide(client, params, doc_fn=None):
    doc = {'tool': 'metal', 'name': 'm', 'chip': {'size_x': 8, 'size_y': 4},
           'instances': [{'id': 'A', 'component': 'LaunchpadWirebond', 'x': -3, 'y': 0.7, 'rotation': 0},
                         {'id': 'B', 'component': 'LaunchpadWirebond', 'x': 3, 'y': -0.3, 'rotation': 180}],
           'connections': [{'id': 'c1', 'kind': 'route', 'a': {'instance': 'A', 'port': 'tie'}, 'b': {'instance': 'B', 'port': 'tie'}, 'params': params}]}
    body = client.post('/api/layout/build', json={'doc': doc}).json()
    assert body['connections'][0]['ok'], body['connections']
    return body['connections'][0]['guide'], body


def test_a_path_is_reported_as_it_is_drawn_from_lead_tip_to_lead_tip(client):
    guide, body = _guide(client, {'style': 'path', 'anchors': [[-1, 0.7], [-1, -0.3]]})
    assert guide[1:-1] == [[-1.0, 0.7], [-1.0, -0.3]]
    pins = {p['name']: p for p in body['instances']['A']['ports']}
    assert guide[0][1] == pytest.approx(0.7) and guide[0][0] > pins['tie']['x']  # the first lead tip is out of the pin, not at it


def test_a_meander_is_reported_corner_by_corner_in_right_angles_and_follows_the_route_not_a_slanted_line(client):
    guide, _ = _guide(client, {'style': 'meander', 'total_length': '9mm'})  # the pins are not in line
    assert len(guide) > 10  # the teeth are in it
    assert all(abs(a[0] - b[0]) < 1e-5 or abs(a[1] - b[1]) < 1e-5 for a, b in zip(guide, guide[1:]))  # every piece horizontal or vertical
    ys = [p[1] for p in guide]
    assert max(ys) - min(ys) > 0.4  # it swings up and down along the route


def test_an_edited_meander_is_drawn_through_its_points_and_nothing_is_added_to_them(client):
    teeth = [[-1, 0], [-1, 1], [0, 1], [0, -1], [1, -1], [1, 0]]
    plain = _route_length(client, {'style': 'path', 'anchors': teeth})
    # the total length is not used: the Design tab already moved the U-turns to keep it
    assert _route_length(client, {'style': 'meander', 'meander_mode': 'edited', 'total_length': '30mm', 'anchors': teeth}) == pytest.approx(plain, abs=1e-6)
    # and in length mode the same points would get a meander put in them
    assert _route_length(client, {'style': 'meander', 'total_length': '30mm', 'anchors': teeth}) == pytest.approx(30, abs=1e-3)


def test_the_meander_modes_are_length_free_and_edited():
    from backend.services.layout import engine_metal
    mode = next(p for p in engine_metal.route_params() if p['name'] == 'meander_mode')
    assert mode['choices'] == ['length', 'free', 'edited'] and mode['default'] == 'length'


# --- multi-chip stacks ---------------------------------------------------------

def test_metal_flip_chip_builds_each_chip_in_its_own_frame(client):
    pads = {'a': {'loc_W': 1, 'loc_H': 1}}
    doc = {'tool': 'metal', 'name': 'flip',
           'stack': [{'id': 'qubit', 'size_x': 4, 'size_y': 3, 'thickness': 0.5},
                     {'id': 'carrier', 'size_x': 3, 'size_y': 2, 'thickness': 0.4, 'flipped': True, 'gap': 0.012, 'dx': 0.2}],
           # made-up sizes: a 25 um bump on a 34 um UBM square, an 80 um hardstop in a 120 um opening
           'fixtures': [{'id': 'b1', 'x': 0.5, 'y': 0.5, 'shape': 'round', 'size': 0.025},
                        {'id': 'h1', 'kind': 'hardstop', 'x': -0.5, 'y': 0.5, 'shape': 'square', 'size': 0.08}],
           'bump_pads': {'middle': 0.034}, 'hardstop_clearance': 0.12,
           'instances': [{'id': 'Q1', 'component': 'TransmonPocket', 'x': -1.0, 'params': {'connection_pads': pads}},
                         {'id': 'L1', 'component': 'LaunchpadWirebond', 'x': 0.5, 'y': 0.3, 'chip': 'carrier'}],
           'connections': []}
    body = client.post('/api/layout/build', json={'doc': doc}).json()
    assert body['errors'] == {}, body['errors']
    design = body['design']
    assert [c['name'] for c in design['chips']] == ['qubit', 'carrier']
    assert design['chips'][1]['flipped'] and design['chips'][1]['z_face'] == pytest.approx(0.012)
    by_chip = {}
    for s in (s for s in design['shapes'] if not s.get('flux_holes') and not s.get('fixture')):  # not the ground-plane piece, nor the bumps
        by_chip.setdefault(s['chip'], set()).add(s['component'])
    assert by_chip == {'qubit': {'Q1'}, 'carrier': {'L1'}}
    # the bump stands on the qubit chip, its underbump on both (where it stands, where it lands)
    assert {(s['chip'], s['element']) for s in design['shapes'] if s.get('fixture') == 'b1'} == {('qubit', 'bump'), ('qubit', 'underbump'), ('carrier', 'underbump')}
    assert {g['chip'] for g in design['ground']} == {'qubit', 'carrier'}
    assert body['instances']['L1']['chip'] == 'carrier'
    assert [f['id'] for f in design['fixtures']] == ['b1', 'h1']
    # a document relying on sizes it does not give is refused, saying what to set (there are no built-in ones)
    bare = {**doc, 'fixtures': [{'id': 'b1', 'x': 0.5, 'y': 0.5}]}
    res = client.post('/api/layout/build', json={'doc': bare})
    assert res.status_code == 400 and 'Bump b1 has no' in res.text
    thin = {**doc, 'stack': [{k: v for k, v in c.items() if k != 'thickness'} for c in doc['stack']]}
    res = client.post('/api/layout/build', json={'doc': thin})
    assert res.status_code == 400 and 'Chip qubit has no thickness' in res.text


@needs_layout_env
@pytest.mark.parametrize('tool', ['gdsfactory', 'gdswell'])
def test_layout_tools_build_a_stack_one_chip_at_a_time(client, tool):
    doc = waveguide_doc(tool)
    doc['stack'] = [{'id': 'bottom', 'size_x': 4, 'size_y': 3, 'thickness': 0.5},
                    {'id': 'top', 'size_x': 3, 'size_y': 2, 'thickness': 0.45, 'flipped': True, 'gap': 0.012, 'dx': 0.2}]
    doc['instances'][0]['chip'] = doc['instances'][1]['chip'] = 'bottom'   # the launcher and its straight, snapped together
    doc['instances'][2]['chip'] = 'top'
    doc['connections'] = [doc['connections'][0]]                           # the route would join two chips
    body = client.post('/api/layout/build', json={'doc': doc}).json()
    assert body['errors'] == {}, body['errors']
    design = body['design']
    assert [c['name'] for c in design['chips']] == ['bottom', 'top']
    assert design['chips'][1]['flipped'] and design['chips'][1]['size'] == [3.0, 2.0]
    by_chip = {}
    for s in (s for s in design['shapes'] if not s.get('flux_holes')):  # not the hidden piece that makes each ground plane
        by_chip.setdefault(s['chip'], set()).add(s['component'])
    assert by_chip == {'bottom': {'L1', 'S1'}, 'top': {'S2'}}
    assert body['instances']['S2']['chip'] == 'top'


def test_a_route_without_waypoints_runs_at_right_angles_whatever_its_style(client):
    """Two pins that face each other but are not level: a path route and a meander route take the same right-angled shape."""
    pads = {'a': {'loc_W': 1, 'loc_H': 1}}
    guides = {}
    for style in ('path', 'meander'):
        params = {'style': style, **({'total_length': '0.5mm'} if style == 'meander' else {})}
        doc = {'tool': 'metal', 'name': 't', 'chip': {'size_x': 5, 'size_y': 3},
               'instances': [{'id': 'Q', 'component': 'TransmonCross', 'params': {}},
                             {'id': 'L', 'component': 'LaunchpadWirebond', 'x': 1.5, 'y': 0.6}],
               'connections': [{'id': 'c1', 'kind': 'route', 'a': {'instance': 'Q', 'port': 'a'}, 'b': {'instance': 'L', 'port': 'tie'}, 'params': params}]}
        body = client.post('/api/layout/build', json={'doc': doc}).json()
        assert body['connections'][0]['ok'], body['connections'][0]
        guides[style] = body['connections'][0]['guide']
    for guide in guides.values():
        assert len(guide) >= 3                                                   # a corner was put in
        for p, q in zip(guide, guide[1:]):
            assert abs(p[0] - q[0]) < 1e-6 or abs(p[1] - q[1]) < 1e-6, guide      # every piece horizontal or vertical
    assert guides['path'] == guides['meander']


def test_a_slanted_line_can_be_asked_for(client):
    """`slanted` makes a path without waypoints the straight line between the pins; a meander still runs at right angles."""
    def build(style, **extra):
        params = {'style': style, **extra}
        doc = {'tool': 'metal', 'name': 't', 'chip': {'size_x': 5, 'size_y': 3},
               'instances': [{'id': 'Q', 'component': 'TransmonCross', 'params': {}},
                             {'id': 'L', 'component': 'LaunchpadWirebond', 'x': 1.5, 'y': 0.6}],
               'connections': [{'id': 'c1', 'kind': 'route', 'a': {'instance': 'Q', 'port': 'a'}, 'b': {'instance': 'L', 'port': 'tie'}, 'params': params}]}
        body = client.post('/api/layout/build', json={'doc': doc}).json()
        assert body['connections'][0]['ok'], body['connections'][0]
        return body['connections'][0]['guide']

    slanted = build('path', slanted=True)
    assert len(slanted) == 2 and abs(slanted[0][0] - slanted[1][0]) > 1e-3 and abs(slanted[0][1] - slanted[1][1]) > 1e-3
    assert len(build('path', slanted=False)) >= 3
    assert len(build('meander', slanted=True, total_length='0.5mm')) >= 3     # a length to reach needs right angles


# --- etch bias -------------------------------------------------------------------------------------------------------

def _area(design, component):
    from backend.services.geometry_export import geom_from_polygons

    metal = [geom_from_polygons(s['polygons']).area for s in design['shapes'] if s['component'] == component and not s['subtract'] and not s['helper'] and s['polygons']]
    return sum(metal)


def _ground_area(design):
    from backend.services.geometry_export import geom_from_polygons

    return sum(geom_from_polygons(g['polygons']).area for g in design['ground'])


def test_metal_etch_bias_takes_every_metal_edge_back_and_reaches_the_script(client):
    base = metal_doc()
    plain = client.post('/api/layout/build', json={'doc': base}).json()
    biased = client.post('/api/layout/build', json={'doc': {**base, 'etch_bias': 2.0}}).json()   # 2 um
    assert biased['errors'] == {}
    assert _area(biased['design'], 'Q1') < _area(plain['design'], 'Q1')
    assert _ground_area(biased['design']) < _ground_area(plain['design'])     # the ground plane retracts from the cut-outs
    assert "design.metadata['qudes_etch_bias_um'] = 2" in biased['script'] and 'qudes_etch_bias_um' not in plain['script']


def test_the_script_sent_to_simulate_has_the_same_etch_bias(client):
    """What Simulate loads from the saved script is the biased geometry too."""
    doc = {**metal_doc(), 'etch_bias': 2.0}
    built = client.post('/api/layout/build', json={'doc': doc}).json()
    saved = client.post('/api/layout/save', json={'doc': doc}).json()
    loaded = client.post('/api/design/load', json={'path': saved['script_path']}).json()
    assert loaded['ok'], loaded
    assert _area(loaded['design'], 'Q1') == pytest.approx(_area(built['design'], 'Q1'), rel=1e-6)
    assert _ground_area(loaded['design']) == pytest.approx(_ground_area(built['design']), rel=1e-6)


@needs_layout_env
@pytest.mark.parametrize('tool', ['gdsfactory', 'gdswell'])
def test_layout_tools_etch_bias(client, tool):
    base = waveguide_doc(tool)
    plain = client.post('/api/layout/build', json={'doc': base}).json()
    biased = client.post('/api/layout/build', json={'doc': {**base, 'etch_bias': 1.0}}).json()
    assert biased['errors'] == {}
    assert _area(biased['design'], 'S1') < _area(plain['design'], 'S1')
    assert 'QUDES_ETCH_BIAS = 1' in biased['script']


def test_a_stacked_design_sent_to_simulate_is_cut_through_every_chip(client, tmp_path):
    """Save a flip chip (a transmon on each chip), load the bottom chip's script as Send to Simulate does, and the Q2D
    cross-section cuts both chips: each substrate at its height, each chip's pads crossed."""
    stack = [{'id': 'chip1', 'name': '', 'size_x': 5, 'size_y': 5, 'thickness': 0.5, 'material': 'silicon', 'flipped': False, 'dx': 0, 'dy': 0, 'gap': 0},
             {'id': 'chip2', 'name': '', 'size_x': 4, 'size_y': 4, 'thickness': 0.5, 'material': 'silicon', 'flipped': True, 'dx': 0, 'dy': 0, 'gap': 0.012}]
    pad = lambda iid, chip: {'id': iid, 'component': 'TransmonPocket', 'params': {}, 'x': 0, 'y': 0, 'rotation': 0, 'mirror': False, 'chip': chip}  # noqa: E731
    doc = {'tool': 'metal', 'name': 'pair', 'foundry': 'none', 'chip': {'size_x': 5, 'size_y': 5}, 'stack': stack,
           'instances': [pad('P1', 'chip1'), pad('P2', 'chip2')], 'connections': []}
    saved = client.post('/api/layout/save', json={'doc': doc})
    assert saved.status_code == 200, saved.text
    loaded = client.post('/api/design/load', json={'path': saved.json()['chip_scripts']['chip1']}).json()
    assert loaded['ok'], loaded.get('error')
    assert [c['id'] for c in loaded['design']['stack']['chips']] == ['chip1', 'chip2']
    model = {'substrate_thickness': 500, 'substrate_material': 'silicon', 'ground_as_metal': True,
             'layers': [{'layer': 1, 'name': 'Metal', 'include': True, 'thickness': 200, 'model': 'solid', 'elevation': 0, 'material': 'aluminum'}],
             'xsec_x1': 0.0, 'xsec_y1': -0.2, 'xsec_x2': 0.0, 'xsec_y2': 0.2}  # across both pads of each transmon
    res = client.post('/api/sim/cross-section', json={'settings': {'model': model}})
    assert res.status_code == 200, res.text
    xs = res.json()
    assert xs['stacked'] and [s['chip'] for s in xs['substrates']] == ['chip1', 'chip2']
    assert [(s['z0_um'], s['z1_um']) for s in xs['substrates']] == [(-500, 0), (12, 512)]
    signals = set(xs['nets']['signals'])
    assert any(n.startswith('L1_') for n in signals) and any(n.startswith('L2_') for n in signals), signals


def test_listing_a_relative_folder_is_a_bad_request_not_a_server_error(client):
    res = client.get('/api/layout/documents', params={'directory': 'rel/dir'})
    assert res.status_code == 400
    assert 'absolute' in res.json()['detail']
