#!/usr/bin/env python3
"""Sets up, removes, unlocks and edits the QuDeS DRC service on Linux and macOS: the only process that can read the
foundries' DRC rule decks. The Linux and macOS twin of packaging/windows/drc-service-*.ps1 (Windows keeps those).

You do not normally run this yourself: put the deck in <app>/user_data/drc_vault and click Start DRC service in the
Design tab. The app runs `setup`, which opens a terminal that explains what happens and runs `install` with sudo. By
hand (packaging/linux/*.sh and packaging/macos/*.sh wrap these):

    sudo /usr/bin/python3 packaging/drc_service_install.py install --app-dir <app> --owner <you> --uv <path to uv>
    sudo /usr/bin/python3 packaging/drc_service_install.py uninstall [--unlock-vault] --app-dir <app> --owner <you>
    python3 packaging/drc_service_install.py unlock [--gui]              (no sudo: the passphrase goes to 127.0.0.1)
    sudo /usr/bin/python3 packaging/drc_service_install.py edit [--ruleset foundry] [--change-passphrase | --recover | --start-over]
    python3 packaging/drc_service_install.py setup [--start | --stop | --uninstall | --edit | --change-passphrase | --recover | --start-over]
                                                                                    (what the app runs, no sudo)

What `install` does (Linux; macOS in brackets):
  1. A system account for the service, qudes-drc with no login shell [a hidden role user _qudesdrc]. Your account (and
     an AI agent working as you) cannot act as it or read its process.
  2. The service's home, /opt/qudes-drc [/Library/Application Support/QuDeS-DRC]: its own Python and packages (uv,
     copies, pinned versions) and a copy of only the DRC engine's code. Owned by root, readable by everyone, writable
     by nobody else: an agent working as you cannot change the code the service runs to make it print the rules.
  3. The vault, /var/lib/qudes-drc/vault [<home>/vault]: owned by the service account, mode 0700, files 0600. Your
     account gets "Permission denied". A plain deck in user_data/drc_vault (<id>.json) is encrypted with a passphrase
     you choose (<id>.qdeck, backend/services/drc_crypt.py), moved into the vault, and the plain file is overwritten
     and deleted; an encrypted <id>.qdeck there is moved in as it is. The passphrase is never stored: after each start
     of the service the decks stay locked until you unlock them (`unlock`; Start DRC service opens it).
  4. The working folder, /var/lib/qudes-drc/work [<home>/work]: the service writes the GDS it checks there; you can
     read it. Logs: /var/log/qudes-drc [/Library/Logs/QuDeS-DRC], readable by the service and root only (an error
     message could quote a rule).
  5. Linux: a systemd unit, qudes-drc.service, run as that account with a locked-down sandbox (no new privileges,
     the whole file system read-only but its own folders, no home folders, private /tmp, localhost-only network),
     started on demand only (no WantedBy), restarted if it fails; a polkit rule lets local users start, stop and
     restart only this unit, so Start / Stop DRC service need no password.
     [macOS: a LaunchDaemon, app.qudes.drc, run as that account, restarted if it fails. launchd starts a daemon that
     keeps alive on failure when the computer starts, so on macOS the service runs from boot with the rules locked;
     a sudoers rule lets local users run only `launchctl kickstart` and `launchctl kill TERM` on it.]
  It listens on 127.0.0.1:8781 only. Nothing logs in to use it: the app calls it and gets rule codes and regions back.

Signed code: the service runs, and root runs, only code a release signed (packaging/drc_verify.py, sign_drc.py). Each
install or update copies the files it needs into <home>/incoming (root's), checks them there against the release key
pinned in <home>/trust at the first install, and uses only that copy. Unsigned or changed code (a development copy)
is installed only after you type UNSIGNED, having seen the list of changed files. Once installed, the elevated steps
run the service's own copy of this file (<home>/trust/packaging/drc_service_install.py), not the app folder's.

Never run an AI agent as root (or with sudo rights it can use without a password): root can read any file.

Stdlib only (it runs before any environment exists, with the system's Python 3.8 or newer). The dry run
(--dry-run or $QUDES_DRC_SETUP_DRYRUN) prints what it would do and changes nothing; --stage DIR puts every system path
under DIR and skips the accounts, ownership and the service manager (a test install that runs as you).
"""
from __future__ import annotations

import argparse
import getpass
import hashlib
import json
import os
import shlex
import shutil
import subprocess
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path

HERE = Path(__file__).resolve().parent
DEFAULT_APP = HERE.parent
PORT = 8781
UNIT = 'qudes-drc.service'
LABEL = 'app.qudes.drc'
# What the service runs: the same list as backend/services/drc_service_ctl.py DRC_FILES (a test keeps them equal)
DRC_FILES = ('backend/__init__.py', 'backend/drc_service.py', 'backend/services/__init__.py', 'backend/services/app_paths.py',
             'backend/services/drc.py', 'backend/services/drc_bridge.py', 'backend/services/drc_dolan.py',
             'backend/services/drc_design.py', 'backend/services/drc_client.py', 'backend/services/geometry_export.py', 'backend/services/gds_grid.py',
             'backend/services/drc_crypt.py', 'backend/services/drc_deck_editor.py', 'backend/services/drc_deck_format.py', 'backend/services/drc_deck.py', 'backend/services/local_guard.py')
# What runs with administrator rights, signed with the service's code (the same lists as packaging/drc_verify.py)
SCRIPT_FILES = ('packaging/drc_service_install.py', 'packaging/drc_verify.py', 'packaging/windows/drc-service-install.ps1',
                'packaging/windows/drc-service-uninstall.ps1', 'packaging/windows/drc-edit.ps1')
SIGNED_FILES = DRC_FILES + SCRIPT_FILES
MANIFEST, SIGNATURE, PUBLIC_KEY = 'packaging/drc_manifest.json', 'packaging/drc_manifest.sig', 'packaging/drc_signing_key.pub'
# The service's packages, the same pins as packaging/windows/drc-service-install.ps1
PACKAGES = ('klayout==0.30.12', 'shapely==2.1.2', 'fastapi==0.141.1', 'uvicorn==0.54.0', 'cryptography==50.0.1')
MIN_PASSPHRASE = 12
MACOS = sys.platform == 'darwin'


class SetupError(RuntimeError):
    pass


# ------------------------------------------------------------------------------------------------ where things go
class Layout:
    """The service's paths on this OS (under `stage` for a test install)."""

    def __init__(self, macos: bool | None = None, stage: Path | None = None):
        macos = MACOS if macos is None else macos
        self.macos = macos
        self.stage = stage
        if macos:
            self.account = '_qudesdrc'
            home = Path('/Library/Application Support/QuDeS-DRC')
            self.home, self.vault, self.work, self.data = home, home / 'vault', home / 'work', home / 'data'
            self.logs = Path('/Library/Logs/QuDeS-DRC')
            self.service_file = Path(f'/Library/LaunchDaemons/{LABEL}.plist')
            self.permission_file = Path('/etc/sudoers.d/qudes-drc')
        else:
            self.account = 'qudes-drc'
            self.home = Path('/opt/qudes-drc')
            state = Path('/var/lib/qudes-drc')
            self.state = state
            self.vault, self.work, self.data = state / 'vault', state / 'work', state / 'data'
            self.logs = Path('/var/log/qudes-drc')
            self.service_file = Path(f'/etc/systemd/system/{UNIT}')
            self.permission_file = Path('/etc/polkit-1/rules.d/50-qudes-drc.rules')
        if stage is not None:
            for name in ('home', 'vault', 'work', 'data', 'logs', 'service_file', 'permission_file', 'state'):
                if hasattr(self, name):
                    setattr(self, name, stage / getattr(self, name).relative_to('/'))

    @property
    def python(self) -> Path:
        return self.home / 'venv' / 'bin' / 'python'

    @property
    def trust(self) -> Path:
        """The pinned release key and the service's own copies of the elevated scripts (root's)."""
        return self.home / 'trust'

    @property
    def recovery(self) -> Path:
        """The recovery key pair and the decks Start over set aside: next to the home (root's, mode 700), never in it,
        and never readable by the service's account (backend/services/drc_crypt.py recovery_dir names the same)."""
        return self.home.with_name(self.home.name + '-recovery')

    @property
    def incoming(self) -> Path:
        """Where an install copies the code it is about to use, to check it there (root's, removed afterwards)."""
        return self.home / 'incoming'


# ------------------------------------------------------------------------------------------------ small helpers
class Ctx:
    def __init__(self, args):
        self.dry = bool(getattr(args, 'dry_run', False) or os.environ.get('QUDES_DRC_SETUP_DRYRUN'))
        self.stage = Path(args.stage).resolve() if getattr(args, 'stage', None) else None
        self.lay = Layout(stage=self.stage)
        self.app = Path(getattr(args, 'app_dir', None) or DEFAULT_APP).resolve()
        self.data = Path(getattr(args, 'data_dir', None) or self.app / 'user_data').resolve()
        self.owner = getattr(args, 'owner', None) or os.environ.get('SUDO_USER') or _pkexec_user() or getpass.getuser()
        self.port = int(getattr(args, 'port', None) or PORT)
        self.signed = False  # whether the code this install uses is signed by the trusted release key (stage_code)
        self.gui = bool(getattr(args, 'gui', False))
        self.from_app = bool(getattr(args, 'from_app', False))
        self.gui_env = {k: v for k, v in (('DISPLAY', getattr(args, 'display', None)),
                                         ('XAUTHORITY', getattr(args, 'xauthority', None)),
                                         ('WAYLAND_DISPLAY', getattr(args, 'wayland_display', None)),
                                         ('XDG_RUNTIME_DIR', getattr(args, 'xdg_runtime_dir', None))) if v}

    @property
    def drop(self) -> Path:
        """Where the user puts decks: user_data/drc_vault (moved out of it into the vault)."""
        return self.data / 'drc_vault'

    @property
    def marker(self) -> Path:
        return self.data / 'state' / 'qudes_drc' / 'service.json'

    def run(self, cmd, check: bool = True, **kw) -> subprocess.CompletedProcess:
        """A command that changes the system (only printed in a dry run)."""
        if self.dry:
            say(f'  would run: {shlex.join(str(c) for c in cmd)}')
            return subprocess.CompletedProcess(cmd, 0, '', '')
        res = subprocess.run([str(c) for c in cmd], **kw)
        if check and res.returncode != 0:
            raise SetupError(f'{shlex.join(str(c) for c in cmd)} failed ({res.returncode})'
                             + (f': {res.stderr.strip()}' if isinstance(res.stderr, str) and res.stderr else ''))
        return res

    def system(self) -> bool:
        """Whether accounts, ownership and the service manager are touched (not in a stage or a dry run)."""
        return self.stage is None and not self.dry


