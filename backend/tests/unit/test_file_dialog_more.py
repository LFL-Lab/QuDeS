"""services/file_dialog.py: the "save as", choose-a-folder and pick-several-files dialogs.

They work like pick_file (see test_file_dialog.py): a native Tk dialog parented to a tiny invisible topmost window that
is forced to the foreground (the backend is a background process, so the dialog would open behind the browser), one
dialog at a time (a lock - Tk is not thread-safe), the start folder is the caller's, else the last one used, else the
working directory, and every answer comes back resolved to an absolute path.

- pick_file(..., save_as=name) / pick_save_file(): "save as" - the suggested file name, its extension as the default
  extension, and Windows' "replace?" question unless the caller asks for it itself (confirm_overwrite=False). The file
  need not exist. Cancel gives None.
- pick_folder(): a folder (it may be new: mustexist=False), remembered as the next start folder; cancel gives None.
- pick_files(): several files of any type; the folder of the first one is remembered; cancel gives [].

tkinter and the Win32 calls are replaced by recorders: no window opens.
"""
import sys
import types
from pathlib import Path

import pytest

from backend.services import file_dialog


class FakeRoot:
    instances = []

    def __init__(self):
        self.calls, self.destroyed = [], False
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
        return '0x2A'

    def destroy(self):
        self.destroyed = True


@pytest.fixture
def tk(monkeypatch):
    """Fake tkinter: each dialog function records (name, kwargs) and returns tk.answer (or raises it)."""
    FakeRoot.instances = []
    ns = types.SimpleNamespace(answer='', asked=[], foreground=[])

    def dialog(name):
        def ask(**kw):
            ns.asked.append((name, kw))
            if isinstance(ns.answer, Exception):
                raise ns.answer
            return ns.answer
        return ask

    fake_tk = types.ModuleType('tkinter')
    fake_tk.Tk = FakeRoot
    fake_fd = types.ModuleType('tkinter.filedialog')
    for name in ('askopenfilename', 'asksaveasfilename', 'askdirectory', 'askopenfilenames'):
        setattr(fake_fd, name, dialog(name))
    fake_tk.filedialog = fake_fd
    monkeypatch.setitem(sys.modules, 'tkinter', fake_tk)
    monkeypatch.setitem(sys.modules, 'tkinter.filedialog', fake_fd)
    monkeypatch.setattr(file_dialog, '_force_foreground', lambda hwnd: ns.foreground.append(hwnd))
    monkeypatch.setattr(file_dialog, '_last_dir', None)
    monkeypatch.setattr(file_dialog, '_backend', lambda: 'tk')  # the in-process Tk dialog (Windows), on every OS
    return ns


def invisible_topmost(root):
    return (('overrideredirect', True) in root.calls and ('attributes', ('-alpha', 0.0)) in root.calls
            and ('attributes', ('-topmost', True)) in root.calls and ('geometry', '1x1+0+0') in root.calls)


# --- save as ---

def test_save_as_suggests_the_name_and_its_extension_and_asks_before_replacing(tk, tmp_path):
    tk.answer = str(tmp_path / 'out' / '..' / 'chip.gds')
    got = file_dialog.pick_save_file('Export GDS', [('GDS', '*.gds')], str(tmp_path), name='chip.gds')
    assert got == str((tmp_path / 'chip.gds').resolve()) and file_dialog._last_dir == str(tmp_path.resolve())
    (name, kw), = tk.asked
    assert name == 'asksaveasfilename'
    assert kw['initialfile'] == 'chip.gds' and kw['defaultextension'] == '.gds' and kw['confirmoverwrite'] is True
    assert kw['title'] == 'Export GDS' and kw['initialdir'] == str(tmp_path)
    assert kw['filetypes'] == [('GDS', '*.gds'), ('All files', '*.*')]
    assert kw['parent'] is FakeRoot.instances[0] and invisible_topmost(FakeRoot.instances[0])


def test_save_as_defaults_to_layout_gds_and_can_leave_the_replace_question_to_the_caller(tk):
    file_dialog.pick_save_file('Save', [], confirm_overwrite=False)
    kw = tk.asked[0][1]
    assert kw['initialfile'] == 'layout.gds' and kw['confirmoverwrite'] is False


def test_a_name_without_an_extension_gives_no_default_extension(tk):
    file_dialog.pick_file('Save', [], save_as='README')
    assert tk.asked[0][1]['defaultextension'] is None


