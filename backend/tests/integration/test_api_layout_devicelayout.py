"""The Design tab with DeviceLayout.jl, against a REAL Julia.

Skipped unless Julia 1.10+ with DeviceLayout is set up (the bundled Julia under tools/julia and the project in
tools/layout_env/julia; the installer creates both). DeviceLayout's own connectivity is used: `fuse!` places a
component so two hooks coincide facing each other, `route!` draws a flexible route between two placed hooks, and
`plan` / `check!` / `render!` produce the GDS that QuDeS reads back, one component per instance.
"""
import pytest

from backend.services import script_kind
from backend.services.layout import engine_devicelayout, manager


def _available() -> bool:
    return engine_devicelayout.status()['available'] and script_kind.layout_python() is not None


pytestmark = pytest.mark.skipif(not _available(), reason='Julia + DeviceLayout (tools/julia, tools/layout_env/julia) not set up')


@pytest.fixture(scope='module', autouse=True)
def _stop_hosts():
    yield
    manager.shutdown()


@pytest.fixture(autouse=True)
def _layouts_dir(tmp_path, monkeypatch):
    monkeypatch.setenv('QUDES_LAYOUT_DIR', str(tmp_path / 'layouts'))


def _conn(cid, a, pa, b, pb, kind='snap', **params):
    return {'id': cid, 'a': {'instance': a, 'port': pa}, 'b': {'instance': b, 'port': pb}, 'kind': kind, 'params': params}


def chain_doc():
    return {'tool': 'devicelayout', 'name': 'dl', 'chip': {'size_x': 6, 'size_y': 4},
            'instances': [
                {'id': 'Q1', 'component': 'ExampleRectangleTransmon', 'x': 1.0, 'y': 1.0, 'rotation': 90},
                {'id': 'R1', 'component': 'ExampleClawedMeanderReadout'},
                {'id': 'F1', 'component': 'CPWStraight', 'params': {'length': 2000.0}}],
            'connections': [_conn('c1', 'Q1', 'readout', 'R1', 'qubit'), _conn('c2', 'R1', 'feedline', 'F1', 'p0')]}


def s_route_doc(dx=1500.0):
    """A -east-> and C placed on a spacer corner, joined by an S-shaped route."""
    return {'tool': 'devicelayout', 'name': 'dlr', 'chip': {'size_x': 6, 'size_y': 4},
            'instances': [{'id': 'S', 'component': 'Spacer', 'params': {'dx': dx, 'dy': 800.0}},
                          {'id': 'A', 'component': 'CPWStraight', 'params': {'length': 500.0}},
                          {'id': 'C', 'component': 'CPWStraight', 'params': {'length': 500.0}}],
            'connections': [_conn('c1', 'S', 'p0_west', 'A', 'p0'), _conn('c2', 'S', 'p1_east', 'C', 'p0'),
                            _conn('c3', 'A', 'p1', 'C', 'p1', 'route', radius=50.0)]}


def _port(inst, name):
    return next(p for p in inst['ports'] if p['name'] == name)


def test_tool_is_available_and_lists_its_components(client):
    manager.status(refresh=True)
    assert client.get('/api/layout/tools').json()['devicelayout']['available'] is True
    names = {c['name'] for c in client.get('/api/layout/library/devicelayout').json()['components']}
    assert {'ExampleRectangleTransmon', 'ExampleClawedMeanderReadout', 'CPWStraight', 'Launcher', 'Spacer'} <= names


def test_fuse_places_components_and_reports_their_hooks(client):
    body = client.post('/api/layout/build', json={'doc': chain_doc()}).json()
    assert body['errors'] == {} and all(c['ok'] for c in body['connections']), body
    inst = body['instances']
    assert inst['Q1']['rotation'] == 90.0 and (inst['Q1']['x'], inst['Q1']['y']) == (1.0, 1.0)
    assert {p['name'] for p in inst['Q1']['ports']} == {'xy', 'z', 'readout'}  # a composite's internal hooks are hidden
    readout, qubit = _port(inst['Q1'], 'readout'), _port(inst['R1'], 'qubit')
    assert (readout['x'], readout['y']) == pytest.approx((qubit['x'], qubit['y']), abs=1e-6)
    assert (readout['angle'] - qubit['angle']) % 360 == pytest.approx(180)  # facing each other
    assert inst['R1']['placed_by'] == 'c1' and inst['F1']['placed_by'] == 'c2' and inst['Q1']['placed_by'] is None


def test_each_component_keeps_its_own_shapes_in_mm(client):
    design = client.post('/api/layout/build', json={'doc': chain_doc()}).json()['design']
    assert design['units'] == 'mm' and design['design_class'] == 'GdsfactoryDesign'
    assert {c['name'] for c in design['components']} == {'Q1', 'R1', 'F1'}
    assert {s['component'] for s in design['shapes'] if not s['helper']} == {'Q1', 'R1', 'F1'}
    assert any(s['subtract'] for s in design['shapes'])  # metal_negative -> ground cut-out on (1, 1)
    x0, y0, x1, y1 = design['chips'][0]['bounds']
    assert (round(x1 - x0, 6), round(y1 - y0, 6)) == (6.0, 4.0)


def test_route_inside_a_group_becomes_a_component_named_after_the_connection(client):
    body = client.post('/api/layout/build', json={'doc': s_route_doc()}).json()
    assert all(c['ok'] for c in body['connections']), body['connections']
    assert 'c3_route' in {c['name'] for c in body['design']['components']}


def test_a_route_that_cannot_be_made_says_why(client):
    body = client.post('/api/layout/build', json={'doc': s_route_doc(dx=1000.0)}).json()
    bad = next(c for c in body['connections'] if c['id'] == 'c3')
    assert bad['ok'] is False and 'StraightAnd90' in bad['error']  # DeviceLayout's own reason, not "see output"


def test_a_route_between_groups_is_refused_with_advice(client):
    doc = chain_doc()
    doc['instances'].append({'id': 'L1', 'component': 'Launcher', 'x': -2.0})
    doc['connections'].append(_conn('c3', 'F1', 'p1', 'L1', 'p1', 'route'))
    res = client.post('/api/layout/build', json={'doc': doc})
    assert res.status_code == 502 and 'same group' in res.json()['detail']


def test_an_unknown_hook_names_the_choices(client):
    doc = chain_doc()
    doc['connections'][0] = _conn('c1', 'Q1', 'nope', 'R1', 'qubit')
    body = client.post('/api/layout/build', json={'doc': doc}).json()
    error = body['connections'][0]['error']
    assert 'no hook :nope on Q1' in error and 'readout' in error


def test_saved_script_loads_in_simulate_with_the_same_components_and_pins(client):
    saved = client.post('/api/layout/save', json={'doc': chain_doc()}).json()
    body = client.post('/api/design/load', json={'path': saved['script_path']}).json()
    assert body['ok'] is True, (body['error'], body['traceback'], body['log'])
    comps = {c['name']: c for c in body['design']['components']}
    assert set(comps) == {'Q1', 'R1', 'F1'}
    assert {p['name'] for p in comps['Q1']['pins']} == {'xy', 'z', 'readout'}
    x0, y0, x1, y1 = body['design']['chips'][0]['bounds']
    assert (round(x1 - x0, 6), round(y1 - y0, 6)) == (6.0, 4.0)
