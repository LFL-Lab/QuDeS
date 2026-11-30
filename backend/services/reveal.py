"""Show a file or folder in the OS's file manager, for the Show in folder buttons of the Simulate and Tracker pages.

Windows
    Explorer, brought to the front by win_reveal.py. The backend is a background process, and Windows' foreground
    lock would otherwise keep the window behind the browser.
macOS
    Finder, with ``open -R <file>`` to select the file in its folder, or ``open <folder>``.
Linux
    The desktop's file manager over D-Bus (``org.freedesktop.FileManager1.ShowItems``, which Nautilus, Dolphin, Nemo,
    Caja and Thunar implement) with the file selected. Without it, or for a folder, ``xdg-open`` on the folder.
"""
from __future__ import annotations

import shutil
import subprocess
import sys
from pathlib import Path


class RevealError(RuntimeError):
    """No file manager could be started, for example on Linux without xdg-open."""


def _popen(cmd: list[str]) -> None:
    """Start `cmd` detached, with no standard streams."""
    subprocess.Popen(cmd, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                     start_new_session=True)


def _linux_show_item(p: Path) -> bool:
    """Ask the session's file manager to show `p` selected (FileManager1.ShowItems). Return True when one answered."""
    gdbus = shutil.which('gdbus')
    if not gdbus:
        return False
    uri = p.absolute().as_uri().replace("'", '%27')
    try:
        res = subprocess.run([gdbus, 'call', '--session', '--dest', 'org.freedesktop.FileManager1',
                              '--object-path', '/org/freedesktop/FileManager1',
                              '--method', 'org.freedesktop.FileManager1.ShowItems', f"['{uri}']", ''],
                             capture_output=True, text=True, timeout=10)
    except (OSError, subprocess.TimeoutExpired):
        return False
    return res.returncode == 0


def reveal(path: str | Path) -> None:
    """Open the file manager on `path`.

    A folder shows that folder, and a file shows its folder with the file selected.

    Raises
    ------
    RevealError
        On Linux when no file manager can be started.
    """
    p = Path(path)
    if sys.platform == 'win32':
        from backend.services import win_reveal

        try:
            win_reveal.reveal(p)
        except Exception:  # noqa: BLE001 - the window still opens; only bringing it forward failed
            pass
        return
    if sys.platform == 'darwin':
        _popen(['open', str(p)] if p.is_dir() else ['open', '-R', str(p)])
        return
    if not p.is_dir() and _linux_show_item(p):
        return
    opener = shutil.which('xdg-open')
    if not opener:
        raise RevealError('No file manager found: xdg-open is not installed (package xdg-utils).')
    _popen([opener, str(p if p.is_dir() else p.parent)])
