"""Start and stop the DRC service from the app: the Design tab's Start DRC service / Stop DRC service button.

The service (backend/drc_service.py) runs under an account of its own. On Windows and Linux it runs on demand, when
started here; on macOS launchd starts it when the computer starts, with the rules locked. How it is run
depends on the OS, with one backend each (see `_os`):

- Windows: a scheduled task, "QuDeS DRC service", run as Local Service (it does not start with Windows).
  packaging/windows/drc-service-install.ps1 sets it up and lets signed-in users run and end that task.
- Linux: a systemd unit, qudes-drc.service, run as the system account qudes-drc and started on demand. A polkit rule
  lets local users start and stop only that unit (systemctl --no-ask-password).
- macOS: a LaunchDaemon, app.qudes.drc, run as the hidden account _qudesdrc. A sudoers rule lets local users run only
  `launchctl kickstart` and `launchctl kill TERM` on it (sudo -n).

packaging/drc_service_install.py sets up the Linux and macOS services. Starting and stopping need no administrator;
only setting the service up does:

- Start, when the service must be set up first (`need_setup`: a deck not protected yet, a setup that did not finish,
  or a service with older DRC code than the app's), runs the setup. On Windows that is drc-service-setup.ps1, which
  shows a message box before Windows asks for administrator rights. On Linux and macOS it is drc_service_install.py
  setup, in a terminal that explains it and runs the install with sudo. Otherwise Start starts the service, and if its
  rules are locked the passphrase window opens (drc-unlock.ps1, or drc_service_install.py unlock --gui).
- A service the OS still has running but that no longer answers (its process alive, nothing listening) would make the
  OS ignore the start (Windows: "already running"), so Start ends it first, waits until it has ended, then starts it.
  If the service still does not answer START_WAIT_S seconds after Start, the DRC status says so (`start_failure`).
- Stop ends the service.

If the OS refuses a user the start or stop anyway (the permission was not given at setup), they go through an
administrator prompt (drc-service-setup.ps1 -Start / -Stop, pkexec systemctl, or osascript with administrator
privileges).

Nothing here sets the service up by itself: the launcher does not set it up or ask for the passphrase when the app starts.
"""
from __future__ import annotations

import hashlib
import json
import subprocess
import sys
import threading
import time
from pathlib import Path

from backend.services import app_paths, drc, drc_client
from backend.services.drc import DrcError

WINDOWS = sys.platform == 'win32'
PLATFORM = sys.platform  # 'linux' or 'darwin' off Windows (tests set both)
ROOT = app_paths.ROOT
TASK = 'QuDeS DRC service'
SCRIPTS = ROOT / 'packaging' / 'windows'
SETUP = SCRIPTS / 'drc-service-setup.ps1'
UNLOCK = SCRIPTS / 'drc-unlock.ps1'
EDIT = SCRIPTS / 'drc-edit.ps1'
# The DRC rules menu: what each item runs, as (arguments of the Windows edit script, flag of drc_service_install.py
# setup on Linux and macOS). Each needs administrator rights, so each opens a window of its own that says what for
# before the OS asks.
RULES_ACTIONS = {'edit': ((), '--edit'), 'passphrase': (('-ChangePassphrase',), '--change-passphrase'),
                 'recover': (('-Recover',), '--recover'), 'start-over': (('-StartOver',), '--start-over')}
INSTALLER = ROOT / 'packaging' / 'drc_service_install.py'  # Linux and macOS
UNIT = 'qudes-drc.service'
LABEL = 'app.qudes.drc'
# What the installers copy to the service's home (keep drc-service-install.ps1 and drc_service_install.py the same).
# When the app's copies differ, the service runs older code and is set up again on the next Start.
DRC_FILES = ('backend/__init__.py', 'backend/drc_service.py', 'backend/services/__init__.py',
             'backend/services/app_paths.py', 'backend/services/drc.py', 'backend/services/drc_bridge.py',
             'backend/services/drc_dolan.py', 'backend/services/drc_design.py', 'backend/services/drc_client.py',
             'backend/services/geometry_export.py', 'backend/services/gds_grid.py', 'backend/services/drc_crypt.py',
             'backend/services/drc_deck_editor.py', 'backend/services/drc_deck_format.py',
             'backend/services/drc_deck.py', 'backend/services/local_guard.py')
_DECK_SUFFIXES = ('.json', '.qdeck')
_SERVICE_CALL_TIMEOUT_S = 60
START_WAIT_S = 90.0   # how long a started service has to answer before the DRC status reports it
_END_WAIT_S = 20.0    # how long Start waits for a hung service to end before it starts it again
# {'watch': True} while a Start waits for the service to answer; {'text': ...} once it did not (start_failure)
_start = {}