def _pkexec_user() -> str | None:
    uid = os.environ.get('PKEXEC_UID')
    if not uid:
        return None
    try:
        import pwd

        return pwd.getpwuid(int(uid)).pw_name
    except (KeyError, ValueError, ImportError):
        return None


def say(text: str = '', color: str | None = None) -> None:
    codes = {'cyan': '36', 'green': '32', 'yellow': '33', 'red': '31'}
    if color and sys.stdout.isatty():
        text = f'\033[{codes[color]}m{text}\033[0m'
    print(text, flush=True)


def step(text: str) -> None:
    say(f'\n== {text}', 'cyan')


def sha(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def text_hash(path: Path) -> str:
    """As packaging/drc_verify.py hashes: CRLF read as LF."""
    return hashlib.sha256(path.read_bytes().replace(b'\r\n', b'\n')).hexdigest()


def root_owned(path: Path, stage: Path | None = None) -> bool:
    """Only root can change it: the file and every folder above it up to / are root's and not group / world writable
    (in a test install, the stage folder's owner stands in for root, and the check stops at the stage)."""
    try:
        owner = 0 if stage is None else os.stat(stage).st_uid
        for p in [path, *path.parents]:
            st = os.lstat(p)
            if st.st_uid != owner or st.st_mode & 0o022:
                return False
            if stage is not None and p == stage:
                break
    except OSError:
        return False
    return True


def trusted_installer(lay: Layout) -> Path | None:
    """The service's own copy of this file, when it has one only root can change: what the elevated steps run."""
    path = lay.trust / 'packaging' / 'drc_service_install.py'
    return path if path.is_file() and root_owned(path, lay.stage) else None


def wipe(path: Path) -> None:
    """Overwrite before deleting, so a plain deck is not left in the freed disk space (best effort: an SSD may keep
    copies)."""
    n = path.stat().st_size
    with open(path, 'r+b') as f:
        f.write(b'\0' * n)
        f.flush()
        os.fsync(f.fileno())
    path.unlink()


def listener_uids(port: int) -> list[int] | None:
    """The user ids of the programs listening on 127.0.0.1:`port`, or None where this cannot be told. Linux: every
    socket with its owner is in /proc/net/tcp. macOS: lsof, which without root lists only your own programs."""
    if sys.platform.startswith('linux'):
        uids = []
        for table in ('/proc/net/tcp', '/proc/net/tcp6'):
            try:
                lines = Path(table).read_text().splitlines()[1:]
            except OSError:
                continue
            for line in lines:
                f = line.split()
                if len(f) < 8 or f[3] != '0A':  # 0A: LISTEN
                    continue
                addr, _, hexport = f[1].partition(':')
                if int(hexport, 16) != port:
                    continue
                if addr in ('0100007F', '00000000') or addr.endswith('0100007F') or set(addr) == {'0'}:
                    uids.append(int(f[7]))
        return uids
    if sys.platform == 'darwin':
        try:
            out = subprocess.run(['lsof', '-nP', f'-iTCP:{port}', '-sTCP:LISTEN', '-Fu'], capture_output=True, text=True,
                                 timeout=10).stdout
        except (OSError, subprocess.SubprocessError):
            return None
        return [int(line[1:]) for line in out.splitlines() if line.startswith('u') and line[1:].isdigit()]
    return None


def check_listener(ctx: 'Ctx', port: int) -> None:
    """The passphrase goes only to the real service, which runs as its own account. A program running as you that took
    the port first (or a port written into the marker file, which you can write) gets nothing."""
    uids = listener_uids(port)
    if not uids:
        return  # nothing listening (the request then says the service does not answer), or not knowable here
    me = os.getuid() if hasattr(os, 'getuid') else None
    try:
        import pwd

        service = pwd.getpwnam(ctx.lay.account).pw_uid
    except (ImportError, KeyError):
        service = None
    if me in uids or (service is not None and sys.platform.startswith('linux') and service not in uids):
        raise SetupError(f'The program listening on port {port} does not run as the DRC service account '
                         f'({ctx.lay.account}): your passphrase was not sent. Restart the service '
                         f'(Start DRC service in the app) and try again.')


def http(method: str, url: str, body: dict | None = None, timeout: float = 5) -> object:
    data = json.dumps(body).encode('utf-8') if body is not None else None
    req = urllib.request.Request(url, data=data, method=method, headers={'Content-Type': 'application/json; charset=utf-8'})
    with urllib.request.urlopen(req, timeout=timeout) as res:
        return json.loads(res.read().decode('utf-8'))


def http_detail(exc: urllib.error.HTTPError) -> str:
    try:
        return str(json.loads(exc.read().decode('utf-8')).get('detail') or exc)
    except (ValueError, OSError):
        return str(exc)


# The passphrase in a small Tk window of its own process (no terminal: the app's Start DRC service, pkexec): the
# prompt in argv, the answer on stdout. Never written anywhere else.
_TK_ASK = r"""
import sys, tkinter as tk
from tkinter import simpledialog
root = tk.Tk()
root.withdraw()
root.attributes('-topmost', True)
answer = simpledialog.askstring('QuDeS - DRC rules', sys.argv[1], show='' if sys.argv[2:3] == ['plain'] else '*', parent=root)
root.destroy()
if answer is None:
    sys.exit(2)
sys.stdout.write(answer)
"""


def ask_passphrase(ctx: Ctx, prompt: str, python: Path | None = None) -> str | None:
    """In a terminal: typed there, not shown. With --gui: a small window. Otherwise (stdin a pipe, as drc_crypt reads
    it): the next line of stdin. None when the user cancels (a blank answer or Cancel)."""
    if not ctx.gui:
        if sys.stdin.isatty():
            try:
                return getpass.getpass(f'{prompt}: ') or None
            except (EOFError, KeyboardInterrupt):
                return None
        say(f'{prompt}: (read from stdin)')
        return sys.stdin.readline().lstrip('﻿').rstrip('\r\n') or None
    py = str(python or sys.executable)
    res = subprocess.run([py, '-c', _TK_ASK, prompt], capture_output=True, text=True, encoding='utf-8',
                         env={**os.environ, **ctx.gui_env})
    if res.returncode == 2:
        return None
    if res.returncode != 0:
        raise SetupError(f'Could not ask for the passphrase (no terminal and no window): {res.stderr.strip()[-300:]}')
    return res.stdout or None


def ask_typed(ctx: Ctx, prompt: str) -> str:
    """A word typed by the user (shown as typed): in the terminal, a small window with --gui, else a line of stdin."""
    if ctx.gui:
        py = ctx.lay.python if ctx.lay.python.is_file() else Path(sys.executable)
        res = subprocess.run([str(py), '-c', _TK_ASK, prompt, 'plain'], capture_output=True, text=True, encoding='utf-8',
                             env={**os.environ, **ctx.gui_env})
        return res.stdout if res.returncode == 0 else ''
    if sys.stdin.isatty():
        try:
            return input(f'{prompt}: ')
        except (EOFError, KeyboardInterrupt):
            return ''
    say(f'{prompt}: (read from stdin)')
    return sys.stdin.readline().strip()


def read_marker(ctx: Ctx) -> dict:
    try:
        return json.loads(ctx.marker.read_text(encoding='utf-8-sig'))
    except (OSError, ValueError):
        return {}


def owner_ids(ctx: Ctx) -> tuple[int, int] | None:
    try:
        import pwd

        pw = pwd.getpwnam(ctx.owner)
        return pw.pw_uid, pw.pw_gid
    except (KeyError, ImportError):
        return None


def write_owned(ctx: Ctx, path: Path, text: str) -> None:
    """A file in the user's app folder (the marker), owned by the user, not by root."""
    if ctx.dry:
        say(f'  would write {path}')
        return
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text, encoding='utf-8')
    ids = owner_ids(ctx)
    if ids and os.geteuid() == 0:
        for p in [path] + [q for q in path.parents if str(q).startswith(str(ctx.data)) and q != ctx.data.parent]:
            try:
                os.chown(p, *ids)
            except OSError:
                pass


# ------------------------------------------------------------------------------------------------ the account
def service_ids(ctx: Ctx) -> tuple[int, int]:
    if not ctx.system():
        return os.getuid(), os.getgid()
    import pwd

    for _ in range(10):  # macOS: a user just made with dscl can take a moment to show up
        try:
            pw = pwd.getpwnam(ctx.lay.account)
            return pw.pw_uid, pw.pw_gid
        except KeyError:
            time.sleep(1)
    raise SetupError(f'The account {ctx.lay.account} cannot be found after it was created.')


def ensure_account(ctx: Ctx) -> None:
    acct = ctx.lay.account
    try:
        import pwd

        pwd.getpwnam(acct)
        say(f'The account {acct} is there already.')
        return
    except KeyError:
        pass
    if ctx.lay.macos:
        used = set()
        for kind, key in (('/Users', 'UniqueID'), ('/Groups', 'PrimaryGroupID')):
            out = subprocess.run(['dscl', '.', '-list', kind, key], capture_output=True, text=True).stdout
            used |= {int(x.split()[-1]) for x in out.splitlines() if x.split() and x.split()[-1].lstrip('-').isdigit()}
        free = next((i for i in range(400, 199, -1) if i not in used), None)
        if free is None:
            raise SetupError('No free id between 200 and 400 for the service account.')
        g, u = f'/Groups/{acct}', f'/Users/{acct}'
        for args in ((g,), (g, 'PrimaryGroupID', str(free)), (g, 'RealName', 'QuDeS DRC service'), (g, 'Password', '*'),
                     (u,), (u, 'UniqueID', str(free)), (u, 'PrimaryGroupID', str(free)), (u, 'UserShell', '/usr/bin/false'),
                     (u, 'NFSHomeDirectory', '/var/empty'), (u, 'RealName', 'QuDeS DRC service'), (u, 'Password', '*'),
                     (u, 'IsHidden', '1')):
            ctx.run(['dscl', '.', '-create', *args])
        ctx.run(['dscacheutil', '-flushcache'], check=False)
    else:
        nologin = next((p for p in ('/usr/sbin/nologin', '/sbin/nologin', '/bin/false') if Path(p).exists()), '/bin/false')
        ctx.run(['useradd', '--system', '--user-group', '--home-dir', str(ctx.lay.home), '--no-create-home',
                 '--shell', nologin, '--comment', 'QuDeS DRC service', acct])
    say(f'Created the account {acct}.')


