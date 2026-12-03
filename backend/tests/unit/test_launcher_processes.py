"""launcher/launcher.py: how the desktop launcher finds its tools, starts the four processes, watches them and stops them.

What the desktop shortcut (Windows) and the macOS .app run. It is stdlib-only so it can run before the project's
environment exists. The `Launcher` class does the work; the window (run_window) and the terminal mode (run_console)
only show its status messages.

Finding things
- logs go to <QUDES_DATA_DIR or <app>/user_data>/logs (created on demand) - nothing outside the app folder;
- `find(name)` asks PATH first, then the usual install folders (a program started from a desktop icon does not get the
  shell's PATH): name.exe / name.cmd on Windows, the bare name elsewhere, and on macOS / Linux the newest nvm node;
- `venv_python()` is <app>/.venv/Scripts/python.exe (pythonw.exe without a console) on Windows, .venv/bin/python else;
- `http_ok(url)` is True for any answer below 500 except 403 (another launcher's server) and False when nothing answers; `port_busy(port)` tries to connect
  to 127.0.0.1:port.

Setup (only with --setup, the macOS app's first start): the .venv is (re)built with `uv sync --frozen` when it is missing
or uv.lock changed since the stamp in .venv/.lock-hash; node_modules with `npm ci` when vite is missing or
package-lock.json changed; the optional tools already set up are brought to this version by layout_setup.ensure
(only_present) - a failure there is shown, never fatal. Tools not set up are left to the app (first use).
Without --setup a missing .venv is an error that says how to fix it.

Starting
- if the backend and the web app already answer, it only opens the browser ("already running");
- a busy port that is not one of our own servers stops the start with a message naming the port;
- otherwise: HPC server (API port + 1), assistant host, backend (backend/run.py), Vite - each only when not already up - then it waits
  up to 3 minutes for all health URLs; a process that exits meanwhile is named in the error with its log file;
- from a source folder (no VERSION file) a code watcher thread then restarts the backend when a backend .py file
  changes, after the backend's running background jobs have finished. The HPC server is never restarted by it.

Stopping: every running process tree is killed (taskkill /T /F on Windows, SIGTERM to the process group elsewhere, then
SIGKILL to a group that does not exit), and the list is cleared.

No process, socket, browser or HTTP call is real here: subprocess, urllib, sockets and time are replaced by recorders.
"""
import hashlib
import importlib.util
import io
import os
import socket
import subprocess
import sys
import time as _time
import types
import urllib.parse
from pathlib import Path
from types import SimpleNamespace

import pytest

ROOT = Path(__file__).resolve().parents[3]


@pytest.fixture
def mod(monkeypatch, tmp_path):
    spec = importlib.util.spec_from_file_location('qudes_launcher_processes', ROOT / 'launcher' / 'launcher.py')
    m = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(m)
    monkeypatch.setattr(m, 'log_dir', lambda: tmp_path / 'logs')
    (tmp_path / 'logs').mkdir()
    return m


class Proc:
    """Stands in for subprocess.Popen: `rc` None while running."""

    _pid = 1000

    def __init__(self, args, rc=None, wait_error=None):
        Proc._pid += 1
        self.args, self.rc, self.pid, self.wait_error = args, rc, Proc._pid, wait_error
        self.waited = []

    def poll(self):
        return self.rc

    def wait(self, timeout=None):
        self.waited.append(timeout)
        if self.wait_error:
            raise self.wait_error
        return self.rc if self.rc is not None else 0


def make(mod, setup=False, open_browser=False, web=5174, api=8767):
    said = []
    launcher = mod.Launcher(web, api, setup, open_browser, lambda text, kind='info': said.append((kind, text)))
    return launcher, said


def fake_time(mod, monkeypatch, step=0.0):
    """Replaces the module's `time`: sleep does nothing; time() advances by `step` per call."""
    clock = {'t': 0.0}

    def now():
        clock['t'] += step
        return clock['t']
    monkeypatch.setattr(mod, 'time', SimpleNamespace(time=now, sleep=lambda s: None, strftime=_time.strftime))
    return clock


# --- finding things --------------------------------------------------------------------------------------------------

def test_the_logs_live_in_the_data_folder_and_the_folder_is_created(tmp_path, monkeypatch):
    spec = importlib.util.spec_from_file_location('qudes_launcher_logs', ROOT / 'launcher' / 'launcher.py')
    m = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(m)
    monkeypatch.setenv('QUDES_DATA_DIR', str(tmp_path / 'data'))
    assert m.log_dir() == tmp_path / 'data' / 'logs' and (tmp_path / 'data' / 'logs').is_dir()
    monkeypatch.delenv('QUDES_DATA_DIR')
    monkeypatch.setattr(m, 'ROOT', tmp_path / 'app')
    assert m.log_dir() == tmp_path / 'app' / 'user_data' / 'logs' and m.log_dir().is_dir()


def test_find_prefers_the_path(mod, monkeypatch):
    monkeypatch.setattr(mod.shutil, 'which', lambda name: f'C:/bin/{name}.exe')
    assert mod.find('node') == 'C:/bin/node.exe'


def test_find_looks_in_the_usual_install_folders_on_windows(mod, monkeypatch, tmp_path):
    """A desktop icon does not get the shell's PATH: Program Files\\nodejs, ~/.local/bin and ~/.cargo/bin are tried,
    as name.exe and name.cmd."""
    monkeypatch.setattr(mod.shutil, 'which', lambda name: None)
    monkeypatch.setattr(mod, 'WINDOWS', True)
    a, b = tmp_path / 'a', tmp_path / 'b'
    a.mkdir(), b.mkdir()
    (b / 'npm.cmd').write_text('')
    (b / 'node').write_text('')  # no extension: not a Windows program
    monkeypatch.setattr(mod, 'EXTRA_PATH', [a, b])
    assert mod.find('npm') == str(b / 'npm.cmd')
    assert mod.find('node') is None


def test_find_uses_the_bare_name_and_the_newest_nvm_node_elsewhere(mod, monkeypatch, tmp_path):
    monkeypatch.setattr(mod.shutil, 'which', lambda name: None)
    monkeypatch.setattr(mod, 'WINDOWS', False)
    extra = tmp_path / 'brew'
    extra.mkdir()
    (extra / 'uv').write_text('')
    monkeypatch.setattr(mod, 'EXTRA_PATH', [extra])
    assert mod.find('uv') == str(extra / 'uv')
    home = tmp_path / 'home'
    for v in ('v18.0.0', 'v20.1.0', 'v19.0.0'):
        (home / '.nvm' / 'versions' / 'node' / v / 'bin').mkdir(parents=True)
        (home / '.nvm' / 'versions' / 'node' / v / 'bin' / 'node').write_text('')
    monkeypatch.setattr(mod.Path, 'home', classmethod(lambda cls: home))
    assert mod.find('node') == str(home / '.nvm' / 'versions' / 'node' / 'v20.1.0' / 'bin' / 'node')
    assert mod.find('git') is None


def test_the_project_python_is_in_the_venv(mod, monkeypatch):
    monkeypatch.setattr(mod, 'WINDOWS', True)
    assert mod.venv_python() == mod.ROOT / '.venv' / 'Scripts' / 'python.exe'
    assert mod.venv_python(console=False) == mod.ROOT / '.venv' / 'Scripts' / 'pythonw.exe'
    monkeypatch.setattr(mod, 'WINDOWS', False)
    assert mod.venv_python() == mod.ROOT / '.venv' / 'bin' / 'python'


def test_a_conda_or_pip_python_named_in_qudes_app_python_runs_the_app_instead_of_the_venv(mod, monkeypatch, tmp_path):
    python = tmp_path / 'env' / 'python.exe'
    python.parent.mkdir()
    python.write_text('', encoding='utf-8')
    monkeypatch.setenv('QUDES_APP_PYTHON', str(python))
    monkeypatch.setattr(mod, 'WINDOWS', True)
    assert mod.venv_python() == python
    assert mod.venv_python(console=False) == python  # no pythonw.exe beside it: the console one
    (python.parent / 'pythonw.exe').write_text('', encoding='utf-8')
    assert mod.venv_python(console=False) == python.parent / 'pythonw.exe'


