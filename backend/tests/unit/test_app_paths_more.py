"""services/app_paths.py and api/system.app_version: where the app keeps its files and which version it says it is - the
edge cases test_app_paths.py and test_api_system.py leave out.

Every folder lives in the app folder; each can be moved by its environment variable (QUDES_DATA_DIR moves user_data
and everything in it, QUDES_LAYOUT_DIR / QUDES_SCHEMATIC_DIR / QUDES_SKETCH_DIR one folder each). app_version() is the
VERSION file's text, else "<pyproject version>+dev", else "unknown".
"""
from __future__ import annotations

import pytest

from backend.api import system
from backend.services import app_paths


@pytest.fixture
def app(tmp_path, monkeypatch):
    """An app folder in tmp, no folder moved by an environment variable."""
    app = tmp_path / 'app'
    monkeypatch.setattr(app_paths, 'ROOT', app)
    for var in ('QUDES_DATA_DIR', 'QUDES_SKETCH_DIR', 'QUDES_LAYOUT_DIR', 'QUDES_SCHEMATIC_DIR'):
        monkeypatch.delenv(var, raising=False)
    return app


def test_each_folder_follows_its_environment_variable(app, monkeypatch, tmp_path):
    monkeypatch.setenv('QUDES_DATA_DIR', str(tmp_path / 'data'))
    assert app_paths.settings_dir() == tmp_path / 'data' / 'settings'
    assert app_paths.logs_dir() == tmp_path / 'data' / 'logs'
    assert app_paths.layouts_dir() == tmp_path / 'data' / 'layouts'
    monkeypatch.setenv('QUDES_LAYOUT_DIR', str(tmp_path / 'L'))
    monkeypatch.setenv('QUDES_SCHEMATIC_DIR', str(tmp_path / 'S'))
    monkeypatch.setenv('QUDES_SKETCH_DIR', str(tmp_path / 'C'))
    assert (app_paths.layouts_dir(), app_paths.schematics_dir(), app_paths.components_dir()) == (
        tmp_path / 'L', tmp_path / 'S', tmp_path / 'C')


# --- the temp folder ---

def test_the_temp_folder_is_in_user_data_for_this_process_and_what_it_starts(app, monkeypatch, tmp_path):
    for var in ('TMP', 'TEMP', 'TMPDIR', 'QUDES_TEMP_DIR'):
        monkeypatch.delenv(var, raising=False)
    monkeypatch.setattr(app_paths.tempfile, 'tempdir', app_paths.tempfile.tempdir)  # put back afterwards
    monkeypatch.setenv('QUDES_DATA_DIR', str(tmp_path / 'data'))
    d = app_paths.use_app_temp()
    assert d == tmp_path / 'data' / 'tmp' and d.is_dir()
    assert app_paths.os.environ['TMP'] == app_paths.os.environ['TEMP'] == app_paths.os.environ['TMPDIR'] == str(d)
    assert app_paths.tempfile.gettempdir() == str(d)
    with app_paths.tempfile.TemporaryDirectory() as t:
        assert app_paths.Path(t).parent == d
    monkeypatch.setenv('QUDES_TEMP_DIR', str(tmp_path / 'T'))
    assert app_paths.use_app_temp() == tmp_path / 'T'


def test_cleaning_the_temp_folder_removes_only_what_is_a_week_old(monkeypatch, tmp_path):
    monkeypatch.setenv('QUDES_TEMP_DIR', str(tmp_path / 'T'))
    monkeypatch.setenv('QUDES_SQUADDS_DIR', str(tmp_path / 'S'))
    assert app_paths.clean_temp() == 0  # no folder yet
    d = tmp_path / 'T'
    (d / 'old_dir' / 'sub').mkdir(parents=True)
    (d / 'old_dir' / 'sub' / 'x.msh').write_text('x')
    (d / 'old.txt').write_text('x')
    (d / 'new_dir').mkdir()
    (d / 'new.txt').write_text('x')
    week = app_paths.time.time() - 8 * 86400
    for name in ('old_dir', 'old.txt'):
        app_paths.os.utime(d / name, (week, week))
    assert app_paths.clean_temp() == 2
    assert sorted(p.name for p in d.iterdir()) == ['new.txt', 'new_dir']
    assert app_paths.clean_temp(days=0) == 2 and not any(d.iterdir())
    # the SQuADDS worker's own temp folder is swept the same way
    s = tmp_path / 'S' / 'tmp'
    (s / 'old_hf').mkdir(parents=True)
    (s / 'new.lock').write_text('x')
    app_paths.os.utime(s / 'old_hf', (week, week))
    assert app_paths.clean_temp() == 1 and [p.name for p in s.iterdir()] == ['new.lock']


# --- app_version ---

def test_the_version_is_unknown_without_a_version_file_or_a_readable_pyproject(tmp_path, monkeypatch):
    monkeypatch.setattr(system, '_ROOT', tmp_path)
    assert system.app_version() == 'unknown'
    (tmp_path / 'pyproject.toml').write_text('[project]\nname = "x"\n')  # no version
    assert system.app_version() == 'unknown'
    (tmp_path / 'pyproject.toml').write_text('[project\n')  # broken
    assert system.app_version() == 'unknown'


def test_an_empty_version_file_falls_back_to_the_project_version(tmp_path, monkeypatch):
    monkeypatch.setattr(system, '_ROOT', tmp_path)
    (tmp_path / 'VERSION').write_text('  \n')
    (tmp_path / 'pyproject.toml').write_text('[project]\nversion = "2.0.1"\n')
    assert system.app_version() == '2.0.1+dev'
