"""The Design tab's HTTP endpoints (backend/api/layout.py): how each failure reaches the page.

The endpoints are thin: they hand the request to the layout manager / files module and map failures to status codes,
so the page can tell the user what went wrong:

- an invalid document (LayoutDocError) -> 400 with the reason;
- an engine that is not installed (EngineUnavailable) -> 409;
- any other engine failure (LayoutError: a crash, a timeout) -> 502;
- saving: a bad folder or document -> 400, a write that fails -> 500; a stack is saved with one script per chip;
- opening a design file that is not one -> 400; deleting one that does not exist -> 404, a bad name -> 400;
- the ruler needs exactly two [x, y] points (400 otherwise);
- importing a script runs it, so only from this computer (403 for a forwarded remote request); an import that fails -> 400.

The manager is replaced by stand-ins here; the real engines are exercised by the integration tests (test_api_layout*.py).
"""
from __future__ import annotations

import pytest

from backend.services.layout import files, manager, thumbnails
from backend.services.layout.document import LayoutDocError


@pytest.fixture
def fail(monkeypatch):
    def install(name, exc):
        def raiser(*a, **k):
            raise exc

        monkeypatch.setattr(manager, name, raiser)

    return install


@pytest.mark.parametrize('exc, code', [
    (LayoutDocError('Duplicate instance id'), 400),
    (manager.EngineUnavailable('gdswell is not available'), 409),
    (manager.LayoutError('gdswell did not answer within 180 s'), 502),
])
def test_build_failures_map_to_status_codes_with_the_reason(client, fail, exc, code):
    fail('build', exc)
    r = client.post('/api/layout/build', json={'doc': {}})
    assert r.status_code == code and r.json()['detail'] == str(exc)


def test_a_successful_build_is_returned_as_the_engine_gave_it(client, monkeypatch):
    monkeypatch.setattr(manager, 'build', lambda doc: {'ok': True, 'echo': doc})
    assert client.post('/api/layout/build', json={'doc': {'tool': 'metal'}}).json() == {'ok': True, 'echo': {'tool': 'metal'}}


def test_tools_reports_the_status_and_can_ask_again(client, monkeypatch):
    asked = []
    monkeypatch.setattr(manager, 'status', lambda refresh=False: asked.append(refresh) or {'metal': {'available': True}})
    assert client.get('/api/layout/tools').json() == {'metal': {'available': True}}
    client.get('/api/layout/tools?refresh=true')
    assert asked == [False, True]


def test_the_library_comes_with_route_options_and_warnings(client, monkeypatch, fail):
    monkeypatch.setattr(manager, 'library', lambda tool: [{'name': 'pad'}])
    monkeypatch.setattr(manager, 'route_params', lambda tool: [{'name': 'radius'}])
    monkeypatch.setattr(manager, 'library_warnings', lambda tool: ['x.py: SyntaxError'])
    assert client.get('/api/layout/library/gdswell').json() == {
        'tool': 'gdswell', 'components': [{'name': 'pad', 'thumb': thumbnails.keys('gdswell', [{'name': 'pad'}])['pad']}], 'route_params': [{'name': 'radius'}], 'warnings': ['x.py: SyntaxError']}
    fail('library', manager.EngineUnavailable('not installed'))
    assert client.get('/api/layout/library/gdswell').status_code == 409


def test_save_writes_the_script_or_one_script_per_chip(client, monkeypatch, tmp_path):
    monkeypatch.setattr(manager, 'script', lambda doc: '# single\n')
    monkeypatch.setattr(manager, 'chip_scripts', lambda doc: {'bottom': '# b\n', 'top': '# t\n'})
    single = client.post('/api/layout/save', json={'doc': {'tool': 'metal', 'name': 'one'}, 'directory': str(tmp_path)}).json()
    assert single['script_path'] == str(tmp_path / 'one.py') and (tmp_path / 'one.py').read_text(encoding='utf-8') == '# single\n'
    doc = {'tool': 'metal', 'name': 'two', 'stack': [{'id': 'bottom', 'thickness': 0.5}, {'id': 'top', 'thickness': 0.45, 'gap': 0.012}]}
    stacked = client.post('/api/layout/save', json={'doc': doc, 'directory': str(tmp_path)}).json()
    assert set(stacked['chip_scripts']) == {'bottom', 'top'}


def test_save_failures_are_400_for_bad_input_and_500_for_a_failed_write(client, monkeypatch, fail, tmp_path):
    monkeypatch.setattr(manager, 'script', lambda doc: '# s\n')
    r = client.post('/api/layout/save', json={'doc': {'name': 'x'}, 'directory': 'relative'})
    assert r.status_code == 400 and 'absolute' in r.json()['detail']

    def boom(*a, **k):
        raise PermissionError('read-only disk')

    monkeypatch.setattr(files, 'save', boom)
    r = client.post('/api/layout/save', json={'doc': {'name': 'x'}, 'directory': str(tmp_path)})
    assert r.status_code == 500 and r.json()['detail'] == 'Could not write the files: read-only disk'
    fail('script', manager.LayoutError('engine crashed'))
    assert client.post('/api/layout/save', json={'doc': {'name': 'x'}}).status_code == 502