class Resp(io.BytesIO):
    def __init__(self, status=200, body=b''):
        super().__init__(body)
        self.status = status

    def __enter__(self):
        return self

    def __exit__(self, *a):
        return False


@pytest.mark.parametrize('answer, ok', [(200, True), (302, True), (404, True), (500, False), (503, False),
                                        (OSError('refused'), False)])
def test_a_server_is_up_when_it_answers_below_500(mod, monkeypatch, answer, ok):
    seen = []

    def urlopen(req, timeout):
        assert req.get_header('X-qudes-token') == mod.TOKEN  # the app's per-start secret goes with it
        seen.append((req.full_url, timeout))
        if isinstance(answer, Exception):
            raise answer
        return Resp(answer)
    monkeypatch.setattr(mod.urllib.request, 'urlopen', urlopen)
    assert mod.http_ok('http://127.0.0.1:8767/api/health') is ok
    assert seen == [('http://127.0.0.1:8767/api/health', 1.5)]


def test_a_port_is_busy_when_something_accepts_a_connection_on_it(mod, monkeypatch):
    tried = []

    class Sock:
        def __init__(self, *a):
            pass

        def __enter__(self):
            return self

        def __exit__(self, *a):
            return False

        def settimeout(self, t):
            tried.append(('timeout', t))

        def connect_ex(self, addr):
            tried.append(addr)
            return 0 if addr[1] == 8767 else 10061
    monkeypatch.setattr(socket, 'socket', Sock)
    assert mod.port_busy(8767) is True and mod.port_busy(5174) is False
    assert ('127.0.0.1', 8767) in tried and ('timeout', 0.5) in tried


def test_a_lock_file_hash_is_a_short_sha256_and_empty_when_missing(mod, tmp_path):
    f = tmp_path / 'uv.lock'
    f.write_bytes(b'lock')
    assert mod._hash(f) == hashlib.sha256(b'lock').hexdigest()[:16]
    assert mod._hash(tmp_path / 'missing') == ''


# --- the launcher's own state ----------------------------------------------------------------------------------------

def test_a_source_folder_is_dev_and_an_installed_copy_is_not(mod, monkeypatch, tmp_path):
    monkeypatch.setattr(mod, 'ROOT', tmp_path)
    launcher, _ = make(mod, web=5300)
    assert launcher.dev is True and launcher.url == 'http://localhost:5300/'
    (tmp_path / 'VERSION').write_text('1.2.0+20261012.0900')
    assert make(mod)[0].dev is False


def test_the_children_get_the_ports_the_project_path_and_no_outside_venv(mod, monkeypatch, tmp_path):
    monkeypatch.setenv('VIRTUAL_ENV', 'D:/other/.venv')
    monkeypatch.setenv('PATH', str(tmp_path / 'system-bin'))  # no drive colon: os.pathsep is ':' off Windows
    there, missing = tmp_path / 'nodejs', tmp_path / 'nope'
    there.mkdir()
    monkeypatch.setattr(mod, 'EXTRA_PATH', [there, missing])
    env = make(mod, web=5300, api=9100)[0].env()
    assert env['PATH'].split(mod.os.pathsep) == [str(tmp_path / 'system-bin'), str(there)]  # only folders that exist are added
    assert env['PYTHONPATH'] == str(mod.ROOT) and 'VIRTUAL_ENV' not in env
    assert env['ANSYS_SIM_WEB_PORT'] == '9100' and env['ANSYS_SIM_HPC_PORT'] == '9101'
    assert env['QUDES_WEB_PORT'] == '5300' and env['ANSYS_SIM_WEB_HOST'] == '127.0.0.1'
    assert env['PYTHONUNBUFFERED'] == '1'
    # the per-start secret every server asks for: long, random, the same for every child of this run
    assert env['QUDES_TOKEN'] == mod.TOKEN and len(mod.TOKEN) >= 32


def test_the_children_get_a_temp_folder_in_the_app_folder(mod, monkeypatch, tmp_path):
    monkeypatch.setenv('QUDES_DATA_DIR', str(tmp_path / 'data'))
    env = make(mod)[0].env()
    tmp = tmp_path / 'data' / 'tmp'
    assert env['TMP'] == env['TEMP'] == env['TMPDIR'] == str(tmp) and tmp.is_dir()


@pytest.mark.parametrize('windows', [True, False])
def test_a_child_runs_hidden_with_its_output_appended_to_its_log(mod, monkeypatch, tmp_path, windows):
    monkeypatch.setattr(mod, 'WINDOWS', windows)
    monkeypatch.setattr(mod.subprocess, 'CREATE_NO_WINDOW', 0x08000000, raising=False)  # faking Windows on any OS
    monkeypatch.setattr(mod.subprocess, 'CREATE_NEW_PROCESS_GROUP', 0x200, raising=False)
    calls = []

    def popen(cmd, **kw):
        calls.append((cmd, kw))
        kw['stdout'].close()
        return Proc(cmd)
    monkeypatch.setattr(mod.subprocess, 'Popen', popen)
    launcher, _ = make(mod)
    (tmp_path / 'logs' / 'backend.log').write_text('earlier run\n', encoding='utf-8')
    launcher.popen([Path('python'), Path('backend/run.py')], tmp_path, 'backend.log')
    (cmd, kw), = calls
    assert cmd == ['python', str(Path('backend/run.py'))]  # every part a string
    assert kw['cwd'] == str(tmp_path) and kw['stderr'] == subprocess.STDOUT and kw['stdin'] == subprocess.DEVNULL
    assert kw['env']['ANSYS_SIM_WEB_PORT'] == '8767'
    if windows:
        assert kw['creationflags'] == subprocess.CREATE_NO_WINDOW | subprocess.CREATE_NEW_PROCESS_GROUP
    else:
        assert kw['start_new_session'] is True and 'creationflags' not in kw
    log = (tmp_path / 'logs' / 'backend.log').read_text(encoding='utf-8')
    assert log.startswith('earlier run\n\n===== ') and log.rstrip().endswith(f'python {Path("backend/run.py")}')


def test_a_log_over_five_megabytes_is_rotated_when_its_process_starts(mod, monkeypatch, tmp_path):
    """A log over 5 MB is rotated when its process starts: over the limit hpc.log becomes hpc.log.1 (the older .1 replaced), and the
    launcher closes its own copy of the handle once the child has it."""
    handles = []

    def popen(cmd, **kw):
        handles.append(kw['stdout'])
        return Proc(cmd)
    monkeypatch.setattr(mod.subprocess, 'Popen', popen)
    logs = tmp_path / 'logs'
    big = 'x' * (5 * 1024 * 1024 + 1)
    (logs / 'hpc.log').write_text(big, encoding='utf-8')
    (logs / 'hpc.log.1').write_text('older', encoding='utf-8')
    (logs / 'backend.log').write_text('small\n', encoding='utf-8')
    launcher, _ = make(mod)
    launcher.popen([Path('python'), Path('backend/hpc_server.py')], tmp_path, 'hpc.log')
    launcher.popen([Path('python'), Path('backend/run.py')], tmp_path, 'backend.log')
    assert (logs / 'hpc.log.1').read_text(encoding='utf-8') == big
    assert (logs / 'hpc.log').read_text(encoding='utf-8').startswith('\n===== ')
    assert (logs / 'backend.log').read_text(encoding='utf-8').startswith('small\n')  # under the limit: kept
    assert not (logs / 'backend.log.1').exists()
    assert all(h.closed for h in handles)