def remove_account(ctx: Ctx) -> None:
    acct = ctx.lay.account
    try:
        import pwd

        pwd.getpwnam(acct)
    except KeyError:
        return
    if ctx.lay.macos:
        ctx.run(['dscl', '.', '-delete', f'/Users/{acct}'], check=False)
        ctx.run(['dscl', '.', '-delete', f'/Groups/{acct}'], check=False)
    else:
        ctx.run(['userdel', acct], check=False)
    say(f'Removed the account {acct}')


def own(ctx: Ctx, path: Path, uid: int, gid: int, mode: int) -> None:
    if ctx.dry:
        say(f'  would set {path}: owner {ctx.lay.account}, mode {mode:o}')
        return
    if ctx.system():
        os.chown(path, uid, gid)
    os.chmod(path, mode)


# ------------------------------------------------------------------------------------------------ the home
def ensure_python(ctx: Ctx, uv: str) -> None:
    """The service's own Python and packages (made again only when the pinned packages changed). First, because the
    code is checked with it (the cryptography package) before any of it is used."""
    lay = ctx.lay
    step(f"The service's home: {lay.home}")
    if ctx.dry:
        say(f'  would make {lay.home}/venv with {", ".join(PACKAGES)}')
        return
    lay.home.mkdir(parents=True, exist_ok=True)
    os.chmod(lay.home, 0o755)
    if ctx.system():
        os.chown(lay.home, 0, 0)
    pins = lay.home / 'venv' / '.qudes-packages'
    if lay.python.is_file() and pins.is_file() and pins.read_text(encoding='utf-8') == '\n'.join(PACKAGES):
        say('Its own Python and packages are there already.')
        return
    step('Its own Python and packages (copies, not links into your uv cache)')
    env = {**os.environ, 'UV_PYTHON_INSTALL_DIR': str(lay.home / 'python'), 'UV_CACHE_DIR': str(lay.home / 'uv-cache'),
           'UV_LINK_MODE': 'copy', 'UV_NO_CONFIG': '1'}
    env.pop('VIRTUAL_ENV', None)
    ctx.run([uv, 'python', 'install', '3.13', '--no-bin', '--quiet'], env=env)
    bases = sorted((lay.home / 'python').glob('cpython-3.13*/bin/python3.13'), reverse=True)
    if not bases:
        raise SetupError(f'No Python 3.13 in {lay.home / "python"}')
    venv = lay.home / 'venv'
    if venv.exists():
        shutil.rmtree(venv)
    ctx.run([uv, 'venv', str(venv), '--python', str(bases[0]), '--quiet'], env=env)
    ctx.run([uv, 'pip', 'install', '--python', str(lay.python), '--quiet', *PACKAGES], env=env)
    shutil.rmtree(lay.home / 'uv-cache', ignore_errors=True)
    if not ctx.dry:
        pins.write_text('\n'.join(PACKAGES), encoding='utf-8')


# A copy built for release (packaging/build_payload.py --release) installs only signed code: no UNSIGNED override.
RELEASE_MARKER = 'packaging/release.json'
RELEASE_REFUSAL = ('this is a released copy of QuDeS, which installs only DRC code signed by the release key. Reinstall '
                   'the release from its official download; nothing was changed.')


def is_release_copy(app: Path) -> bool:
    """Whether `app` was built for release (it carries RELEASE_MARKER)."""
    return (Path(app) / RELEASE_MARKER).is_file()


def installed_copy(lay: Layout, f: str) -> Path:
    """Where the service keeps its copy of a signed file: the code in the home, the scripts in trust/."""
    return lay.home / f if f.startswith('backend/') else lay.trust / f


def stage_code(ctx: Ctx) -> Path:
    """Copy the files this install uses into <home>/incoming (root's) and check them there against the pinned release
    key (at the first install: the app's key, then pinned). Unsigned or changed: installed only after the user, shown
    the changed files, types UNSIGNED. Returns the folder to install from."""
    lay = ctx.lay
    step('Checking the DRC code against the release key')
    if ctx.dry:
        say(f'  would copy {len(SIGNED_FILES)} files into {lay.incoming} and check them there')
        return ctx.app
    inc = lay.incoming
    if inc.exists():
        shutil.rmtree(inc)
    inc.mkdir(mode=0o700)
    for f in SIGNED_FILES + (MANIFEST, SIGNATURE, PUBLIC_KEY):
        src = ctx.app / f
        if not src.is_file():
            if f in SIGNED_FILES:
                raise SetupError(f'{src} is missing: this copy of the app is incomplete.')
            continue
        dst = inc / f
        dst.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(src, dst)
    if ctx.system():
        for root, dirs, files in os.walk(inc):
            for n in dirs + files:
                os.lchown(Path(root) / n, 0, 0)
    pinned = lay.trust / PUBLIC_KEY
    key = pinned if pinned.is_file() else inc / PUBLIC_KEY
    verifier = lay.trust / 'packaging' / 'drc_verify.py'
    verifier = verifier if verifier.is_file() else inc / 'packaging' / 'drc_verify.py'
    res = subprocess.run([str(lay.python), '-I', str(verifier), str(inc), str(key) if key.is_file() else ''],
                         capture_output=True, text=True, encoding='utf-8', errors='replace')
    try:
        result = json.loads(res.stdout.strip().splitlines()[-1])
    except (ValueError, IndexError):
        raise SetupError(f'The DRC code could not be checked: {res.stderr.strip()[-300:]}') from None
    ctx.signed = bool(result['ok'])
    if result['ok']:
        say(f'  {result["why"]}', 'green')
        if not pinned.is_file():
            say(f'  From now on this service takes only DRC code signed with the release key {result["key"]}. Compare it '
                'with the fingerprint that sign_drc.py keygen printed.')
        return inc
    if is_release_copy(ctx.app):
        shutil.rmtree(inc, ignore_errors=True)
        raise SetupError(f'the DRC code is not signed ({result["why"]}): {RELEASE_REFUSAL}')
    changed = [f for f in SIGNED_FILES if not installed_copy(lay, f).is_file()
               or text_hash(installed_copy(lay, f)) != text_hash(inc / f)]
    say(f'This DRC code is not signed by the release key the service trusts: {result["why"]}.', 'yellow')
    say('Installing it lets this code run as the DRC service, with your rules decrypted, and as root. Only go on if you '
        'made or checked these changes yourself (a development copy of the app). Changed from what the service has now:',
        'yellow')
    for f in changed or ['(nothing: the same code as installed)']:
        say(f'  {f}')
    if ask_typed(ctx, 'Type UNSIGNED to install it anyway (anything else stops)').strip() != 'UNSIGNED':
        shutil.rmtree(inc, ignore_errors=True)
        raise SetupError('the DRC code is not signed, and installing it anyway was not confirmed (nothing was changed).')
    return inc


def add_unknown_files(ctx: Ctx, inc: Path) -> None:
    """The installer that checked <home>/incoming may be older than this one and not know every file this one installs
    (a module added since): bring those in from the app as it did, and check them here the same way - against the
    release key, or shown and confirmed with UNSIGNED. Nothing is installed that was not checked or shown."""
    lay = ctx.lay
    missing = [f for f in SIGNED_FILES if not (inc / f).is_file()]
    if not missing:
        return
    step('Files the installer that checked the code did not know')
    for f in missing:
        src = ctx.app / f
        if not src.is_file():
            raise SetupError(f'{src} is missing: this copy of the app is incomplete.')
        dst = inc / f
        dst.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(src, dst)
        if ctx.system():
            os.lchown(dst, 0, 0)
    if ctx.signed:
        pinned = lay.trust / PUBLIC_KEY
        key = pinned if pinned.is_file() else inc / PUBLIC_KEY
        verifier = lay.trust / 'packaging' / 'drc_verify.py'
        verifier = verifier if verifier.is_file() else inc / 'packaging' / 'drc_verify.py'
        res = subprocess.run([str(lay.python), '-I', str(verifier), str(inc), str(key)],
                             capture_output=True, text=True, encoding='utf-8', errors='replace')
        try:
            ok = json.loads(res.stdout.strip().splitlines()[-1])
        except (ValueError, IndexError):
            raise SetupError(f'The DRC code could not be checked: {res.stderr.strip()[-300:]}') from None
        if not ok['ok']:
            shutil.rmtree(inc, ignore_errors=True)
            raise SetupError(f'the files added for this installer are not signed by the release key ({ok["why"]}); '
                             'nothing was changed.')
        return
    if is_release_copy(ctx.app):
        shutil.rmtree(inc, ignore_errors=True)
        raise SetupError(f'the added DRC files are not signed: {RELEASE_REFUSAL}')
    say('This installer also installs these files, which the service does not have and the installer that checked the '
        'code did not show:', 'yellow')
    for f in missing:
        say(f'  {f}')
    if ask_typed(ctx, 'Type UNSIGNED to install them too (anything else stops)').strip() != 'UNSIGNED':
        shutil.rmtree(inc, ignore_errors=True)
        raise SetupError('the added DRC files are not signed, and installing them was not confirmed (nothing was changed).')


def run_checked_installer(ctx: Ctx, src: Path, argv: list[str]) -> int | None:
    """When the checked copy brings another installer than this one, go on with that one (the release's own: it may set
    up more than this one knows), run from <home>/incoming. Its exit code; None to go on here."""
    new = src / 'packaging' / 'drc_service_install.py'
    if ctx.dry or text_hash(new) == text_hash(Path(__file__)):
        return None
    step('Going on with the checked copy of the new installer')
    rest = [a for a in argv if a not in ('--staged', '--signed')]
    return subprocess.call([sys.executable, '-I', str(new), *rest, '--staged', *(['--signed'] if ctx.signed else [])])


