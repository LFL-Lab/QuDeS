"""Desktop launcher for QuDeS: starts the FastAPI backend,
the HPC server, the assistant host and the web server, opens the app in the default browser, and shows a
small window while they run - closing it (or Quit) stops them all.

    <venv python> launcher/launcher.py [--setup] [--no-browser]
        [--web-port 5174] [--api-port 8767] [--console] [--use-this-python] [--built-ui]

The web server of an installed app (a VERSION file, which the installers add) is backend/web_server.py: it serves the
built web app in frontend/dist and needs no Node.js. A source folder runs the Vite dev server instead, which rebuilds
the page on every saved change; --built-ui runs the installed app's server there too (after `npm run build`).

--use-this-python (or QUDES_APP_PYTHON=<python>) runs the app with an environment set up by conda or pip instead of the
project's .venv; that environment is then the user's to keep up to date (requirements/app.txt).

What the desktop shortcut (Windows) and the .app bundle (macOS) run. Stdlib
only, so it also runs before the project environment exists: with --setup
(the macOS app) a missing or out-of-date .venv is created with `uv sync` (and,
in a source folder, the frontend's node_modules with `npm ci`), with progress
in the window.

If the app is already running on those ports, it just opens the browser.

Four processes run: the backend, the HPC server (backend/hpc_server.py: the
one that holds the cluster login, so restarting the backend never logs the user
out of the HPC), the assistant host (backend/assistant_server.py: the sidebar's
Claude Code chats, so restarting the backend never cuts them off) and the web server. The
HPC server is not restarted on code changes - only when the app is restarted.
The assistant host is restarted when its own code changes, once no chat is busy,
and the open tabs reopen their chats resumed (claude_code.py and statusline.py
need no restart: the host reloads the one, Claude Code runs the other fresh).
The window's Restart backend restarts the backend alone (asking first when a
background job is running), keeping the cluster login and the chats.

Run from a source folder (no VERSION file - the installers add one), it
restarts the backend itself when a backend .py file changes - after the
backend's background jobs (AEDT, local Palace, meshing, the modules' jobs,
downloads: GET /api/jobs/busy, backend/api/jobs.py) have finished - and Vite
reloads the frontend.
(uvicorn's own reload can't be used: on Windows it stops its server
process with Ctrl+C, which never reaches a process without a console, so
it hangs after the first change and keeps serving the old code.)
"""
from __future__ import annotations

import argparse
import hashlib
import hmac
import json
import os
import queue
import secrets
import shutil
import signal
import subprocess
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
import webbrowser
from pathlib import Path

APP_NAME = 'QuDeS'
ROOT = Path(__file__).resolve().parents[1]  # the project (pyproject.toml, backend/, frontend/)
FRONTEND = ROOT / 'frontend'
# Names the Python of a conda or pip environment that runs the app instead of the project's .venv.
APP_PYTHON_ENV = 'QUDES_APP_PYTHON'
WINDOWS = sys.platform == 'win32'
MACOS = sys.platform == 'darwin'
# Programs started from a desktop icon don't get the shell's PATH (macOS
# especially): look in the usual install places too.
EXTRA_PATH = ([Path(os.environ.get('ProgramFiles', r'C:\Program Files')) / 'nodejs',
               Path.home() / '.local' / 'bin', Path.home() / '.cargo' / 'bin']
              if WINDOWS else
              [Path.home() / '.local' / 'bin', Path.home() / '.cargo' / 'bin', Path('/opt/homebrew/bin'),
               Path('/usr/local/bin'), Path.home() / '.volta' / 'bin'])


def log_dir() -> Path:
    # in the app folder, like everything else of the app (backend/services/app_paths.py)
    base = Path(os.environ.get('QUDES_DATA_DIR') or ROOT / 'user_data') / 'logs'
    base.mkdir(parents=True, exist_ok=True)
    return base


LOG_ROTATE_BYTES = 5 * 1024 * 1024


def rotate_log(path: Path, limit: int = LOG_ROTATE_BYTES) -> None:
    """A log over `limit` bytes becomes <name>.1 (replacing the older .1) before a process starts writing to it, so the
    logs do not grow without end."""
    try:
        if path.stat().st_size > limit:
            os.replace(path, path.with_name(path.name + '.1'))
    except OSError:
        pass  # no log yet, or still open in a process from an earlier start (Windows): it is rotated next time


def find(name: str) -> str | None:
    exe = shutil.which(name)
    if exe:
        return exe
    for d in EXTRA_PATH:
        for cand in ([d / f'{name}.exe', d / f'{name}.cmd'] if WINDOWS else [d / name]):
            if cand.is_file():
                return str(cand)
    # nvm installs (macOS / Linux): newest node first.
    nvm = Path.home() / '.nvm' / 'versions' / 'node'
    if not WINDOWS and nvm.is_dir():
        for v in sorted(nvm.iterdir(), reverse=True):
            if (v / 'bin' / name).is_file():
                return str(v / 'bin' / name)
    return None


def app_python() -> Path | None:
    """Return the interpreter set with QUDES_APP_PYTHON (a conda or pip environment), or None to use .venv.

    ``--use-this-python`` sets it to the interpreter running the launcher.
    """
    chosen = os.environ.get(APP_PYTHON_ENV, '').strip()
    return Path(chosen) if chosen else None


def venv_python(console: bool = True) -> Path:
    """Return the interpreter that runs the app: QUDES_APP_PYTHON when set, else the project's .venv."""
    chosen = app_python()
    if chosen is not None:
        windowless = chosen.with_name('pythonw.exe')
        return windowless if WINDOWS and not console and windowless.is_file() else chosen
    if WINDOWS:
        return ROOT / '.venv' / 'Scripts' / ('python.exe' if console else 'pythonw.exe')
    return ROOT / '.venv' / 'bin' / 'python'