def test_rotating_a_missing_or_locked_log_does_nothing(mod, monkeypatch, tmp_path):
    mod.rotate_log(tmp_path / 'none.log')  # no log yet
    big = tmp_path / 'big.log'
    big.write_text('x' * 10, encoding='utf-8')

    def locked(src, dst):
        raise PermissionError('in use by another process')
    monkeypatch.setattr(mod.os, 'replace', locked)
    mod.rotate_log(big, limit=5)
    assert big.read_text(encoding='utf-8') == 'x' * 10


# --- setup steps -----------------------------------------------------------------------------------------------------

def test_a_setup_step_runs_to_the_end_and_fails_with_its_log(mod, monkeypatch, tmp_path):
    launcher, said = make(mod)
    procs = []
    monkeypatch.setattr(launcher, 'popen', lambda cmd, cwd, log: procs.append(Proc(cmd, rc=0)) or procs[-1])
    launcher.run_step('Installing', ['npm', 'ci'], tmp_path, 'setup.log')
    assert said == [('info', 'Installing ... (first start can take several minutes)')] and launcher.procs == []
    monkeypatch.setattr(launcher, 'popen', lambda cmd, cwd, log: Proc(cmd, rc=3))
    with pytest.raises(RuntimeError, match=r'Installing failed \(exit 3\)\. See .*setup\.log'):
        launcher.run_step('Installing', ['npm', 'ci'], tmp_path, 'setup.log')


def test_quitting_during_a_setup_step_ends_the_start_quietly(mod, monkeypatch, tmp_path):
    launcher, _ = make(mod)

    def popen(cmd, cwd, log):
        launcher.stopping = True  # the window was closed while the step ran
        return Proc(cmd, rc=1)
    monkeypatch.setattr(launcher, 'popen', popen)
    with pytest.raises(SystemExit) as exc:
        launcher.run_step('Installing', ['npm', 'ci'], tmp_path, 'setup.log')
    assert exc.value.code == 0


@pytest.fixture
def app_dir(mod, monkeypatch, tmp_path):
    """A fake app folder with its venv python (present unless removed) and the tools all found."""
    app = tmp_path / 'app'
    (app / '.venv').mkdir(parents=True)
    (app / 'uv.lock').write_text('lock v1')
    (app / 'frontend').mkdir()
    (app / 'frontend' / 'package-lock.json').write_text('npm lock v1')
    py = app / '.venv' / 'python.exe'
    py.write_text('')
    monkeypatch.setattr(mod, 'ROOT', app)
    monkeypatch.setattr(mod, 'FRONTEND', app / 'frontend')
    monkeypatch.setattr(mod, 'venv_python', lambda console=True: py)
    monkeypatch.setattr(mod, 'find', lambda name: f'/bin/{name}')
    return app


def steps_of(launcher, monkeypatch):
    ran = []
    monkeypatch.setattr(launcher, 'run_step', lambda what, cmd, cwd, log: ran.append((what, cmd, cwd, log)))
    return ran


def test_without_setup_an_existing_venv_is_used_as_it_is(mod, app_dir, monkeypatch):
    launcher, _ = make(mod, setup=False)
    ran = steps_of(launcher, monkeypatch)
    (app_dir / '.venv' / '.lock-hash').write_text('stale')
    launcher.ensure_env()
    assert ran == []


def test_a_chosen_python_is_used_as_it_is_and_no_venv_is_made(mod, app_dir, monkeypatch, tmp_path):
    python = tmp_path / 'conda-python'
    python.write_text('', encoding='utf-8')
    monkeypatch.setenv('QUDES_APP_PYTHON', str(python))
    launcher, _ = make(mod, setup=True)
    ran = steps_of(launcher, monkeypatch)
    launcher.ensure_env()
    assert ran == []
    monkeypatch.setenv('QUDES_APP_PYTHON', str(tmp_path / 'missing'))
    with pytest.raises(RuntimeError, match='QUDES_APP_PYTHON names .*missing'):
        launcher.ensure_env()


def test_use_this_python_sets_qudes_app_python_to_the_running_interpreter(mod, monkeypatch):
    monkeypatch.setenv('QUDES_APP_PYTHON', '')  # undone after the test, also what main() sets
    monkeypatch.setattr(mod, 'run_console', lambda args: 0)
    assert mod.main(['--console', '--use-this-python']) == 0
    assert mod.os.environ['QUDES_APP_PYTHON'] == mod.sys.executable


def test_without_setup_a_missing_venv_says_how_to_fix_it(mod, app_dir, monkeypatch):
    (app_dir / '.venv' / 'python.exe').unlink()
    launcher, _ = make(mod, setup=False)
    with pytest.raises(RuntimeError, match='The Python environment is missing.*uv sync'):
        launcher.ensure_env()


def test_with_setup_the_venv_is_synced_when_the_lock_file_changed_and_stamped(mod, app_dir, monkeypatch):
    launcher, _ = make(mod, setup=True)
    ran = steps_of(launcher, monkeypatch)
    want = mod._hash(app_dir / 'uv.lock')
    (app_dir / '.venv' / '.lock-hash').write_text(want)
    launcher.ensure_env()
    assert ran == []  # up to date
    (app_dir / 'uv.lock').write_text('lock v2')
    launcher.ensure_env()
    (what, cmd, cwd, log), = ran
    assert cmd == ['/bin/uv', 'sync', '--frozen'] and cwd == app_dir and log == 'setup.log'
    assert (app_dir / '.venv' / '.lock-hash').read_text() == mod._hash(app_dir / 'uv.lock')


def test_an_installed_app_syncs_without_the_default_dependency_groups(mod, app_dir, monkeypatch):
    """Tests, pre-commit and the trame viewer are for development: an installed app (a VERSION file) leaves them out."""
    (app_dir / 'VERSION').write_text('1.0.0')
    launcher, _ = make(mod, setup=True)
    ran = steps_of(launcher, monkeypatch)
    launcher.ensure_env()  # an environment nobody stamped is kept
    assert ran == []
    (app_dir / '.venv' / '.lock-hash').write_text('old')
    launcher.ensure_env()
    (_, cmd, _, _), = ran
    assert cmd == ['/bin/uv', 'sync', '--frozen', '--no-default-groups']


def test_with_setup_a_venv_without_a_stamp_is_kept(mod, app_dir, monkeypatch):
    """An existing environment nobody stamped (made by hand) is trusted: no rebuild on the first start."""
    launcher, _ = make(mod, setup=True)
    ran = steps_of(launcher, monkeypatch)
    launcher.ensure_env()
    assert ran == []


@pytest.mark.parametrize('missing, message', [('uv', 'uv is not installed'), ('git', 'git is needed')])
def test_with_setup_uv_and_git_are_required(mod, app_dir, monkeypatch, missing, message):
    (app_dir / '.venv' / 'python.exe').unlink()
    monkeypatch.setattr(mod, 'find', lambda name: None if name == missing else f'/bin/{name}')
    launcher, _ = make(mod, setup=True)
    steps_of(launcher, monkeypatch)
    with pytest.raises(RuntimeError, match=message):
        launcher.ensure_env()


def test_node_modules_are_installed_when_vite_is_missing_or_the_lock_changed(mod, app_dir, monkeypatch):
    launcher, _ = make(mod)
    ran = steps_of(launcher, monkeypatch)
    (app_dir / 'frontend' / 'node_modules').mkdir()  # what npm ci makes
    launcher.ensure_node_modules()
    (what, cmd, cwd, log), = ran
    assert cmd == ['/bin/npm', 'ci', '--no-audit', '--no-fund'] and cwd == app_dir / 'frontend'
    stamp = app_dir / 'frontend' / 'node_modules' / '.lock-hash'
    vite = app_dir / 'frontend' / 'node_modules' / 'vite' / 'bin' / 'vite.js'
    vite.parent.mkdir(parents=True)
    vite.write_text('')
    assert stamp.read_text() == mod._hash(app_dir / 'frontend' / 'package-lock.json')
    launcher.ensure_node_modules()
    assert len(ran) == 1  # vite there and the lock unchanged
    (app_dir / 'frontend' / 'package-lock.json').write_text('npm lock v2')
    launcher.ensure_node_modules()
    assert len(ran) == 2


