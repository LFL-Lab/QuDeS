"""services/reveal.py: Show in folder on every OS, without opening a window here.

Rules specified here:
- Windows: win_reveal.reveal (Explorer in front); an error there is swallowed (the window still opened).
- macOS: `open -R <file>` selects the file in Finder; a folder is `open <folder>`.
- Linux: a file goes to the session's file manager over D-Bus (gdbus FileManager1.ShowItems with its file:// URI);
  when that fails, or for a folder, xdg-open opens the folder; without xdg-open a RevealError says what to install.
"""
from __future__ import annotations

import subprocess
from types import SimpleNamespace

import pytest

from backend.services import reveal


@pytest.fixture
def rec(monkeypatch):
    state = SimpleNamespace(popen=[], run=[], rc=0, which={'gdbus': '/usr/bin/gdbus', 'xdg-open': '/usr/bin/xdg-open'})
    monkeypatch.setattr(reveal, '_popen', state.popen.append)

    def run(cmd, **kw):
        state.run.append(cmd)
        return subprocess.CompletedProcess(cmd, state.rc, stdout='', stderr='')

    monkeypatch.setattr(reveal.subprocess, 'run', run)
    monkeypatch.setattr(reveal.shutil, 'which', lambda prog: state.which.get(prog))
    return state


def test_windows_goes_to_win_reveal_and_ignores_its_errors(monkeypatch, rec, tmp_path):
    from backend.services import win_reveal

    seen = []
    monkeypatch.setattr(reveal.sys, 'platform', 'win32')
    monkeypatch.setattr(win_reveal, 'reveal', lambda p: seen.append(p))
    reveal.reveal(tmp_path)
    assert seen == [tmp_path]

    def boom(p):
        raise OSError('no COM')

    monkeypatch.setattr(win_reveal, 'reveal', boom)
    reveal.reveal(tmp_path)  # no error
    assert rec.popen == [] and rec.run == []


def test_macos_selects_the_file_or_opens_the_folder(monkeypatch, rec, tmp_path):
    monkeypatch.setattr(reveal.sys, 'platform', 'darwin')
    f = tmp_path / 'chip.gds'
    f.write_text('x')
    reveal.reveal(f)
    reveal.reveal(tmp_path)
    assert rec.popen == [['open', '-R', str(f)], ['open', str(tmp_path)]]


def test_linux_file_goes_to_the_file_manager_over_dbus(monkeypatch, rec, tmp_path):
    monkeypatch.setattr(reveal.sys, 'platform', 'linux')
    f = tmp_path / "it's here.gds"
    f.write_text('x')
    reveal.reveal(f)
    cmd = rec.run[0]
    assert cmd[:3] == ['/usr/bin/gdbus', 'call', '--session'] and 'org.freedesktop.FileManager1.ShowItems' in cmd
    items = cmd[-2]
    assert items.startswith("['file://") and items.endswith("']") and "'" not in items[2:-2] and '%27' in items
    assert rec.popen == []


def test_linux_falls_back_to_xdg_open_on_the_folder(monkeypatch, rec, tmp_path):
    monkeypatch.setattr(reveal.sys, 'platform', 'linux')
    f = tmp_path / 'chip.gds'
    f.write_text('x')
    rec.rc = 1  # no FileManager1 on the bus
    reveal.reveal(f)
    del rec.which['gdbus']
    reveal.reveal(f)
    reveal.reveal(tmp_path)  # a folder: xdg-open straight away
    assert rec.popen == [['/usr/bin/xdg-open', str(tmp_path)]] * 3
    assert len(rec.run) == 1


def test_linux_without_xdg_open_says_what_to_install(monkeypatch, rec, tmp_path):
    monkeypatch.setattr(reveal.sys, 'platform', 'linux')
    rec.which.clear()
    with pytest.raises(reveal.RevealError, match='xdg-utils'):
        reveal.reveal(tmp_path)
