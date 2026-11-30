"""GET /api/jobs/busy (backend/api/jobs.py): what the launcher waits for before it restarts the backend.

Every runner is read from its module in sys.modules (fakes here), never imported by the route; a module never loaded
has no job; a runner whose state cannot be read counts as busy. The route sits behind LocalGuard like every other.
"""
from __future__ import annotations

import sys
import threading
from types import SimpleNamespace

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from backend.api import jobs

SLOTS = {
    'palace-local': 'backend.services.palace.local_run',
    'mesh': 'backend.services.mesh.local',
    'meander-design': 'backend.services.meander_design.job',
    'surface-loss': 'backend.services.surface_loss.palace_xsec',
}
OTHERS = ('backend.services.sim_jobs', 'backend.api.gdsimport', 'backend.services.qcap.store',
          'backend.services.squadds.store', 'backend.services.tracker.saved')


class Download:
    def __init__(self, on=False):
        self.on = on

    def running(self):
        return self.on


@pytest.fixture
def idle(monkeypatch):
    """Every runner loaded and idle; returns the fake modules by name."""
    fakes = {name: SimpleNamespace(status=lambda: {'state': 'idle'}) for name in SLOTS.values()}
    fakes['backend.services.sim_jobs'] = SimpleNamespace(_jobs={'a': {'status': 'succeeded', 'action': 'build'}})
    fakes['backend.api.gdsimport'] = SimpleNamespace(_jobs={'g': {'status': 'done'}})
    fakes['backend.services.qcap.store'] = SimpleNamespace(models_download=Download(), dataset_download=Download())
    fakes['backend.services.squadds.store'] = SimpleNamespace(downloader=Download())
    fakes['backend.services.tracker.saved'] = SimpleNamespace(_copying={})
    for name, fake in fakes.items():
        monkeypatch.setitem(sys.modules, name, fake)
    return fakes


def client():
    app = FastAPI()
    app.include_router(jobs.router)
    return TestClient(app)


def test_nothing_running_is_an_explicit_idle(idle):
    assert client().get('/api/jobs/busy').json() == {'busy': False, 'jobs': []}


def test_a_runner_never_imported_has_no_job_and_is_not_imported_by_the_route(monkeypatch):
    for name in [*SLOTS.values(), *OTHERS]:
        monkeypatch.delitem(sys.modules, name, raising=False)
    assert jobs.busy_jobs() == []
    assert not any(name in sys.modules for name in [*SLOTS.values(), *OTHERS])


@pytest.mark.parametrize('kind', list(SLOTS))
def test_each_one_job_runner_holds_the_restart_while_it_runs(idle, kind):
    idle[SLOTS[kind]].status = lambda: {'state': 'running', 'dir': 'D:/runs/1'}
    out = client().get('/api/jobs/busy').json()
    assert out['busy'] is True and [j['kind'] for j in out['jobs']] == [kind]
    assert out['jobs'][0]['label'].endswith('(D:/runs/1)')


def test_the_other_runners_hold_it_too(idle):
    idle['backend.services.sim_jobs']._jobs['b'] = {'status': 'running', 'action': 'Export results'}
    idle['backend.api.gdsimport']._jobs['h'] = {'status': 'running'}
    idle['backend.services.qcap.store'].dataset_download.on = True
    idle['backend.services.squadds.store'].downloader.on = True
    t = threading.Thread(target=threading.Event().wait, args=(5,), daemon=True)
    t.start()
    idle['backend.services.tracker.saved']._copying['s1'] = t
    idle['backend.services.mesh.local'].status = lambda: {'state': 'running', 'kind': 'volume'}
    out = jobs.busy_jobs()
    assert [(j['kind'], j['label']) for j in out] == [
        ('aedt', 'AEDT job (Export results)'), ('mesh', 'Gmsh meshing (volume)'), ('gds-import', 'GDS import'),
        ('qcap-download', 'QCap download (dataset)'), ('squadds-download', 'SQuADDS download'),
        ('tracker-save', 'Simulation Tracker save (s1)')]


def test_a_runner_that_cannot_be_read_counts_as_busy(idle):
    def broken():
        raise OSError('status.json locked')
    idle['backend.services.surface_loss.palace_xsec'].status = broken
    out = client().get('/api/jobs/busy').json()
    assert out['busy'] is True and out['jobs'][0]['kind'] == 'surface-loss'
    assert 'could not be read' in out['jobs'][0]['label'] and 'status.json locked' in out['jobs'][0]['label']


def test_the_backend_serves_it_behind_local_guard(monkeypatch):
    from backend.main import app

    monkeypatch.setattr(jobs, 'RUNNERS', [('mesh', 'Gmsh meshing', lambda: ['D:/m'])])
    c = TestClient(app)
    assert c.get('/api/jobs/busy').json() == {'busy': True, 'jobs': [{'kind': 'mesh', 'label': 'Gmsh meshing (D:/m)'}]}
    assert c.get('/api/jobs/busy', headers={'X-Forwarded-For': '192.168.1.50'}).status_code == 403
