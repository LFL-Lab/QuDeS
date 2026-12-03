"""/api/mesh* without making a real mesh: the answers of the Mesh page's endpoints when there is nothing to mesh or show,
the error codes, and /open's 'exists' / 'stale' logic. Runs without the mesh sidecar (test_api_mesh.py meshes for real).

Rules:
- local-only: a LAN client gets 403
- no loaded design: /mesh and /open are 409
- /mesh: bad settings (a MeshSpecError, e.g. no vacuum box or no project name) are 400; a missing sidecar or a job
  already running (MeshError) is 409 with the reason; otherwise it answers the job's status (state 'running')
- /status and /cancel answer the job's status
- /info, /surface, /section with no mesh shown yet: 404 'generate it first'; a shown folder whose viewer file is gone is
  404 too; a bad request on a real mesh (unknown group, bad axis) is 400
- /open points the viewer at <project>_mesh of these settings: 'exists' when its viewer file is there, 'stale' when it
  exists but its signature is not the one of the current design + mesh settings; 'environment' says whether the
  sidecar is set up, with the setup hint
"""
from __future__ import annotations

import json
import shutil

import pytest
from fastapi.testclient import TestClient

from backend.api import mesh as mesh_api
from backend.main import app
from backend.services.mesh import local as mesh_local
from backend.tests.unit.test_mesh_view import mesh_file  # noqa: F401  (a small viewer .npz)
from backend.tests.unit.test_palace import SETTINGS, design  # noqa: F401  (the design fixture)

LAN = {'X-Forwarded-For': '192.168.1.50'}


def _settings(tmp_path, **model):
    return {**SETTINGS, 'model': {**SETTINGS['model'], 'project_dir': str(tmp_path), **model}}


@pytest.fixture(autouse=True)
def no_job():
    mesh_local._job.update(state='idle', dir=None, log=[], error=None, meta=None, progress=None)
    yield
    mesh_local._job.update(state='idle', dir=None, log=[], error=None, meta=None, progress=None)


@pytest.fixture
def client(design, tmp_path, monkeypatch):  # noqa: F811
    script = tmp_path / 'chip_design.py'
    script.write_text('')
    monkeypatch.setattr(mesh_api.design_loader, 'current', lambda: {'design': design, 'script_path': str(script)})
    monkeypatch.setattr(mesh_api.design_loader, 'for_build', lambda d: d)
    return TestClient(app)


def test_lan_clients_are_refused(client, tmp_path):
    assert client.get('/api/mesh/status', headers=LAN).status_code == 403
    assert client.post('/api/mesh', json={'settings': _settings(tmp_path)}, headers=LAN).status_code == 403


def test_no_design_is_409(monkeypatch, tmp_path):
    monkeypatch.setattr(mesh_api.design_loader, 'current', lambda: None)
    c = TestClient(app)
    for path in ('/api/mesh', '/api/mesh/open'):
        r = c.post(path, json={'settings': _settings(tmp_path)})
        assert r.status_code == 409 and r.json()['detail'] == 'No design is loaded.'


@pytest.mark.parametrize('model, detail', [({'include_vacuum_box': False}, 'vacuum box'),
                                           ({'project_name': ''}, 'Project name is required')])
def test_bad_settings_are_400(client, tmp_path, monkeypatch, model, detail):
    monkeypatch.setenv('QUDES_MESH_PYTHON', __import__('sys').executable)
    r = client.post('/api/mesh', json={'settings': _settings(tmp_path, **model)})
    assert r.status_code == 400 and detail in r.json()['detail']


def test_a_missing_sidecar_is_409_with_the_setup_hint(client, tmp_path, monkeypatch):
    monkeypatch.setenv('QUDES_MESH_PYTHON', str(tmp_path / 'none.exe'))
    r = client.post('/api/mesh', json={'settings': _settings(tmp_path)})
    assert r.status_code == 409 and r.json()['detail'].startswith('The mesh environment is not set up. Set it up with Set up on the Mesh subtab')


def test_a_second_mesh_while_one_runs_is_409(client, tmp_path, monkeypatch):
    monkeypatch.setenv('QUDES_MESH_PYTHON', __import__('sys').executable)
    mesh_local._job.update(state='running')
    r = client.post('/api/mesh', json={'settings': _settings(tmp_path)})
    assert r.status_code == 409 and 'already being generated' in r.json()['detail']


