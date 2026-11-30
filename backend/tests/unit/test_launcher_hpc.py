"""launcher/launcher.py: the HPC server runs next to the backend and is never restarted by the code watcher.

The cluster login lives in the HPC server process (backend/hpc_server.py). The launcher's code watcher restarts the
backend on every saved backend .py file - restarting the HPC server would end the login, so:
- the launcher starts it on the API port + 1 and gives that port to the backend and Vite (ANSYS_SIM_HPC_PORT)
- files only the HPC server runs are left out of the backend's restart stamp (the backend serves none of them) and are
  watched separately: a change there is announced, not acted on
- tests/ never restarts anything
- a dead process is named by what it is: hpc / assistant / backend / frontend (also the name of its log file)
"""
import importlib.util
from pathlib import Path
from types import SimpleNamespace

import pytest

ROOT = Path(__file__).resolve().parents[3]


@pytest.fixture(scope='module')
def mod():
    spec = importlib.util.spec_from_file_location('qudes_launcher_hpc', ROOT / 'launcher' / 'launcher.py')
    m = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(m)
    return m


@pytest.fixture
def launcher(mod, tmp_path, monkeypatch):
    monkeypatch.setattr(mod, 'log_dir', lambda: tmp_path)
    return mod.Launcher(5174, 8767, False, False, lambda *a, **k: None)


def test_the_hpc_port_is_one_above_the_api_port(mod, tmp_path, monkeypatch):
    monkeypatch.setattr(mod, 'log_dir', lambda: tmp_path)
    assert mod.Launcher(5174, 8767, False, False, print).hpc_port == 8768
    assert mod.Launcher(5300, 9100, False, False, print).hpc_port == 9101


def test_backend_and_vite_are_told_where_the_hpc_server_is(launcher):
    env = launcher.env()
    assert env['ANSYS_SIM_HPC_PORT'] == '8768' and env['ANSYS_SIM_WEB_PORT'] == '8767'
    assert env['ANSYS_SIM_WEB_RELOAD'] == '0'  # the launcher's own watcher restarts the backend, never uvicorn


def test_julia_workers_use_the_depot_inside_the_install_folder(mod, tmp_path, monkeypatch):
    """The installer puts Julia's packages in <app>/tools/julia-depot; the child processes are pointed at it (a depot
    the user set themselves wins, and a folder without the depot changes nothing)."""
    monkeypatch.setattr(mod, 'log_dir', lambda: tmp_path)
    monkeypatch.setattr(mod, 'ROOT', tmp_path)
    monkeypatch.delenv('JULIA_DEPOT_PATH', raising=False)
    launcher = mod.Launcher(5174, 8767, False, False, lambda *a, **k: None)
    assert 'JULIA_DEPOT_PATH' not in launcher.env()
    (tmp_path / 'tools' / 'julia-depot').mkdir(parents=True)
    assert launcher.env()['JULIA_DEPOT_PATH'] == str(tmp_path / 'tools' / 'julia-depot')
    monkeypatch.setenv('JULIA_DEPOT_PATH', 'X:/mine')
    assert launcher.env()['JULIA_DEPOT_PATH'] == 'X:/mine'


@pytest.mark.parametrize('cmd, name', [
    (['python', 'D:/app/backend/hpc_server.py'], 'hpc'),
    (['python', 'D:/app/backend/assistant_server.py'], 'assistant'),
    (['python', 'D:/app/backend/run.py'], 'backend'),
    (['node', 'vite.js'], 'frontend'),
])
def test_a_process_is_named_by_what_it_runs(mod, cmd, name):
    assert mod.Launcher.which(SimpleNamespace(args=cmd)) == name


def test_the_hpc_files_exist_and_are_only_watched_apart(mod):
    for rel in mod.Launcher.HPC_ONLY + mod.Launcher.ASSISTANT_ONLY + mod.Launcher.LIVE:
        assert (ROOT / rel).is_file(), f'{rel} is listed as HPC-server or assistant code but does not exist'
    backend_stamp = {f.relative_to(ROOT).as_posix() for f in mod.Launcher._code_stamp()}
    hpc_stamp = {f.relative_to(ROOT).as_posix() for f in mod.Launcher._code_stamp('hpc')}
    assistant_stamp = {f.relative_to(ROOT).as_posix() for f in mod.Launcher._code_stamp('assistant')}
    assert hpc_stamp == set(mod.Launcher.HPC_ONLY) and assistant_stamp == set(mod.Launcher.ASSISTANT_ONLY)
    assert not backend_stamp & hpc_stamp and not backend_stamp & assistant_stamp  # one never restarts another
    assert not backend_stamp & set(mod.Launcher.LIVE)  # used fresh: restarts nothing
    assert 'backend/main.py' in backend_stamp and 'backend/api/palace.py' in backend_stamp


def test_tests_never_restart_the_backend(mod):
    stamps = mod.Launcher._code_stamp() | mod.Launcher._code_stamp('hpc') | mod.Launcher._code_stamp('assistant')
    assert not [f for f in stamps if 'tests' in f.parts]


def test_the_hpc_server_starts_with_the_launcher_script_and_its_own_log(launcher, mod, monkeypatch):
    started = []
    monkeypatch.setattr(launcher, 'popen', lambda cmd, cwd, log: started.append((cmd, cwd, log)) or SimpleNamespace(
        args=cmd, poll=lambda: None))
    monkeypatch.setattr(mod, 'venv_python', lambda: 'python')
    launcher.start_hpc()
    (cmd, cwd, log), = started
    assert cmd[-1] == ROOT / 'backend' / 'hpc_server.py' and cwd == ROOT and log == 'hpc.log'
    assert launcher.hpc in launcher.procs