def _os() -> str:
    """Return 'win32', 'linux' or 'darwin' (or another sys.platform, where there is no DRC service)."""
    if WINDOWS:
        return 'win32'
    return 'linux' if PLATFORM.startswith('linux') else PLATFORM


def _hash(path: Path) -> str:
    """Return a short SHA-256 of a file, or '' when it cannot be read."""
    try:
        return hashlib.sha256(path.read_bytes()).hexdigest()[:16]
    except OSError:
        return ''


def marker() -> Path:
    """Return the file the setup's last step writes when it finished.

    It says where the service's home is, its port, and on Linux and macOS where the vault is.
    """
    return app_paths.drc_service_marker()


def _marker_data() -> dict:
    """Return the setup marker's JSON, or {} when there is none or it cannot be read."""
    try:
        data = json.loads(marker().read_text(encoding='utf-8-sig'))
        return data if isinstance(data, dict) else {}
    except (OSError, ValueError):
        return {}


def _code_differs(home: Path) -> bool:
    """Whether the service's copy of the DRC files in `home` differs from the app's."""
    return [_hash(ROOT / f) for f in DRC_FILES] != [_hash(home / f) for f in DRC_FILES]


def _readable_decks(folder: Path) -> list[str] | None:
    """Return the decks in `folder` this account can read, or None when the folder is locked (the service's)."""
    try:
        decks = sorted(p.name for p in folder.iterdir() if p.suffix in _DECK_SUFFIXES)
    except FileNotFoundError:
        return []
    except PermissionError:
        return None
    readable = []
    for name in decks:
        try:
            with open(folder / name, 'rb'):
                readable.append(name)
        except PermissionError:
            pass
    return readable


def _need_setup_windows() -> str | None:
    """Return need_setup's answer on Windows, where the decks stay in user_data/drc_vault, locked in place."""
    vault = drc.vault_dir()
    try:
        decks = sorted(p.name for p in vault.iterdir() if p.suffix in _DECK_SUFFIXES)
    except FileNotFoundError:
        return None
    except PermissionError:
        decks = None  # locked: the service's
    if decks is not None:
        if not decks:
            return None
        try:
            with open(vault / decks[0], 'rb'):
                return 'install'
        except PermissionError:
            pass
    if not marker().is_file():
        return 'install'
    home = Path(ROOT.anchor) / 'QuDeS-DRC'
    try:
        home = Path(json.loads(marker().read_text(encoding='utf-8-sig'))['home'])
    except (OSError, ValueError, KeyError, TypeError):
        pass
    return 'update' if _code_differs(home) else None


def _need_setup_posix() -> str | None:
    """Return need_setup's answer on Linux and macOS, where the setup moves decks out of the drop folder."""
    if _readable_decks(app_paths.drc_drop_dir()):
        return 'install'
    marker_data = _marker_data()
    if not marker_data:
        return None  # never set up, and no deck: nothing to protect
    home = Path(marker_data['home']) if marker_data.get('home') else None
    if home is None or not home.is_dir():
        return 'install'  # a locked vault and no service (the setup stopped, or it was removed without its vault)
    return 'update' if _code_differs(home) else None


def need_setup() -> str | None:
    """Say whether Start must set the service up first.

    Returns
    -------
    str or None
        'install' when there is a deck this account can still read, so not protected yet (a plain .json, or an
        encrypted .qdeck copied from another computer), or a locked vault whose setup did not finish (no
        service.json). 'update' when the service's copy of the code is not the app's. None when it is ready, when
        there is no deck at all, or on an OS without the service.

    Notes
    -----
    Windows keeps the decks where they are (user_data/drc_vault, locked in place). Linux and macOS move them out of
    that folder into the service's own vault (service.json "vault"), so a deck found there is always a new one to
    protect.
    """
    os_name = _os()
    if os_name == 'win32':
        return _need_setup_windows()
    if os_name not in ('linux', 'darwin'):
        return None
    return _need_setup_posix()


# ---------------------------------------------------------------------------------------------- Windows
def _powershell(script: Path, *args: str, console: bool = False) -> None:
    """Start one of the PowerShell scripts without waiting.

    The setup shows its own message box and windows. The unlock window asks for the passphrase in a console of its
    own.
    """
    flags = subprocess.CREATE_NEW_CONSOLE if console else subprocess.CREATE_NO_WINDOW
    subprocess.Popen(['powershell.exe', '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', str(script), *args],
                     cwd=ROOT, creationflags=flags)