def test_node_modules_need_npm(mod, app_dir, monkeypatch):
    monkeypatch.setattr(mod, 'find', lambda name: None)
    launcher, _ = make(mod)
    with pytest.raises(RuntimeError, match='Node.js is not installed \\(npm not found\\)'):
        launcher.ensure_node_modules()


@pytest.fixture
def fake_layout_setup(monkeypatch):
    monkeypatch.setattr(sys, 'path', list(sys.path))
    fake = types.ModuleType('layout_setup')
    fake.calls = []
    monkeypatch.setitem(sys.modules, 'layout_setup', fake)
    return fake


def test_the_optional_tools_are_updated_only_with_setup(mod, fake_layout_setup):
    fake_layout_setup.ensure = lambda *a, **k: fake_layout_setup.calls.append(a) or []
    launcher, said = make(mod, setup=False)
    launcher.ensure_optional_tools()
    assert fake_layout_setup.calls == [] and said == []


def test_only_the_optional_tools_already_there_are_updated(mod, app_dir, fake_layout_setup, monkeypatch):
    monkeypatch.setattr(mod, 'find', lambda name: f'/bin/{name}')
    fake_layout_setup.ensure = lambda *a, **k: fake_layout_setup.calls.append((a, k)) or []
    launcher, said = make(mod, setup=True)
    launcher.ensure_optional_tools()
    (args, kwargs), = fake_layout_setup.calls
    assert args[1:3] == (None, '/bin/uv') and kwargs == {'only_present': True, 'npm': '/bin/npm'}
    assert said == []


def test_optional_tool_problems_are_logged_and_shown_but_never_stop_the_app(mod, app_dir, fake_layout_setup, tmp_path):
    def ensure(root, tools, uv, log, **kwargs):
        log('Julia already there')
        return ['Julia: download failed']
    fake_layout_setup.ensure = ensure
    launcher, said = make(mod, setup=True)
    launcher.ensure_optional_tools()
    assert said[-1] == ('info', 'Some optional tools could not be updated (the app still works): Julia: download failed')
    logged = (tmp_path / 'logs' / 'optional_tools.log').read_text(encoding='utf-8').splitlines()
    assert [line for line in logged if line] == ['Julia already there', 'Julia: download failed']


def test_the_optional_tools_log_has_one_line_per_entry(mod, app_dir, fake_layout_setup, tmp_path):
    fake_layout_setup.ensure = lambda root, tools, uv, log, **k: (log('step one'), ['step two failed'])[1]
    make(mod, setup=True)[0].ensure_optional_tools()
    raw = (tmp_path / 'logs' / 'optional_tools.log').read_bytes()
    assert b'\r\r' not in raw
    assert raw.decode('utf-8').splitlines() == ['step one', 'step two failed']


def test_a_crash_in_the_optional_tools_update_is_shown_and_skipped(mod, app_dir, fake_layout_setup):
    def ensure(*a, **k):
        raise ValueError('bad manifest')
    fake_layout_setup.ensure = ensure
    launcher, said = make(mod, setup=True)
    launcher.ensure_optional_tools()
    assert said[-1] == ('info', 'Optional tools update skipped: bad manifest')


# --- starting --------------------------------------------------------------------------------------------------------

class World:
    """Which health URLs answer and which ports are taken; starting a process brings its URL up."""

    def __init__(self, mod, monkeypatch, launcher, up=(), busy=()):
        self.up, self.busy, self.started = set(up), set(busy), []
        self.api = f'http://127.0.0.1:{launcher.api_port}/api/health'
        self.hpc = f'http://127.0.0.1:{launcher.hpc_port}/api/hpc-server/health'
        self.assistant = f'http://127.0.0.1:{launcher.assistant_port}/api/assistant-server/health'
        self.web = f'http://127.0.0.1:{launcher.web_port}/'
        self.threads, self.browser = [], []
        monkeypatch.setattr(mod, 'http_ok', lambda url: url in self.up)
        monkeypatch.setattr(mod, 'http_status', lambda url: 200 if url in self.up else None)
        monkeypatch.setattr(mod, 'WINDOWS', True)  # the browser gets the key link itself
        monkeypatch.setattr(mod, 'adopt_token', lambda urls: None)
        monkeypatch.setattr(mod, 'port_busy', lambda port: port in self.busy)
        for step in ('ensure_env', 'ensure_node_modules', 'ensure_optional_tools'):
            monkeypatch.setattr(launcher, step, lambda step=step: self.started.append(step))
        monkeypatch.setattr(mod, 'find', lambda name: '/bin/node' if name == 'node' else None)

        def start_backend():
            self.started.append('backend')
            launcher.backend = Proc(['python', 'backend/run.py'])
            launcher.procs.append(launcher.backend)
            self.up.add(self.api)

        def start_hpc():
            self.started.append('hpc')
            launcher.hpc = Proc(['python', 'backend/hpc_server.py'])
            launcher.procs.append(launcher.hpc)
            self.up.add(self.hpc)

        def start_assistant():
            self.started.append('assistant')
            launcher.assistant = Proc(['python', 'backend/assistant_server.py'])
            launcher.procs.append(launcher.assistant)
            self.up.add(self.assistant)

        def popen(cmd, cwd, log):
            self.started.append(log)
            self.up.add(self.web)
            return Proc(cmd)
        monkeypatch.setattr(launcher, 'start_backend', start_backend)
        monkeypatch.setattr(launcher, 'start_hpc', start_hpc)
        monkeypatch.setattr(launcher, 'start_assistant', start_assistant)
        monkeypatch.setattr(launcher, 'popen', popen)
        monkeypatch.setattr(mod.threading, 'Thread',
                            lambda target, daemon: SimpleNamespace(start=lambda: self.threads.append(target)))
        monkeypatch.setattr(mod.webbrowser, 'open', self.browser.append)


def test_an_app_already_running_only_opens_the_browser(mod, monkeypatch):
    launcher, said = make(mod, open_browser=True)
    world = World(mod, monkeypatch, launcher)
    world.up = {world.api, world.web}
    launcher.start()
    assert said == [('ok', 'QuDeS is already running.')]
    assert [link.split('c=')[0] for link in world.browser] == [launcher.open_link().split('c=')[0]]
    assert world.started == []


def test_a_port_taken_by_another_program_stops_the_start(mod, monkeypatch):
    launcher, _ = make(mod)
    World(mod, monkeypatch, launcher, busy={5174})
    with pytest.raises(RuntimeError, match=r'Port 5174 is used by another program.*--web-port / --api-port'):
        launcher.start()


def test_a_full_start_runs_the_hpc_server_the_assistant_host_the_backend_and_vite_then_watches_the_code(mod, monkeypatch):
    fake_time(mod, monkeypatch)
    launcher, said = make(mod, open_browser=True)
    world = World(mod, monkeypatch, launcher)
    launcher.start()
    assert world.started == ['ensure_env', 'ensure_node_modules', 'ensure_optional_tools', 'hpc', 'assistant',
                             'backend', 'frontend.log']
    assert [t for _, t in said] == ['Starting the HPC server ...', 'Starting the assistant host ...',
                                    'Starting the backend ...', 'Starting the web app ...',
                                    'Running at http://localhost:5174/ - backend restarts on code changes']
    assert said[-1][0] == 'ok'
    assert [link.split('c=')[0] for link in world.browser] == [launcher.open_link().split('c=')[0]]
    assert world.threads == [launcher.watch_code]  # a source folder: the code watcher runs
    assert launcher.which(launcher.procs[-1]) == 'frontend'


