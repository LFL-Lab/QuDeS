"""backend/run.py (the launcher) and backend/main.py's import-time setup.

run.py starts uvicorn on backend.main:app. It is configured only through
environment variables:
- ANSYS_SIM_WEB_HOST   default 127.0.0.1 (this computer only; QUDES_LAN=1 opens the network)
- ANSYS_SIM_WEB_PORT   default 8767
- ANSYS_SIM_WEB_RELOAD default on; "0" turns auto-reload off (the installed
                       app's launcher). Reload watches only backend/, so
                       editing a design script elsewhere never restarts the
                       server.

main.py must work no matter where it is launched from: it puts the project
root (parent of backend/) on sys.path itself.

uvicorn.run is replaced by a recorder - no server is ever started.
"""
import runpy
import sys
from pathlib import Path

import pytest

from backend import run

ROOT = Path(__file__).resolve().parents[3]


@pytest.fixture
def uvicorn_calls(monkeypatch):
    calls = []
    monkeypatch.setattr(run.uvicorn, 'run', lambda *a, **k: calls.append((a, k)))
    for var in ('ANSYS_SIM_WEB_HOST', 'ANSYS_SIM_WEB_PORT', 'ANSYS_SIM_WEB_RELOAD'):
        monkeypatch.delenv(var, raising=False)
    return calls


def test_defaults(uvicorn_calls):
    run.main()
    (args, kw), = uvicorn_calls
    assert args == ('backend.main:app',)
    assert kw['host'] == '127.0.0.1' and kw['port'] == 8767 and kw['reload'] is True  # only this computer by default
    assert kw['access_log'] is False  # no line per request (errors are still logged)


def test_environment_overrides(uvicorn_calls, monkeypatch):
    monkeypatch.setenv('ANSYS_SIM_WEB_HOST', '0.0.0.0')
    monkeypatch.setenv('ANSYS_SIM_WEB_PORT', '9001')
    run.main()
    kw = uvicorn_calls[0][1]
    assert kw['host'] == '0.0.0.0' and kw['port'] == 9001 and isinstance(kw['port'], int)


@pytest.mark.parametrize('value,expected', [('0', False), ('1', True), ('', True), ('false', True)])
def test_reload_is_off_only_for_zero(uvicorn_calls, monkeypatch, value, expected):
    """Only the literal "0" disables auto-reload."""
    monkeypatch.setenv('ANSYS_SIM_WEB_RELOAD', value)
    run.main()
    assert uvicorn_calls[0][1]['reload'] is expected


def test_reload_watches_only_the_backend_folder(uvicorn_calls):
    run.main()
    kw = uvicorn_calls[0][1]
    assert kw['reload_dirs'] == [str(ROOT / 'backend')]
    assert kw['app_dir'] == str(ROOT)


def test_run_as_script_calls_main(uvicorn_calls):
    runpy.run_path(str(ROOT / 'backend' / 'run.py'), run_name='__main__')
    assert len(uvicorn_calls) == 1


def test_main_puts_project_root_on_sys_path(monkeypatch):
    """Launched from another folder, `import backend...` must still resolve."""
    monkeypatch.setattr(sys, 'path', [p for p in sys.path if Path(p or '.').resolve() != ROOT])
    ns = runpy.run_path(str(ROOT / 'backend' / 'main.py'), run_name='backend_main_copy')
    assert str(ROOT) in sys.path
    assert ns['app'].title == 'QuDeS'
