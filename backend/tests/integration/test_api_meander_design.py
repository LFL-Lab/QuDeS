"""Integration tests of /api/meander-design: a made-up meander design served as the loaded one."""
import time

import pytest

from backend.api import meander_design as api
from backend.tests.unit import test_meander_design as made_up
from backend.tests.unit.test_meander_design import fake_palace  # noqa: F401 - the fixture, so the solve is faked here too


@pytest.fixture()
def loaded(monkeypatch, fake_palace):
    design = made_up.make_design(made_up.meander_path(lead_in=300.0, tail=200.0))
    monkeypatch.setattr(api, 'current_design', lambda: (design, 'made_up.py'))
    return design


def test_routes_lists_the_resonator(client, loaded):
    rows = client.post('/api/meander-design/routes').json()['routes']
    assert [r['component'] for r in rows] == ['res1']
    assert rows[0]['resonator'] and rows[0]['n'] == made_up.N


def test_preview_maps_the_route_without_a_solve(client, loaded):
    body = client.post('/api/meander-design/preview', json={'opts': {'route': 'res1'}}).json()
    prof = body['profile']
    assert prof['n'] == made_up.N and len(prof['bends']) == made_up.N - 1
    assert body['far'] == 'short'
    assert client.post('/api/meander-design/preview', json={'opts': {'route': 'nope'}}).status_code == 400


def test_estimate_runs_as_a_job(client, loaded):
    start = client.post('/api/meander-design/estimate', json={'opts': {'route': 'res1', 'f_min_ghz': 2, 'f_max_ghz': 12}})
    assert start.status_code == 200, start.text
    for _ in range(300):
        state = client.get('/api/meander-design/status').json()
        if state['state'] != 'running':
            break
        time.sleep(0.1)
    assert state['state'] == 'done', state
    assert state['result']['modes_ghz']
    assert state['result']['mesh']['cuts'][0]['traces'] == made_up.N
    assert client.post('/api/meander-design/estimate', json={'opts': {}}).status_code == 409


def test_estimate_is_refused_without_palace(client, loaded, monkeypatch):
    monkeypatch.setattr(made_up.job.local, 'available', lambda: (False, 'palace not found'))
    res = client.post('/api/meander-design/estimate', json={'opts': {'route': 'res1'}})
    assert res.status_code == 409 and 'Palace is not available' in res.json()['detail']
