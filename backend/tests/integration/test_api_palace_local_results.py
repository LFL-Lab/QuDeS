"""/api/palace/local/* and /api/palace/results/*: a Palace run on this computer and the Results page's view of a job.

Rules:
- /local/available answers whether a Palace is installed here ({'ok', 'detail'}), as services/palace/local.py says
- /local/start writes the bundle of the loaded design and hands its folder to the local runner; no loaded design is a
  409, a bad bundle (PalaceError) or a runner that cannot start (LocalRunError: no WSL, no mesh environment, a job
  already running) is a 400; the answer carries the runner's status and the bundle's summary
- /local/status and /local/cancel answer with the runner's status; /results/last is the folder of the last local run
- /results opens a job's answer from its bundle folder, its results/ folder or its results.json; no results there is a
  404, a results file that does not parse is a 400
- /results/mesh/* show the job's mesh (view/mesh.npz) and /results/fields/* its saved fields (view/fields.npz): a job
  without them is a 404, a section on an axis other than x, y or z or a mesh group that does not exist is a 400
- like the rest of the Palace API these are local only (a LAN client gets 403)
The local runner itself (WSL, Palace) is faked: these tests check the routes, not the solver.
"""
from __future__ import annotations

import base64
import json
import threading

import numpy as np
import pytest
from fastapi.testclient import TestClient

from backend.api import palace as palace_api
from backend.main import app
from backend.services.palace import fields, local_run
from backend.tests.unit.test_palace import SETTINGS, design  # noqa: F401  (the design fixture)
from backend.tests.unit.test_palace_fields import palace_output

LAN = {'X-Forwarded-For': '192.168.1.50'}
plain = TestClient(app)


@pytest.fixture
def loaded(design, tmp_path, monkeypatch):  # noqa: F811
    script = tmp_path / 'chip_design.py'
    script.write_text('')
    monkeypatch.setattr(palace_api.design_loader, 'current', lambda: {'design': design, 'script_path': str(script)})
    monkeypatch.setattr(palace_api.design_loader, 'for_build', lambda d: d)
    return TestClient(app)


@pytest.fixture
def idle_runner(monkeypatch):
    """The local runner as it is before any run of this session."""
    monkeypatch.setattr(local_run, '_job', {'state': 'idle', 'dir': None, 'log': [], 'error': None, 'started': None,
                                            'finished': None})
    monkeypatch.setattr(local_run, '_cancel', threading.Event())
    monkeypatch.setattr(local_run, '_proc', None)


# ---------------------------------------------------------------- this computer

def test_local_available_says_what_the_local_check_found(monkeypatch):
    monkeypatch.setattr(palace_api.local, 'available', lambda: (True, 'Palace 0.18.1'))
    assert plain.get('/api/palace/local/available').json() == {'ok': True, 'detail': 'Palace 0.18.1'}
    monkeypatch.setattr(palace_api.local, 'available', lambda: (False, 'WSL is not installed'))
    assert plain.get('/api/palace/local/available').json() == {'ok': False, 'detail': 'WSL is not installed'}


def test_local_start_writes_the_bundle_and_runs_it_here(loaded, monkeypatch, tmp_path, idle_runner):
    started = []
    monkeypatch.setattr(local_run, 'start', lambda d: started.append(d) or {'state': 'running', 'dir': str(d)})
    r = loaded.post('/api/palace/local/start', json={'settings': SETTINGS})
    assert r.status_code == 200
    body = r.json()
    bundle_dir = tmp_path / 'simulations' / 'chip_palace'
    assert body['state'] == 'running' and started == [str(bundle_dir)]
    assert body['bundle']['kind'] == 'electrostatic' and sorted(body['bundle']['signals']) == ['Q1', 'Q1_2', 'Q2']
    assert (bundle_dir / 'manifest.json').is_file()


def test_a_local_start_while_a_job_runs_writes_nothing(loaded, monkeypatch, idle_runner):
    def no_write(settings):
        raise AssertionError('the bundle of the running job was rewritten')

    monkeypatch.setattr(palace_api, '_write_bundle', no_write)
    monkeypatch.setitem(local_run._job, 'state', 'running')
    r = loaded.post('/api/palace/local/start', json={'settings': SETTINGS})
    assert r.status_code == 400 and 'A local Palace job is already running' in r.json()['detail']


def test_local_start_that_cannot_run_is_400(loaded, monkeypatch, idle_runner):
    def no_wsl(d):
        raise local_run.LocalRunError('WSL is not installed on this computer')
    monkeypatch.setattr(local_run, 'start', no_wsl)
    r = loaded.post('/api/palace/local/start', json={'settings': SETTINGS})
    assert r.status_code == 400 and 'WSL' in r.json()['detail']