def _schtasks(*args: str) -> int:
    """Run schtasks.exe without a window and return its exit code."""
    return subprocess.run(['schtasks.exe', *args], capture_output=True,
                          creationflags=subprocess.CREATE_NO_WINDOW).returncode


# ---------------------------------------------------------------------------------------------- Linux and macOS
def _installer(*args: str) -> None:
    """Start packaging/drc_service_install.py (stdlib only) with the app's Python without waiting.

    The setup opens a terminal of its own and the unlock a passphrase window. Its output goes to
    user_data/logs/drc-service.log.
    """
    log_dir = app_paths.logs_dir()
    log_dir.mkdir(parents=True, exist_ok=True)
    with open(log_dir / 'drc-service.log', 'a', encoding='utf-8') as log:
        log.write(f'\n===== {time.strftime("%Y-%m-%d %H:%M:%S")}  drc_service_install.py {" ".join(args)}\n')
        log.flush()
        subprocess.Popen([sys.executable, str(INSTALLER), *args, '--app-dir', str(ROOT),
                          '--data-dir', str(app_paths.user_data_dir())],
                         cwd=ROOT, stdin=subprocess.DEVNULL, stdout=log, stderr=subprocess.STDOUT, start_new_session=True)


def _systemctl(verb: str) -> int:
    """Run ``systemctl <verb> qudes-drc.service`` as this user and return its exit code.

    The polkit rule allows start and stop. It never asks for a password.
    """
    try:
        return subprocess.run(['systemctl', '--no-ask-password', verb, UNIT], capture_output=True,
                              timeout=_SERVICE_CALL_TIMEOUT_S).returncode
    except (OSError, subprocess.TimeoutExpired):
        return 1


def _launchctl(*args: str) -> int:
    """Run ``sudo -n /bin/launchctl ...`` and return its exit code.

    The sudoers rule allows exactly kickstart and kill TERM. It never asks for a password.
    """
    try:
        return subprocess.run(['sudo', '-n', '/bin/launchctl', *args], capture_output=True,
                              timeout=_SERVICE_CALL_TIMEOUT_S).returncode
    except (OSError, subprocess.TimeoutExpired):
        return 1


def _running() -> bool:
    """Whether the OS has the service running, whether or not it answers. False when that cannot be told."""
    os_name = _os()
    try:
        if os_name == 'win32':
            # the task's state by name (schtasks prints it in the system's language)
            out = subprocess.run(['powershell.exe', '-NoProfile', '-Command',
                                  f"(Get-ScheduledTask -TaskName '{TASK}' -ErrorAction Stop).State"],
                                 capture_output=True, text=True, timeout=_SERVICE_CALL_TIMEOUT_S,
                                 creationflags=subprocess.CREATE_NO_WINDOW)
            return out.returncode == 0 and out.stdout.strip() == 'Running'
        if os_name == 'linux':
            return subprocess.run(['systemctl', 'is-active', '--quiet', UNIT], capture_output=True,
                                  timeout=_SERVICE_CALL_TIMEOUT_S).returncode == 0
        out = subprocess.run(['/bin/launchctl', 'print', f'system/{LABEL}'], capture_output=True, text=True,
                             timeout=_SERVICE_CALL_TIMEOUT_S)
        return out.returncode == 0 and 'state = running' in out.stdout
    except (OSError, subprocess.TimeoutExpired):
        return False


def _hung() -> bool:
    """Whether the service is running for the OS but nothing answers at its address."""
    _forget()
    return not drc_client._listening() and _running()


def _wait_ended(timeout_s: float = _END_WAIT_S) -> None:
    """Wait until the OS no longer has the service running (at most timeout_s)."""
    end = time.monotonic() + timeout_s
    while _running() and time.monotonic() < end:
        time.sleep(0.5)


def _run_service(verb: str) -> bool:
    """Start ('start') or stop ('stop') the service as this user. Return True when the OS allowed it."""
    os_name = _os()
    if os_name == 'win32':
        return _schtasks('/run' if verb == 'start' else '/end', '/tn', TASK) == 0
    if os_name == 'linux':
        return _systemctl(verb) == 0
    if verb == 'start':
        launchctl_args = ['kickstart']
    else:
        launchctl_args = ['kill', 'TERM']
    return _launchctl(*launchctl_args, f'system/{LABEL}') == 0


def _elevate(verb: str) -> None:
    """Start or stop the service through an administrator prompt."""
    if _os() == 'win32':
        _powershell(SETUP, '-Start' if verb == 'start' else '-Stop')
    else:
        _installer('setup', f'--{verb}')