def test_an_installed_copy_has_no_code_watcher(mod, monkeypatch):
    fake_time(mod, monkeypatch)
    launcher, said = make(mod)
    launcher.dev = False
    world = World(mod, monkeypatch, launcher)
    launcher.start()
    assert said[-1] == ('ok', 'Running at http://localhost:5174/') and world.threads == []


def test_an_installed_app_serves_its_built_web_app_without_node(mod, monkeypatch, tmp_path):
    """An installed app (a VERSION file) runs backend/web_server.py on the build in frontend/dist: no npm, no Node."""
    fake_time(mod, monkeypatch)
    (tmp_path / 'app' / 'VERSION').parent.mkdir()
    (tmp_path / 'app' / 'VERSION').write_text('1.0.0')
    (tmp_path / 'frontend' / 'dist').mkdir(parents=True)
    (tmp_path / 'frontend' / 'dist' / 'index.html').write_text('<!doctype html>')
    monkeypatch.setattr(mod, 'ROOT', tmp_path / 'app')
    monkeypatch.setattr(mod, 'FRONTEND', tmp_path / 'frontend')
    monkeypatch.setattr(mod, 'venv_python', lambda: '/app/.venv/bin/python')
    launcher, said = make(mod)
    assert launcher.dev is False and launcher.built_ui is True
    world = World(mod, monkeypatch, launcher)
    commands = []
    popen = launcher.popen
    monkeypatch.setattr(launcher, 'popen', lambda cmd, cwd, log: commands.append((cmd, cwd)) or popen(cmd, cwd, log))
    monkeypatch.setattr(mod, 'find', lambda name: None)  # no Node.js on this computer
    launcher.start()
    assert world.started == ['ensure_env', 'ensure_optional_tools', 'hpc', 'assistant', 'backend',
                             'frontend.log']
    assert commands == [(['/app/.venv/bin/python', tmp_path / 'app' / 'backend' / 'web_server.py'], tmp_path / 'app')]
    assert said[-1] == ('ok', 'Running at http://localhost:5174/')
    assert launcher.which(launcher.procs[-1]) == 'frontend'  # its log is frontend.log, as Vite's was


def test_a_missing_build_says_what_to_do(mod, monkeypatch, tmp_path):
    monkeypatch.setattr(mod, 'FRONTEND', tmp_path / 'frontend')
    launcher, _ = make(mod)
    launcher.built_ui = True
    with pytest.raises(RuntimeError, match=r'not built.*npm run build.*without --built-ui'):
        launcher.ensure_built_ui()
    launcher.dev = False
    with pytest.raises(RuntimeError, match='missing from this install.*Install QuDeS again'):
        launcher.ensure_built_ui()


def test_a_source_folder_runs_vite_unless_asked_for_the_built_web_app(mod):
    assert make(mod)[0].built_ui is False  # this checkout has no VERSION file
    assert mod.Launcher(5174, 8767, False, False, print, built_ui=True).built_ui is True


def test_built_ui_reaches_the_launcher(mod, monkeypatch):
    made = []
    monkeypatch.setattr(mod, 'Launcher', lambda *a, **k: made.append(k) or (_ for _ in ()).throw(SystemExit(0)))
    for argv in (['--console'], ['--console', '--built-ui']):
        with pytest.raises(SystemExit):
            mod.main(argv)
    assert made == [{'built_ui': None}, {'built_ui': True}]


def test_servers_of_ours_still_running_are_reused_not_restarted(mod, monkeypatch):
    """The HPC server survives a crash of the launcher window: its port is busy but it answers its health URL, so it
    is no 'other program' and is not started a second time (the cluster login lives in it)."""
    fake_time(mod, monkeypatch)
    launcher, _ = make(mod)
    world = World(mod, monkeypatch, launcher, busy={8768, 8769})
    world.up |= {world.hpc, world.assistant}
    launcher.start()
    assert 'hpc' not in world.started and 'assistant' not in world.started and 'backend' in world.started
    assert world.threads == [launcher.watch_code]


def test_the_web_app_needs_node(mod, monkeypatch):
    launcher, _ = make(mod)
    World(mod, monkeypatch, launcher)
    monkeypatch.setattr(mod, 'find', lambda name: None)
    with pytest.raises(RuntimeError, match='Node.js is not installed'):
        launcher.start()


def test_a_process_that_exits_while_starting_is_named_with_its_log(mod, monkeypatch, tmp_path):
    fake_time(mod, monkeypatch)
    launcher, _ = make(mod)
    world = World(mod, monkeypatch, launcher)
    real_start_backend = launcher.start_backend

    def crashing_backend():
        real_start_backend()
        launcher.backend.rc = 1
        world.up.discard(world.api)
    monkeypatch.setattr(launcher, 'start_backend', crashing_backend)
    with pytest.raises(RuntimeError) as exc:
        launcher.start()
    assert str(exc.value) == f'The backend stopped while starting. See {tmp_path / "logs" / "backend.log"}'


def test_the_start_gives_up_after_three_minutes(mod, monkeypatch, tmp_path):
    fake_time(mod, monkeypatch, step=30.0)
    launcher, _ = make(mod)
    world = World(mod, monkeypatch, launcher)
    monkeypatch.setattr(launcher, 'popen', lambda cmd, cwd, log: Proc(cmd))  # Vite never answers
    with pytest.raises(RuntimeError, match=r'did not start within 3 minutes\. See the logs in'):
        launcher.start()
    assert world.web not in world.up


def test_closing_the_window_while_waiting_ends_the_start_quietly(mod, monkeypatch):
    fake_time(mod, monkeypatch)
    launcher, said = make(mod)
    world = World(mod, monkeypatch, launcher)

    def popen(cmd, cwd, log):
        launcher.stopping = True
        return Proc(cmd)
    monkeypatch.setattr(launcher, 'popen', popen)
    launcher.start()
    assert not said[-1][1].startswith('Running') and world.threads == []


def test_the_backend_and_hpc_server_run_their_scripts_with_the_venv_python(mod, monkeypatch):
    launcher, _ = make(mod)
    started = []
    monkeypatch.setattr(launcher, 'popen', lambda cmd, cwd, log: started.append((cmd, cwd, log)) or Proc(cmd))
    monkeypatch.setattr(mod, 'venv_python', lambda: 'py')
    launcher.start_backend()
    assert started == [(['py', mod.ROOT / 'backend' / 'run.py'], mod.ROOT, 'backend.log')]
    assert launcher.procs == [launcher.backend]
    launcher.start_assistant()
    assert started[-1] == (['py', mod.ROOT / 'backend' / 'assistant_server.py'], mod.ROOT, 'assistant.log')
    assert launcher.which(launcher.assistant) == 'assistant'


def test_the_browser_opens_only_when_asked(mod, monkeypatch):
    opened = []
    monkeypatch.setattr(mod.webbrowser, 'open', opened.append)
    monkeypatch.setattr(mod, 'WINDOWS', True)
    make(mod, open_browser=False)[0].opened()
    make(mod, open_browser=True, web=5300)[0].opened()
    assert len(opened) == 1 and opened[0].startswith('http://localhost:5300/__qudes/open?c=')
    assert mod.TOKEN not in opened[0]


# --- the browser gets the app's key ----------------------------------------------------------------------------------
# The backends answer only requests with the token and Vite's proxy adds it only for a browser with the cookie that
# /__qudes/open gives for a one-time code (frontend/qudesGate.js). On Windows the launcher opens that link; elsewhere a
# process's command line is visible to every account, so it opens a file only this account can read, which posts it.