def test_a_started_mesh_answers_the_running_status(client, tmp_path, monkeypatch):
    monkeypatch.setenv('QUDES_MESH_PYTHON', __import__('sys').executable)
    monkeypatch.setattr(mesh_local, '_work', lambda *a: None)  # the job's thread does nothing here
    r = client.post('/api/mesh', json={'settings': _settings(tmp_path)})
    assert r.status_code == 200
    body = r.json()
    assert body['state'] == 'running' and body['dir'] == str(tmp_path / 'chip_mesh')
    assert body['progress'] == {'fraction': 0.01, 'stage': 'Starting'}
    assert (tmp_path / 'chip_mesh' / 'spec.json').is_file()


def test_status_and_cancel_answer_the_job(client):
    assert client.get('/api/mesh/status').json()['state'] == 'idle'
    r = client.post('/api/mesh/cancel')
    assert r.status_code == 200 and r.json()['state'] == 'idle'
    mesh_local._cancel.clear()


@pytest.mark.parametrize('path', ['/api/mesh/info', '/api/mesh/surface?name=substrate',
                                  '/api/mesh/section?axis=z&pos=0&groups=substrate'])
def test_viewer_calls_without_a_mesh_are_404(client, path):
    r = client.get(path)
    assert r.status_code == 404 and 'generate it first' in r.json()['detail']


def test_a_shown_folder_without_its_viewer_file_is_404(client, tmp_path):
    mesh_local._job.update(dir=str(tmp_path))
    r = client.get('/api/mesh/info')
    assert r.status_code == 404 and r.json()['detail'] == 'There is no mesh to show yet - generate it first.'


@pytest.fixture
def shown(tmp_path, mesh_file):  # noqa: F811
    folder = tmp_path / 'shown_mesh'
    (folder / 'view').mkdir(parents=True)
    shutil.copyfile(mesh_file, folder / 'view' / 'view.npz')
    (folder / 'view' / 'meta.json').write_text(json.dumps({'signature': 'abc', 'seconds': 1.5}))
    mesh_local.set_current(folder)
    return folder


def test_info_lists_the_groups_with_the_meshs_meta(client, shown):
    r = client.get('/api/mesh/info')
    assert r.status_code == 200
    body = r.json()
    assert body['meta'] == {'signature': 'abc', 'seconds': 1.5}
    assert {'substrate', 'vacuum', 'conductor_ground'} <= {g['name'] for g in body['groups']}


def test_bad_viewer_requests_on_a_real_mesh_are_400(client, shown):
    r = client.get('/api/mesh/surface', params={'name': 'nope'})
    assert r.status_code == 400 and r.json()['detail'] == "The mesh has no group 'nope'."
    r = client.get('/api/mesh/section', params={'axis': 'w', 'pos': 0, 'groups': 'substrate'})
    assert r.status_code == 400 and "'x', 'y' or 'z'" in r.json()['detail']


def test_open_finds_no_mesh_for_new_settings(client, tmp_path, monkeypatch):
    monkeypatch.setenv('QUDES_MESH_PYTHON', str(tmp_path / 'none.exe'))
    r = client.post('/api/mesh/open', json={'settings': _settings(tmp_path)})
    assert r.status_code == 200
    body = r.json()
    assert body['dir'] == str(tmp_path / 'chip_mesh') and body['exists'] is False and body['stale'] is False
    assert body['environment'] is False and body['setup_hint'] == mesh_local.SETUP_HINT
    assert body['status']['state'] == 'idle' and body['status']['dir'] == str(tmp_path / 'chip_mesh')


def test_open_says_whether_an_earlier_mesh_is_stale(client, design, tmp_path, monkeypatch, mesh_file):  # noqa: F811
    monkeypatch.setenv('QUDES_MESH_PYTHON', __import__('sys').executable)
    folder = tmp_path / 'chip_mesh'
    (folder / 'view').mkdir(parents=True)
    shutil.copyfile(mesh_file, folder / 'view' / 'view.npz')
    for name in mesh_local.MESH_FILES:
        (folder / name).write_text('x')
    (folder / 'view' / 'meta.json').write_text(json.dumps({'signature': 'from-other-settings'}))
    stale = client.post('/api/mesh/open', json={'settings': _settings(tmp_path)}).json()
    assert stale['exists'] is True and stale['stale'] is True and stale['environment'] is True
    assert stale['status']['state'] == 'done'
    sig = mesh_local.ms.signature(mesh_local.spec_of(design, _settings(tmp_path)))
    (folder / 'view' / 'meta.json').write_text(json.dumps({'signature': sig}))
    fresh = client.post('/api/mesh/open', json={'settings': _settings(tmp_path)}).json()
    assert fresh['exists'] is True and fresh['stale'] is False


def test_open_with_bad_settings_is_400(client, tmp_path):
    r = client.post('/api/mesh/open', json={'settings': _settings(tmp_path, include_vacuum_box=False)})
    assert r.status_code == 400 and 'vacuum box' in r.json()['detail']
