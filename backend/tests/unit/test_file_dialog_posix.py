"""services/file_dialog.py on macOS and Linux: the dialog runs in a process of its own.

Rules specified here:
- _backend: Windows -> 'tk' (in process); macOS -> 'osascript'; Linux -> zenity, else kdialog, else 'tk-child' (Tk in
  a child Python); Linux without DISPLAY / WAYLAND_DISPLAY -> NativeDialogsUnavailable (no dialog can appear).
- zenity: --file-selection with the title, the start folder (and the suggested name for save as, with
  --confirm-overwrite unless the caller asks itself), a filter per file type plus "All files"; exit 1 is cancel.
- kdialog: --getopenfilename / --getsavefilename / --getexistingdirectory, multiple files one per line.
- osascript: the title and start folder go in as arguments (never quoted into the script), the extensions of the file
  types as the allowed types; error -128 (User canceled) is cancel; a folder comes back without its trailing slash.
- tk-child: the request goes to a child Python on stdin and the answer comes back as JSON.
- The answer is resolved, remembered as the next start folder, and QUDES_NO_NATIVE_DIALOGS still stops everything.
"""
from __future__ import annotations

import json
import subprocess
import sys
from pathlib import Path
from types import SimpleNamespace

import pytest

from backend.services import file_dialog


@pytest.fixture
def runs(monkeypatch, tmp_path):
    """subprocess.run answers with `reply` (rc, stdout, stderr) and records the command and stdin."""
    state = SimpleNamespace(reply=(0, '', ''), cmds=[], stdin=[])

    def run(cmd, input=None, **kw):
        state.cmds.append(cmd)
        state.stdin.append(input)
        rc, out, err = state.reply
        return subprocess.CompletedProcess(cmd, rc, stdout=out, stderr=err)

    monkeypatch.setattr(file_dialog.subprocess, 'run', run)
    monkeypatch.setattr(file_dialog, '_last_dir', None)
    monkeypatch.delenv('QUDES_NO_NATIVE_DIALOGS', raising=False)
    return state


def use(monkeypatch, backend):
    monkeypatch.setattr(file_dialog, '_backend', lambda: backend)


# ------------------------------------------------------------------------------------------------- which backend
@pytest.mark.parametrize('platform, env, found, want', [
    ('win32', {}, set(), 'tk'),
    ('darwin', {}, set(), 'osascript'),
    ('linux', {'DISPLAY': ':0'}, {'zenity', 'kdialog'}, 'zenity'),
    ('linux', {'WAYLAND_DISPLAY': 'wayland-0'}, {'kdialog'}, 'kdialog'),
    ('linux', {'DISPLAY': ':0'}, set(), 'tk-child'),
])
def test_backend_per_os(monkeypatch, platform, env, found, want):
    monkeypatch.setattr(file_dialog.sys, 'platform', platform)
    monkeypatch.delenv('DISPLAY', raising=False)
    monkeypatch.delenv('WAYLAND_DISPLAY', raising=False)
    for k, v in env.items():
        monkeypatch.setenv(k, v)
    monkeypatch.setattr(file_dialog.shutil, 'which', lambda prog: f'/usr/bin/{prog}' if prog in found else None)
    assert file_dialog._backend() == want


def test_linux_without_a_display_says_so(monkeypatch):
    monkeypatch.setattr(file_dialog.sys, 'platform', 'linux')
    monkeypatch.delenv('DISPLAY', raising=False)
    monkeypatch.delenv('WAYLAND_DISPLAY', raising=False)
    with pytest.raises(file_dialog.NativeDialogsUnavailable, match='No display'):
        file_dialog._backend()


