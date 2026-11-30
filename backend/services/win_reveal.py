"""Show a file or folder in Windows Explorer, in front.

The backend is a background process. Windows' foreground lock stops a window it starts, Explorer here, from coming to
the front, so the window opens behind the browser or only flashes in the taskbar.

So after starting Explorer, the window showing the folder is found (Shell.Application lists every Explorer window with
its folder) and brought to the front. It is restored if minimized and then made the foreground window. The input of the
window in front is attached to this thread and an Alt key press is simulated. Either lets a background process take
the foreground, the same trick as file_dialog.py.
"""
from __future__ import annotations

import ctypes
import ntpath
import subprocess
import time
from pathlib import Path

_VK_MENU = 0x12  # virtual-key code of Alt
_KEYEVENTF_KEYUP = 0x0002  # keybd_event flag: the key is released
_SW_RESTORE = 9  # ShowWindow: restore a minimized window
_SW_SHOW = 5  # ShowWindow: show in its current size and position


def _norm(p: str) -> str:
    """Normalize a Windows path for comparison.

    Explorer's paths are case-insensitive Windows paths whatever OS runs this module's tests, hence ntpath rather
    than os.path.
    """
    return ntpath.normcase(ntpath.normpath(p)).rstrip('\\')


def _explorer_windows() -> dict[int, str]:
    """Return ``{hwnd: folder}`` for every open Explorer window, from Shell.Application."""
    import pythoncom
    import win32com.client

    pythoncom.CoInitialize()
    try:
        out = {}
        for w in win32com.client.Dispatch('Shell.Application').Windows():
            try:
                out[int(w.HWND)] = w.Document.Folder.Self.Path
            except Exception:  # noqa: BLE001 - a window that is not a folder view, or is closing
                continue
        return out
    finally:
        pythoncom.CoUninitialize()


def bring_to_front(hwnd: int) -> bool:
    """Restore `hwnd` if minimized and make it the foreground window. Return True when it is in front."""
    user32 = ctypes.windll.user32
    kernel32 = ctypes.windll.kernel32
    if user32.IsIconic(hwnd):
        user32.ShowWindow(hwnd, _SW_RESTORE)
    else:
        user32.ShowWindow(hwnd, _SW_SHOW)
    front = user32.GetForegroundWindow()
    this = kernel32.GetCurrentThreadId()
    other = user32.GetWindowThreadProcessId(front, None) if front else 0
    attached = bool(other and other != this and user32.AttachThreadInput(this, other, True))
    try:
        # A key press makes this process the last one to have sent input, which allows it to set the foreground.
        user32.keybd_event(_VK_MENU, 0, 0, 0)
        user32.keybd_event(_VK_MENU, 0, _KEYEVENTF_KEYUP, 0)
        user32.BringWindowToTop(hwnd)
        user32.SetForegroundWindow(hwnd)
    finally:
        if attached:
            user32.AttachThreadInput(this, other, False)
    return user32.GetForegroundWindow() == hwnd


def reveal(path: str | Path, timeout_s: float = 6.0) -> bool:
    """Open Explorer on `path` and bring that window to the front.

    A folder opens that folder, and a file opens its folder with the file selected.

    Parameters
    ----------
    path : str or Path
        The file or folder to show.
    timeout_s : float
        How long to wait for the Explorer window, in seconds.

    Returns
    -------
    bool
        True when the window came to the front.
    """
    p = Path(path)
    folder = p if p.is_dir() else p.parent
    want = _norm(str(folder))
    before = set(_explorer_windows())
    if p.is_dir():
        subprocess.Popen(['explorer', str(p)])
    else:
        subprocess.Popen(['explorer', '/select,', str(p)])
    # Explorer opens a new window, or selects the file in a window already showing the folder. Wait for a window
    # showing the folder, preferring a new one, and bring it to the front.
    end = time.monotonic() + timeout_s
    while time.monotonic() < end:
        time.sleep(0.15)
        shown = [h for h, f in _explorer_windows().items() if _norm(f) == want]
        if shown:
            new = [h for h in shown if h not in before]
            hwnd = (new or shown)[0]
            for _ in range(5):  # the window may still be opening, so try a few times
                if bring_to_front(hwnd):
                    return True
                time.sleep(0.15)
            return False
    return False
