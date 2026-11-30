"""The HPC server (backend/hpc_server.py): the process that keeps the cluster login alive across backend restarts.

The SSH login only exists in the memory of the process that made it. In development the main backend restarts on
every saved code change, which would log the user out of the HPC (a new login each time). So the routes
that need the login can run in their own process that is never auto-reloaded.

Rules:
- the HPC server serves /api/hpc/* and /api/palace/submit-bundle, nothing else (no design, no /api/health)
- the main backend serves the same routes only when ANSYS_SIM_HPC_PORT is NOT set (single-process mode, the default and
  what the tests use); with it set they are left out, and everything design-related stays in the main backend
- the HPC server is local-only like /api/hpc, and reports its login state on /api/hpc-server/health
- it runs on ANSYS_SIM_HPC_PORT (default 8768), on 127.0.0.1, never with reload
"""
import json
import os
import subprocess
import sys
from pathlib import Path

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from backend import hpc_server
from backend.main import app as main_app
from backend.main import mount_hpc

ROOT = Path(__file__).resolve().parents[3]
LAN = {'X-Forwarded-For': '192.168.1.50'}


def paths(a) -> set[str]:
    return set(a.openapi()['paths'])


def test_hpc_server_serves_the_login_routes_only():
    p = paths(hpc_server.app)
    assert '/api/hpc/status' in p and '/api/hpc/jobs' in p and '/api/hpc/queue' in p
    assert '/api/palace/submit-bundle' in p
    assert '/api/palace/bundle' not in p and '/api/palace/script' not in p
    assert '/api/health' not in p and not any(x.startswith('/api/sim') for x in p)


def test_single_process_mode_serves_everything():
    p = paths(main_app)  # the tests run without ANSYS_SIM_HPC_PORT
    assert '/api/hpc/status' in p and '/api/palace/submit-bundle' in p
    assert '/api/palace/bundle' in p and '/api/health' in p


@pytest.mark.parametrize('separate, hpc_routes', [(False, True), (True, False)])
def test_mount_hpc_leaves_the_login_routes_out_when_separate(separate, hpc_routes):
    a = FastAPI()
    mount_hpc(a, separate)
    p = paths(a)
    assert ('/api/hpc/status' in p) is hpc_routes
    assert ('/api/palace/submit-bundle' in p) is hpc_routes


def test_the_env_var_switches_the_main_backend_to_separate_mode():
    """A fresh interpreter, since backend.main reads the variable once, at import."""
    code = ("import json; from backend.main import app; p = set(app.openapi()['paths']); "
            "print(json.dumps([sum(x.startswith('/api/hpc/') for x in p), '/api/palace/submit-bundle' in p, "
            "'/api/palace/bundle' in p, '/api/palace/script' in p, '/api/health' in p]))")
    out = subprocess.run([sys.executable, '-c', code], cwd=ROOT, capture_output=True, text=True, timeout=120,
                         env={**os.environ, 'PYTHONPATH': str(ROOT), 'ANSYS_SIM_HPC_PORT': '8768'})
    assert out.returncode == 0, out.stderr[-600:]
    assert json.loads(out.stdout.strip().splitlines()[-1]) == [0, False, True, True, True]


def test_health_reports_the_login_state(monkeypatch):
    login = hpc_server.hpc_service.Session()
    monkeypatch.setattr(hpc_server.hpc_service, '_sessions', {'hpc.example': login})
    monkeypatch.setattr(login, 'status', lambda: {'state': 'connected'})
    r = TestClient(hpc_server.app).get('/api/hpc-server/health')
    assert r.status_code == 200 and r.json() == {'ok': True, 'login': 'connected'}


def test_the_hpc_server_is_local_only():
    c = TestClient(hpc_server.app)
    assert c.get('/api/hpc/status').status_code == 200
    assert c.get('/api/hpc/status', headers=LAN).status_code == 403


@pytest.fixture
def uvicorn_calls(monkeypatch):
    calls = []
    monkeypatch.setattr(hpc_server.uvicorn, 'run', lambda *a, **k: calls.append((a, k)))
    for var in ('ANSYS_SIM_HPC_PORT', 'ANSYS_SIM_HPC_HOST'):
        monkeypatch.delenv(var, raising=False)
    return calls


def test_runs_on_8768_locally_without_reload(uvicorn_calls):
    hpc_server.main()
    (args, kw), = uvicorn_calls
    assert args == (hpc_server.app,)
    assert kw == {'host': '127.0.0.1', 'port': 8768, 'reload': False, 'access_log': False}  # no line per poll


def test_port_comes_from_the_environment_and_reload_stays_off(uvicorn_calls, monkeypatch):
    monkeypatch.setenv('ANSYS_SIM_HPC_PORT', '9001')
    hpc_server.main()
    (_, kw), = uvicorn_calls
    assert kw['port'] == 9001 and kw['reload'] is False
