"""/api/palace/* through FastAPI's TestClient, with the loaded design and the HPC upload faked.

Rules:
- local-only like the HPC API (a LAN client gets 403)
- no loaded design: 409; a PalaceError (e.g. an unavailable Palace type) or bad Slurm settings: 400
- /bundle writes <project>_palace/ and answers with the signal nets, nothing is submitted
- /script previews the Slurm script
- /submit-bundle (the HPC router: it needs the cluster login, so it also runs in hpc_server.py) hands the bundle folder,
  the remote base, the Slurm options and auto_fetch to jobs.submit; a HpcError is a 400
- an HPC job of kind 'palace' is fetched / sized by services/palace/jobs.py, not by the AEDT code
"""
from __future__ import annotations

import pytest
from fastapi.testclient import TestClient

from backend.api import palace as palace_api
from backend.main import app
from backend.services import hpc
from backend.services.palace import jobs
from backend.tests.unit.test_palace import SETTINGS, design  # noqa: F401  (the design fixture)

LAN = {'X-Forwarded-For': '192.168.1.50'}
SLURM = {'job_name': 'chip', 'ntasks': '8', 'mem_per_cpu': '2G'}


@pytest.fixture
def client(design, tmp_path, monkeypatch):  # noqa: F811
    script = tmp_path / 'chip_design.py'
    script.write_text('')
    monkeypatch.setattr(palace_api.design_loader, 'current', lambda: {'design': design, 'script_path': str(script)})
    monkeypatch.setattr(palace_api.design_loader, 'for_build', lambda d: d)
    return TestClient(app)


def test_bundle_lists_signals_and_writes_the_folder(client, tmp_path):
    r = client.post('/api/palace/bundle', json={'settings': SETTINGS})
    assert r.status_code == 200
    body = r.json()
    assert body['kind'] == 'electrostatic' and sorted(body['signals']) == ['Q1', 'Q1_2', 'Q2']
    assert (tmp_path / 'simulations' / 'chip_palace' / 'manifest.json').is_file()


def test_unavailable_palace_type_is_400(client):
    s = {'model': {**SETTINGS['model'], 'palace_sim': 'palace_transient'}}
    r = client.post('/api/palace/bundle', json={'settings': s})
    assert r.status_code == 400 and 'not available yet' in r.json()['detail']


def test_no_design_is_409(monkeypatch):
    monkeypatch.setattr(palace_api.design_loader, 'current', lambda: None)
    r = TestClient(app).post('/api/palace/bundle', json={'settings': SETTINGS})
    assert r.status_code == 409


def test_script_preview_and_bad_settings(client):
    ok = client.post('/api/palace/script', json={'slurm': SLURM})
    assert ok.status_code == 200 and '#SBATCH --ntasks=8' in ok.json()['script']
    bad = client.post('/api/palace/script', json={'slurm': {}})
    assert bad.status_code == 400 and 'Fix the job settings' in bad.json()['detail']


def test_submit_bundle_hpc_errors_are_400(monkeypatch):
    def boom(*a):
        raise hpc.HpcError('not connected')
    monkeypatch.setattr(jobs, 'submit', boom)
    r = TestClient(app).post('/api/palace/submit-bundle', json={'bundle_dir': 'D:/x', 'slurm': SLURM})
    assert r.status_code == 400 and r.json()['detail'] == 'not connected'


def test_lan_clients_are_refused(client):
    for path, body in (('/api/palace/bundle', {'settings': SETTINGS}), ('/api/palace/script', {'slurm': SLURM}),
                       ('/api/palace/submit-bundle', {'bundle_dir': 'D:/x', 'slurm': SLURM})):
        assert client.post(path, json=body, headers=LAN).status_code == 403


def test_palace_jobs_are_fetched_by_the_palace_layer(monkeypatch):
    job = {'id': 'p1', 'kind': 'palace', 'remote_dir': '/r', 'local_dir': 'x', 'local_aedt': None}
    monkeypatch.setattr(hpc, 'get_job', lambda i: job)
    monkeypatch.setattr(jobs, 'fetch', lambda i, d=None: {'fetched': i, 'dest': d})
    monkeypatch.setattr(jobs, 'fetch_info', lambda i, d=None: {'info': i})
    assert hpc.fetch('p1', 'D:/out') == {'fetched': 'p1', 'dest': 'D:/out'}
    assert hpc.fetch_info('p1') == {'info': 'p1'}


def test_submit_bundle_hands_the_folder_to_the_job_layer(monkeypatch):
    calls = []
    monkeypatch.setattr(jobs, 'submit', lambda *a: calls.append(a) or {'id': 'j2'})
    r = TestClient(app).post('/api/palace/submit-bundle', json={'bundle_dir': '"D:/x/chip_palace"', 'slurm': SLURM})
    assert r.status_code == 200 and calls == [('D:/x/chip_palace', '~/palace_runs', SLURM, True)]


def test_submit_bundle_missing_files_is_400(tmp_path):
    r = TestClient(app).post('/api/palace/submit-bundle', json={'bundle_dir': str(tmp_path), 'slurm': SLURM})
    assert r.status_code == 400 and 'build the Palace bundle first' in r.json()['detail']