def _setup() -> None:
    """Start the service's setup, which asks for administrator rights itself."""
    if _os() == 'win32':
        _powershell(SETUP)
    else:
        _installer('setup')


def _unlock_window() -> None:
    """Open the passphrase window for the running service."""
    if _os() == 'win32':
        _powershell(UNLOCK, console=True)
    else:
        _installer('unlock', '--gui')


# ---------------------------------------------------------------------------------------------- what the app calls
def _forget() -> None:
    """Forget whether the service listens, so the next call asks again."""
    drc_client._up['at'] = 0.0


def _unlock_when_up(timeout_s: float = START_WAIT_S) -> None:
    """Wait for the started service to answer, then open the passphrase window if its rules are locked.

    When a Start without an administrator prompt is waiting (`_start['watch']`) and the service does not answer in
    time, start_failure() says so.
    """
    end = time.monotonic() + timeout_s
    while time.monotonic() < end:
        _forget()
        if drc_client._listening():
            _start.pop('watch', None)
            try:
                sets = drc_client.rulesets()
            except DrcError:
                return
            if any(s.get('locked') for s in sets):
                _unlock_window()
            return
        time.sleep(1.0)
    if _start.pop('watch', False):
        home = _marker_data().get('home')
        log = f" Its log is {Path(home) / 'logs' / 'service.log'} (administrators only)." if home else ''
        _start['text'] = (f'The DRC service did not answer within {timeout_s:.0f} s of Start: the OS ran it, but it '
                          f'did not come up.{log}')


def start_failure() -> str | None:
    """What went wrong with the last Start, for the DRC status: the service did not answer in time. None otherwise."""
    return _start.get('text')


def _supported() -> None:
    """Raise DrcError on an OS without the DRC service."""
    if _os() not in ('win32', 'linux', 'darwin'):
        raise DrcError('The DRC service runs on Windows, Linux and macOS.')


def start() -> dict:
    """Start the DRC service, setting it up first when it needs that.

    Returns
    -------
    dict
        ``{action, need}``. `action` is 'setup' (set up first: it explains, then the OS asks for administrator
        rights), 'started', 'elevate' (the OS refused this account the start, so it goes through an administrator
        prompt), or 'elevate-stop' (the service hung and the OS refused this account to end it: an administrator
        prompt ends it, then Start again). `need` is need_setup's answer.
    """
    _supported()
    _start.clear()
    need = need_setup()
    if need:
        _setup()
        return {'action': 'setup', 'need': need}
    if _hung():   # running for the OS but not answering: the OS would ignore the start, so end it first
        if not _run_service('stop'):
            _elevate('stop')
            return {'action': 'elevate-stop', 'need': None}
        _wait_ended()
    if _run_service('start'):
        action = 'started'
        _start['watch'] = True
    else:
        _elevate('start')
        action = 'elevate'
    threading.Thread(target=_unlock_when_up, daemon=True).start()
    return {'action': action, 'need': None}


def unlock() -> dict:
    """Open the passphrase window for the running service (the Design tab's Unlock rules).

    It runs as the user, with no administrator rights. Returns ``{'action': 'unlock'}``.
    """
    _supported()
    _forget()
    if not drc_client._listening():
        raise DrcError('The DRC service is not running: press Start DRC service first.')
    _unlock_window()
    return {'action': 'unlock'}


def rules_action(what: str) -> dict:
    """Run one item of the DRC rules menu in a window of its own and return ``{'action': what}``.

    Parameters
    ----------
    what : str
        'edit' (a deck in the editor window), 'passphrase' (change it: every deck is encrypted again), 'recover' (a
        forgotten passphrase: every deck is opened with the administrators' recovery key and given a new one) or
        'start-over' (the encrypted decks are set aside where only administrators can open them, and a deck copied in
        afterwards is set up with a new passphrase).

    Notes
    -----
    Each window explains itself and asks for administrator rights. Nothing here waits for it.
    """
    _supported()
    if what not in RULES_ACTIONS:
        raise DrcError(f'Unknown DRC rules action: {what}')
    if not marker().is_file():
        raise DrcError('The DRC service is not set up: press Start DRC service first.')
    ps_args, flag = RULES_ACTIONS[what]
    if _os() == 'win32':
        _powershell(EDIT, *ps_args)
    else:
        _installer('setup', flag)
    _forget()
    return {'action': what}


def stop() -> dict:
    """Stop the DRC service. Return ``{action: 'stopped' | 'elevate' (through an administrator prompt)}``."""
    _supported()
    if _run_service('stop'):
        action = 'stopped'
    else:
        _elevate('stop')
        action = 'elevate'
    _forget()
    return {'action': action}
