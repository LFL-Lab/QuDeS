"""Start a child process in a group of its own, and stop it together with everything it started, on every OS.

A job the app starts, such as an AEDT build, the mesher or a local Palace run, starts more processes under it: the
venv's Python launcher and the real interpreter on Windows, AEDT under the worker, and bash, mpirun and the Palace ranks
under the runner. Stopping only the first one leaves the rest running, still holding the AEDT project lock, the CPU and
the log pipe.

Windows
    The child starts with CREATE_NEW_PROCESS_GROUP, and ``taskkill /T /F`` ends it and its whole tree.
Linux and macOS
    The child starts a new session (``start_new_session=True``), so it and every descendant that does not start a
    session of its own share one process group, and ``os.killpg`` ends them all. Descendants that left the group, such
    as a daemon that called setsid, are found through psutil beforehand and killed one by one.
"""
from __future__ import annotations

import os
import signal
import subprocess
import sys

WINDOWS = sys.platform == 'win32'


def group_kwargs(no_window: bool = False) -> dict:
    """Return the Popen keyword arguments that put the child in a group of its own.

    On Windows `no_window` also suppresses the console window.
    """
    if WINDOWS:
        flags = getattr(subprocess, 'CREATE_NEW_PROCESS_GROUP', 0)
        if no_window:
            flags |= getattr(subprocess, 'CREATE_NO_WINDOW', 0)
        return {'creationflags': flags}
    return {'start_new_session': True}


def popen_group(cmd, *, no_window: bool = False, **kwargs) -> subprocess.Popen:
    """Start `cmd` with subprocess.Popen in a group of its own, so :func:`kill_tree` can end it with all it starts."""
    return subprocess.Popen(cmd, **group_kwargs(no_window), **kwargs)


def _descendants(pid: int) -> list:
    """Return the psutil processes below `pid`, or [] when it is gone or psutil is missing."""
    try:
        import psutil

        return psutil.Process(pid).children(recursive=True)
    except Exception:  # noqa: BLE001 - gone already, or psutil missing: the group kill still covers the usual case
        return []


def kill_tree(proc_or_pid: subprocess.Popen | int) -> None:
    """End the process and everything under it at once, with no grace period, like ``taskkill /F``.

    A process that has ended already is left alone. This never raises.
    """
    pid = proc_or_pid if isinstance(proc_or_pid, int) else proc_or_pid.pid
    if not isinstance(proc_or_pid, int) and proc_or_pid.poll() is not None:
        return
    if WINDOWS:
        subprocess.run(['taskkill', '/PID', str(pid), '/T', '/F'], capture_output=True,
                       creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0))
        return
    kids = _descendants(pid)
    try:
        # Kill the group only when the child leads it (start_new_session). Killing our own group would end the app.
        if os.getpgid(pid) == pid and pid != os.getpgid(0):
            os.killpg(pid, signal.SIGKILL)
        else:
            os.kill(pid, signal.SIGKILL)
    except (ProcessLookupError, PermissionError, OSError):
        pass
    for k in kids:  # descendants that left the group
        try:
            k.kill()
        except Exception:  # noqa: BLE001 - ended with the group already
            pass