def test_local_start_with_a_bad_bundle_or_no_design_starts_nothing(loaded, monkeypatch, idle_runner):
    started = []
    monkeypatch.setattr(local_run, 'start', lambda d: started.append(d))
    bad = {'model': {**SETTINGS['model'], 'palace_sim': 'palace_transient'}}
    r = loaded.post('/api/palace/local/start', json={'settings': bad})
    assert r.status_code == 400 and 'not available yet' in r.json()['detail']
    assert loaded.post('/api/palace/local/start', json={}).status_code == 422
    monkeypatch.setattr(palace_api.design_loader, 'current', lambda: None)
    assert loaded.post('/api/palace/local/start', json={'settings': SETTINGS}).status_code == 409
    assert started == []


def test_local_status_cancel_and_last_folder(idle_runner):
    st = plain.get('/api/palace/local/status').json()
    assert st['state'] == 'idle' and st['dir'] is None and st['log'] == []
    assert plain.get('/api/palace/results/last').json() == {'dir': None}
    local_run._job.update(state='running', dir='D:/runs/chip_palace', log=['meshing'])
    st = plain.get('/api/palace/local/status').json()
    assert st['state'] == 'running' and st['log'] == ['meshing']
    assert plain.get('/api/palace/results/last').json() == {'dir': 'D:/runs/chip_palace'}
    # no process yet: cancel only asks the runner to stop, and answers with its status
    st = plain.post('/api/palace/local/cancel').json()
    assert local_run._cancel.is_set() and st['dir'] == 'D:/runs/chip_palace'


def test_local_routes_are_refused_to_lan_clients(idle_runner):
    assert plain.get('/api/palace/local/available', headers=LAN).status_code == 403
    assert plain.get('/api/palace/local/status', headers=LAN).status_code == 403
    assert plain.post('/api/palace/local/cancel', headers=LAN).status_code == 403
    assert plain.post('/api/palace/local/start', json={'settings': SETTINGS}, headers=LAN).status_code == 403
    assert plain.get('/api/palace/results', params={'path': 'x'}, headers=LAN).status_code == 403


# ---------------------------------------------------------------- results

def _mesh_npz(path):
    """One tetrahedron (substrate) and one triangle on its bottom face (conductor_Q)."""
    path.parent.mkdir(parents=True, exist_ok=True)
    groups = [{'name': 'substrate', 'dim': 3, 'count': 1}, {'name': 'conductor_Q', 'dim': 2, 'count': 1}]
    np.savez(path, points=np.array([[0, 0, 0], [1, 0, 0], [0, 1, 0], [0, 0, 1]], float),
             tets=np.array([[0, 1, 2, 3]]), tet_group=np.array([0]), tris=np.array([[0, 1, 2]]),
             tri_group=np.array([1]), lines=np.zeros((0, 2), int), line_group=np.zeros(0, int),
             groups=np.array(json.dumps(groups)))


@pytest.fixture
def job(tmp_path):
    """A downloaded eigenmode job: <bundle>/results with results.json, the mesh view and the saved fields."""
    bundle = tmp_path / 'chip_palace'
    res = bundle / 'results'
    (res / 'view').mkdir(parents=True)
    (res / 'results.json').write_text(json.dumps({'kind': 'eigenmode', 'modes': [{'f_GHz': 5.1}]}))
    (res / 'manifest.json').write_text(json.dumps({'kind': 'eigenmode', 'name': 'chip', 'solver': {}}))
    (res / 'mesh_tags.json').write_text(json.dumps({'conductor_Q': [1, 2], 'substrate': [6, 3], 'vacuum': [7, 3]}))
    _mesh_npz(res / 'view' / 'mesh.npz')
    fields.export(palace_output(tmp_path / 'postpro'), res / 'view')
    return bundle


def _floats(b64):
    return np.frombuffer(base64.b64decode(b64), np.float32)


def test_results_open_from_the_bundle_its_results_folder_or_results_json(job):
    for path in (job, job / 'results', job / 'results' / 'results.json'):
        r = plain.get('/api/palace/results', params={'path': str(path)})
        assert r.status_code == 200
        s = r.json()
        assert s['dir'] == str(job / 'results') and s['kind'] == 'eigenmode' and s['name'] == 'chip'
        assert s['mesh'] and s['fields'] and s['results']['modes'] == [{'f_GHz': 5.1}] and s['mesh_kind'] == 'solved'


def test_results_quoted_path_is_accepted(job):
    assert plain.get('/api/palace/results', params={'path': f'"{job}"'}).status_code == 200


def test_results_missing_is_404_and_damaged_is_400(tmp_path):
    r = plain.get('/api/palace/results', params={'path': str(tmp_path / 'nothing')})
    assert r.status_code == 404 and 'No Palace results' in r.json()['detail']
    (tmp_path / 'results.json').write_text('{"kind": "eigen')  # still being written
    r = plain.get('/api/palace/results', params={'path': str(tmp_path)})
    assert r.status_code == 400 and 'could not be read' in r.json()['detail']
    assert plain.get('/api/palace/results').status_code == 422  # path is required