def test_the_link_carries_a_one_time_code_never_the_token(mod, monkeypatch):
    monkeypatch.setattr(mod, 'TOKEN', 'a+b/c=')
    launcher = make(mod, web=5300)[0]
    first, second = launcher.open_link(), launcher.open_link('192.168.1.5', mod.LINK_CODE_TTL_S)
    assert first.startswith('http://localhost:5300/__qudes/open?c=')
    assert second.startswith('http://192.168.1.5:5300/__qudes/open?c=')
    assert 'a%2Bb' not in first + second and 'a+b' not in first + second
    assert first.split('c=')[1] != second.split('c=')[1]  # a fresh code each time
    expires = int(urllib.parse.parse_qs(urllib.parse.urlsplit(second).query)['c'][0].split('.')[0])
    assert abs(expires - (_time.time() + mod.LINK_CODE_TTL_S)) < 5


def test_the_code_is_signed_as_the_gate_checks_it(mod, monkeypatch):
    """The same HMAC as frontend/qudesGate.js checkCode (its test holds the same value for this token and nonce)."""
    monkeypatch.setattr(mod, 'TOKEN', 'k3y-for-this-start')
    monkeypatch.setattr(mod.secrets, 'token_urlsafe', lambda _n: 'py-nonce-1')
    assert mod.open_code(120, now=1_800_000_000) == (
        '1800000120.py-nonce-1.5993f5c8892b34a517e6963f53f80df7716dc88f797e1d71168fd40128b09f3c')


def test_off_windows_the_browser_opens_a_private_file_that_posts_the_key(mod, monkeypatch, tmp_path):
    opened, timers = [], []
    monkeypatch.setattr(mod, 'WINDOWS', False)
    monkeypatch.setattr(mod.webbrowser, 'open', opened.append)
    monkeypatch.setattr(mod.tempfile, 'mkstemp', lambda prefix, suffix: (
        os.open(tmp_path / 'open.html', os.O_WRONLY | os.O_CREAT, 0o600), str(tmp_path / 'open.html')))

    class Timer:
        def __init__(self, delay, fn):
            timers.append((delay, fn))
            self.daemon = False

        def start(self):
            pass
    monkeypatch.setattr(mod.threading, 'Timer', Timer)
    make(mod, web=5300)[0].open_app()
    page = (tmp_path / 'open.html').read_text(encoding='utf-8')
    assert opened == [(tmp_path / 'open.html').as_uri()]
    assert 'method="post" action="http://localhost:5300/__qudes/open"' in page and 'name="c" value="' in page
    assert mod.TOKEN not in page and mod.TOKEN not in opened[0]  # a one-time code, and never on a command line
    assert timers[0][0] == 120
    timers[0][1]()  # removed after the browser read it
    assert not (tmp_path / 'open.html').exists()


def test_a_403_is_another_launchers_server_not_ours(mod, monkeypatch):
    statuses = {'a': 200, 'b': 404, 'c': 403, 'd': None}
    monkeypatch.setattr(mod, 'http_status', lambda url, timeout=1.5: statuses[url])
    assert [mod.http_ok(u) for u in 'abcd'] == [True, True, False, False]


def test_servers_of_an_earlier_start_keep_their_token(mod, monkeypatch):
    monkeypatch.delenv('QUDES_TOKEN', raising=False)
    monkeypatch.setattr(mod, 'TOKEN', 'new')
    monkeypatch.setattr(mod, '_write_private', lambda path, text: path.write_text(text) or True)
    mod.token_file().write_text('old')
    seen = []

    def status(url):
        seen.append((url, mod.TOKEN))
        return 200 if mod.TOKEN == 'old' else 403
    monkeypatch.setattr(mod, 'http_status', status)
    mod.adopt_token(['hpc'])
    assert mod.TOKEN == 'old' and seen == [('hpc', 'old')]  # the surviving HPC server answers to it: kept


def test_without_servers_answering_a_start_saves_its_own_token(mod, monkeypatch):
    monkeypatch.delenv('QUDES_TOKEN', raising=False)
    monkeypatch.setattr(mod, 'TOKEN', 'new')
    monkeypatch.setattr(mod, '_write_private', lambda path, text: path.write_text(text) or True)
    mod.token_file().write_text('old')
    monkeypatch.setattr(mod, 'http_status', lambda url: None)
    mod.adopt_token(['api', 'hpc'])
    assert mod.TOKEN == 'new' and mod.token_file().read_text() == 'new'


def test_a_token_from_the_environment_is_used_as_is(mod, monkeypatch):
    monkeypatch.setenv('QUDES_TOKEN', 'given')
    monkeypatch.setattr(mod, 'TOKEN', 'given')
    monkeypatch.setattr(mod, 'http_status', lambda url: pytest.fail('nothing to ask'))
    mod.adopt_token(['api'])
    assert mod.TOKEN == 'given' and not mod.token_file().exists()


def test_the_saved_token_is_left_out_when_the_file_cannot_be_made_private(mod, monkeypatch):
    monkeypatch.setattr(mod, 'WINDOWS', True)
    monkeypatch.setenv('USERNAME', 'me')
    calls = []
    monkeypatch.setattr(mod.subprocess, 'run', lambda cmd, **kw: calls.append(cmd) or SimpleNamespace(returncode=5))
    assert mod._write_private(mod.token_file(), 'secret') is False
    assert not mod.token_file().exists()
    assert calls[0][:4] == ['icacls', str(mod.token_file()), '/inheritance:r', '/grant:r'] and calls[0][4] == 'me:F'
    monkeypatch.setattr(mod.subprocess, 'run', lambda cmd, **kw: SimpleNamespace(returncode=0))
    assert mod._write_private(mod.token_file(), 'secret') is True and mod.token_file().read_text() == 'secret'


# --- killing a process tree ------------------------------------------------------------------------------------------

def test_a_finished_process_is_not_killed(mod, monkeypatch):
    runs = []
    monkeypatch.setattr(mod.subprocess, 'run', lambda *a, **k: runs.append(a))
    make(mod)[0]._kill(Proc(['x'], rc=0))
    assert runs == []


def test_on_windows_the_whole_process_tree_is_killed(mod, monkeypatch):
    monkeypatch.setattr(mod, 'WINDOWS', True)
    monkeypatch.setattr(mod.subprocess, 'CREATE_NO_WINDOW', 0x08000000, raising=False)  # faking Windows on any OS
    monkeypatch.setattr(mod.subprocess, 'CREATE_NEW_PROCESS_GROUP', 0x200, raising=False)
    runs = []
    monkeypatch.setattr(mod.subprocess, 'run', lambda cmd, **k: runs.append((cmd, k)))
    p = Proc(['x'])
    make(mod)[0]._kill(p)
    (cmd, kw), = runs
    assert cmd == ['taskkill', '/T', '/F', '/PID', str(p.pid)] and kw['capture_output'] is True


def test_elsewhere_the_process_group_gets_sigterm_and_errors_are_ignored(mod, monkeypatch):
    monkeypatch.setattr(mod, 'WINDOWS', False)
    sent = []

    def killpg(pid, sig):
        sent.append((pid, sig))
        raise ProcessLookupError(pid)
    monkeypatch.setattr(mod.os, 'killpg', killpg, raising=False)
    p = Proc(['x'])
    make(mod)[0]._kill(p)  # an already-gone group does not raise
    assert sent == [(p.pid, mod.signal.SIGTERM)]


# --- restarting the backend on code changes --------------------------------------------------------------------------

def _http_error(code):
    import urllib.error

    return urllib.error.HTTPError('http://x', code, 'err', {}, None)


@pytest.mark.parametrize('body, jobs', [
    (b'{"busy": false, "jobs": []}', []),
    (b'{"busy": true, "jobs": [{"kind": "palace-local", "label": "Local Palace run (D:/run)"}, {"kind": "mesh"}]}',
     ['Local Palace run (D:/run)', 'mesh']),
    (b'{"busy": true, "jobs": []}', ['a background job']),
    (b'null', None), (b'', None), (b'{"jobs": []}', None),  # no clear answer
    (TimeoutError('timed out'), None), (OSError('backend restarting'), None), (500, None), (403, None)])
