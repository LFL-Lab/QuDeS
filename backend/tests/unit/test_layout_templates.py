"""The Design tab's templates (layout/files.py, api/layout.py): designs saved under a name in the repository's
design_templates folder (QUDES_TEMPLATE_DIR here), listed, opened as a new unnamed design, replaced only when asked, deleted."""
from __future__ import annotations

import json

import pytest
from fastapi.testclient import TestClient

from backend.api.layout import router
from fastapi import FastAPI


@pytest.fixture
def client(tmp_path, monkeypatch):
    monkeypatch.setenv('QUDES_TEMPLATE_DIR', str(tmp_path / 'design_templates'))
    app = FastAPI()
    app.include_router(router)
    return TestClient(app), tmp_path / 'design_templates'


DOC = {'tool': 'gdsfactory', 'name': 'mine', 'chip': {'size_x': 5, 'size_y': 5},
       'instances': [{'id': 'LP1', 'component': 'launcher', 'params': {}, 'x': 0, 'y': 0}], 'connections': []}


def test_a_template_is_saved_listed_and_opened_as_a_new_unnamed_design(client):
    c, folder = client
    assert c.get('/api/layout/templates').json()['templates'] == []
    r = c.post('/api/layout/templates/save', json={'doc': DOC, 'name': 'my_chip_template'})
    assert r.status_code == 200
    saved = json.loads((folder / 'my_chip_template.design.json').read_text(encoding='utf-8'))
    assert saved['name'] == 'my_chip_template' and saved['instances'][0]['id'] == 'LP1'
    (t,) = c.get('/api/layout/templates').json()['templates']
    assert (t['name'], t['tool'], t['chips']) == ('my_chip_template', 'gdsfactory', 1)
    opened = c.post('/api/layout/templates/open', json={'name': 'my_chip_template'}).json()
    assert opened['name'] == '' and opened['instances'][0]['id'] == 'LP1'  # the first Save asks for a name


def test_the_folders_readme_is_not_a_template(client):
    c, folder = client
    folder.mkdir()
    (folder / 'README.md').write_text('Your own templates.', encoding='utf-8')
    assert c.get('/api/layout/templates').json()['templates'] == []


def test_a_template_by_that_name_is_replaced_only_when_asked(client):
    c, folder = client
    c.post('/api/layout/templates/save', json={'doc': DOC, 'name': 'T'})
    other = {**DOC, 'instances': []}
    assert c.post('/api/layout/templates/save', json={'doc': other, 'name': 'T'}).status_code == 409
    assert c.post('/api/layout/templates/save', json={'doc': other, 'name': 'T', 'overwrite': True}).status_code == 200
    assert json.loads((folder / 'T.design.json').read_text(encoding='utf-8'))['instances'] == []


def test_bad_names_missing_templates_and_delete(client):
    c, folder = client
    assert c.post('/api/layout/templates/save', json={'doc': DOC, 'name': '../x'}).status_code == 400
    assert c.post('/api/layout/templates/open', json={'name': 'nope'}).status_code == 404
    c.post('/api/layout/templates/save', json={'doc': DOC, 'name': 'T'})
    assert c.post('/api/layout/templates/delete', json={'name': 'T'}).status_code == 200
    assert not (folder / 'T.design.json').exists()
