"""Palace on this computer: small solves (2D cross-sections) run in a local folder instead of a cluster job.

Palace is Linux software, so on Windows it runs inside WSL. The run folder is a Windows path that WSL reaches through
``/mnt/<drive>``, and ``wsl.exe --cd <folder>`` starts Palace there. Elsewhere Palace is called directly. The
executable, the WSL distribution and the MPI process count come from site.json's "palace_local"
(``site_config.palace_local``).
"""
from __future__ import annotations

import contextlib
import os
import shlex
import subprocess
import threading
import time
from pathlib import Path

from backend.services import child_env, proc_util, site_config

POLL_S = 0.25  # how often a run checks for Stop and its timeout, in seconds
STOP_WAIT_S = 30  # how long a killed Palace may take to exit, in seconds
LOG_TAIL_LINES = 15  # palace.log lines quoted in the error of a failed run
VERSION_TIMEOUT_S = 60  # how long `palace --version` may take; a cold WSL start alone can take 10+ s


class LocalPalaceError(RuntimeError):
    """Palace could not run here, or failed."""


def shell_path(p: str) -> str:
    """Quote a path for a bash command line, keeping a leading ``~/`` outside the quotes so bash still expands it."""
    p = str(p)
    if p == '~':
        return p
    if p.startswith('~/'):
        return '~/' + shlex.quote(p[2:])
    return shlex.quote(p)


def _wsl_prefix(cfg: dict) -> list[str]:
    """``wsl.exe`` with the configured distribution, if any."""
    if cfg['wsl_distro']:
        return ['wsl.exe', '-d', cfg['wsl_distro']]
    return ['wsl.exe']


def command(np_: int | None = None) -> tuple[list[str], dict]:
    """The argv that runs Palace on palace.json in the current folder, and the settings used.

    Parameters
    ----------
    np\\_ : int, optional
        MPI process count. Defaults to site.json's.

    Returns
    -------
    tuple of (list of str, dict)
        The argv (complete; append nothing) and ``site_config.palace_local()``.
    """
    cfg = site_config.palace_local()
    ranks = int(np_ or cfg['np'])
    inner = f"exec {shell_path(cfg['palace'])} -np {ranks} palace.json"
    if os.name == 'nt':
        argv = _wsl_prefix(cfg) + ['-e', 'bash', '-lc', inner]
    else:
        argv = ['bash', '-lc', inner]
    return argv, cfg


class LocalPalaceCanceled(LocalPalaceError):
    """A local Palace run was stopped."""


_scope = threading.local()


@contextlib.contextmanager
def cancel_scope(event: threading.Event):
    """Make every ``run()`` in this thread inside the block stop as soon as ``event`` is set (a job's Stop).

    Stopping kills Palace.
    """
    previous = getattr(_scope, 'event', None)
    _scope.event = event
    try:
        yield
    finally:
        _scope.event = previous


def _wsl_path(folder: Path) -> str:
    """A Windows path as WSL sees it: ``D:\\a\\b`` becomes ``/mnt/d/a/b``."""
    text = str(folder)
    if len(text) > 1 and text[1] == ':':
        return f'/mnt/{text[0].lower()}{text[2:]}'.replace('\\', '/')
    return text.replace('\\', '/')


def _stop(proc: subprocess.Popen, folder: Path) -> None:
    """Kill Palace: the process tree on this side and, on Windows, every WSL process working in the run folder.

    The MPI ranks run inside the WSL VM, beyond the reach of taskkill.
    """
    proc_util.kill_tree(proc)
    if os.name == 'nt':
        _kill_wsl_in(folder)
    try:
        proc.wait(timeout=STOP_WAIT_S)
    except subprocess.TimeoutExpired:
        pass


def _kill_wsl_in(folder: Path) -> None:
    """Kill every WSL process whose working folder is ``folder``."""
    cfg = site_config.palace_local()
    script = 'for d in /proc/[0-9]*; do [ "$(readlink "$d/cwd" 2>/dev/null)" = "$1" ] && kill -9 "${d#/proc/}"; done; true'
    argv = _wsl_prefix(cfg) + ['-e', 'bash', '-c', script, '_', _wsl_path(folder)]
    try:
        subprocess.run(argv, capture_output=True, timeout=STOP_WAIT_S,
                       env=child_env.clean_env(), creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0))
    except (OSError, subprocess.SubprocessError):
        pass


def _argv(folder: Path, np_: int | None) -> list[str]:
    """The argv of ``command``, started in ``folder`` (on Windows through ``wsl.exe --cd``)."""
    argv, _ = command(np_)
    if os.name == 'nt':
        argv = argv[:1] + ['--cd', str(folder)] + argv[1:]
    return argv


def _wait(proc: subprocess.Popen, folder: Path, timeout: float, cancel: threading.Event | None) -> int:
    """Wait for Palace to exit and return its exit code, killing it on Stop or after ``timeout`` seconds."""
    deadline = time.monotonic() + timeout
    while True:
        try:
            return proc.wait(timeout=POLL_S)
        except subprocess.TimeoutExpired:
            if cancel is not None and cancel.is_set():
                _stop(proc, folder)
                raise LocalPalaceCanceled('Stopped.') from None
            if time.monotonic() > deadline:
                _stop(proc, folder)
                raise LocalPalaceError(f'Palace did not finish within {timeout:.0f} s') from None