def test_results_mesh_info_surface_and_section(job):
    p = str(job)
    info = plain.get('/api/palace/results/mesh/info', params={'path': p}).json()
    assert info['points'] == 4 and info['tets'] == 1 and info['triangles'] == 1 and info['is_3d']
    assert [g['name'] for g in info['groups']] == ['substrate', 'conductor_Q']
    surf = plain.get('/api/palace/results/mesh/surface', params={'path': p, 'name': 'conductor_Q'}).json()
    assert surf['dim'] == 2 and len(_floats(surf['positions'])) == 9
    sub = plain.get('/api/palace/results/mesh/surface', params={'path': p, 'name': 'substrate'}).json()
    assert len(_floats(sub['positions'])) == 12  # a volume shows its four outside faces
    sec = plain.get('/api/palace/results/mesh/section', params={'path': p, 'axis': 'z', 'pos': 0.25,
                                                               'groups': 'substrate,conductor_Q,'}).json()
    assert sec['axis'] == 'z' and list(sec['groups']) == ['substrate'] and sec['groups']['substrate']['cells'] == 1


def test_results_mesh_errors(job, tmp_path):
    p = str(job)
    r = plain.get('/api/palace/results/mesh/surface', params={'path': p, 'name': 'nope'})
    assert r.status_code == 400 and "no group 'nope'" in r.json()['detail']
    r = plain.get('/api/palace/results/mesh/section', params={'path': p, 'axis': 'w', 'pos': 0, 'groups': 'substrate'})
    assert r.status_code == 400 and 'axis' in r.json()['detail']
    r = plain.get('/api/palace/results/mesh/section', params={'path': p, 'axis': 'z', 'pos': 'mid', 'groups': ''})
    assert r.status_code == 422
    (job / 'results' / 'view' / 'mesh.npz').unlink()
    r = plain.get('/api/palace/results/mesh/info', params={'path': p})
    assert r.status_code == 404 and 'no mesh view' in r.json()['detail']
    assert plain.get('/api/palace/results/mesh/info', params={'path': str(tmp_path / 'none')}).status_code == 404


def test_results_fields_info_surface_and_section(job):
    p = str(job)
    info = plain.get('/api/palace/results/fields/info', params={'path': p}).json()
    assert [c['label'] for c in info['cycles']] == ['mode 1', 'mode 2']
    assert info['boundary_groups'] == [{'name': 'conductor_Q', 'attribute': 1, 'faces': 1}]
    assert [g['name'] for g in info['volume_groups']] == ['substrate', 'vacuum'] and 'indicator' in info['ranges']
    surf = plain.get('/api/palace/results/fields/surface', params={'path': p, 'cycle': 1, 'quantity': 'J_s',
                                                                  'groups': 'conductor_Q'}).json()
    assert surf['cycle'] == 1 and _floats(surf['groups']['conductor_Q']['values']) == pytest.approx(
        np.full(3, 2 * np.sqrt(3)))
    none = plain.get('/api/palace/results/fields/surface', params={'path': p, 'cycle': 1, 'quantity': 'J_s',
                                                                  'groups': ''}).json()
    assert none['groups'] == {}  # no group asked for, none shown
    sec = plain.get('/api/palace/results/fields/section', params={'path': p, 'cycle': 0, 'quantity': 'E', 'axis': 'z',
                                                                 'pos': 0.25}).json()
    assert sec['cells'] > 0 and _floats(sec['values']).min() >= 5.0 - 1e-6
    ind = plain.get('/api/palace/results/fields/section', params={'path': p, 'cycle': 0, 'quantity': 'indicator',
                                                                 'axis': 'z', 'pos': 0.25}).json()
    assert {round(float(v), 6) for v in _floats(ind['values'])} <= {0.1, 0.2}


def test_results_fields_errors(job):
    p = str(job)
    r = plain.get('/api/palace/results/fields/surface', params={'path': p, 'cycle': 7, 'quantity': 'J_s', 'groups': ''})
    assert r.status_code == 404 and 'No J_s for cycle 7' in r.json()['detail']
    r = plain.get('/api/palace/results/fields/section', params={'path': p, 'cycle': 0, 'quantity': 'E', 'axis': 'w',
                                                               'pos': 0})
    assert r.status_code == 400 and 'axis' in r.json()['detail']  # a bad request, not a missing result
    r = plain.get('/api/palace/results/fields/section', params={'path': p, 'cycle': 'one', 'quantity': 'E', 'axis': 'z',
                                                               'pos': 0})
    assert r.status_code == 422
    (job / 'results' / 'view' / fields.FIELDS_NAME).unlink()
    r = plain.get('/api/palace/results/fields/info', params={'path': p})
    assert r.status_code == 404 and 'no fields' in r.json()['detail']
