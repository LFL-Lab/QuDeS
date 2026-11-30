"""Route tapers (the Design tab's Smooth connect): the app ships none; a component of the user's that says QUDES_TAPER = True
is one (engine_metal.taper_spec), and the library tells the Design tab which of its options hold the sizes and which pins are
its ends. Real Qiskit Metal builds, with a tiny taper class written for the tests (route_taper_class.py, illustrative
sizes)."""
import pytest

pytest.importorskip('qiskit_metal')

from backend.services.layout import document as docmod  # noqa: E402
from backend.services.layout import engine_metal as em  # noqa: E402
from backend.tests.unit import route_taper_class  # noqa: E402


@pytest.fixture
def tapers(tmp_path, monkeypatch):
    import sys

    path = list(sys.path)
    yield route_taper_class.install(tmp_path, monkeypatch)
    sys.path[:] = path
    route_taper_class.remove()


def test_the_users_taper_classes_are_marked_in_the_library_with_their_options_and_pins(tapers):
    lib = {e['name']: e for e in em.library()}
    roles = ('trace_width_start', 'trace_gap_start', 'trace_width_end', 'trace_gap_end', 'length')
    assert lib['QtTaper']['taper'] == {'options': {r: r for r in roles}, 'pins': {'start': 'start', 'end': 'end'}}
    assert lib['QtNamedTaper']['taper']['options']['length'] == 'run'  # mapped by QUDES_TAPER_OPTIONS
    problem = lib['QtNotATaper']['taper']['problem']
    assert 'QtNotATaper says QUDES_TAPER = True but has no option trace_width_start' in problem and 'length' in problem
    assert 'taper' not in lib['LaunchpadWirebond']  # a shipped component is not a taper


def _smoothed(taper_params):
    """Two launch pads (10 / 6 um CPW) and a route of 4 / 3 um between them, a taper snapped onto the first pad's pin by its
    start, the route running from its end (what Smooth connect makes)."""
    pad = {'trace_width': '10um', 'trace_gap': '6um'}
    return docmod.normalize({
        'tool': 'metal', 'name': 'smooth', 'chip': {'size_x': 3, 'size_y': 2},
        'instances': [
            {'id': 'LP1', 'component': 'LaunchpadWirebond', 'x': -0.8, 'y': 0, 'rotation': 0, 'mirror': False, 'params': pad},
            {'id': 'LP2', 'component': 'LaunchpadWirebond', 'x': 0.8, 'y': 0, 'rotation': 180, 'mirror': False, 'params': pad},
            {'id': 'T1', 'component': 'QtTaper', 'x': 0, 'y': 0, 'rotation': 0, 'mirror': False, 'params': taper_params},
        ],
        'connections': [
            {'id': 'c2', 'kind': 'snap', 'a': {'instance': 'LP1', 'port': 'tie'}, 'b': {'instance': 'T1', 'port': 'start'}, 'params': {}},
            {'id': 'c1', 'kind': 'route', 'a': {'instance': 'T1', 'port': 'end'}, 'b': {'instance': 'LP2', 'port': 'tie'},
             'params': {'trace_width': '4um', 'trace_gap': '3um'}},
        ]})


def test_a_taper_from_smooth_connect_sits_on_the_pin_with_its_size_and_the_route_runs_from_its_end(tapers):
    out = em.build(_smoothed({'length': '18um', 'trace_width_start': '10um', 'trace_gap_start': '6um',
                              'trace_width_end': '4um', 'trace_gap_end': '3um'}))
    assert out['errors'] == {}
    assert all(c['ok'] for c in out['connections']), out['connections']
    ports = {p['name']: p for p in out['instances']['T1']['ports']}
    tie = next(p for p in out['instances']['LP1']['ports'] if p['name'] == 'tie')
    assert (ports['start']['x'], ports['start']['y']) == (pytest.approx(tie['x']), pytest.approx(tie['y']))
    assert ports['start']['width'] == pytest.approx(0.010) and ports['start']['gap'] == pytest.approx(0.006)
    assert ports['end']['width'] == pytest.approx(0.004) and ports['end']['gap'] == pytest.approx(0.003)
    assert ports['end']['x'] - ports['start']['x'] == pytest.approx(0.018)  # its length, along the pad's pin