def test_the_busy_jobs_come_from_the_backend_and_anything_unclear_is_no_answer(mod, monkeypatch, body, jobs):
    def urlopen(req, timeout):
        assert req.full_url == 'http://127.0.0.1:8767/api/jobs/busy' and timeout == 5
        assert req.get_header('X-qudes-token') == mod.TOKEN  # the backend's LocalGuard needs the launch token
        if isinstance(body, int):
            raise _http_error(body)
        if isinstance(body, Exception):
            raise body
        return Resp(200, body)
    monkeypatch.setattr(mod.urllib.request, 'urlopen', urlopen)
    assert make(mod)[0]._busy_jobs() == jobs


def test_a_missing_busy_route_is_no_answer(mod, monkeypatch):
    asked = []

    def urlopen(req, timeout):
        asked.append(req.full_url)
        raise _http_error(404)
    monkeypatch.setattr(mod.urllib.request, 'urlopen', urlopen)
    assert make(mod)[0]._busy_jobs() is None
    assert asked == ['http://127.0.0.1:8767/api/jobs/busy']


def test_no_answer_holds_the_restart_until_the_backend_is_gone_or_two_minutes_pass(mod, monkeypatch):
    launcher, _ = make(mod)
    clock = {'t': 0.0}
    monkeypatch.setattr(mod, 'time', SimpleNamespace(time=lambda: clock['t'], sleep=lambda s: None))
    answers = {'v': None}
    monkeypatch.setattr(launcher, '_busy_jobs', lambda: answers['v'])
    launcher.backend = Proc(['python', 'backend/run.py'])
    wait = {}
    assert launcher._restart_blockers(wait) == ['the backend, which is not answering']  # a timeout is not "idle"
    clock['t'] = 119.0
    assert launcher._restart_blockers(wait) != []
    answers['v'] = ['Local Palace run']  # it answers again: the jobs it names hold the restart, the clock starts over
    assert launcher._restart_blockers(wait) == ['Local Palace run'] and wait == {}
    answers['v'] = None
    clock['t'] = 200.0
    assert launcher._restart_blockers(wait) != []
    clock['t'] = 320.0  # unreachable for two minutes: it has likely crashed or hangs, so the restart goes ahead
    assert launcher._restart_blockers(wait) == []
    clock['t'] = 321.0
    assert launcher._restart_blockers(wait) != []
    launcher.backend.rc = 1  # the process has exited: nothing left to cut short
    assert launcher._restart_blockers(wait) == []
    answers['v'] = []  # only an explicit "nothing running" restarts a live backend at once
    launcher.backend.rc = None
    assert launcher._restart_blockers({}) == []


def test_the_code_watcher_waits_for_saves_to_settle_and_for_every_running_job(mod, monkeypatch, tmp_path):
    """Ticks: 1 a backend file is saved; 2 a Palace run and a mesh are running (told); 3 the same (not told again);
    4 only the Palace run (told); 5 nothing -> one restart. A change to HPC-server code at tick 6 is only announced.
    What held the restart is also written to launcher.log."""
    launcher, said = make(mod)
    tick = {'n': 0}
    restarts = []

    def sleep(s):
        tick['n'] += 1
        if tick['n'] >= 7:
            launcher.stopping = True
    monkeypatch.setattr(mod, 'time', SimpleNamespace(time=lambda: float(tick['n']), sleep=sleep,
                                                     strftime=_time.strftime))
    monkeypatch.setattr(launcher, '_code_stamp', lambda part='backend': {
        'hpc': {'hpc': tick['n'] >= 6}, 'assistant': {}}.get(part, {'main.py': tick['n'] >= 1}))
    busy = {2: ['Local Palace run', 'Gmsh meshing'], 3: ['Local Palace run', 'Gmsh meshing'], 4: ['Local Palace run']}
    monkeypatch.setattr(launcher, '_busy_jobs', lambda: busy.get(tick['n'], []))
    monkeypatch.setattr(launcher, 'restart_backend', lambda: restarts.append(tick['n']))
    launcher.watch_code()
    assert restarts == [5]
    assert [t for _, t in said] == [
        'Backend code changed - it restarts when this finishes: Local Palace run; Gmsh meshing.',
        'Backend code changed - it restarts when this finishes: Local Palace run.',
        'HPC code changed - it is used after the app is restarted (restarting the HPC server ends the cluster login, '
        'so it is never done automatically).']
    logged = (tmp_path / 'logs' / 'launcher.log').read_text(encoding='utf-8')
    assert 'Local Palace run; Gmsh meshing' in logged and logged.count('\n') == 2


def test_assistant_code_restarts_the_host_once_no_chat_is_busy(mod, monkeypatch):
    """Ticks: 1 terminal.py is saved; 2 the saves settle but a chat is working (told once); 3 still; 4 none is ->
    one restart of the host, none of the backend."""
    launcher, said = make(mod)
    tick = {'n': 0}
    restarts = []

    def sleep(s):
        tick['n'] += 1
        if tick['n'] >= 6:
            launcher.stopping = True
    monkeypatch.setattr(mod, 'time', SimpleNamespace(time=lambda: float(tick['n']), sleep=sleep))
    monkeypatch.setattr(launcher, '_code_stamp', lambda part='backend': (
        {'terminal.py': tick['n'] >= 1} if part == 'assistant' else {}))
    monkeypatch.setattr(launcher, '_chats_busy', lambda: tick['n'] in (2, 3))
    monkeypatch.setattr(launcher, 'restart_assistant', lambda: restarts.append(tick['n']))
    monkeypatch.setattr(launcher, 'restart_backend', lambda: restarts.append('backend'))
    launcher.watch_code()
    assert restarts == [4]
    assert [t for _, t in said] == ['Assistant code changed - the chats restart when none is busy.']


def test_the_live_files_restart_nothing_and_the_host_files_only_the_host(mod):
    parts = {rel: mod.Launcher._part(mod.ROOT / rel) for rel in (
        'backend/services/assistant/claude_code.py', 'backend/services/assistant/statusline.py',
        'backend/services/assistant/terminal.py', 'backend/assistant_server.py', 'backend/services/assistant/mcp.py')}
    assert parts == {'backend/services/assistant/claude_code.py': 'live', 'backend/services/assistant/statusline.py': 'live',
                     'backend/services/assistant/terminal.py': 'assistant', 'backend/assistant_server.py': 'assistant',
                     'backend/services/assistant/mcp.py': 'backend'}  # the MCP server lives in the backend


@pytest.mark.parametrize('body, busy', [(b'{"ok": true, "sessions": 2, "busy": 1}', True),
                                        (b'{"ok": true, "sessions": 2, "busy": 0}', False),
                                        (OSError('not running'), False)])
def test_the_chats_are_busy_when_the_host_says_so(mod, monkeypatch, body, busy):
    def urlopen(req, timeout):
        assert req.full_url == 'http://127.0.0.1:8769/api/assistant-server/health'
        assert req.get_header('X-qudes-token') == mod.TOKEN
        if isinstance(body, Exception):
            raise body
        return Resp(200, body)
    monkeypatch.setattr(mod.urllib.request, 'urlopen', urlopen)
    assert make(mod)[0]._chats_busy() is busy