# ------------------------------------------------------------------------------------------------- zenity
def test_zenity_open_with_filters_resolves_and_remembers(monkeypatch, runs, tmp_path):
    use(monkeypatch, 'zenity')
    f = tmp_path / 'chip.py'
    runs.reply = (0, f'{f}\n', '')
    got = file_dialog.pick_file('Import', [('Python files', '*.py')], str(tmp_path))
    assert got == str(f.resolve()) and file_dialog._last_dir == str(tmp_path.resolve())
    cmd = runs.cmds[0]
    assert cmd[:3] == ['zenity', '--file-selection', '--title=Import']
    assert f'--filename={str(tmp_path).rstrip("/")}/' in cmd
    assert '--file-filter=Python files | *.py' in cmd and cmd[-1] == '--file-filter=All files | *'


def test_zenity_save_as_suggests_the_name_and_confirms_unless_the_caller_asks(monkeypatch, runs, tmp_path):
    use(monkeypatch, 'zenity')
    runs.reply = (0, str(tmp_path / 'x.gds'), '')
    file_dialog.pick_save_file('Save', [('GDS', '*.gds')], str(tmp_path), 'chip.gds')
    assert '--save' in runs.cmds[0] and '--confirm-overwrite' in runs.cmds[0]
    assert any(a.endswith('/chip.gds') and a.startswith('--filename=') for a in runs.cmds[0])
    file_dialog.pick_save_file('Save', [('GDS', '*.gds')], str(tmp_path), 'chip.gds', confirm_overwrite=False)
    assert '--confirm-overwrite' not in runs.cmds[1]


def test_zenity_cancel_folder_and_multiple(monkeypatch, runs, tmp_path):
    use(monkeypatch, 'zenity')
    runs.reply = (1, '', '')
    assert file_dialog.pick_file('Open', [], str(tmp_path)) is None
    assert file_dialog.pick_folder('Folder', str(tmp_path)) is None and '--directory' in runs.cmds[-1]
    assert file_dialog.pick_files('Several', str(tmp_path)) == []
    runs.reply = (0, f'{tmp_path / "a"}\n{tmp_path / "b"}\n', '')
    assert file_dialog.pick_files('Several', str(tmp_path)) == [str((tmp_path / 'a').resolve()),
                                                                 str((tmp_path / 'b').resolve())]
    assert '--multiple' in runs.cmds[-1]


def test_a_failing_dialog_program_is_reported(monkeypatch, runs, tmp_path):
    use(monkeypatch, 'zenity')
    runs.reply = (5, '', 'cannot open display')
    with pytest.raises(file_dialog.NativeDialogsUnavailable, match='cannot open display'):
        file_dialog.pick_file('Open', [], str(tmp_path))


# ------------------------------------------------------------------------------------------------- kdialog
def test_kdialog_commands(monkeypatch, runs, tmp_path):
    use(monkeypatch, 'kdialog')
    runs.reply = (0, str(tmp_path / 'a.py'), '')
    file_dialog.pick_file('Open', [('Python files', '*.py')], str(tmp_path))
    assert runs.cmds[-1] == ['kdialog', '--title', 'Open', '--getopenfilename', str(tmp_path), '*.py|Python files\n*|All files']
    file_dialog.pick_save_file('Save', [('GDS', '*.gds')], str(tmp_path), 'c.gds')
    assert runs.cmds[-1][3:5] == ['--getsavefilename', str(tmp_path / 'c.gds')]
    file_dialog.pick_folder('Folder', str(tmp_path))
    assert runs.cmds[-1][3:] == ['--getexistingdirectory', str(tmp_path)]
    runs.reply = (0, f'{tmp_path / "a"}\n{tmp_path / "b"}', '')
    assert len(file_dialog.pick_files('Several', str(tmp_path))) == 2
    assert runs.cmds[-1][-2:] == ['--multiple', '--separate-output']


