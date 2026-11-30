"""launcher/launcher.py: giving the window its icon must never fail silently.

The launcher window works without its icon, so a missing or broken icon file does not stop it - but it must
say so: `set_window_icon` returns a message (shown in red in the window), appends it to launcher.log in the
log folder, and prints a warning. On success it returns None and writes nothing.
"""
import importlib.util
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[3]


@pytest.fixture
def launcher(monkeypatch, tmp_path):
    spec = importlib.util.spec_from_file_location('qudes_launcher', ROOT / 'launcher' / 'launcher.py')
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    monkeypatch.setattr(mod, 'WINDOWS', True)
    monkeypatch.setattr(mod, 'log_dir', lambda: tmp_path)
    return mod


class Root:
    """Stands in for the Tk root: records the icon call, optionally fails like Tk does for a bad file."""

    def __init__(self, error=None):
        self.error, self.calls = error, []

    def iconbitmap(self, default=None):
        self.calls.append(default)
        if self.error:
            raise self.error


def test_the_shipped_icon_exists_and_is_what_the_window_loads(launcher, tmp_path):
    """Windows uses launcher/icons/qudes.ico; it is shipped in the repo and loads without a message or log."""
    icons = ROOT / 'launcher' / 'icons'
    assert (icons / 'qudes.ico').is_file() and (icons / 'app-256.png').is_file()
    root = Root()
    assert launcher.set_window_icon(root, icons) is None
    assert root.calls == [str(icons / 'qudes.ico')]
    assert not (tmp_path / 'launcher.log').exists()


def test_a_missing_or_broken_icon_is_reported_logged_and_printed(launcher, tmp_path, capsys):
    """Tk raises TclError for a missing/bad .ico: the launcher keeps going, returns the reason (for the
    window), appends it to launcher.log with a time stamp, and prints a [warning] line."""
    root = Root(RuntimeError('bitmap "x" not defined'))
    message = launcher.set_window_icon(root, tmp_path / 'icons')
    assert 'Could not load the window icon' in message and 'qudes.ico' in message and 'bitmap "x" not defined' in message
    logged = (tmp_path / 'launcher.log').read_text(encoding='utf-8')
    assert message in logged and logged.endswith('\n')
    assert '[warning] ' + message in capsys.readouterr().err


def test_an_unwritable_log_folder_does_not_hide_the_problem(launcher, monkeypatch, tmp_path, capsys):
    """If the log cannot be written either, the message still comes back and is printed."""
    def no_log():
        raise OSError('read-only')
    monkeypatch.setattr(launcher, 'log_dir', no_log)
    message = launcher.set_window_icon(Root(RuntimeError('boom')), tmp_path)
    assert 'boom' in message and 'boom' in capsys.readouterr().err