# A secret made at each start of the app: the backends (main, HPC, assistant) serve only requests that carry it
# (backend/services/local_guard.py). The web server's proxy adds it only for the browser this launcher opened (a
# cookie it gets from OPEN_PATH: frontend/qudesGate.js for Vite, backend/web_server.py for the built web app), so
# another account on this computer or a page from another local port cannot use them. The same one for the whole run
# (backend restarts included).
TOKEN = os.environ.get('QUDES_TOKEN') or secrets.token_urlsafe(32)
TOKEN_HEADER = 'X-QuDeS-Token'
OPEN_PATH = '/__qudes/open'  # gives the browser the cookie (frontend/qudesGate.js)
# How long the code in an open link lasts (seconds): the launcher's own Open in browser, and Copy link for another
# device, which has to be pasted there first. qudesGate.js takes at most 900 s.
OPEN_CODE_TTL_S = 120
LINK_CODE_TTL_S = 600


def open_code(ttl_s: float = OPEN_CODE_TTL_S, now: float | None = None) -> str:
    """A code that lets one browser in once: ``<expiry>.<nonce>.<HMAC-SHA256 of both, keyed with TOKEN>``.

    The link and the browser's history hold this, never the token: it opens the app once (qudesGate.js remembers its
    nonce) and only until it expires.
    """
    expires = int((time.time() if now is None else now) + ttl_s)
    nonce = secrets.token_urlsafe(12)
    mac = hmac.new(TOKEN.encode(), f'qudes-open:{expires}.{nonce}'.encode(), hashlib.sha256).hexdigest()
    return f'{expires}.{nonce}.{mac}'


def local_request(url: str, method: str = 'GET') -> urllib.request.Request:
    """A request to one of the app's own servers, carrying the token."""
    return urllib.request.Request(url, method=method, headers={TOKEN_HEADER: TOKEN})


def http_status(url: str, timeout: float = 1.5) -> int | None:
    """The HTTP status a server of the app answers with (None: nothing answers)."""
    try:
        with urllib.request.urlopen(local_request(url), timeout=timeout) as r:
            return r.status
    except urllib.error.HTTPError as exc:
        return exc.code
    except Exception:
        return None


def http_ok(url: str, timeout: float = 1.5) -> bool:
    """It answers this launcher. A 403 is a server of an app started by another launcher (another token)."""
    status = http_status(url, timeout)
    return status is not None and 200 <= status < 500 and status != 403


def token_file() -> Path:
    """The running app's token, readable by this account only: a launcher started while servers of an earlier start
    still run (the app open in another launcher window, an HPC server that outlived a closed window) uses theirs."""
    return log_dir().parent / '.launch-token'


def _write_private(path: Path, text: str) -> bool:
    """Write a file only this account can read. False (and no file) when that cannot be ensured."""
    try:
        path.unlink(missing_ok=True)
        if WINDOWS:
            user = os.environ.get('USERNAME', '')
            path.write_text('', encoding='utf-8')
            done = user and subprocess.run(
                ['icacls', str(path), '/inheritance:r', '/grant:r', f'{user}:F'], capture_output=True,
                creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0)).returncode == 0
            if not done:
                path.unlink(missing_ok=True)
                return False
            path.write_text(text, encoding='utf-8')
        else:
            with os.fdopen(os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), 'w', encoding='utf-8') as f:
                f.write(text)
        return True
    except OSError:
        return False


def adopt_token(health_urls) -> None:
    """Use the saved token while a server of an earlier start answers to it; otherwise save this start's own."""
    global TOKEN
    if os.environ.get('QUDES_TOKEN'):
        return
    try:
        saved = token_file().read_text(encoding='utf-8').strip()
    except OSError:
        saved = ''
    if saved and saved != TOKEN:
        own, TOKEN = TOKEN, saved
        if any(http_status(url) not in (None, 403) for url in health_urls):
            return
        TOKEN = own
    _write_private(token_file(), TOKEN)


def lan_address() -> str:
    """This computer's address on the network (for the Copy link button with QUDES_LAN=1)."""
    import socket

    try:
        with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as s:
            s.connect(('192.0.2.1', 9))  # sends nothing: only picks the interface that leads out
            return s.getsockname()[0]
    except OSError:
        return socket.gethostname()


def port_busy(port: int) -> bool:
    import socket

    with socket.socket() as s:
        s.settimeout(0.5)
        return s.connect_ex(('127.0.0.1', port)) == 0


def _hash(path: Path) -> str:
    try:
        return hashlib.sha256(path.read_bytes()).hexdigest()[:16]
    except OSError:
        return ''