def pin_trust(ctx: Ctx, src: Path) -> None:
    """The service's own copies of the elevated scripts (what later elevated steps run), and the release key the first
    time a signed release is installed. A pinned key is never replaced by an install: uninstall and set up again."""
    lay = ctx.lay
    if ctx.dry:
        say(f'  would keep copies of the elevated scripts in {lay.trust}')
        return
    files = list(SCRIPT_FILES) + [f for f in (MANIFEST, SIGNATURE) if (src / f).is_file()]
    if ctx.signed and not (lay.trust / PUBLIC_KEY).is_file() and (src / PUBLIC_KEY).is_file():
        files.append(PUBLIC_KEY)
    for f in files:
        dst = lay.trust / f
        dst.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(src / f, dst)
    for root, dirs, names in os.walk(lay.trust):
        for n in dirs:
            os.chmod(Path(root) / n, 0o755)
        for n in names:
            os.chmod(Path(root) / n, 0o644)
        if ctx.system():
            for n in dirs + names:
                os.lchown(Path(root) / n, 0, 0)
    os.chmod(lay.trust, 0o755)
    if ctx.system():
        os.chown(lay.trust, 0, 0)


def build_home(ctx: Ctx, src: Path) -> None:
    """The service's copy of the DRC code, from the checked copy in <home>/incoming, and how it is started."""
    lay = ctx.lay
    if ctx.dry:
        say(f'  would copy {len(DRC_FILES)} DRC files into {lay.home}')
        return
    code = lay.home / 'backend'
    if code.exists():
        shutil.rmtree(code)
    for f in DRC_FILES:
        dst = lay.home / f
        dst.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(src / f, dst)
        os.chmod(dst, 0o644)
    for d in (code, code / 'services'):
        os.chmod(d, 0o755)
    # What the service is told: where the decks are, where it writes, its port. -E -s: no PYTHON* variables, no user
    # site. Its output goes to the log folder only it and root can read (an error message could quote a rule).
    run = (
        'import os\nimport runpy\nimport sys\n\n'
        f'log = open({str(lay.logs / "service.log")!r}, "a", encoding="utf-8", buffering=1)\n'
        'sys.stdout = sys.stderr = log\n'
        f'os.environ.update({{"QUDES_DRC_VAULT": {str(lay.vault)!r}, "QUDES_DRC_WORK": {str(lay.work)!r}, '
        f'"QUDES_DRC_PORT": "{ctx.port}", "QUDES_DATA_DIR": {str(lay.data)!r}, '
        f'"HOME": {str(lay.data)!r}}})\n'
        'print("starting", flush=True)\n'
        'runpy.run_module("backend.drc_service", run_name="__main__")\n')
    (lay.home / 'run_service.py').write_text(run, encoding='ascii')
    own_dirs = {lay.vault, lay.work, lay.data}  # the service account's (macOS: inside the home), left as they are
    for root, dirs, files in os.walk(lay.home):
        dirs[:] = [d for d in dirs if Path(root) / d not in own_dirs]
        for d in dirs:
            p = Path(root) / d
            if not p.is_symlink():
                os.chmod(p, os.stat(p).st_mode & ~0o022)  # nobody but root may change what the service runs
        for f in files:
            p = Path(root) / f
            if not p.is_symlink():
                os.chmod(p, os.stat(p).st_mode & ~0o022)
    if ctx.system():
        for root, dirs, files in os.walk(lay.home):
            dirs[:] = [d for d in dirs if Path(root) / d not in own_dirs]
            for n in dirs + files:
                os.lchown(Path(root) / n, 0, 0)
        os.chown(lay.home, 0, 0)
    if ctx.stage is None:
        check_parents(lay.home)


def check_parents(path: Path) -> None:
    """The home must not sit in a folder a non-root account can change: a parent you can write lets you rename the
    home away and put other code in its place."""
    for p in path.parents:
        try:
            st = p.stat()
        except OSError:
            continue
        if st.st_uid != 0 or st.st_mode & 0o022:
            say(f'Warning: {p} is owned by uid {st.st_uid} or writable by others: make sure no other account can '
                f'change it, or the service home {path} is not protected.', 'yellow')
            return


def make_dirs(ctx: Ctx, uid: int, gid: int) -> None:
    lay = ctx.lay
    for path, mode, owner in ((lay.vault, 0o700, (uid, gid)), (lay.work, 0o755, (uid, gid)), (lay.data, 0o700, (uid, gid)),
                              (lay.logs, 0o700, (uid, gid))):
        if not ctx.dry:
            path.mkdir(parents=True, exist_ok=True)
        own(ctx, path, owner[0], owner[1], mode)
    if not lay.macos and not ctx.dry and hasattr(lay, 'state'):
        os.chmod(lay.state, 0o755)


# ------------------------------------------------------------------------------------------------ the decks
def _private_dir(ctx: Ctx, d: Path) -> None:
    d.mkdir(mode=0o700, parents=True, exist_ok=True)
    os.chmod(d, 0o700)
    if ctx.system():
        os.chown(d, 0, 0)


def make_recovery(ctx: Ctx) -> None:
    """The recovery key pair in <home>-recovery (root's, mode 700; drc_crypt recovery-keygen keeps a pair that is
    there): every deck written from now on carries a copy its private half opens, so root can give the decks a new
    passphrase when it is forgotten (edit --recover)."""
    lay = ctx.lay
    rec = lay.recovery
    step(f'The recovery key: {rec} (root only)')
    if ctx.dry:
        say(f'  would make the recovery key pair in {rec} (mode 700)')
        return
    if rec.is_symlink() or (rec.exists() and not rec.is_dir()):
        raise SetupError(f'{rec} is not a folder: move it away and set the service up again.')
    if rec.is_dir() and not (root_owned(rec, ctx.stage) and rec.stat().st_mode & 0o077 == 0):
        say(f'{rec} was open to others: what was in it is removed and a new recovery key is made.', 'yellow')
        shutil.rmtree(rec)
    _private_dir(ctx, rec)
    res = subprocess.run([str(lay.python), '-E', '-s', '-X', 'utf8', '-m', 'backend.services.drc_crypt', 'recovery-keygen',
                          str(rec)], cwd=str(lay.home), capture_output=True, text=True)
    if res.returncode != 0:
        raise SetupError(f'Could not make the recovery key: {res.stderr.strip()[-300:]}')
    for f in rec.iterdir():
        if f.is_file():
            os.chmod(f, 0o600)
            if ctx.system():
                os.chown(f, 0, 0)
    say(f'  Recovery key {res.stdout.strip()}. Root can recover the rules with it if the passphrase is forgotten.')


def add_recovery(ctx: Ctx, phrase: str | None) -> str | None:
    """Decks without a recovery copy for the current recovery key, written again with the same passphrase, now with
    the recovery copy. Asks for the passphrase when none was typed (Enter: not now). Returns the passphrase when it
    opened them (to unlock the service right away), else None."""
    lay = ctx.lay
    decks = sorted(lay.vault.glob('*.qdeck')) if lay.vault.is_dir() and not ctx.dry else []
    if not decks:
        return phrase
    py = [str(lay.python), '-E', '-s', '-X', 'utf8', '-m', 'backend.services.drc_crypt']
    res = subprocess.run([*py, 'recovery-status', *map(str, decks)], cwd=str(lay.home), capture_output=True, text=True)
    try:
        missing = [d['name'] for d in json.loads(res.stdout.strip().splitlines()[-1])['decks'] if not d['current']]
    except (ValueError, IndexError, KeyError):
        return phrase
    if not missing:
        return phrase
    step(f'Adding the recovery copy to {", ".join(missing)}')
    say('These have no recovery copy for the current recovery key. Type your passphrase once to add it (Enter: not now; Edit rules '
        'or Change passphrase adds it later).')
    phrase = phrase or ask_passphrase(ctx, 'Your DRC passphrase (Enter: not now)', lay.python)
    if not phrase:
        say('To add the current recovery key later, use Edit rules or Change passphrase.', 'yellow')
        return None
    stats = {n: (lay.vault / n).stat() for n in missing}
    res = subprocess.run([*py, 'add-recovery', *(str(lay.vault / n) for n in missing)], input=(phrase + '\n').encode('utf-8'),
                         cwd=str(lay.home), capture_output=True)
    for n, st in stats.items():  # written anew as root: back to the service's account, 600
        p = lay.vault / n
        if p.exists():
            if ctx.system():
                os.chown(p, st.st_uid, st.st_gid)
            os.chmod(p, 0o600)
    if res.returncode != 0:
        say('Not added (not the passphrase of these decks?). Nothing was changed.', 'yellow')
        return None
    say('  Added: root can now recover them if the passphrase is forgotten.', 'green')
    return phrase


def crypt(ctx: Ctx, verb: str, src: Path, dst: Path, phrase: str) -> int:
    """encrypt / decrypt a deck with the service's Python (backend/services/drc_crypt.py), the passphrase on stdin."""
    if ctx.dry:
        say(f'  would {verb} {src} -> {dst}')
        return 0
    res = subprocess.run([str(ctx.lay.python), '-E', '-s', '-X', 'utf8', '-m', 'backend.services.drc_crypt', verb, str(src),
                          str(dst)], input=(phrase + '\n').encode('utf-8'), cwd=str(ctx.lay.home), capture_output=True)
    return res.returncode


