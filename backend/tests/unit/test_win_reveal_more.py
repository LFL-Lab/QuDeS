"""services/win_reveal.py: how the Explorer window is found and brought to the front (see test_win_reveal.py for reveal's
main paths).

- _explorer_windows() lists every open Explorer window as {window handle: folder path} through the shell's
  Shell.Application COM object (COM is initialized and released around it); a window that is not a folder view (or is
  closing) is skipped.
- bring_to_front(hwnd) restores the window if it is minimized (else just shows it), attaches this thread's input to the
  thread of the window in front (when that is another thread), presses and releases Alt, raises the window and makes it
  the foreground window, detaches again, and says whether it really is in front now.
- reveal() tries bring_to_front five times on the window it found (it may still be opening) and returns False if it
  never comes to the front.

pythoncom / win32com and user32 / kernel32 are replaced by recorders: no window is touched.
"""
import sys
import types

import pytest

from backend.services import win_reveal


class User32:
    """Records the calls; `front` is the foreground window, which SetForegroundWindow changes unless `locked`."""

    def __init__(self, front=7, iconic=False, locked=False, attach_ok=True, front_thread=900):
        self.front, self.iconic, self.locked, self.attach_ok, self.front_thread = (front, iconic, locked, attach_ok,
                                                                                   front_thread)
        self.calls = []

    def IsIconic(self, h):
        return self.iconic

    def ShowWindow(self, h, cmd):
        self.calls.append(('show', h, cmd))

    def GetForegroundWindow(self):
        return self.front

    def GetWindowThreadProcessId(self, h, pid):
        return self.front_thread

    def AttachThreadInput(self, a, b, on):
        self.calls.append(('attach', a, b, on))
        return self.attach_ok

    def keybd_event(self, vk, scan, flags, extra):
        self.calls.append(('key', vk, flags))

    def BringWindowToTop(self, h):
        self.calls.append(('top', h))

    def SetForegroundWindow(self, h):
        self.calls.append(('fg', h))
        if not self.locked:
            self.front = h


@pytest.fixture
def user32(monkeypatch):
    def install(**kw):
        u = User32(**kw)
        kernel32 = types.SimpleNamespace(GetCurrentThreadId=lambda: 100)
        monkeypatch.setattr(win_reveal.ctypes, 'windll', types.SimpleNamespace(user32=u, kernel32=kernel32),
                            raising=False)
        return u
    return install


def test_a_window_behind_another_threads_window_is_brought_forward_with_attached_input(user32):
    u = user32()
    assert win_reveal.bring_to_front(42) is True
    assert u.calls == [('show', 42, 5), ('attach', 100, 900, True), ('key', 0x12, 0), ('key', 0x12, 0x0002),
                       ('top', 42), ('fg', 42), ('attach', 100, 900, False)]


def test_a_minimized_window_is_restored(user32):
    u = user32(iconic=True)
    win_reveal.bring_to_front(42)
    assert u.calls[0] == ('show', 42, 9)


def test_no_input_is_attached_without_a_window_in_front_or_to_its_own_thread(user32):
    u = user32(front=0)
    assert win_reveal.bring_to_front(42) is True
    assert not [c for c in u.calls if c[0] == 'attach']
    u = user32(front_thread=100)
    win_reveal.bring_to_front(42)
    assert not [c for c in u.calls if c[0] == 'attach']


def test_a_refused_attach_is_not_undone(user32):
    u = user32(attach_ok=False)
    win_reveal.bring_to_front(42)
    assert [c for c in u.calls if c[0] == 'attach'] == [('attach', 100, 900, True)]


def test_false_when_windows_keeps_another_window_in_front(user32):
    user32(locked=True)
    assert win_reveal.bring_to_front(42) is False


def test_reveal_gives_up_after_five_tries_to_bring_the_window_forward(tmp_path, monkeypatch):
    tries = []
    monkeypatch.setattr(win_reveal.subprocess, 'Popen', lambda args: None)
    monkeypatch.setattr(win_reveal.time, 'sleep', lambda s: None)
    monkeypatch.setattr(win_reveal, '_explorer_windows', lambda: {11: str(tmp_path)})
    monkeypatch.setattr(win_reveal, 'bring_to_front', lambda h: tries.append(h) and False)
    assert win_reveal.reveal(tmp_path) is False and tries == [11] * 5


# --- the list of Explorer windows ---

@pytest.fixture
def shell(monkeypatch):
    """Fake pythoncom and win32com.client whose Shell.Application lists `shell.windows`."""
    ns = types.SimpleNamespace(windows=[], com=[], dispatched=[])
    pythoncom = types.ModuleType('pythoncom')
    pythoncom.CoInitialize = lambda: ns.com.append('init')
    pythoncom.CoUninitialize = lambda: ns.com.append('uninit')
    client = types.ModuleType('win32com.client')

    def dispatch(name):
        ns.dispatched.append(name)
        if isinstance(ns.windows, Exception):
            raise ns.windows
        return types.SimpleNamespace(Windows=lambda: ns.windows)
    client.Dispatch = dispatch
    win32com = types.ModuleType('win32com')
    win32com.client = client
    monkeypatch.setitem(sys.modules, 'pythoncom', pythoncom)
    monkeypatch.setitem(sys.modules, 'win32com', win32com)
    monkeypatch.setitem(sys.modules, 'win32com.client', client)
    return ns


def folder_window(hwnd, path):
    return types.SimpleNamespace(HWND=hwnd, Document=types.SimpleNamespace(
        Folder=types.SimpleNamespace(Self=types.SimpleNamespace(Path=path))))


def test_the_explorer_windows_are_listed_with_their_folders(shell):
    class NotAFolder:  # an Internet Explorer page or a window that is closing
        HWND = 3

        @property
        def Document(self):
            raise AttributeError('Folder')
    shell.windows = [folder_window(1, 'D:\\app'), NotAFolder(), folder_window('2', 'C:\\Users')]
    assert win_reveal._explorer_windows() == {1: 'D:\\app', 2: 'C:\\Users'}
    assert shell.dispatched == ['Shell.Application'] and shell.com == ['init', 'uninit']


def test_com_is_released_even_when_the_shell_fails(shell):
    shell.windows = OSError('RPC server unavailable')
    with pytest.raises(OSError):
        win_reveal._explorer_windows()
    assert shell.com == ['init', 'uninit']