class Launcher:
    def __init__(self, web_port: int, api_port: int, setup: bool, open_browser: bool, status,
                 built_ui: bool | None = None):
        self.web_port, self.api_port = web_port, api_port
        self.hpc_port = api_port + 1  # the HPC server (holds the cluster login)
        self.assistant_port = api_port + 2  # the assistant host (runs the sidebar's Claude Code chats)
        self.setup, self.open_browser = setup, open_browser
        self.status = status  # status(text, kind='info'|'ok'|'error')
        self.procs: list[subprocess.Popen] = []
        self.logs = log_dir()
        self.url = f'http://localhost:{web_port}/'
        self.stopping = False
        self.dev = not (ROOT / 'VERSION').is_file()  # a source folder being edited
        # The built web app and backend/web_server.py (an installed app, or --built-ui), else the Vite dev server.
        self.built_ui = (not self.dev) if built_ui is None else built_ui
        self.backend: subprocess.Popen | None = None
        self.hpc: subprocess.Popen | None = None
        self.assistant: subprocess.Popen | None = None
        self._restart_lock = threading.Lock()
        self.restart_pending = False  # a Restart backend asked for and not done yet
        self.restarting = False
        self.assistant_restarting = False
        self.running = False  # the app is up ("Running at" said)

    # -- helpers -----------------------------------------------------------
    def env(self) -> dict:
        env = dict(os.environ)
        env['PATH'] = os.pathsep.join([env.get('PATH', '')] + [str(p) for p in EXTRA_PATH if p.is_dir()])
        env['PYTHONPATH'] = str(ROOT)
        env['ANSYS_SIM_WEB_PORT'] = str(self.api_port)
        # Tells the backend to leave the HPC routes to the HPC server, and the web server where to send them.
        env['ANSYS_SIM_HPC_PORT'] = str(self.hpc_port)
        # ... and the sidebar's Claude Code sessions to the assistant host.
        env['ANSYS_SIM_ASSISTANT_PORT'] = str(self.assistant_port)
        env['ANSYS_SIM_WEB_HOST'] = '127.0.0.1'  # only the web server's proxy talks to it
        # Never uvicorn's reload (see the module docstring): watch_code()
        # restarts the backend on code changes instead.
        env['ANSYS_SIM_WEB_RELOAD'] = '0'
        env['QUDES_TOKEN'] = TOKEN  # the backends require it, the web server's proxy sends it
        env['QUDES_WEB_PORT'] = str(self.web_port)
        env['PYTHONUNBUFFERED'] = '1'
        env.pop('VIRTUAL_ENV', None)
        # Temp files of the backend, the web server and everything they start (AEDT, gmsh, Julia) stay in the app
        # folder, as backend/services/app_paths.py's use_app_temp does.
        tmp = Path(os.environ.get('QUDES_DATA_DIR') or ROOT / 'user_data') / 'tmp'
        tmp.mkdir(parents=True, exist_ok=True)
        env['TMP'] = env['TEMP'] = env['TMPDIR'] = str(tmp)
        # The installer keeps Julia's packages in the install folder (not the user profile, which may be on a full
        # drive); the backend's Julia workers (DeviceLayout.jl, JosephsonCircuits.jl) must find them there.
        depot = ROOT / 'tools' / 'julia-depot'
        if depot.is_dir() and 'JULIA_DEPOT_PATH' not in env:
            env['JULIA_DEPOT_PATH'] = str(depot)
        return env

    def popen(self, cmd: list[str], cwd: Path, log_name: str) -> subprocess.Popen:
        rotate_log(self.logs / log_name)
        log = open(self.logs / log_name, 'a', encoding='utf-8', errors='replace')
        try:
            log.write(f'\n===== {time.strftime("%Y-%m-%d %H:%M:%S")}  {" ".join(map(str, cmd))}\n')
            log.flush()
            kw = {}
            if WINDOWS:
                kw['creationflags'] = subprocess.CREATE_NO_WINDOW | subprocess.CREATE_NEW_PROCESS_GROUP
            else:
                kw['start_new_session'] = True
            return subprocess.Popen([str(c) for c in cmd], cwd=str(cwd), env=self.env(), stdout=log,
                                    stderr=subprocess.STDOUT, stdin=subprocess.DEVNULL, **kw)
        finally:
            # the child writes through its own copy of the handle; keeping ours open would leak one per (re)start and,
            # on Windows, stop rotate_log from renaming the file at the next restart
            log.close()

    def run_step(self, what: str, cmd: list[str], cwd: Path, log_name: str) -> None:
        self.status(f'{what} ... (first start can take several minutes)')
        p = self.popen(cmd, cwd, log_name)
        self.procs.append(p)
        rc = p.wait()
        self.procs.remove(p)
        if self.stopping:
            raise SystemExit(0)
        if rc != 0:
            raise RuntimeError(f'{what} failed (exit {rc}). See {self.logs / log_name}')

    # -- setup -------------------------------------------------------------
    def ensure_env(self) -> None:
        chosen = app_python()
        if chosen is not None:
            # A conda or pip environment the user set up and keeps up to date (README, "From source").
            if not chosen.is_file():
                raise RuntimeError(f'{APP_PYTHON_ENV} names {chosen}, which does not exist.')
            return
        stamp = ROOT / '.venv' / '.lock-hash'
        want = _hash(ROOT / 'uv.lock')
        have = stamp.read_text().strip() if stamp.is_file() else None
        if venv_python().is_file() and (not self.setup or have in (None, want)):
            return
        if not self.setup:
            raise RuntimeError(f'The Python environment is missing ({ROOT / ".venv"}). Reinstall the app, or run '
                               f'"uv sync" in {ROOT}.')
        uv = find('uv')
        if not uv:
            raise RuntimeError('uv is not installed. Install it (https://docs.astral.sh/uv/) and start the app again.')
        if not find('git'):
            raise RuntimeError('git is needed to fetch Qiskit Metal, pyEPR and SQuADDS. Install git (macOS: '
                               '"xcode-select --install") and start the app again.')
        # An installed app leaves out the default dependency groups (tests, pre-commit, the trame viewer), which it
        # does not use; a source folder is for development and keeps them.
        groups = [] if self.dev else ['--no-default-groups']
        self.run_step('Setting up the Python environment (uv sync)', [uv, 'sync', '--frozen', *groups], ROOT,
                      'setup.log')
        stamp.write_text(want)

    def ensure_built_ui(self) -> None:
        """The built web app must be there: an installer brings it, a source folder makes it with `npm run build`."""
        if (FRONTEND / 'dist' / 'index.html').is_file():
            return
        if self.dev:
            raise RuntimeError('The web app is not built (frontend/dist is missing). Run `npm run build` in frontend, '
                               'or start without --built-ui.')
        raise RuntimeError(f'The web app is missing from this install (frontend/dist). Install {APP_NAME} again.')

    def ensure_node_modules(self) -> None:
        vite = FRONTEND / 'node_modules' / 'vite' / 'bin' / 'vite.js'
        stamp = FRONTEND / 'node_modules' / '.lock-hash'
        want = _hash(FRONTEND / 'package-lock.json')
        have = stamp.read_text().strip() if stamp.is_file() else None
        if vite.is_file() and have in (None, want):
            return
        npm = find('npm')
        if not npm:
            raise RuntimeError('Node.js is not installed (npm not found). Install the LTS from https://nodejs.org '
                               'and start the app again.')
        self.run_step('Installing the web app (npm ci)', [npm, 'ci', '--no-audit', '--no-fund'], FRONTEND,
                      'setup.log')
        stamp.write_text(want)

    def ensure_claude_code(self) -> None:
        """Claude Code for the Assistant panel (tools/claude_code, pinned by its package-lock.json). Optional: a failure
        is logged, never stops the app - the panel then says how to retry."""
        folder = ROOT / 'tools' / 'claude_code'
        lock = folder / 'package-lock.json'
        if not lock.is_file():
            return
        stamp = folder / 'node_modules' / '.lock-hash'
        want = _hash(lock)
        if stamp.is_file() and stamp.read_text().strip() == want:
            return
        npm = find('npm')
        if not npm:
            return
        try:
            self.run_step('Installing Claude Code for the Assistant (npm ci)', [npm, 'ci', '--no-audit', '--no-fund'], folder, 'setup.log')
            stamp.write_text(want)
        except Exception as exc:  # noqa: BLE001 - the app runs without it
            self.status(f'Claude Code could not be installed ({exc}); the Assistant panel stays off.')

    def ensure_layout_tools(self) -> None:
        """gdswell / gdsfactory / DeviceLayout.jl for the Design tab (launcher/layout_setup.py). Optional: a failure
        is logged and shown, never stops the app."""
        if not self.setup:
            return
        sys.path.insert(0, str(Path(__file__).resolve().parent))
        try:
            import layout_setup

            self.status('Setting up the design, mesh and schematic tools ...')
            lines: list[str] = []
            problems = layout_setup.ensure_all(ROOT, find('uv'), lines.append)
            (self.logs / 'layout_setup.log').write_text('\n'.join(lines + problems), encoding='utf-8')
            if problems:
                self.status('Some design tools could not be set up (the app still works): ' + problems[0], 'info')
        except Exception as exc:  # noqa: BLE001 - optional step
            self.status(f'Design tools setup skipped: {exc}', 'info')

    # -- run ---------------------------------------------------------------
    def running_text(self) -> str:
        return f'Running at {self.url}' + (' - backend restarts on code changes' if self.dev else '')

    def start(self) -> None:
        api = f'http://127.0.0.1:{self.api_port}/api/health'
        hpc_api = f'http://127.0.0.1:{self.hpc_port}/api/hpc-server/health'
        assistant_api = f'http://127.0.0.1:{self.assistant_port}/api/assistant-server/health'
        adopt_token([api, hpc_api, assistant_api])
        if http_ok(api) and http_ok(f'http://127.0.0.1:{self.web_port}/'):
            self.status(f'{APP_NAME} is already running.', 'ok')
            self.opened()
            return
        for port in (self.api_port, self.hpc_port, self.assistant_port, self.web_port):
            running = ((port == self.api_port and http_ok(api)) or (port == self.hpc_port and http_ok(hpc_api))
                       or (port == self.assistant_port and http_ok(assistant_api)))
            if port_busy(port) and not running:
                raise RuntimeError(f'Port {port} is used by another program. Close it, or start the app with other '
                                   f'ports (--web-port / --api-port; the HPC server uses the API port + 1, the '
                                   f'assistant the API port + 2).')
        self.ensure_env()
        if self.built_ui:
            self.ensure_built_ui()
        else:
            self.ensure_node_modules()
        self.ensure_claude_code()
        self.ensure_layout_tools()
        node = None if self.built_ui else find('node')
        if not self.built_ui and not node:
            raise RuntimeError('Node.js is not installed. Install the LTS from https://nodejs.org and start again.')
        if not http_ok(hpc_api):
            self.status('Starting the HPC server ...')
            self.start_hpc()
        if not http_ok(assistant_api):
            self.status('Starting the assistant host ...')
            self.start_assistant()
        if not http_ok(api):
            self.status('Starting the backend ...')
            self.start_backend()
        self.status('Starting the web app ...')
        if self.built_ui:
            self.procs.append(self.popen([venv_python(), ROOT / 'backend' / 'web_server.py'], ROOT, 'frontend.log'))
        else:
            self.procs.append(self.popen([node, FRONTEND / 'node_modules' / 'vite' / 'bin' / 'vite.js'], FRONTEND,
                                         'frontend.log'))
        t0 = time.time()
        while time.time() - t0 < 180:
            if self.stopping:
                return
            for p in self.procs:
                if p.poll() is not None:
                    which = self.which(p)
                    raise RuntimeError(f'The {which} stopped while starting. See {self.logs / (which + ".log")}')
            if http_ok(api) and http_ok(hpc_api) and http_ok(assistant_api) and http_ok(f'http://127.0.0.1:{self.web_port}/'):
                self.running = True
                self.status(self.running_text(), 'ok')
                self.opened()
                if self.dev and self.backend is not None:
                    threading.Thread(target=self.watch_code, daemon=True).start()
                return
            time.sleep(0.5)
        raise RuntimeError(f'The app did not start within 3 minutes. See the logs in {self.logs}')

    def start_backend(self) -> None:
        self.backend = self.popen([venv_python(), ROOT / 'backend' / 'run.py'], ROOT, 'backend.log')
        self.procs.append(self.backend)

    def start_hpc(self) -> None:
        # Never restarted by the code watcher: the cluster login only lives as long as this process.
        self.hpc = self.popen([venv_python(), ROOT / 'backend' / 'hpc_server.py'], ROOT, 'hpc.log')
        self.procs.append(self.hpc)

    def start_assistant(self) -> None:
        # Never restarted by the code watcher: the chats' Claude Code processes live as long as this process.
        self.assistant = self.popen([venv_python(), ROOT / 'backend' / 'assistant_server.py'], ROOT, 'assistant.log')
        self.procs.append(self.assistant)

    @staticmethod
    def which(p: subprocess.Popen) -> str:
        """Which of the four processes this is (also the name of its log file, without .log)."""
        cmd = ' '.join(map(str, p.args))
        return ('hpc' if 'hpc_server.py' in cmd else 'assistant' if 'assistant_server.py' in cmd
                else 'backend' if 'run.py' in cmd else 'frontend')

    def _kill(self, p: subprocess.Popen) -> None:
        if p.poll() is not None:
            return
        try:
            if WINDOWS:
                # The whole tree: the server and whatever it started.
                subprocess.run(['taskkill', '/T', '/F', '/PID', str(p.pid)], capture_output=True,
                               creationflags=subprocess.CREATE_NO_WINDOW)
            else:
                os.killpg(p.pid, signal.SIGTERM)
        except Exception:
            pass

    # The code the HPC server runs and the backend does not: a change here does not restart the backend (the
    # backend serves none of it), and is only picked up when the app is restarted - restarting the HPC server
    # would end the cluster login. (palace/jobs.py is not listed: local Palace runs use it in the backend.)
    HPC_ONLY = ('backend/hpc_server.py', 'backend/api/hpc.py', 'backend/services/hpc.py')
    # The assistant host's session code (the backend imports it too, but runs none of it while the host does). A change
    # restarts the host once no chat is busy - the tabs then reopen their chats, resumed - and never the backend.
    ASSISTANT_ONLY = ('backend/assistant_server.py', 'backend/services/assistant/terminal.py',
                      'backend/services/assistant/session_events.py', 'backend/services/assistant/agents.py',
                      'backend/services/assistant/secrets_store.py')
    # Used fresh without any restart: the host reloads claude_code.py before it starts a chat, Claude Code runs
    # statusline.py anew for each status line, and the other agents run agent_hook.py anew for each hook event.
    LIVE = ('backend/services/assistant/claude_code.py', 'backend/services/assistant/statusline.py',
            'backend/services/assistant/agent_hook.py')

    @classmethod
    def _part(cls, f: Path) -> str:
        """Whose code `f` is: 'hpc', 'assistant', 'live' (nobody restarts for it) or 'backend'."""
        rel = f.relative_to(ROOT).as_posix()
        return ('hpc' if rel in cls.HPC_ONLY else 'assistant' if rel in cls.ASSISTANT_ONLY
                else 'live' if rel in cls.LIVE else 'backend')

    @classmethod
    def _code_stamp(cls, part: str = 'backend') -> dict:
        """Modification times of one part's code (_part): by default the backend's - all of it but the others'."""
        out = {}
        for f in (ROOT / 'backend').rglob('*.py'):
            if '__pycache__' in f.parts or 'tests' in f.parts or cls._part(f) != part:
                continue
            try:
                out[f] = f.stat().st_mtime_ns
            except OSError:
                pass
        return out

    BUSY_TIMEOUT_S = 5  # one ask of /api/jobs/busy
    # A backend that gives no clear answer for this long has most likely crashed or hangs: the restart then goes ahead.
    UNANSWERED_GIVE_UP_S = 120

    def _busy_jobs(self) -> list[str] | None:
        """The backend's background jobs a restart would end, by name ([]: it says nothing is running); None when it
        gives no clear answer (not answering, a timeout, an error status, an unexpected body)."""
        base = f'http://127.0.0.1:{self.api_port}'
        try:
            with urllib.request.urlopen(local_request(f'{base}/api/jobs/busy'), timeout=self.BUSY_TIMEOUT_S) as r:
                out = json.loads(r.read() or b'null')
        except Exception:
            return None
        if not isinstance(out, dict) or not isinstance(out.get('busy'), bool):
            return None
        if not out['busy']:
            return []
        names = [str(j.get('label') or j.get('kind')) for j in out.get('jobs') or [] if isinstance(j, dict)]
        return names or ['a background job']

    def _restart_blockers(self, wait: dict) -> list[str]:
        """What a backend restart has to wait for ([]: restart now). Only the backend's own "nothing running" lets it
        go: no answer counts as busy (a solve can keep it from answering in time), until the backend process has
        exited or has given no clear answer for UNANSWERED_GIVE_UP_S. `wait` is the caller's record of since when."""
        jobs = self._busy_jobs()
        if jobs is not None:
            wait.pop('since', None)
            return jobs
        if self.backend is not None and self.backend.poll() is not None:
            return []  # it has exited: nothing left to cut short
        since = wait.setdefault('since', time.time())
        if time.time() - since >= self.UNANSWERED_GIVE_UP_S:
            wait.pop('since', None)
            return []
        return ['the backend, which is not answering']

    def _note_blockers(self, what: str, jobs: list[str]) -> None:
        """Says (and writes to launcher.log) what the restart waits for."""
        text = f'{what} - it restarts when this finishes: {"; ".join(jobs)}.'
        self.status(text)
        try:
            with open(self.logs / 'launcher.log', 'a', encoding='utf-8') as fh:
                fh.write(f'{time.strftime("%Y-%m-%d %H:%M:%S")}  {text}\n')
        except OSError:
            pass

    def _chats_busy(self) -> bool:
        """A chat of the assistant host in the middle of something (working, or asking the user)."""
        try:
            url = f'http://127.0.0.1:{self.assistant_port}/api/assistant-server/health'
            with urllib.request.urlopen(local_request(url), timeout=3) as r:
                return bool(json.loads(r.read() or b'{}').get('busy'))
        except Exception:
            return False  # not running (it crashed, or a bad edit): restarting it is all there is to do

    def watch_code(self) -> None:
        """Restart the backend when its code changes (source folder only);
        a running background job is never cut short - the restart waits for it (_restart_blockers)."""
        last = self._code_stamp()
        last_hpc = self._code_stamp('hpc')
        last_assistant = self._code_stamp('assistant')
        pending = None  # when the first unhandled change was seen
        assistant_pending = False
        told_assistant = False
        told: list[str] | None = None  # the jobs last named as holding the restart
        wait: dict = {}
        while not self.stopping:
            time.sleep(1.0)
            cur_hpc = self._code_stamp('hpc')
            if cur_hpc != last_hpc:
                last_hpc = cur_hpc
                self.status('HPC code changed - it is used after the app is restarted (restarting the HPC server '
                            'ends the cluster login, so it is never done automatically).')
            cur_assistant = self._code_stamp('assistant')
            if cur_assistant != last_assistant:
                last_assistant, assistant_pending = cur_assistant, True  # restarted once the saves settle (next tick)
            elif assistant_pending:
                if self._chats_busy():
                    if not told_assistant:
                        self.status('Assistant code changed - the chats restart when none is busy.')
                        told_assistant = True
                else:
                    assistant_pending, told_assistant = False, False
                    self.restart_assistant()
            cur = self._code_stamp()
            if cur != last:
                last = cur
                pending = pending or time.time()
                continue  # let a burst of saves settle
            if pending is None:
                continue
            # every job of the backend dies with it (taskkill /T /F), not only the AEDT one: wait for all of them
            jobs = self._restart_blockers(wait)
            if jobs:
                if jobs != told:
                    self._note_blockers('Backend code changed', jobs)
                    told = jobs
                continue
            pending, told = None, None
            self.restart_backend()

    def request_restart(self, now: bool = True) -> None:
        """Restart the backend when asked (the window's Restart backend): at once, or (`now` False) when the backend's
        background jobs have finished. The HPC server - the cluster login - is left running. Runs in its own thread."""
        if self.restart_pending:
            return
        self.restart_pending = True

        def run():
            try:
                told, wait = None, {}
                while not now and not self.stopping:
                    jobs = self._restart_blockers(wait)
                    if not jobs:
                        break
                    if jobs != told:
                        self._note_blockers('Restart backend', jobs)
                        told = jobs
                    time.sleep(2.0)
                if not self.stopping:
                    self.restart_backend(manual=True)
            finally:
                self.restart_pending = False

        threading.Thread(target=run, daemon=True).start()

    def restart_backend(self, manual: bool = False) -> None:
        with self._restart_lock:  # the code watcher and the button never restart it twice at once
            self._restart_backend(manual)

    def _restart_backend(self, manual: bool) -> None:
        old = self.backend
        self.restarting = True
        why = 'Restarting the backend' if manual else 'Backend code changed - restarting the backend'
        try:
            self.status(f'{why} ...')
            if old is not None:
                self._kill(old)
                try:
                    old.wait(timeout=15)
                except Exception:
                    pass
                if old in self.procs:
                    self.procs.remove(old)
            self.start_backend()
            api = f'http://127.0.0.1:{self.api_port}/api/health'
            t0 = time.time()
            while time.time() - t0 < 120 and not self.stopping:
                if self.backend.poll() is not None:
                    if manual:
                        self.status(f'The backend did not start again - see {self.logs / "backend.log"}', 'error')
                    else:
                        self.status(f'The backend did not start after the code change (a syntax error?). Fix it and '
                                    f'save again - see {self.logs / "backend.log"}', 'error')
                    return
                if http_ok(api):
                    what = 'backend restarted' if manual else 'backend restarted for code changes'
                    self.status(f'Running at {self.url} - {what} at {time.strftime("%H:%M:%S")}', 'ok')
                    return
                time.sleep(0.5)
        finally:
            self.restarting = False

    def restart_assistant(self) -> None:
        """Restarts the assistant host for a code change: its chats end with their record kept (it is asked to stop
        them first), and the open tabs reopen them, resumed with their history, from the new process."""
        old = self.assistant
        self.assistant_restarting = True
        try:
            self.status('Assistant code changed - restarting the chats (they reopen with their history) ...')
            if old is not None and old.poll() is None:
                try:
                    req = local_request(f'http://127.0.0.1:{self.assistant_port}/api/assistant-server/stop', method='POST')
                    urllib.request.urlopen(req, timeout=15).close()
                except Exception:
                    pass  # killed below either way
                self._kill(old)
                try:
                    old.wait(timeout=15)
                except Exception:
                    pass
            if old in self.procs:
                self.procs.remove(old)
            self.start_assistant()
            health = f'http://127.0.0.1:{self.assistant_port}/api/assistant-server/health'
            t0 = time.time()
            while time.time() - t0 < 60 and not self.stopping:
                if self.assistant.poll() is not None:
                    self.status(f'The assistant host did not start after the code change (a syntax error?). Fix it '
                                f'and save again - see {self.logs / "assistant.log"}', 'error')
                    return
                if http_ok(health):
                    self.status(f'Running at {self.url} - assistant restarted for code changes at '
                                f'{time.strftime("%H:%M:%S")}', 'ok')
                    return
                time.sleep(0.5)
        finally:
            self.assistant_restarting = False

    def opened(self) -> None:
        if self.open_browser:
            self.open_app()

    def open_link(self, host: str = 'localhost', ttl_s: float = OPEN_CODE_TTL_S) -> str:
        """The address that lets a browser in once (a fresh ``open_code``): it gets its cookie and opens the app."""
        return f'http://{host}:{self.web_port}{OPEN_PATH}?' + urllib.parse.urlencode({'c': open_code(ttl_s)})

    def open_app(self) -> None:
        """Open the app in the browser with a one-time code. On Windows the link itself (another account cannot read
        this account's process command lines); elsewhere command lines are visible to every account, so the browser
        opens a local file only this account can read, which posts the code to the app."""
        if WINDOWS:
            webbrowser.open(self.open_link())
            return
        fd, path = tempfile.mkstemp(prefix='qudes-open-', suffix='.html')  # mode 0600
        action = f'http://localhost:{self.web_port}{OPEN_PATH}'
        with os.fdopen(fd, 'w', encoding='utf-8') as f:
            f.write('<!doctype html><meta charset="utf-8"><title>Opening QuDeS</title>'
                    f'<form method="post" action="{action}"><input type="hidden" name="c" value="{open_code()}"></form>'
                    '<script>document.forms[0].submit()</script>')
        webbrowser.open(Path(path).as_uri())
        timer = threading.Timer(120, lambda: Path(path).unlink(missing_ok=True))
        timer.daemon = True
        timer.start()

    def watch(self) -> str | None:
        """None while everything runs, else what stopped. A backend that
        failed to restart after a code change is left to the next save."""
        for p in self.procs:
            if p.poll() is not None:
                if p is self.backend and (self.restarting or self.dev):
                    continue
                if p is self.assistant and (self.assistant_restarting or self.dev):
                    continue  # a bad edit to its code: left to the next save, like the backend's
                return self.which(p)
        return None

    def stop(self) -> None:
        self.stopping = True
        for p in list(self.procs):
            self._kill(p)  # the whole tree: uvicorn workers, node children
        for p in list(self.procs):
            try:
                p.wait(timeout=10)
            except Exception:
                if not WINDOWS:
                    try:
                        os.killpg(p.pid, signal.SIGKILL)
                    except Exception:
                        pass
        self.procs.clear()