def protect_decks(ctx: Ctx, uid: int, gid: int) -> str | None:
    """Encrypt the plain decks of the drop folder into the vault, move encrypted ones in, lock the vault. Returns the
    passphrase when one was typed (to unlock the service right away)."""
    lay = ctx.lay
    step(f'The decks: from {ctx.drop} into the vault {lay.vault}')
    try:
        dropped = sorted(p for p in ctx.drop.iterdir() if p.suffix in ('.json', '.qdeck') and p.is_file())
    except FileNotFoundError:
        dropped = []
    in_vault = sorted(lay.vault.glob('*.qdeck')) if lay.vault.is_dir() else []
    if not dropped and not in_vault and not any(lay.vault.glob('*.json')):
        raise SetupError(f'No rule deck in {ctx.drop} - put the decks there first (one <ruleset id>.json each, e.g. '
                         'foundry.json, or an encrypted <ruleset id>.qdeck).')
    plain = [p for p in dropped if p.suffix == '.json']
    phrase = None
    if ctx.dry:
        for p in dropped:
            say(f'  would {"encrypt" if p.suffix == ".json" else "move"} {p} -> {lay.vault / (p.stem + ".qdeck")}'
                + (' (asking for your passphrase)' if p.suffix == '.json' else ''))
        say(f'  would lock {lay.vault}: owner {lay.account}, mode 700, files 600')
        return None
    if plain:
        step(f'Encrypting {", ".join(p.name for p in plain)} with your passphrase')
        say('Only you know it: the service asks for it after each start. Keep it in a password manager. Lost, the decks '
            'cannot be read again. Never type it into a chat with an AI agent.')
        existing = in_vault or [p for p in dropped if p.suffix == '.qdeck']
        while not phrase:
            p1 = ask_passphrase(ctx, f'Passphrase (at least {MIN_PASSPHRASE} characters)', lay.python)
            if p1 is None:
                raise SetupError('No passphrase given: nothing was encrypted.')
            if len(p1) < MIN_PASSPHRASE:
                say('Too short.', 'yellow')
                continue
            if existing:  # the vault has one passphrase: it must open the decks already encrypted
                probe = lay.vault / f'probe-{os.getpid()}.tmp'  # in the locked vault, never in /tmp
                if crypt(ctx, 'decrypt', existing[0], probe, p1) != 0:
                    say('That is not the passphrase of the decks already encrypted.', 'yellow')
                    continue
                if probe.exists():
                    wipe(probe)
            elif ask_passphrase(ctx, 'The same again', lay.python) != p1:
                say('They differ.', 'yellow')
                continue
            phrase = p1
        for src in plain:
            dst = lay.vault / (src.stem + '.qdeck')
            new, check = Path(str(dst) + '.new'), Path(str(dst) + '.check')
            if crypt(ctx, 'encrypt', src, new, phrase) != 0:
                raise SetupError(f'Could not encrypt {src.name}')
            if not ctx.dry:
                if crypt(ctx, 'decrypt', new, check, phrase) != 0 or sha(check) != sha(src):
                    raise SetupError(f'The encrypted {src.name} does not read back the same')
                wipe(check)
                os.replace(new, dst)
                wipe(src)
            say(f'  {src.name} -> {dst.name}')
    for src in (p for p in dropped if p.suffix == '.qdeck'):  # encrypted elsewhere: moved in as it is
        dst = lay.vault / src.name
        if ctx.dry:
            say(f'  would move {src} -> {dst}')
            continue
        shutil.copyfile(src, dst)
        if sha(dst) != sha(src):
            raise SetupError(f'Could not copy {src.name} into the vault')
        src.unlink()
        say(f'  {src.name} -> the vault (it stays encrypted)')
    for p in sorted(lay.vault.iterdir()) if lay.vault.is_dir() else []:
        own(ctx, p, uid, gid, 0o600)
    own(ctx, lay.vault, uid, gid, 0o700)
    verify_vault(ctx, uid)
    return phrase


def verify_vault(ctx: Ctx, uid: int) -> None:
    """Only the service's account may open the vault and the decks in it."""
    if ctx.dry:
        return
    for p in [ctx.lay.vault] + sorted(ctx.lay.vault.iterdir()):
        st = p.lstat()
        if st.st_uid != uid or st.st_mode & 0o077 or (p != ctx.lay.vault and not p.is_file()):
            raise SetupError(f'{p} is still open to others (owner uid {st.st_uid}, mode {st.st_mode & 0o777:o})')
    say('Only the service (and root) can open the decks.')


# ------------------------------------------------------------------------------------------------ the service manager
def systemd_unit(lay: Layout, port: int) -> str:
    rw = ' '.join(p.as_posix() for p in (lay.state, lay.logs))
    return f"""# QuDeS DRC service (packaging/drc_service_install.py): checks layouts against the rule decks only it can read,
# answers with rule codes and regions. Started on demand (the Design tab's Start DRC service): no [Install] section.
[Unit]
Description=QuDeS DRC service (127.0.0.1:{port})
After=network.target

[Service]
Type=simple
User={lay.account}
Group={lay.account}
WorkingDirectory={lay.home.as_posix()}
ExecStart={lay.python.as_posix()} -E -s {(lay.home / 'run_service.py').as_posix()}
Restart=on-failure
RestartSec=5
UMask=0022
NoNewPrivileges=yes
ProtectSystem=strict
ProtectHome=yes
PrivateTmp=yes
PrivateDevices=yes
ProtectKernelTunables=yes
ProtectKernelModules=yes
ProtectKernelLogs=yes
ProtectControlGroups=yes
ProtectClock=yes
ProtectHostname=yes
RestrictSUIDSGID=yes
RestrictRealtime=yes
RestrictNamespaces=yes
LockPersonality=yes
CapabilityBoundingSet=
ReadWritePaths={rw}
RestrictAddressFamilies=AF_INET AF_INET6 AF_UNIX
IPAddressAllow=localhost
IPAddressDeny=any
"""


POLKIT_RULE = """// QuDeS (packaging/drc_service_install.py): any local, active user may start, stop and restart the DRC service -
// nothing else about it, and no other unit. Start / Stop DRC service in the app then need no password.
polkit.addRule(function(action, subject) {
    if (action.id == "org.freedesktop.systemd1.manage-units" &&
        action.lookup("unit") == "%s" &&
        subject.local && subject.active) {
        var verb = action.lookup("verb");
        if (verb == "start" || verb == "stop" || verb == "restart") {
            return polkit.Result.YES;
        }
    }
});
""" % UNIT


def launchd_plist(lay: Layout) -> str:
    return f"""<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<!-- QuDeS DRC service (packaging/drc_service_install.py): checks layouts against the rule decks only it can read.
     KeepAlive / SuccessfulExit false restarts it when it fails; launchd then also starts it when the computer starts
     (with the rules locked). `launchctl kill TERM` stops it until the next kickstart or restart. -->
<plist version="1.0">
<dict>
  <key>Label</key><string>{LABEL}</string>
  <key>UserName</key><string>{lay.account}</string>
  <key>GroupName</key><string>{lay.account}</string>
  <key>ProgramArguments</key>
  <array>
    <string>{lay.python.as_posix()}</string><string>-E</string><string>-s</string><string>{(lay.home / 'run_service.py').as_posix()}</string>
  </array>
  <key>WorkingDirectory</key><string>{lay.home.as_posix()}</string>
  <key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>
  <key>ThrottleInterval</key><integer>10</integer>
  <key>Umask</key><integer>18</integer>
  <key>ProcessType</key><string>Background</string>
  <key>StandardOutPath</key><string>{(lay.logs / 'launchd.log').as_posix()}</string>
  <key>StandardErrorPath</key><string>{(lay.logs / 'launchd.log').as_posix()}</string>
</dict>
</plist>
"""


SUDOERS = f"""# QuDeS (packaging/drc_service_install.py): every local user may start and stop the DRC service - only these two
# commands, nothing else as root. Start / Stop DRC service in the app run them with sudo -n.
%staff ALL=(root) NOPASSWD: /bin/launchctl kickstart system/{LABEL}, /bin/launchctl kill TERM system/{LABEL}
"""


def write_root_file(ctx: Ctx, path: Path, text: str, mode: int = 0o644) -> None:
    if ctx.dry:
        say(f'  would write {path} ({len(text)} bytes)')
        return
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name('.' + path.name + '.tmp')  # sudo ignores files with a dot in sudoers.d while it is written
    tmp.write_text(text, encoding='utf-8')
    os.chmod(tmp, mode)
    if ctx.system():
        os.chown(tmp, 0, 0)
    if path.name == 'qudes-drc' and 'sudoers' in str(path) and ctx.system():
        res = subprocess.run(['visudo', '-cf', str(tmp)], capture_output=True, text=True)
        if res.returncode != 0:
            tmp.unlink()
            raise SetupError(f'The sudoers rule did not check out: {res.stdout}{res.stderr}')
    os.replace(tmp, path)


def install_service(ctx: Ctx) -> None:
    lay = ctx.lay
    if lay.macos:
        step(f'The LaunchDaemon: {lay.service_file}')
        write_root_file(ctx, lay.service_file, launchd_plist(lay))
        if ctx.system():
            ctx.run(['plutil', '-lint', str(lay.service_file)])
        step(f'Letting users start and stop it: {lay.permission_file}')
        write_root_file(ctx, lay.permission_file, SUDOERS, 0o440)
        if ctx.system() or ctx.dry:
            ctx.run(['launchctl', 'bootout', f'system/{LABEL}'], check=False, capture_output=True)
            ctx.run(['launchctl', 'bootstrap', 'system', str(lay.service_file)])
            ctx.run(['launchctl', 'kickstart', '-k', f'system/{LABEL}'])
    else:
        step(f'The systemd unit: {lay.service_file}')
        write_root_file(ctx, lay.service_file, systemd_unit(lay, ctx.port))
        step(f'Letting users start and stop it: {lay.permission_file}')
        write_root_file(ctx, lay.permission_file, POLKIT_RULE)
        if ctx.system() or ctx.dry:
            ctx.run(['systemctl', 'daemon-reload'])
            ctx.run(['systemctl', 'restart', UNIT])


def stop_service(ctx: Ctx) -> None:
    if not (ctx.system() or ctx.dry):
        return
    if ctx.lay.macos:
        ctx.run(['launchctl', 'bootout', f'system/{LABEL}'], check=False, capture_output=True)
    else:
        ctx.run(['systemctl', 'stop', UNIT], check=False, capture_output=True)


def wait_for_service(ctx: Ctx, seconds: int = 60) -> list:
    base = f'http://127.0.0.1:{ctx.port}'
    step(f'Waiting for it on 127.0.0.1:{ctx.port} (up to a minute)')
    if ctx.dry:
        return []
    for i in range(seconds):
        time.sleep(1)
        try:
            if http('GET', f'{base}/health', timeout=2).get('ok'):
                return http('GET', f'{base}/rulesets')
        except (OSError, ValueError):
            pass
        if i % 10 == 9:
            say(f'  still waiting ({i + 1} s)')
    log = ctx.lay.logs / 'service.log'
    tail = ''
    try:
        tail = '\nIts log, last lines:\n' + '\n'.join(log.read_text(encoding='utf-8', errors='replace').splitlines()[-15:])
    except OSError:
        tail = f'\nIt wrote no log ({log}): it did not start.'
    how = (f'sudo launchctl print system/{LABEL}' if ctx.lay.macos else f'systemctl status {UNIT}; journalctl -u {UNIT}')
    raise SetupError(f'The service did not answer on port {ctx.port} ({how}).{tail}')


def unlock_service(ctx: Ctx, sets: list, phrase: str | None) -> list:
    base = f'http://127.0.0.1:{ctx.port}'
    if not any(s.get('locked') for s in sets):
        return sets
    step('Unlocking the rules in the service')
    if not phrase:
        phrase = ask_passphrase(ctx, 'Your passphrase, to unlock the rules now (blank: later)', ctx.lay.python)
    if phrase:
        check_listener(ctx, ctx.port)
        try:
            r = http('POST', f'{base}/unlock', {'passphrase': phrase}, timeout=60)
            say(f'Unlocked: {", ".join(r.get("unlocked") or [])}')
        except urllib.error.HTTPError as exc:
            say(f'Not unlocked ({http_detail(exc)}): Start DRC service in the app asks again.', 'yellow')
        return http('GET', f'{base}/rulesets')
    return sets


