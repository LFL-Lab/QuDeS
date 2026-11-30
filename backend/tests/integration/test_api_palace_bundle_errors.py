"""/api/palace/bundle when the bundle cannot be written: the folder's file system errors come back as a 400 that says
so (the Simulate page shows the detail), not as a 500. The happy path and the other errors are in test_api_palace.py.
"""
from __future__ import annotations

import pytest
from fastapi.testclient import TestClient

from backend.api import palace as palace_api
from backend.main import app
from backend.services.palace import bundle
from backend.tests.unit.test_palace import SETTINGS, design  # noqa: F401  (the design fixture)


@pytest.fixture
def client(design, tmp_path, monkeypatch):  # noqa: F811
    script = tmp_path / 'chip_design.py'
    script.write_text('')
    monkeypatch.setattr(palace_api.design_loader, 'current', lambda: {'design': design, 'script_path': str(script)})
    monkeypatch.setattr(palace_api.design_loader, 'for_build', lambda d: d)
    return TestClient(app)


def test_a_bundle_folder_that_cannot_be_written_is_400(client, monkeypatch):
    def denied(*a):
        raise PermissionError(13, 'Permission denied', 'D:/locked/chip_palace')
    monkeypatch.setattr(bundle, 'write', denied)
    r = client.post('/api/palace/bundle', json={'settings': SETTINGS})
    assert r.status_code == 400
    assert r.json()['detail'].startswith('Could not write the Palace bundle: [Errno 13] Permission denied')


def test_a_missing_project_name_is_400(client):
    s = {'model': {**SETTINGS['model'], 'project_name': '  '}}
    r = client.post('/api/palace/bundle', json={'settings': s})
    assert r.status_code == 400 and 'Project name is required' in r.json()['detail']
