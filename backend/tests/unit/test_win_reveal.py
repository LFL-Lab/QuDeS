"""services/win_reveal.py: Explorer on a file or folder, then that window brought to the front - the backend is a
background process, and Windows keeps a window it starts behind the browser otherwise.

The unit tests replace Explorer, the shell's window list and user32; the desktop test (opt-in, it opens a real Explorer
window: QUDES_DESKTOP_TESTS=1) checks what matters - that the window really ends up in front."""
import ctypes
import os
import sys
import time

import pytest

from backend.services import win_reveal


class FakeShell:
    def __init__(self, before, after, opened_after=1):
        self.before, self.after, self.calls, self.opened_after = before, after, 0, opened_after

    def __call__(self):
        self.calls += 1
        return dict(self.before if self.calls <= self.opened_after else self.after)


@pytest.fixture
def fake(monkeypatch):
    started, fronted = [], []
    monkeypatch.setattr(win_reveal.subprocess, 'Popen', lambda args: started.append(args))
    monkeypatch.setattr(win_reveal, 'bring_to_front', lambda h: fronted.append(h) or True)
    monkeypatch.setattr(win_reveal.time, 'sleep', lambda s: None)
    return started, fronted


def test_a_file_is_selected_and_the_new_window_on_its_folder_comes_to_the_front(tmp_path, monkeypatch, fake):
    started, fronted = fake
    f = tmp_path / 'port.aedt'
    f.write_text('x', encoding='utf-8')
    other = str(tmp_path.parent)
    # a window on the folder was already open (11); Explorer opens a new one (22): that one comes forward
    monkeypatch.setattr(win_reveal, '_explorer_windows',
                        FakeShell({5: other, 11: str(tmp_path)}, {5: other, 11: str(tmp_path), 22: str(tmp_path)}))
    assert win_reveal.reveal(f) is True
    assert started == [['explorer', '/select,', str(f)]] and fronted == [22]


def test_a_folder_reused_in_its_open_window_brings_that_one_forward(tmp_path, monkeypatch, fake):
    started, fronted = fake
    monkeypatch.setattr(win_reveal, '_explorer_windows', FakeShell({11: str(tmp_path).upper()}, {11: str(tmp_path).upper()}))
    assert win_reveal.reveal(tmp_path) is True
    assert started == [['explorer', str(tmp_path)]] and fronted == [11]  # the folder path matched case-insensitively


def test_no_window_on_the_folder_within_the_time_gives_up(tmp_path, monkeypatch, fake):
    _, fronted = fake
    monkeypatch.setattr(win_reveal, '_explorer_windows', lambda: {})
    clock = iter(range(100))
    monkeypatch.setattr(win_reveal.time, 'monotonic', lambda: next(clock))
    assert win_reveal.reveal(tmp_path, timeout_s=3) is False and fronted == []


@pytest.mark.skipif(os.environ.get('QUDES_DESKTOP_TESTS') != '1' or sys.platform != 'win32',
                    reason='opens a real Explorer window: set QUDES_DESKTOP_TESTS=1')
def test_desktop_the_explorer_window_really_ends_up_in_front(tmp_path):
    f = tmp_path / 'port.gds'
    f.write_text('x', encoding='utf-8')
    user32 = ctypes.windll.user32
    before = set(win_reveal._explorer_windows())
    try:
        assert win_reveal.reveal(f) is True
        time.sleep(1.5)  # still in front a moment later (nothing took it back)
        front = user32.GetForegroundWindow()
        windows = win_reveal._explorer_windows()
        assert front in windows and os.path.normcase(windows[front]) == os.path.normcase(str(tmp_path))
    finally:
        for h in win_reveal._explorer_windows():
            if h not in before:
                user32.PostMessageW(h, 0x0010, 0, 0)  # WM_CLOSE