def other_copies(ctx: Ctx, names: list[str]) -> list[Path]:
    """Copies of the decks still under the app folder (outside the vault).

    The folders that never hold a deck are skipped (drc-service-install.ps1's Find-Files skips the same). dist is
    searched, since a built installer's payload holds a copy of the app.
    """
    skip = {'node_modules', '.venv', '.git', '__pycache__', 'tools', '.test_tmp'}
    found = []
    for root, dirs, files in os.walk(ctx.app):
        dirs[:] = [d for d in dirs if d not in skip]
        for f in files:
            if f in names:
                found.append(Path(root) / f)
    return found


# ------------------------------------------------------------------------------------------------ the commands
def cmd_install(args) -> int:
    ctx = Ctx(args)
    lay = ctx.lay
    say('QuDeS - protecting the DRC rules: encrypting them and setting up the DRC service that alone can read them.',
        'cyan')
    if ctx.system() and os.geteuid() != 0:
        raise SetupError('Run this as root (sudo), or use --stage DIR for a test install.')
    uv = args.uv or shutil.which('uv') or str(Path.home() / '.local' / 'bin' / 'uv')
    if not Path(uv).is_file() and not ctx.dry:
        raise SetupError('uv not found: pass --uv <path to uv>')
    os.umask(0o022)
    step('Stopping the service if it runs')
    stop_service(ctx)
    if ctx.system() or ctx.dry:
        step(f'The service account: {lay.account}')
        ensure_account(ctx) if not ctx.dry else say(f'  would create the account {lay.account} if missing')
    uid, gid = service_ids(ctx) if not ctx.dry else (0, 0)
    ensure_python(ctx, uv)
    if args.staged:  # run by the service's own installer, which checked this copy in <home>/incoming
        src = lay.incoming
        if not ctx.dry and not (src.is_dir() and root_owned(src, ctx.stage)):
            raise SetupError(f'{src} is not a checked copy that only root can change.')
        ctx.signed = bool(args.signed)
        if not ctx.dry:
            add_unknown_files(ctx, src)
    else:
        src = stage_code(ctx)
        rc = run_checked_installer(ctx, src, getattr(args, 'argv', sys.argv[1:]))
        if rc is not None:
            return rc
    build_home(ctx, src)
    pin_trust(ctx, src)
    make_dirs(ctx, uid, gid)
    make_recovery(ctx)
    phrase = protect_decks(ctx, uid, gid)
    phrase = add_recovery(ctx, phrase)
    # The decks are in the vault now: should the rest fail, the app must still know where they are (and that the setup
    # did not finish: no "home" yet), so the next Start DRC service sets it up again.
    write_owned(ctx, ctx.marker, json.dumps({'vault': str(lay.vault), 'account': lay.account, 'port': ctx.port}, indent=2) + '\n')
    install_service(ctx)
    sets = wait_for_service(ctx) if (ctx.system() or args.wait) else []
    sets = unlock_service(ctx, sets, phrase) if sets else sets
    phrase = None
    if sets:
        say('Running. Rule sets: ' + ', '.join(f'{s["id"]} (locked)' if s.get('locked') else f'{s["id"]} ({s.get("count")} rules)'
                                                for s in sets), 'green')
    # For the app (where the service's copy of the code is, where the vault is) and the uninstaller. Nothing secret.
    info = {'home': str(lay.home), 'port': ctx.port, 'account': lay.account, 'vault': str(lay.vault), 'work': str(lay.work),
            'logs': str(lay.logs), 'os': 'macos' if lay.macos else 'linux', 'service': LABEL if lay.macos else UNIT,
            'installed': time.strftime('%Y-%m-%dT%H:%M:%S')}
    write_owned(ctx, ctx.marker, json.dumps(info, indent=2) + '\n')
    write_root_file(ctx, lay.home / 'service.json', json.dumps(info, indent=2) + '\n')
    step('Other copies of the decks your account can still read')
    names = sorted({p.stem + '.json' for p in (lay.vault.iterdir() if lay.vault.is_dir() and not ctx.dry else [])}) or ['foundry.json']
    copies = other_copies(ctx, names)
    if copies:
        say('These copies are not protected: delete them (and the deck in git history: see the docs):', 'yellow')
        for c in copies:
            say(f'  {c}')
    else:
        say('None under the app folder.')
    if not ctx.dry:
        shutil.rmtree(lay.incoming, ignore_errors=True)
    say(f'\nCheck from your own account:  ls {lay.vault}   ->  Permission denied.')
    return 0


def cmd_uninstall(args) -> int:
    ctx = Ctx(args)
    lay = ctx.lay
    say('QuDeS - removing the DRC service', 'cyan')
    if ctx.system() and os.geteuid() != 0:
        raise SetupError('Run this as root (sudo).')
    stop_service(ctx)
    for f in (lay.service_file, lay.permission_file):
        if f.exists():
            ctx.run(['rm', '-f', str(f)]) if ctx.dry else f.unlink()
            say(f'Removed {f}')
    if not lay.macos and (ctx.system() or ctx.dry):
        ctx.run(['systemctl', 'daemon-reload'], check=False)
    keep = {lay.vault} if not args.unlock_vault else set()
    if lay.home.exists():
        for p in sorted(lay.home.iterdir()):
            if p in keep:
                continue
            if ctx.dry:
                say(f'  would remove {p}')
            elif p.is_dir() and not p.is_symlink():
                shutil.rmtree(p)
            else:
                p.unlink()
        if not ctx.dry and (not keep or not any(lay.home.iterdir())):
            shutil.rmtree(lay.home, ignore_errors=True)
        say(f'Removed {lay.home}' + (' (the vault in it stays locked)' if keep and lay.vault.parent == lay.home else ''))
    if args.unlock_vault:
        ids = owner_ids(ctx)
        if lay.vault.is_dir():
            if not ctx.dry:
                ctx.drop.mkdir(parents=True, exist_ok=True)
            for p in sorted(lay.vault.iterdir()):
                dst = ctx.drop / p.name
                if ctx.dry:
                    say(f'  would move {p} -> {dst}')
                    continue
                shutil.move(str(p), str(dst))
                if ids and os.geteuid() == 0:
                    os.chown(dst, *ids)
                os.chmod(dst, 0o600)
            say(f'The decks are back in {ctx.drop} (encrypted ones stay encrypted)')
        for d in ([lay.state] if not lay.macos else []) + [lay.logs, lay.home]:
            if d.exists() and not ctx.dry:
                shutil.rmtree(d, ignore_errors=True)
        if ctx.system() or ctx.dry:
            remove_account(ctx) if not ctx.dry else say(f'  would remove the account {lay.account}')
        if ctx.marker.exists() and not ctx.dry:
            ctx.marker.unlink()
    else:
        # the vault stays the service account's: the app still knows where it is (and that it is locked)
        write_owned(ctx, ctx.marker, json.dumps({'vault': str(lay.vault), 'account': lay.account,
                                                 'uninstalled': time.strftime('%Y-%m-%dT%H:%M:%S')}, indent=2) + '\n')
        say(f'The vault {lay.vault} stays locked (uninstall --unlock-vault gives the decks back).')
    return 0


def _service_port(ctx: Ctx) -> int:
    m = read_marker(ctx)
    try:
        return int(m.get('port') or ctx.port)
    except (TypeError, ValueError):
        return ctx.port


def cmd_unlock(args) -> int:
    """Runs as you, no root: the passphrase goes to the service on 127.0.0.1 only, which decrypts the decks into its
    own memory; the files stay encrypted. Type it here only, never into a chat with an AI agent."""
    ctx = Ctx(args)
    base = f'http://127.0.0.1:{_service_port(ctx)}'
    try:
        sets = http('GET', f'{base}/rulesets')
    except (OSError, ValueError):
        say(f'The DRC service does not answer at {base}. Start it with Start DRC service in the Design tab.', 'red')
        return 1
    locked = [s for s in sets if s.get('locked')]
    if not locked:
        say('The DRC rules are unlocked already.', 'green')
        return 0
    say('Locked: ' + ', '.join(s.get('label') or s['id'] for s in locked))
    try:
        check_listener(ctx, _service_port(ctx))
    except SetupError as exc:
        say(str(exc), 'red')
        return 1
    for _ in range(3):
        phrase = ask_passphrase(ctx, 'Your DRC passphrase')
        if not phrase:
            return 1
        try:
            r = http('POST', f'{base}/unlock', {'passphrase': phrase}, timeout=60)
            say(f'Unlocked: {", ".join(r.get("unlocked") or [])}. Run DRC works until the service stops.', 'green')
            return 0
        except urllib.error.HTTPError as exc:
            say(http_detail(exc), 'yellow')
        finally:
            phrase = None
    say('Not unlocked.', 'red')
    return 1


def send_unlock(ctx: Ctx, phrase: str) -> bool:
    """Give the running service the passphrase (it reads the decks again). False when it is not running or refused."""
    port = _service_port(ctx)
    try:
        check_listener(ctx, port)
        http('POST', f'http://127.0.0.1:{port}/unlock', {'passphrase': phrase}, timeout=60)
        return True
    except (OSError, urllib.error.HTTPError):
        return False