def test_a_host_restart_asks_it_to_stop_its_chats_first_then_starts_a_new_one(mod, monkeypatch):
    fake_time(mod, monkeypatch, step=1.0)
    launcher, said = make(mod)
    old = Proc(['python', 'backend/assistant_server.py'])
    launcher.assistant = old
    launcher.procs = [old]
    order, during = [], []

    def urlopen(req, timeout):
        order.append(('POST', req.full_url))
        return Resp(200, b'{"ok": true}')
    monkeypatch.setattr(mod.urllib.request, 'urlopen', urlopen)
    monkeypatch.setattr(launcher, '_kill', lambda p: order.append(('kill', p)))

    def start_assistant():
        during.append(launcher.assistant_restarting)
        launcher.assistant = Proc(['python', 'backend/assistant_server.py'])
        launcher.procs.append(launcher.assistant)
    monkeypatch.setattr(launcher, 'start_assistant', start_assistant)
    answers = iter([False, True])
    monkeypatch.setattr(mod, 'http_ok', lambda url: next(answers))
    launcher.restart_assistant()
    assert order == [('POST', 'http://127.0.0.1:8769/api/assistant-server/stop'), ('kill', old)]
    assert launcher.procs == [launcher.assistant] and during == [True] and launcher.assistant_restarting is False
    assert said[-1][0] == 'ok' and 'assistant restarted for code changes at' in said[-1][1]


def test_a_host_that_does_not_come_back_says_to_fix_and_save_again(mod, monkeypatch, tmp_path):
    fake_time(mod, monkeypatch, step=1.0)
    launcher, said = make(mod)
    monkeypatch.setattr(launcher, 'start_assistant',
                        lambda: setattr(launcher, 'assistant', Proc(['python', 'backend/assistant_server.py'], rc=1)))
    monkeypatch.setattr(mod, 'http_ok', lambda url: False)
    launcher.restart_assistant()
    kind, text = said[-1]
    assert kind == 'error' and 'a syntax error?' in text and str(tmp_path / 'logs' / 'assistant.log') in text
    launcher.dev = True
    launcher.procs = [launcher.assistant]
    assert launcher.watch() is None  # left to the next save, not the end of the app


def test_a_restart_kills_the_old_backend_and_waits_for_the_new_one(mod, monkeypatch, tmp_path):
    fake_time(mod, monkeypatch, step=1.0)
    launcher, said = make(mod)
    old = Proc(['python', 'backend/run.py'], wait_error=subprocess.TimeoutExpired('x', 15))
    launcher.backend = old
    launcher.procs = [old]
    killed, during = [], []
    monkeypatch.setattr(launcher, '_kill', killed.append)

    def start_backend():
        during.append(launcher.restarting)
        launcher.backend = Proc(['python', 'backend/run.py'])
        launcher.procs.append(launcher.backend)
    monkeypatch.setattr(launcher, 'start_backend', start_backend)
    answers = iter([False, True])
    monkeypatch.setattr(mod, 'http_ok', lambda url: next(answers))
    launcher.restart_backend()
    assert killed == [old] and old.waited == [15] and old not in launcher.procs
    assert launcher.procs == [launcher.backend] and during == [True] and launcher.restarting is False
    assert said[0] == ('info', 'Backend code changed - restarting the backend ...')
    assert said[-1][0] == 'ok' and 'backend restarted for code changes at' in said[-1][1]


def test_a_backend_that_does_not_come_back_says_to_fix_and_save_again(mod, monkeypatch, tmp_path):
    fake_time(mod, monkeypatch, step=1.0)
    launcher, said = make(mod)
    monkeypatch.setattr(launcher, 'start_backend',
                        lambda: setattr(launcher, 'backend', Proc(['python', 'backend/run.py'], rc=1)))
    monkeypatch.setattr(mod, 'http_ok', lambda url: False)
    launcher.restart_backend()  # no old backend (it had been started outside the launcher)
    kind, text = said[-1]
    assert kind == 'error' and 'a syntax error?' in text and str(tmp_path / 'logs' / 'backend.log') in text
    assert launcher.restarting is False


# --- watching and stopping -------------------------------------------------------------------------------------------

def test_watch_names_the_first_process_that_stopped(mod):
    launcher, _ = make(mod)
    launcher.dev = False
    hpc, web = Proc(['py', 'backend/hpc_server.py']), Proc(['node', 'vite.js'])
    launcher.backend = Proc(['py', 'backend/run.py'])
    launcher.procs = [hpc, launcher.backend, web]
    assert launcher.watch() is None
    web.rc = 1
    assert launcher.watch() == 'frontend'
    launcher.backend.rc = 1
    assert launcher.watch() == 'backend'  # installed copy: a dead backend is a dead app


def test_a_dead_backend_is_left_to_the_next_save_in_a_source_folder_or_while_restarting(mod):
    launcher, _ = make(mod)
    launcher.backend = Proc(['py', 'backend/run.py'], rc=1)
    launcher.procs = [launcher.backend]
    launcher.dev = True
    assert launcher.watch() is None
    launcher.dev, launcher.restarting = False, True
    assert launcher.watch() is None


def test_stop_kills_every_running_tree_on_windows_and_forgets_them(mod, monkeypatch):
    monkeypatch.setattr(mod, 'WINDOWS', True)
    monkeypatch.setattr(mod.subprocess, 'CREATE_NO_WINDOW', 0x08000000, raising=False)  # faking Windows on any OS
    monkeypatch.setattr(mod.subprocess, 'CREATE_NEW_PROCESS_GROUP', 0x200, raising=False)
    runs = []
    monkeypatch.setattr(mod.subprocess, 'run', lambda cmd, **k: runs.append(cmd))
    launcher, _ = make(mod)
    alive, done = Proc(['a']), Proc(['b'], rc=0)
    launcher.procs = [alive, done]
    launcher.stop()
    assert runs == [['taskkill', '/T', '/F', '/PID', str(alive.pid)]]
    assert alive.waited == [10] and done.waited == [10] and launcher.procs == [] and launcher.stopping is True


def test_stop_elsewhere_sends_sigterm_then_sigkill_to_a_group_that_does_not_exit(mod, monkeypatch):
    monkeypatch.setattr(mod, 'WINDOWS', False)
    sent = []
    monkeypatch.setattr(mod.os, 'killpg', lambda pid, sig: sent.append((pid, sig)), raising=False)
    monkeypatch.setattr(mod.signal, 'SIGKILL', 9, raising=False)
    launcher, _ = make(mod)
    stuck = Proc(['a'], wait_error=subprocess.TimeoutExpired('a', 10))
    launcher.procs = [stuck]
    launcher.stop()
    assert sent == [(stuck.pid, mod.signal.SIGTERM), (stuck.pid, 9)] and launcher.procs == []


def test_restart_backend_asked_for_waits_for_the_running_jobs_then_restarts(mod, monkeypatch):
    launcher, said = make(mod)
    monkeypatch.setattr(mod, 'threading', SimpleNamespace(Thread=lambda target, daemon: SimpleNamespace(start=target),
                                                          Lock=mod.threading.Lock))
    monkeypatch.setattr(mod.time, 'sleep', lambda s: None)
    jobs = iter([['Local Palace run'], None, []])  # a job; no answer (still busy); nothing running
    monkeypatch.setattr(launcher, '_busy_jobs', lambda: next(jobs))
    done = []
    monkeypatch.setattr(launcher, 'restart_backend', lambda manual=False: done.append(manual))
    launcher.request_restart(now=False)
    assert done == [True] and launcher.restart_pending is False
    assert [t for _, t in said] == ['Restart backend - it restarts when this finishes: Local Palace run.',
                                    'Restart backend - it restarts when this finishes: the backend, which is not '
                                    'answering.']
    launcher.request_restart(now=True)  # now: no waiting
    assert done == [True, True]


def test_a_restart_asked_for_says_so(mod, monkeypatch, tmp_path):
    fake_time(mod, monkeypatch, step=1.0)
    launcher, said = make(mod)
    monkeypatch.setattr(launcher, '_kill', lambda p: None)
    monkeypatch.setattr(launcher, 'start_backend', lambda: setattr(launcher, 'backend', Proc(['python', 'backend/run.py'])))
    monkeypatch.setattr(mod, 'http_ok', lambda url: True)
    launcher.restart_backend(manual=True)
    assert said[0] == ('info', 'Restarting the backend ...')
    assert said[-1][0] == 'ok' and ' - backend restarted at ' in said[-1][1]
