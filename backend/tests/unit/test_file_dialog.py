"""services/file_dialog.py - the native "Open file" dialog, shown on the machine
running the backend (the browser's <input type=file> only gives file contents,
but a design script must run from its real folder).

Rules:
- pick_file() returns the chosen file as an absolute, resolved path, or None
  when the user cancels.
- The dialog opens in the caller's initial folder, else the folder of the
  previous pick, else the working directory - and always offers "All files".
- The dialog hangs off a tiny invisible topmost Tk window that is forced to
  the foreground (Windows' foreground lock would otherwise hide it behind the
  browser); that Tk window is always destroyed, even if the dialog fails.
- Tk is not thread-safe, so picks are serialized by a lock.
- pick_python_file() is pick_file() restricted to *.py.

Nothing here opens a real window: tkinter and the Win32 calls are replaced by
recorders.
"""
import sys
import types
from pathlib import Path

import pytest

from backend.services import file_dialog


class FakeRoot:
    instances = []

    def __init__(self):
        self.calls = []
        self.destroyed = False
        FakeRoot.instances.append(self)

    def overrideredirect(self, v):
        self.calls.append(('overrideredirect', v))

    def geometry(self, g):
        self.calls.append(('geometry', g))

    def attributes(self, *a):
        self.calls.append(('attributes', a))

    def update(self):
        self.calls.append(('update',))

    def frame(self):
        return '0x1F'

    def destroy(self):
        self.destroyed = True


@pytest.fixture
def tk(monkeypatch):
    """Fake tkinter whose askopenfilename returns tk.answer and records its kwargs."""
    FakeRoot.instances = []
    ns = types.SimpleNamespace(answer='', asked=[], foreground=[])

    def ask(**kw):
        ns.asked.append(kw)
        if isinstance(ns.answer, Exception):
            raise ns.answer
        return ns.answer

    fake_tk = types.ModuleType('tkinter')
    fake_tk.Tk = FakeRoot
    fake_fd = types.ModuleType('tkinter.filedialog')
    fake_fd.askopenfilename = ask
    fake_tk.filedialog = fake_fd
    monkeypatch.setitem(sys.modules, 'tkinter', fake_tk)
    monkeypatch.setitem(sys.modules, 'tkinter.filedialog', fake_fd)
    monkeypatch.setattr(file_dialog, '_force_foreground', lambda hwnd: ns.foreground.append(hwnd))
    monkeypatch.setattr(file_dialog, '_last_dir', None)
    monkeypatch.setattr(file_dialog, '_backend', lambda: 'tk')  # the in-process Tk dialog (Windows), on every OS
    return ns


def test_returns_resolved_absolute_path_and_remembers_folder(tk, tmp_path):
    f = tmp_path / 'sub' / '..' / 'chip.py'
    tk.answer = str(f)
    got = file_dialog.pick_file('Open', [('Python', '*.py')], str(tmp_path))
    assert got == str((tmp_path / 'chip.py').resolve())
    assert file_dialog._last_dir == str(tmp_path.resolve())


def test_cancel_returns_none_and_keeps_last_folder(tk, tmp_path):
    tk.answer = ''
    assert file_dialog.pick_file('Open', [], str(tmp_path)) is None
    assert file_dialog._last_dir is None


def test_start_folder_priority_and_all_files_entry(tk, tmp_path):
    """explicit initial_dir > folder of the previous pick > working directory."""
    file_dialog.pick_file('T', [('Python', '*.py')], str(tmp_path))
    assert tk.asked[-1]['initialdir'] == str(tmp_path)
    assert tk.asked[-1]['filetypes'] == [('Python', '*.py'), ('All files', '*.*')]
    assert tk.asked[-1]['title'] == 'T'

    tk.answer = str(tmp_path / 'a.py')
    file_dialog.pick_file('T', [])
    file_dialog.pick_file('T', [])
    assert tk.asked[-1]['initialdir'] == str(tmp_path.resolve())  # remembered

    file_dialog._last_dir = None
    file_dialog.pick_file('T', [])
    assert tk.asked[-1]['initialdir'] == str(Path.cwd())


def test_dialog_is_parented_to_an_invisible_topmost_window_in_front(tk):
    file_dialog.pick_file('T', [])
    (root,) = FakeRoot.instances
    assert ('overrideredirect', True) in root.calls
    assert ('attributes', ('-alpha', 0.0)) in root.calls
    assert ('attributes', ('-topmost', True)) in root.calls
    assert tk.asked[0]['parent'] is root
    assert tk.foreground == [0x1F]  # window handle parsed from Tk's hex frame id


def test_foreground_failure_does_not_block_the_dialog(tk, monkeypatch):
    def boom(hwnd):
        raise OSError('no user32')
    monkeypatch.setattr(file_dialog, '_force_foreground', boom)
    tk.answer = ''
    assert file_dialog.pick_file('T', []) is None
    assert len(tk.asked) == 1


def test_tk_window_destroyed_even_when_dialog_fails(tk):
    tk.answer = RuntimeError('dialog crashed')
    with pytest.raises(RuntimeError, match='dialog crashed'):
        file_dialog.pick_file('T', [])
    assert FakeRoot.instances[0].destroyed
    assert not file_dialog._lock.locked()  # lock released for the next pick


def test_tk_window_destroyed_after_normal_pick(tk):
    file_dialog.pick_file('T', [])
    assert FakeRoot.instances[0].destroyed


def test_pick_python_file_filters_py(tk, tmp_path):
    file_dialog.pick_python_file(str(tmp_path))
    kw = tk.asked[-1]
    assert kw['title'] == 'Import Qiskit Metal design script'
    assert kw['filetypes'][0] == ('Python files', '*.py')


# --- _force_foreground (Win32 focus trick) -----------------------------------

def test_force_foreground_presses_alt_around_setforeground(monkeypatch):
    """A fake Alt keypress lifts Windows' foreground lock so the dialog is not
    hidden behind the browser."""
    events = []
    user32 = types.SimpleNamespace(
        keybd_event=lambda vk, scan, flags, extra: events.append(('key', vk, flags)),
        SetForegroundWindow=lambda h: events.append(('fg', h)))
    monkeypatch.setattr(file_dialog.os, 'name', 'nt')
    monkeypatch.setattr(file_dialog.ctypes, 'windll', types.SimpleNamespace(user32=user32), raising=False)
    file_dialog._force_foreground(42)
    assert events == [('key', 0x12, 0), ('fg', 42), ('key', 0x12, 0x0002)]


def test_force_foreground_is_a_noop_off_windows(monkeypatch):
    monkeypatch.setattr(file_dialog.os, 'name', 'posix')
    file_dialog._force_foreground(1)  # must not touch ctypes.windll