def edit_change_passphrase(ctx: Ctx) -> int:
    """Every deck in the vault encrypted again with a new passphrase (backend/services/drc_crypt.py rekey, run by the
    service's Python: all are opened first, so a wrong passphrase changes nothing), then the running service gets it."""
    lay = ctx.lay
    decks = sorted(lay.vault.glob('*.qdeck')) if lay.vault.is_dir() else []
    if not decks:
        raise SetupError(f'There is no encrypted deck in {lay.vault}')
    py = lay.home / 'venv' / 'bin' / 'python'
    say('Every encrypted deck is encrypted again with the new passphrase: ' + ', '.join(p.name for p in decks))
    old = ask_passphrase(ctx, 'Your current DRC passphrase', py)
    if not old:
        return 1
    while True:
        new = ask_passphrase(ctx, f'A new passphrase (at least {MIN_PASSPHRASE} characters)', py)
        if new is None:
            say('Nothing was changed.')
            return 1
        if len(new) < MIN_PASSPHRASE:
            say('Too short.', 'yellow')
        elif new == old:
            say('That is the current passphrase.', 'yellow')
        elif ask_passphrase(ctx, 'The same again', py) != new:
            say('They differ.', 'yellow')
        else:
            break
    stats = {p: p.stat() for p in decks}
    res = subprocess.run([str(py), '-E', '-s', '-X', 'utf8', '-m', 'backend.services.drc_crypt', 'rekey', *map(str, decks)],
                         input=f'{old}\n{new}\n'.encode('utf-8'), cwd=str(lay.home), capture_output=True)
    old = None
    for p, st in stats.items():  # rekey writes each deck anew, as root: back to the service's account, 600
        if p.exists():
            if ctx.system():
                os.chown(p, st.st_uid, st.st_gid)
            os.chmod(p, 0o600)
    if res.returncode == 2:
        raise SetupError('The DRC service runs an older copy of the DRC code. Update it first (Stop DRC service, then '
                         'Start DRC service), then change the passphrase. Nothing was changed.')
    if res.returncode != 0:
        raise SetupError('Nothing was changed: ' + res.stderr.decode('utf-8', 'replace').strip())
    say('The passphrase is changed. Keep the new one in a password manager.', 'green')
    say('The DRC service has the rules unlocked with it now.' if send_unlock(ctx, new) else
        'Unlock the rules with the new passphrase the next time you start the DRC service.')
    return 0


def edit_recover(ctx: Ctx) -> int:
    """For a forgotten passphrase: every deck in the vault opened with the recovery key (<home>-recovery, root's) and
    encrypted again with a new passphrase (backend/services/drc_crypt.py recover: all are opened first, so one without a
    recovery copy changes nothing), then the running service gets it."""
    lay = ctx.lay
    key = lay.recovery / 'recovery-mlkem1024.key'
    if not key.is_file():
        key = lay.recovery / 'recovery.key'
    if not key.is_file():
        raise SetupError(f'There is no recovery key in {lay.recovery}. Update the DRC service (Stop DRC service, then '
                         'Start DRC service) to make one. Decks it encrypts from then on can be recovered.')
    decks = sorted(lay.vault.glob('*.qdeck')) if lay.vault.is_dir() else []
    if not decks:
        raise SetupError(f'There is no encrypted deck in {lay.vault}')
    py = lay.home / 'venv' / 'bin' / 'python'
    say('Every encrypted deck is opened with the recovery key and encrypted again with a new passphrase: '
        + ', '.join(p.name for p in decks))
    say('Type the new passphrase only here, never into a chat with an AI agent. Keep it in a password manager.')
    while True:
        new = ask_passphrase(ctx, f'A new passphrase (at least {MIN_PASSPHRASE} characters)', py)
        if new is None:
            say('Nothing was changed.')
            return 1
        if len(new) < MIN_PASSPHRASE:
            say('Too short.', 'yellow')
        elif ask_passphrase(ctx, 'The same again', py) != new:
            say('They differ.', 'yellow')
        else:
            break
    stats = {p: p.stat() for p in decks}
    res = subprocess.run([str(py), '-E', '-s', '-X', 'utf8', '-m', 'backend.services.drc_crypt', 'recover', str(key),
                          *map(str, decks)], input=f'{new}\n'.encode('utf-8'), cwd=str(lay.home), capture_output=True)
    for p, st in stats.items():  # written anew as root: back to the service's account, 600
        if p.exists():
            if ctx.system():
                os.chown(p, st.st_uid, st.st_gid)
            os.chmod(p, 0o600)
    if res.returncode == 2:
        raise SetupError('The DRC service runs an older copy of the DRC code. Update it first (Stop DRC service, then '
                         'Start DRC service), then recover. Nothing was changed.')
    if res.returncode != 0:
        raise SetupError('Nothing was changed: ' + res.stderr.decode('utf-8', 'replace').strip())
    say('Recovered: the rules have the new passphrase now.', 'green')
    say('The DRC service has the rules unlocked with it now.' if send_unlock(ctx, new) else
        'Unlock the rules with the new passphrase the next time you start the DRC service.')
    return 0


def edit_start_over(ctx: Ctx) -> int:
    """Stop the service and move everything in the vault to <home>-recovery/set-aside/<date-time> (root's, mode 700;
    the decks there stay encrypted, and those with a recovery copy can still be recovered). A deck copied into the drop
    folder is then set up with a new passphrase by Start DRC service."""
    lay = ctx.lay
    step('Stopping the DRC service')
    if ctx.system():  # stopped, not unloaded: Start DRC service starts it again
        cmd = ['launchctl', 'kill', 'TERM', f'system/{LABEL}'] if lay.macos else ['systemctl', 'stop', UNIT]
        ctx.run(cmd, check=False, capture_output=True)
    items = sorted(lay.vault.iterdir()) if lay.vault.is_dir() else []
    if items:
        aside = lay.recovery / 'set-aside' / time.strftime('%Y%m%d-%H%M%S')
        for d in (lay.recovery, aside.parent, aside):
            _private_dir(ctx, d)
        for p in items:
            shutil.move(str(p), str(aside / p.name))
        say(f'Moved {len(items)} file(s) from the vault to {aside}', 'green')
        say('  Only root can open that folder. The decks there stay encrypted; those with a recovery copy can still be '
            'recovered (copy one back into the drop folder, Start DRC service, then Recover rules).')
    else:
        say('The vault is empty already.')
    say(f'\nCopy the foundry\'s deck into {ctx.drop} (for example foundry.json), then press Start DRC service in the '
        'Design tab of the app. The setup encrypts the deck with a new passphrase you choose. Keep that one in a '
        'password manager.', 'green')
    return 0


def cmd_edit(args) -> int:
    """Edit an encrypted deck in the deck editor (backend/services/drc_deck_editor.py, decrypted in its memory only),
    as root, then give the service the new rules. --change-passphrase / --start-over: see those functions."""
    ctx = Ctx(args)
    if ctx.system() and os.geteuid() != 0:
        raise SetupError('Run this as root (sudo): the vault is the service\'s.')
    m = read_marker(ctx)
    if not m.get('home'):
        raise SetupError('The DRC service is not set up (Start DRC service in the Design tab sets it up).')
    # the service's own fixed folders, never the ones service.json names: that file is the user's to rewrite, and this
    # runs as root (it would start the Python found there and chown / chmod what it points at)
    if args.start_over:
        return edit_start_over(ctx)
    if args.change_passphrase:
        return edit_change_passphrase(ctx)
    if args.recover:
        return edit_recover(ctx)
    home, vault = ctx.lay.home, ctx.lay.vault
    deck = vault / f'{args.ruleset}.qdeck'
    if not deck.is_file():
        raise SetupError(f'There is no encrypted deck {deck.name} in {vault}')
    phrase = ask_passphrase(ctx, f'Your DRC passphrase (to open {args.ruleset})', home / 'venv' / 'bin' / 'python')
    if not phrase:
        return 1
    say('The editor window is open (it may be behind this one).')
    st = deck.stat()
    res = subprocess.run([str(home / 'venv' / 'bin' / 'python'), '-E', '-s', '-X', 'utf8', '-m', 'backend.services.drc_deck_editor',
                          str(deck)], input=(phrase + '\n').encode('utf-8'), cwd=str(home), env={**os.environ, **ctx.gui_env})
    if deck.exists() and ctx.system():  # the editor saves a new file (as root): back to the service's account
        os.chown(deck, st.st_uid, st.st_gid)
    if deck.exists():
        os.chmod(deck, 0o600)
    if res.returncode == 3:
        say('No change.')
        return 0
    if res.returncode != 0:
        raise SetupError('The deck was not opened (wrong passphrase?).')
    if send_unlock(ctx, phrase):
        say('Saved. The DRC service uses the new rules now.', 'green')
    else:
        say('Saved, but the service did not take the new rules: unlock again (Unlock rules in the Design tab).', 'yellow')
    return 0


# ------------------------------------------------------------------------------------------------ setup (not root)
EDIT_ACTIONS = {'edit': 'edit the DRC rules', 'passphrase': 'change the DRC passphrase',
                'recover': 'recover the DRC rules with the recovery key',
                'start-over': 'start over with the DRC rules'}  # setup --edit / --change-passphrase / --recover / --start-over
EDIT_FLAGS = {'edit': [], 'passphrase': ['--change-passphrase'], 'recover': ['--recover'], 'start-over': ['--start-over']}
TERMINALS = (('gnome-terminal', ['--']), ('konsole', ['-e']), ('xfce4-terminal', ['-x']), ('mate-terminal', ['-x']),
             ('tilix', ['-e']), ('x-terminal-emulator', ['-e']), ('kitty', []), ('alacritty', ['-e']), ('foot', []),
             ('xterm', ['-e']))


def root_python(lay: Layout | None = None) -> str:
    """The Python root runs this file with (stdlib only): on Linux the system's; on macOS (where /usr/bin/python3 is a
    stub that may want the Command Line Tools first) the service's own once it is installed (root's), else the Python
    running this."""
    if not MACOS and Path('/usr/bin/python3').is_file():
        return '/usr/bin/python3'
    if lay is not None and lay.python.is_file() and root_owned(lay.python, lay.stage):
        return str(lay.python)
    return sys.executable