# -- window ----------------------------------------------------------------
def set_window_icon(root, icons: Path) -> str | None:
    """Give the window its icon (title bar and taskbar). Returns None on success, otherwise a message saying
    what failed; the same message is appended to launcher.log in the log folder. The window still works
    without its icon, so this does not stop the launcher."""
    name = 'qudes.ico' if WINDOWS else 'app-256.png'
    try:
        if WINDOWS:
            root.iconbitmap(default=str(icons / name))
        else:
            import tkinter as tk

            root.iconphoto(True, tk.PhotoImage(file=str(icons / name)))
        return None
    except Exception as exc:
        message = f'Could not load the window icon {icons / name}: {exc}'
        try:
            with open(log_dir() / 'launcher.log', 'a', encoding='utf-8') as fh:
                fh.write(f'{time.strftime("%Y-%m-%d %H:%M:%S")}  {message}\n')
        except OSError:
            pass
        print(f'[warning] {message}', file=sys.stderr, flush=True)
        return message


def run_window(args) -> int:
    import tkinter as tk
    from tkinter import ttk

    if WINDOWS:
        # Its own taskbar entry and icon, not python's.
        try:
            import ctypes

            ctypes.windll.shell32.SetCurrentProcessExplicitAppUserModelID('QuDeS')
        except Exception:
            pass
    root = tk.Tk()
    root.title(APP_NAME)
    root.resizable(False, False)
    icon_error = set_window_icon(root, Path(__file__).resolve().parent / 'icons')
    events: queue.Queue = queue.Queue()
    launcher = Launcher(args.web_port, args.api_port, args.setup, not args.no_browser,
                        lambda text, kind='info': events.put((kind, text)),
                        built_ui=True if args.built_ui else None)

    frame = ttk.Frame(root, padding=16)
    frame.grid()
    ttk.Label(frame, text=APP_NAME, font=('TkDefaultFont', 13, 'bold')).grid(column=0, row=0, columnspan=4, sticky='w')
    status = tk.StringVar(value='Starting ...')
    label = ttk.Label(frame, textvariable=status, wraplength=380, justify='left')
    label.grid(column=0, row=1, columnspan=4, sticky='w', pady=(6, 10))
    bar = ttk.Progressbar(frame, mode='indeterminate', length=380)
    bar.grid(column=0, row=2, columnspan=4, sticky='we', pady=(0, 10))
    bar.start(12)
    open_btn = ttk.Button(frame, text='Open in browser', command=lambda: launcher.open_app(), state='disabled')
    open_btn.grid(column=0, row=3, sticky='w')

    def show_logs():
        path = str(launcher.logs)
        if WINDOWS:
            os.startfile(path)  # noqa: S606
        else:
            subprocess.Popen(['open' if MACOS else 'xdg-open', path])

    def restart():
        """Restart the backend only (new backend code, a stuck engine) - the HPC server and its cluster login stay. A
        simulation running in the app would be stopped: asked first."""
        now = True
        jobs = launcher._busy_jobs()  # None (not answering: maybe the stuck engine this is for) restarts at once
        if jobs:
            from tkinter import messagebox

            answer = messagebox.askyesnocancel(
                'Restart the backend',
                'Running in the app: ' + '; '.join(jobs) + '. Restarting the backend now stops it.\n\n'
                'Yes: restart now\nNo: restart when it finishes\nCancel: do not restart')
            if answer is None:
                return
            now = bool(answer)
        launcher.request_restart(now=now)

    restart_btn = ttk.Button(frame, text='Restart backend', command=restart, state='disabled')
    restart_btn.grid(column=1, row=3, padx=(6, 0))
    ttk.Button(frame, text='Logs', command=show_logs).grid(column=2, row=3, padx=6)
    quit_btn = ttk.Button(frame, text='Quit', command=lambda: close())
    quit_btn.grid(column=3, row=3, sticky='e')
    ttk.Label(frame, text='Closing this window stops the app.', foreground='#6b7280').grid(
        column=0, row=4, columnspan=4, sticky='w', pady=(10, 0))
    restart_note = tk.StringVar(value='Restart backend keeps the HPC login and the assistant chats.')
    ttk.Label(frame, textvariable=restart_note, foreground='#6b7280', wraplength=380, justify='left').grid(
        column=0, row=5, columnspan=4, sticky='w')
    if os.environ.get('QUDES_LAN') == '1':  # the app is open to the network: another device needs the key too
        def copy_link():
            root.clipboard_clear()
            root.clipboard_append(launcher.open_link(lan_address(), LINK_CODE_TTL_S))

        ttk.Button(frame, text='Copy link', command=copy_link).grid(column=0, row=7, sticky='w', pady=(8, 0))
        ttk.Label(frame, text='Opens the app once on another device on the network, within 10 minutes.',
                  foreground='#6b7280', wraplength=280, justify='left').grid(
            column=1, row=7, columnspan=3, sticky='w', pady=(8, 0))
    if icon_error:  # never silent: the window works without its icon, but say so
        ttk.Label(frame, text=icon_error, foreground='#b91c1c', wraplength=380, justify='left').grid(
            column=0, row=6, columnspan=4, sticky='w', pady=(6, 0))

    state = {'running': False, 'done': False}

    def work():
        try:
            launcher.start()
            events.put(('started', ''))
        except SystemExit:
            pass
        except Exception as exc:  # shown in the window
            events.put(('error', str(exc)))

    def close():
        if state['done']:
            return
        state['done'] = True
        status.set('Stopping ...')
        root.update()
        launcher.stop()
        root.destroy()

    def poll():
        if state['done']:
            return
        try:
            while True:
                kind, text = events.get_nowait()
                if kind == 'started':
                    state['running'] = True
                    bar.stop()
                    bar.grid_remove()
                    open_btn.state(['!disabled'])
                    if launcher.backend is not None:
                        restart_btn.state(['!disabled'])
                    else:  # found running, started by an earlier window: not this one's to restart
                        restart_note.set('The backend was already running when this window opened: Restart backend '
                                         'works after the app is started again.')
                elif kind == 'error':
                    bar.stop()
                    bar.grid_remove()
                    status.set(text)
                    label.configure(foreground='#b91c1c')
                else:
                    status.set(text)
                    label.configure(foreground='')  # back from an error (e.g. a fixed code change)
        except queue.Empty:
            pass
        if state['running']:
            gone = launcher.watch()
            if gone:
                state['running'] = False
                status.set(f'The {gone} stopped unexpectedly. See the logs; Quit and start the app again.')
                label.configure(foreground='#b91c1c')
                open_btn.state(['disabled'])
        root.after(400, poll)

    root.protocol('WM_DELETE_WINDOW', close)
    threading.Thread(target=work, daemon=True).start()
    root.after(200, poll)
    try:
        root.mainloop()
    finally:
        if not state['done']:
            launcher.stop()
    return 0