# ------------------------------------------------------------------------------------------------- macOS
def test_osascript_passes_text_as_arguments_and_the_extensions_as_types(monkeypatch, runs, tmp_path):
    use(monkeypatch, 'osascript')
    runs.reply = (0, f'{tmp_path}/chip.py\n', '')
    title = 'Import "quoted" \\ title'
    got = file_dialog.pick_file(title, [('Python files', '*.py'), ('Both', '*.gds *.oas')], str(tmp_path))
    assert got == str((tmp_path / 'chip.py').resolve())
    cmd = runs.cmds[0]
    script = ' '.join(cmd[i + 1] for i, a in enumerate(cmd) if a == '-e')
    assert title not in script and 'choose file' in script
    args = cmd[cmd.index('end run') + 1:]
    assert args == [title, str(tmp_path), 'gds', 'oas', 'py']


def test_osascript_cancel_save_and_folder(monkeypatch, runs, tmp_path):
    use(monkeypatch, 'osascript')
    runs.reply = (1, '', 'execution error: User canceled. (-128)')
    assert file_dialog.pick_file('Open', [], str(tmp_path)) is None
    runs.reply = (0, f'{tmp_path}/out.gds', '')
    file_dialog.pick_save_file('Save', [('GDS', '*.gds')], str(tmp_path), 'out.gds')
    cmd = runs.cmds[-1]
    assert 'choose file name' in ' '.join(cmd) and cmd[-3:] == ['Save', str(tmp_path), 'out.gds']
    runs.reply = (0, f'{tmp_path}/\n', '')
    assert file_dialog.pick_folder('Folder', str(tmp_path)) == str(tmp_path.resolve())
    runs.reply = (1, '', 'execution error: something else (-1700)')
    with pytest.raises(file_dialog.NativeDialogsUnavailable):
        file_dialog.pick_folder('Folder', str(tmp_path))


def test_osascript_multiple(monkeypatch, runs, tmp_path):
    use(monkeypatch, 'osascript')
    runs.reply = (0, f'{tmp_path}/a\n{tmp_path}/b\n', '')
    assert len(file_dialog.pick_files('Several', str(tmp_path))) == 2
    assert 'with multiple selections allowed' in ' '.join(runs.cmds[0])


# ------------------------------------------------------------------------------------------------- Tk in a child
def test_tk_child_sends_the_request_and_reads_json(monkeypatch, runs, tmp_path):
    use(monkeypatch, 'tk-child')
    runs.reply = (0, json.dumps(str(tmp_path / 'x.py')) + '\n', '')
    assert file_dialog.pick_file('Open', [('Python files', '*.py')], str(tmp_path)) == str((tmp_path / 'x.py').resolve())
    assert runs.cmds[0][:2] == [sys.executable, '-c']
    req = json.loads(runs.stdin[0])
    assert req['kind'] == 'open' and req['title'] == 'Open' and req['start_dir'] == str(tmp_path)
    assert req['filetypes'] == [['Python files', '*.py']]
    runs.reply = (0, 'null\n', '')
    assert file_dialog.pick_folder('F', str(tmp_path)) is None
    runs.reply = (1, '', 'TclError: no display name')
    with pytest.raises(file_dialog.NativeDialogsUnavailable, match='no display'):
        file_dialog.pick_folder('F', str(tmp_path))


def test_dialogs_off_stop_the_external_ones_too(monkeypatch, runs, tmp_path):
    use(monkeypatch, 'zenity')
    monkeypatch.setenv('QUDES_NO_NATIVE_DIALOGS', '1')
    with pytest.raises(file_dialog.NativeDialogsDisabled):
        file_dialog.pick_folder('F', str(tmp_path))
    assert runs.cmds == []


def test_start_folder_falls_back_to_the_last_one(monkeypatch, runs, tmp_path):
    use(monkeypatch, 'tk-child')
    monkeypatch.setattr(file_dialog, '_last_dir', str(tmp_path))
    runs.reply = (0, 'null', '')
    file_dialog.pick_file('Open', [])
    assert json.loads(runs.stdin[0])['start_dir'] == str(tmp_path)
    monkeypatch.setattr(file_dialog, '_last_dir', None)
    file_dialog.pick_file('Open', [])
    assert json.loads(runs.stdin[1])['start_dir'] == str(Path.cwd())