def setup_text(ctx: Ctx, action: str) -> str:
    if action in ('start', 'stop'):
        return (f'To {action} the QuDeS DRC service, this computer needs administrator rights here (this account may not '
                f'{action} the service itself).')
    if action == 'uninstall':
        return ('QuDeS is being removed. Its DRC service is removed too, and your account gets the DRC rule files '
                f'back in {ctx.drop} (rule files you encrypted stay encrypted). This needs administrator rights (sudo).')
    if action in EDIT_ACTIONS:
        then = {'edit': 'Then you type your DRC passphrase and the rules open in an editor window.',
                'passphrase': 'Then you type your current passphrase and a new one, and every rule file is encrypted '
                              'again with the new one.',
                'recover': 'Then you choose a new passphrase, and every rule file is opened with the recovery key, '
                           'which only root can read, and encrypted again with the new passphrase.',
                'start-over': 'Then the DRC service stops and the encrypted rule files move to a folder only root can '
                              'open (they stay encrypted). Copy the foundry\'s deck into '
                              f'{ctx.drop} and press Start DRC service to choose a new passphrase.'}[action]
        return (f'To {EDIT_ACTIONS[action]}, QuDeS needs administrator rights (sudo asks for your password): the '
                f'rules are readable only by the DRC service. {then}')
    try:
        found = sorted(p.name for p in ctx.drop.iterdir() if p.suffix in ('.json', '.qdeck'))
    except OSError:
        found = []
    m = read_marker(ctx)
    if found:
        first = ('  - encrypt it with a passphrase you choose (asked for in this window; the plain file is then deleted),\n'
                 if any(n.endswith('.json') for n in found) else
                 '  - keep it encrypted: you unlock it with your passphrase after each start of the service,\n')
        return (f'QuDeS found the DRC rule file{"s" if len(found) > 1 else ""}:\n    ' + '\n    '.join(found)
                + f'\nin {ctx.drop}\n\nTo keep its values away from AI agents and other programs on this computer, QuDeS will:\n'
                + first + '  - move it into a folder only the QuDeS DRC service can read (it runs as its own system account),\n'
                + '  - run the DRC service. Run DRC then gets only rule codes and regions.\n\nThis needs administrator rights '
                + 'once (sudo asks for your password).')
    if not m.get('home'):
        return ('The last setup of the QuDeS DRC service did not finish: your DRC rules are locked, but the service that '
                'checks against them is not running. QuDeS sets it up again now (your rule files and passphrase stay as '
                'they are). This needs administrator rights (sudo).')
    return ('The QuDeS DRC service runs an older copy of the DRC code than this version of QuDeS, so it is updated '
            'now. Your rule files and passphrase stay as they are. This needs administrator rights (sudo).')


def install_argv(ctx: Ctx, action: str, uv: str | None) -> list[str]:
    # once installed, the service's own copy of this file (root's), which checks the app's new code before using it
    script = trusted_installer(ctx.lay) or Path(__file__).resolve()
    if action in EDIT_ACTIONS:
        flag = EDIT_FLAGS[action]
        gui = [x for k, v in (('--display', os.environ.get('DISPLAY')), ('--xauthority', os.environ.get('XAUTHORITY')),
                              ('--wayland-display', os.environ.get('WAYLAND_DISPLAY')),
                              ('--xdg-runtime-dir', os.environ.get('XDG_RUNTIME_DIR'))) if v for x in (k, v)]
        return [root_python(ctx.lay), str(script), 'edit', '--app-dir', str(ctx.app), '--data-dir', str(ctx.data), *flag, *gui]
    argv = [root_python(ctx.lay), str(script), 'uninstall' if action == 'uninstall' else 'install',
            '--app-dir', str(ctx.app), '--data-dir', str(ctx.data), '--owner', getpass.getuser(), '--from-app']
    if action == 'uninstall':
        argv.append('--unlock-vault')
    elif uv:
        argv += ['--uv', uv]
    return argv


def find_terminal() -> list[str] | None:
    for name, flag in TERMINALS:
        exe = shutil.which(name)
        if exe:
            return [exe, *flag]
    return None


def cmd_setup(args) -> int:
    """What Start / Stop DRC service run (not as root): explain, then get administrator rights the OS's way. Exit code:
    0 started (the elevated part runs on its own), 2 declined or nothing to run (dry run)."""
    ctx = Ctx(args)
    action = ('start' if args.start else 'stop' if args.stop else 'uninstall' if args.uninstall else 'edit' if args.edit
              else 'passphrase' if args.change_passphrase else 'recover' if args.recover
              else 'start-over' if args.start_over else 'install')
    text = setup_text(ctx, action)
    trusted = trusted_installer(ctx.lay)
    if action in ('passphrase', 'recover', 'start-over') and trusted and EDIT_FLAGS[action][0] \
            not in trusted.read_text(encoding='utf-8', errors='replace'):
        # the service's own copy (what root runs once installed) predates this action: never fall back to the app's
        text = ('The DRC service runs an older copy of its setup. Update it first: press Stop DRC service, then Start DRC '
                'service in the Design tab of the app.')
        action = 'older'
    uv = shutil.which('uv') or next((str(p) for p in (Path.home() / '.local/bin/uv', Path.home() / '.cargo/bin/uv')
                                     if p.is_file()), None)
    if action in ('start', 'stop'):
        if ctx.lay.macos:
            verb = ['kickstart'] if action == 'start' else ['kill', 'TERM']
            shell = shlex.join(['/bin/launchctl', *verb, f'system/{LABEL}'])
            cmd = ['osascript', '-e', 'on run argv', '-e',
                   'do shell script (item 1 of argv) with prompt (item 2 of argv) with administrator privileges',
                   '-e', 'end run', shell, text]
        else:
            cmd = ['pkexec', shutil.which('systemctl') or '/usr/bin/systemctl', action, UNIT]
        if ctx.dry:
            print(text)
            print('RUN: ' + shlex.join(cmd).replace('\n', '\\n'))
            return 2
        return 0 if subprocess.run(cmd).returncode == 0 else 2
    if action == 'older':
        shell = f'clear; printf "%s\\n" {shlex.quote(text)}; printf "\\nPress Enter to close. "; read -r _'
        argv = []
    else:
        argv = install_argv(ctx, action, uv)
        failed = 'Nothing was changed' if action in EDIT_ACTIONS else 'The DRC service was not set up'
        shell = (f'clear; printf "%s\\n\\n" {shlex.quote(text)}; sudo {shlex.join(argv)}; rc=$?; '
                 f'if [ $rc -ne 0 ]; then printf "\\n{failed} (code %s).\\n" $rc; fi; '
                 'printf "\\nPress Enter to close. "; read -r _')
    if ctx.lay.macos:
        cmd = ['osascript', '-e', 'on run argv', '-e', 'tell application "Terminal"', '-e', 'activate', '-e',
               'do script (item 1 of argv)', '-e', 'end tell', '-e', 'end run', shell + '; exit']
    else:
        term = find_terminal()
        if term:
            cmd = [*term, 'bash', '-c', shell]
        elif not argv:  # 'older' and no terminal to say it in
            say(text, 'yellow')
            return 2
        else:  # no terminal emulator: pkexec, and the passphrase in small windows
            gui = ['--gui'] + [x for k, v in (('--display', os.environ.get('DISPLAY')),
                                              ('--xauthority', os.environ.get('XAUTHORITY')),
                                              ('--wayland-display', os.environ.get('WAYLAND_DISPLAY')),
                                              ('--xdg-runtime-dir', os.environ.get('XDG_RUNTIME_DIR'))) if v for x in (k, v)]
            cmd = ['pkexec', *argv, *gui]
    if ctx.dry:
        print(text)
        print('RUN: ' + shlex.join(cmd).replace('\n', '\\n'))
        return 2
    subprocess.Popen(cmd, start_new_session=True, stdin=subprocess.DEVNULL)
    return 0


# ------------------------------------------------------------------------------------------------ main
def parser() -> argparse.ArgumentParser:
    ap = argparse.ArgumentParser(description='Set up, remove, unlock or edit the QuDeS DRC service (Linux, macOS).')
    sub = ap.add_subparsers(dest='cmd', required=True)

    def common(p):
        p.add_argument('--app-dir', default=None)
        p.add_argument('--data-dir', default=None, help='the app\'s user_data (default <app>/user_data)')
        p.add_argument('--owner', default=None, help='who the app belongs to (default: the user behind sudo / pkexec)')
        p.add_argument('--port', type=int, default=None)
        p.add_argument('--dry-run', action='store_true')
        p.add_argument('--stage', default=None, help='a test install: every system path under this folder')
        p.add_argument('--gui', action='store_true', help='ask for the passphrase in a window (no terminal)')
        p.add_argument('--from-app', action='store_true')
        for name in ('--display', '--xauthority', '--wayland-display', '--xdg-runtime-dir'):
            p.add_argument(name, default=None)
        return p

    p = common(sub.add_parser('install'))
    p.add_argument('--uv', default=None)
    p.add_argument('--wait', action='store_true', help='with --stage: wait for a service started by hand')
    p.add_argument('--staged', action='store_true', help=argparse.SUPPRESS)  # run from <home>/incoming, checked already
    p.add_argument('--signed', action='store_true', help=argparse.SUPPRESS)  # ... and signed by the trusted key
    p.set_defaults(fn=cmd_install)
    p = common(sub.add_parser('uninstall'))
    p.add_argument('--unlock-vault', action='store_true')
    p.set_defaults(fn=cmd_uninstall)
    common(sub.add_parser('unlock')).set_defaults(fn=cmd_unlock)
    p = common(sub.add_parser('edit'))
    p.add_argument('--ruleset', default='foundry')
    g = p.add_mutually_exclusive_group()
    g.add_argument('--change-passphrase', action='store_true', help='encrypt every deck again with a new passphrase')
    g.add_argument('--recover', action='store_true', help='a forgotten passphrase: a new one, with the recovery key')
    g.add_argument('--start-over', action='store_true', help='set the encrypted decks aside and start without them')
    p.set_defaults(fn=cmd_edit)
    p = common(sub.add_parser('setup'))
    g = p.add_mutually_exclusive_group()
    g.add_argument('--start', action='store_true')
    g.add_argument('--stop', action='store_true')
    g.add_argument('--uninstall', action='store_true')
    g.add_argument('--edit', action='store_true', help='edit a deck (sudo, in a terminal)')
    g.add_argument('--change-passphrase', action='store_true', help='change the passphrase (sudo, in a terminal)')
    g.add_argument('--recover', action='store_true', help='recover the decks with the recovery key (sudo, in a terminal)')
    g.add_argument('--start-over', action='store_true', help='start over without the decks (sudo, in a terminal)')
    p.set_defaults(fn=cmd_setup)
    return ap


def run(args) -> int:
    """One command, its errors said in plain words (exit code 1)."""
    try:
        return args.fn(args)
    except SetupError as exc:
        say(f'\nThe DRC service was not {"removed" if args.cmd == "uninstall" else "set up"}: {exc}', 'red')
        return 1
    except KeyboardInterrupt:
        say('\nStopped.', 'red')
        return 1


def main(argv: list[str] | None = None) -> int:
    args = parser().parse_args(argv)
    args.argv = list(sys.argv[1:] if argv is None else argv)  # what the checked copy of the installer is run with
    if sys.platform == 'win32':
        print('On Windows use packaging\\windows\\drc-service-*.ps1.', file=sys.stderr)
        return 2
    return run(args)


if __name__ == '__main__':
    sys.exit(main())