def run(folder: Path, config: dict, np_: int | None = None, timeout: float = 1800,
        cancel: threading.Event | None = None) -> Path:
    """Write palace.json into ``folder``, run Palace there and return its postpro folder.

    Parameters
    ----------
    folder : Path
        The run folder. Palace's log goes to ``palace.log`` there.
    config : dict
        The Palace configuration.
    np\\_ : int, optional
        MPI process count. Defaults to site.json's.
    timeout : float
        Seconds before Palace is killed.
    cancel : threading.Event, optional
        Stop event. Defaults to the thread's ``cancel_scope``.

    Returns
    -------
    Path
        The folder Palace wrote its output to (``Problem.Output``).

    Raises
    ------
    LocalPalaceCanceled
        When ``cancel`` is set. Palace is killed.
    LocalPalaceError
        When Palace cannot start, times out or exits with an error.
    """
    import json

    if cancel is None:
        cancel = getattr(_scope, 'event', None)
    folder = Path(folder).resolve()
    (folder / 'palace.json').write_text(json.dumps(config, indent=1))
    argv = _argv(folder, np_)
    if cancel is not None and cancel.is_set():
        raise LocalPalaceCanceled('Stopped.')
    with open(folder / 'palace.log', 'w', encoding='utf-8', errors='replace') as log:
        try:
            # A process group of its own, so Stop and the timeout end everything it starts (proc_util).
            proc = proc_util.popen_group(argv, no_window=True, cwd=folder, stdout=log, stderr=subprocess.STDOUT,
                                         env=child_env.clean_env())
        except FileNotFoundError as exc:
            raise LocalPalaceError(f'could not start Palace ({shlex.join(argv)}): {exc}') from exc
        returncode = _wait(proc, folder, timeout, cancel)
    if returncode:
        tail = (folder / 'palace.log').read_text(encoding='utf-8', errors='replace').splitlines()[-LOG_TAIL_LINES:]
        raise LocalPalaceError(f'Palace exited with code {returncode}:\n' + '\n'.join(tail))
    return folder / config.get('Problem', {}).get('Output', 'postpro')


# The command -> (when asked, (ok, text)). Asking starts WSL, which takes seconds when cold.
_AVAILABLE: dict = {}
AVAILABLE_TTL_S = 300.0


_REFRESHING: set = set()


def available() -> tuple[bool, str]:
    """Whether Palace can be started here, as ``(ok, the version line or why not)``.

    Notes
    -----
    The answer is remembered for a few minutes per command, because several pages ask on every visit. Once Palace was
    found, an older answer is still given at once and asked again in the background, since asking can take 10+ s
    while WSL starts. A "no" is asked again right away, because Palace may just have been installed.
    """
    argv, _ = command(1)
    key = tuple(argv)
    cached = _AVAILABLE.get(key)
    if cached and time.monotonic() - cached[0] < AVAILABLE_TTL_S:
        return cached[1]
    if cached and cached[1][0]:
        if key not in _REFRESHING:
            _REFRESHING.add(key)
            threading.Thread(target=_refresh, args=(key,), daemon=True, name='palace-available').start()
        return cached[1]
    answer = _available()
    _AVAILABLE[key] = (time.monotonic(), answer)
    return answer


def _refresh(key: tuple) -> None:
    """Ask again in the background and remember the answer."""
    try:
        _AVAILABLE[key] = (time.monotonic(), _available())
    finally:
        _REFRESHING.discard(key)


def warm() -> None:
    """Ask once in the background at startup, so the first page that shows Palace's state does not wait for WSL."""
    try:
        available()
    except Exception:  # noqa: BLE001 - only a warm-up
        pass


def _available() -> tuple[bool, str]:
    """Run ``palace --version`` and judge the answer."""
    argv, cfg = command(1)
    argv = argv[:-1] + [f"{shell_path(cfg['palace'])} --version 2>&1 | head -3"]
    try:
        completed = subprocess.run(argv, capture_output=True, text=True, timeout=VERSION_TIMEOUT_S,
                                   env=child_env.clean_env(), creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0))
    except FileNotFoundError:
        if os.name == 'nt':
            return False, ('WSL is not installed on this computer (wsl.exe was not found); on Windows Palace runs '
                           'inside WSL')
        return False, f'{argv[0]} was not found, so Palace cannot be started'
    except subprocess.TimeoutExpired:
        return False, f'Palace did not answer within {VERSION_TIMEOUT_S} s ({cfg["palace"]} --version)'
    text = (completed.stdout or '').replace('\x00', '').strip()
    # 'alace' matches both "Palace" and "palace" in the version banner.
    if completed.returncode == 0 and 'alace' in text:
        return True, text
    where = ''
    if os.name == 'nt':
        where = ' in WSL'
        if cfg['wsl_distro']:
            where += f' ({cfg["wsl_distro"]})'
    said = text or (completed.stderr or '').replace('\x00', '').strip()
    message = f'Palace was not found at {cfg["palace"]}{where} (site.json "palace_local")'
    if said:
        message += f': {said}'
    return False, message