def run_console(args) -> int:
    launcher = Launcher(args.web_port, args.api_port, args.setup, not args.no_browser,
                        lambda text, kind='info': print(f'[{kind}] {text}', flush=True),
                        built_ui=True if args.built_ui else None)
    try:
        launcher.start()
        print('Press Ctrl+C to stop.', flush=True)
        while True:
            gone = launcher.watch()
            if gone:
                print(f'The {gone} stopped - see {launcher.logs}', flush=True)
                return 1
            time.sleep(1)
    except KeyboardInterrupt:
        return 0
    except Exception as exc:
        print(f'[error] {exc}', flush=True)
        return 1
    finally:
        launcher.stop()


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description=f'Start the {APP_NAME} (backend + web app) and open it.')
    ap.add_argument('--web-port', type=int, default=int(os.environ.get('QUDES_WEB_PORT', 5174)))
    ap.add_argument('--api-port', type=int, default=int(os.environ.get('ANSYS_SIM_WEB_PORT', 8767)))
    ap.add_argument('--setup', action='store_true', help='create / update .venv and node_modules when needed')
    ap.add_argument('--built-ui', action='store_true',
                    help='serve the built web app (frontend/dist, `npm run build`) with backend/web_server.py instead '
                         'of the Vite dev server; an installed app always does')
    ap.add_argument('--no-browser', action='store_true')
    ap.add_argument('--console', action='store_true', help='no window: log to the terminal, Ctrl+C stops')
    ap.add_argument('--use-this-python', action='store_true',
                    help='run the app with the Python running this launcher (a conda or pip environment) instead of '
                         'the project .venv; the same as setting QUDES_APP_PYTHON')
    args = ap.parse_args(argv)
    if args.use_this_python:
        os.environ[APP_PYTHON_ENV] = sys.executable
    if args.console:
        return run_console(args)
    try:
        import tkinter  # noqa: F401
    except Exception:
        return run_console(args)
    return run_window(args)


if __name__ == '__main__':
    sys.exit(main())
