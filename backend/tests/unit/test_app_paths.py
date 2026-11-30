"""services/app_paths.py - everything the app saves lives in the app folder."""
from __future__ import annotations

import pytest

from backend.services import app_paths


@pytest.fixture
def app(tmp_path, monkeypatch):
    """An app folder in tmp, no folder moved by an environment variable."""
    app = tmp_path / 'app'
    monkeypatch.setattr(app_paths, 'ROOT', app)
    for var in ('QUDES_DATA_DIR', 'QUDES_SKETCH_DIR', 'QUDES_LAYOUT_DIR', 'QUDES_SCHEMATIC_DIR'):
        monkeypatch.delenv(var, raising=False)
    return app


def test_the_folders_are_in_the_app_folder(app):
    assert app_paths.components_dir() == app / 'custom_components'
    assert app_paths.layouts_dir() == app / 'user_data' / 'layouts'
    assert app_paths.schematics_dir() == app / 'user_data' / 'schematics'
    assert app_paths.settings_dir() == app / 'user_data' / 'settings'


def test_the_state_folder_is_in_user_data_unless_ANSYS_SIM_STATE_DIR_moves_it(app, monkeypatch, tmp_path):
    monkeypatch.delenv('ANSYS_SIM_STATE_DIR', raising=False)
    assert app_paths.state_dir() == app / 'user_data' / 'state'
    monkeypatch.setenv('ANSYS_SIM_STATE_DIR', str(tmp_path / 'elsewhere'))
    assert app_paths.state_dir() == tmp_path / 'elsewhere'