def test_canceling_save_as_gives_none(tk):
    tk.answer = ''
    assert file_dialog.pick_save_file('Save', []) is None
    assert FakeRoot.instances[0].destroyed


# --- folders ---

def test_a_chosen_folder_is_resolved_and_becomes_the_next_start_folder(tk, tmp_path):
    tk.answer = str(tmp_path / 'a' / '..' / 'results')
    got = file_dialog.pick_folder('Download to', str(tmp_path))
    assert got == str((tmp_path / 'results').resolve()) and file_dialog._last_dir == got
    (name, kw), = tk.asked
    assert name == 'askdirectory' and kw['mustexist'] is False and kw['title'] == 'Download to'
    assert kw['initialdir'] == str(tmp_path) and invisible_topmost(FakeRoot.instances[0])
    assert tk.foreground == [0x2A]
    file_dialog.pick_folder('Again')
    assert tk.asked[-1][1]['initialdir'] == got


def test_canceling_the_folder_dialog_gives_none_and_starts_in_the_working_directory(tk):
    tk.answer = ''
    assert file_dialog.pick_folder('Pick') is None
    assert tk.asked[0][1]['initialdir'] == str(Path.cwd()) and file_dialog._last_dir is None


def test_the_folder_dialog_survives_a_failing_foreground_trick_and_always_closes_tk(tk, monkeypatch):
    def boom(hwnd):
        raise OSError('no user32')
    monkeypatch.setattr(file_dialog, '_force_foreground', boom)
    tk.answer = RuntimeError('dialog crashed')
    with pytest.raises(RuntimeError, match='dialog crashed'):
        file_dialog.pick_folder('Pick')
    assert FakeRoot.instances[0].destroyed and not file_dialog._lock.locked()


# --- several files ---

def test_several_files_come_back_resolved_and_the_first_ones_folder_is_remembered(tk, tmp_path):
    (tmp_path / 'logs').mkdir()
    tk.answer = (str(tmp_path / 'logs' / 'a.log'), str(tmp_path / 'b.png'))
    got = file_dialog.pick_files('Attach files', str(tmp_path))
    assert got == [str((tmp_path / 'logs' / 'a.log').resolve()), str((tmp_path / 'b.png').resolve())]
    assert file_dialog._last_dir == str((tmp_path / 'logs').resolve())
    (name, kw), = tk.asked
    assert name == 'askopenfilenames' and kw['title'] == 'Attach files' and kw['initialdir'] == str(tmp_path)
    assert 'filetypes' not in kw  # any type
    assert invisible_topmost(FakeRoot.instances[0]) and FakeRoot.instances[0].destroyed


def test_canceling_the_multi_file_dialog_gives_an_empty_list(tk, tmp_path):
    file_dialog._last_dir = str(tmp_path)
    tk.answer = ()
    assert file_dialog.pick_files('Attach') == []
    assert tk.asked[0][1]['initialdir'] == str(tmp_path) and file_dialog._last_dir == str(tmp_path)


def test_the_multi_file_dialog_survives_a_failing_foreground_trick(tk, monkeypatch, tmp_path):
    def boom(hwnd):
        raise OSError('no user32')
    monkeypatch.setattr(file_dialog, '_force_foreground', boom)
    tk.answer = (str(tmp_path / 'x.txt'),)
    assert file_dialog.pick_files('Attach') == [str((tmp_path / 'x.txt').resolve())]


# --- automated runs: no dialog may wait for a person ---

@pytest.mark.parametrize('call', [
    lambda: file_dialog.pick_file('Open', [('Python files', '*.py')]),
    lambda: file_dialog.pick_save_file('Save the design as', [('Design', '*.design.json')]),
    lambda: file_dialog.pick_folder('Choose a folder'),
    lambda: file_dialog.pick_files('Attach files'),
])
def test_with_native_dialogs_off_every_picker_refuses_without_opening_a_window(tk, monkeypatch, call):
    monkeypatch.setenv('QUDES_NO_NATIVE_DIALOGS', '1')
    with pytest.raises(file_dialog.NativeDialogsDisabled, match='QUDES_NO_NATIVE_DIALOGS'):
        call()
    assert tk.asked == [] and FakeRoot.instances == []


def test_native_dialogs_off_set_to_0_or_blank_still_opens_them(tk, monkeypatch, tmp_path):
    for value in ('0', ''):
        monkeypatch.setenv('QUDES_NO_NATIVE_DIALOGS', value)
        tk.answer = str(tmp_path)
        assert file_dialog.pick_folder('Choose a folder') == str(tmp_path.resolve())