def test_documents_lists_the_given_folder_or_the_default_one(client, monkeypatch, tmp_path):
    monkeypatch.setenv('QUDES_LAYOUT_DIR', str(tmp_path))
    files.save({'name': 'mine'}, '#', str(tmp_path))
    out = client.get('/api/layout/documents').json()
    assert out['directory'] == str(tmp_path) and [d['name'] for d in out['documents']] == ['mine']
    other = tmp_path / 'other'
    assert client.get('/api/layout/documents', params={'directory': str(other)}).json() == {'directory': str(other), 'documents': []}


def test_opening_a_design_file(client, tmp_path):
    files.save({'name': 'mine', 'tool': 'gdswell'}, '#', str(tmp_path))
    assert client.post('/api/layout/documents/open', json={'path': str(tmp_path / 'mine.design.json')}).json()['tool'] == 'gdswell'
    r = client.post('/api/layout/documents/open', json={'path': str(tmp_path / 'mine.py')})
    assert r.status_code == 400 and 'Not a design file' in r.json()['detail']
    (tmp_path / 'bad.design.json').write_text('{"tool": "paint"}', encoding='utf-8')
    r = client.post('/api/layout/documents/open', json={'path': str(tmp_path / 'bad.design.json')})
    assert r.status_code == 400 and 'Unknown tool' in r.json()['detail']


def test_deleting_a_design(client, tmp_path):
    files.save({'name': 'mine'}, '#', str(tmp_path))
    r = client.post('/api/layout/documents/delete', json={'name': 'mine', 'directory': str(tmp_path)})
    assert r.status_code == 200 and len(r.json()['deleted']) == 2
    r = client.post('/api/layout/documents/delete', json={'name': 'mine', 'directory': str(tmp_path)})
    assert r.status_code == 404
    r = client.post('/api/layout/documents/delete', json={'name': '../etc', 'directory': str(tmp_path)})
    assert r.status_code == 400


def test_pick_save_falls_back_to_the_home_folder_when_the_start_folder_cannot_be_made(client, monkeypatch, tmp_path):
    from pathlib import Path

    from backend.services import file_dialog

    blocker = tmp_path / 'a_file'
    blocker.write_text('x', encoding='utf-8')
    asked = {}
    monkeypatch.setattr(file_dialog, 'pick_save_file', lambda title, types, start, name: asked.update(start=start, name=name))
    assert client.post('/api/layout/pick-save', json={'initial_dir': str(blocker / 'sub')}).json() == {'path': None}
    assert asked == {'start': str(Path.home()), 'name': 'design.design.json'}

    def broken(*a):
        raise RuntimeError('no display')

    monkeypatch.setattr(file_dialog, 'pick_save_file', broken)
    r = client.post('/api/layout/pick-save', json={'initial_dir': str(tmp_path)})
    assert r.status_code == 500 and r.json()['detail'] == 'Could not open a file dialog: no display'


def test_sensitivity_and_ruler_go_to_the_manager_and_the_ruler_needs_two_points(client, monkeypatch, fail):
    monkeypatch.setattr(manager, 'sensitivity', lambda doc, inst, pose: {'instance': inst, 'pose': pose})
    monkeypatch.setattr(manager, 'ruler_params', lambda doc, inst, pts, pose, axis, poses: {'instance': inst, 'points': pts, 'axis': axis, 'poses': poses})
    assert client.post('/api/layout/sensitivity', json={'doc': {}, 'instance': 'Q1', 'pose': {'x': 1}}).json() == {
        'instance': 'Q1', 'pose': {'x': 1}}
    ok = client.post('/api/layout/ruler_params', json={'doc': {}, 'instance': 'Q1', 'points': [[0, 0], [1, 2]], 'axis': 'y'})
    assert ok.json() == {'instance': 'Q1', 'points': [[0, 0], [1, 2]], 'axis': 'y', 'poses': None}
    for points in ([[0, 0]], [[0, 0], [1, 2], [3, 4]], [[0, 0], [1]]):
        r = client.post('/api/layout/ruler_params', json={'doc': {}, 'instance': 'Q1', 'points': points})
        assert r.status_code == 400 and r.json()['detail'] == 'points must be two [x, y] pairs'
    fail('sensitivity', manager.LayoutError('No component Q1 in the design'))
    assert client.post('/api/layout/sensitivity', json={'doc': {}, 'instance': 'Q1'}).status_code == 502


def test_importing_a_script_is_local_only_and_its_failures_are_400(client, monkeypatch):
    from backend.services.layout import script_import

    monkeypatch.setattr(script_import, 'import_script', lambda path: {'doc': {'name': 'x'}, 'report': {'script': path}})
    assert client.post('/api/layout/import-script', json={'path': 'C:/x.py'}).json()['report'] == {'script': 'C:/x.py'}
    remote = client.post('/api/layout/import-script', json={'path': 'x.py'}, headers={'x-forwarded-for': '203.0.113.5'})
    assert remote.status_code == 403
    for exc in (script_import.ScriptImportError('Not a Python script: x'), LayoutDocError('bad doc'), manager.LayoutError('crash')):
        def raiser(path, exc=exc):
            raise exc

        monkeypatch.setattr(script_import, 'import_script', raiser)
        r = client.post('/api/layout/import-script', json={'path': 'x.py'})
        assert r.status_code == 400 and r.json()['detail'] == str(exc)
