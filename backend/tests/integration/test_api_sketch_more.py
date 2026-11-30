"""/api/sketch/* - the Component Builder endpoints' error answers, the Code tab endpoints and "From library"
(api/sketch.py), beyond the save / list / delete flows in test_api_sketch.py.

How each endpoint answers:

- POST /evaluate, /codegen, /save: a malformed definition (model.SketchError) is 400 with the message; a file that cannot
  be written while saving is 500 "Could not write the component: ...".
- POST /from-library {tool, component, params}: a new definition drawn like a library component. A bad request
  (SketchError, LayoutDocError) is 400; the design tool's engine not running (EngineUnavailable) is 503; the engine
  failing to build (LayoutError) is 502.
- GET /{name}: the saved definition; a bad name is 400, an unknown one 404.
- GET /{name}/code?target=: {source, path, exists, edited}; PUT /{name}/code {target, source}: code edited by hand
  (source None: the generated code again). Bad input is 400, a vanished definition 404, a write failure 500.
- DELETE /{name}: {deleted}; a bad name is 400.

Files go to QUDES_SKETCH_DIR (a temp folder); the from-library builder is replaced by a stand-in so no engine runs.
"""
import pytest

from backend.services.layout import document as docmod
from backend.services.layout import manager
from backend.services.sketch import codegen_metal, from_library, store
from backend.tests import sketch_cases as cases


@pytest.fixture(autouse=True)
def sketch_dir(tmp_path, monkeypatch):
    monkeypatch.setenv('QUDES_SKETCH_DIR', str(tmp_path / 'qudes_components'))
    return tmp_path / 'qudes_components'


def pad(name='TestPad'):
    d = cases.launchpad()
    d['name'] = name
    return d


def test_codegen_refuses_a_malformed_definition(client):
    res = client.post('/api/sketch/codegen', json={'definition': {'name': 'Ok', 'target': 'klayout'}})
    assert res.status_code == 400 and 'not \'klayout\'' in res.json()['detail']


def test_a_save_that_cannot_write_is_a_server_error(client, monkeypatch):
    def boom(defn, previous_name=None):
        raise OSError('disk full')

    monkeypatch.setattr(store, 'save', boom)
    res = client.post('/api/sketch/save', json={'definition': pad()})
    assert res.status_code == 500 and res.json()['detail'] == 'Could not write the component: disk full'


# --- from library ---------------------------------------------------------------------------------------------------

def test_from_library_passes_tool_component_and_parameters_through(client, monkeypatch):
    seen = {}

    def fake(tool, component, params):
        seen.update(tool=tool, component=component, params=params)
        return {'definition': {'name': 'Pad'}, 'warnings': ['w']}

    monkeypatch.setattr(from_library, 'from_library', fake)
    res = client.post('/api/sketch/from-library', json={'tool': 'gdswell', 'component': 'pad', 'params': {'w': 3}})
    assert res.status_code == 200 and res.json() == {'definition': {'name': 'Pad'}, 'warnings': ['w']}
    assert seen == {'tool': 'gdswell', 'component': 'pad', 'params': {'w': 3}}


@pytest.mark.parametrize('exc, status', [
    (store.model.SketchError('bad component'), 400),
    (docmod.LayoutDocError('bad document'), 400),
    (manager.EngineUnavailable('engine not running'), 503),
    (manager.LayoutError('build failed'), 502),
])
def test_from_library_errors_map_to_status_codes(client, monkeypatch, exc, status):
    def fake(tool, component, params):
        raise exc

    monkeypatch.setattr(from_library, 'from_library', fake)
    res = client.post('/api/sketch/from-library', json={'tool': 'metal', 'component': 'X'})
    assert res.status_code == status and res.json()['detail'] == str(exc)


# --- get / delete -----------------------------------------------------------------------------------------------------

def test_get_answers_400_for_a_bad_name_and_404_for_an_unknown_one(client):
    assert client.get('/api/sketch/1bad').status_code == 400
    res = client.get('/api/sketch/Ghost')
    assert res.status_code == 404 and 'No component named Ghost' in res.json()['detail']


def test_delete_refuses_a_bad_name(client):
    assert client.delete('/api/sketch/_hidden').status_code == 400


# --- the Code tab -----------------------------------------------------------------------------------------------------

def test_the_code_of_a_saved_component_and_of_one_not_written(client):
    client.post('/api/sketch/save', json={'definition': pad()})
    body = client.get('/api/sketch/TestPad/code').json()
    assert body['exists'] and not body['edited'] and body['source'].startswith(codegen_metal.MARKER)
    other = client.get('/api/sketch/TestPad/code', params={'target': 'gdswell'}).json()
    assert other['exists'] is False and other['source'] == ''


def test_get_code_for_an_unknown_tool_is_400(client):
    assert client.get('/api/sketch/TestPad/code', params={'target': 'cadence'}).status_code == 400


def test_code_edited_by_hand_is_written_and_marked_edited_then_regenerated(client):
    client.post('/api/sketch/save', json={'definition': pad()})
    edited = client.put('/api/sketch/TestPad/code', json={'target': 'metal', 'source': 'x = 1\n'}).json()
    assert edited['edited'] is True and edited['source'].startswith(store.EDITED)
    again = client.put('/api/sketch/TestPad/code', json={'target': 'metal'}).json()
    assert again['edited'] is False and again['source'].startswith(codegen_metal.MARKER)


def test_put_code_answers_400_for_bad_code_or_an_unsaved_component(client):
    client.post('/api/sketch/save', json={'definition': pad()})
    res = client.put('/api/sketch/TestPad/code', json={'source': 'def (:'})
    assert res.status_code == 400 and 'syntax error' in res.json()['detail']
    res = client.put('/api/sketch/Unsaved/code', json={'source': 'x = 1'})
    assert res.status_code == 400 and 'not saved yet' in res.json()['detail']


@pytest.mark.parametrize('exc, status, detail', [
    (FileNotFoundError('No component named TestPad'), 404, 'No component named TestPad'),
    (PermissionError('locked'), 500, 'Could not write the code: locked'),
])
def test_put_code_maps_file_errors(client, monkeypatch, exc, status, detail):
    def fake(name, target, source):
        raise exc

    monkeypatch.setattr(store, 'write_code', fake)
    res = client.put('/api/sketch/TestPad/code', json={'source': 'x = 1'})
    assert res.status_code == status and res.json()['detail'] == detail
