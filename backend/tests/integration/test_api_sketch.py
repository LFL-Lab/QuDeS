"""Integration tests for /api/sketch/* - saving a component made in the Component Builder.

Saving writes <name>.sketch.json (the definition) and a generated Qiskit Metal class next to the user's other custom
components, so the component is in the Design tab's Metal library right away and builds like any other. The files go to
QUDES_SKETCH_DIR (a temp folder here). A generated file may be replaced; a file the builder did not make is never touched.
"""
import copy

import pytest

from backend.services.layout import manager
from backend.services.sketch import codegen_metal
from backend.tests import sketch_cases as cases


@pytest.fixture(autouse=True)
def sketch_dir(tmp_path, monkeypatch):
    monkeypatch.setenv('QUDES_SKETCH_DIR', str(tmp_path / 'qudes_components'))
    monkeypatch.setenv('QUDES_LAYOUT_DIR', str(tmp_path / 'layouts'))
    manager.shutdown()  # the Metal engine process reads the environment when it starts
    yield tmp_path / 'qudes_components'
    manager.shutdown()


def pad(name='TestPad', pins=True):
    d = cases.launchpad()
    d['name'] = name
    d['pins'] = d['pins'] if pins else []
    return d


def post(client, path, **body):
    return client.post(f'/api/sketch/{path}', json=body)


# --- evaluate / codegen -----------------------------------------------------------------------------------------

def test_evaluate_returns_geometry_and_lists_formula_problems(client):
    res = post(client, 'evaluate', definition=cases.rounded_rect())
    body = res.json()
    assert res.status_code == 200 and body['ok'] is True and body['params'] == {'h': 60.0, 'w': 100.0}
    bad = cases.rounded_rect()
    bad['shapes'][0]['points'][0]['x'] = 'ghost'
    body = post(client, 'evaluate', definition=bad).json()
    assert body['ok'] is False and any('ghost' in e['message'] for e in body['errors'])


def test_evaluate_with_parameter_overrides(client):
    body = post(client, 'evaluate', definition=cases.rounded_rect(), params={'w': 300}).json()
    assert max(p[0] for p in body['shapes'][0]['polygon']) == pytest.approx(150)


def test_evaluate_rejects_a_malformed_definition(client):
    res = post(client, 'evaluate', definition={'name': '1bad'})
    assert res.status_code == 400 and 'Component name' in res.json()['detail']


def test_codegen_returns_the_source_without_writing_anything(client, sketch_dir):
    body = post(client, 'codegen', definition=pad()).json()
    assert body['source'].startswith(codegen_metal.MARKER) and 'class TestPad(QComponent)' in body['source']
    assert not sketch_dir.exists()


# --- save / list / get / delete -----------------------------------------------------------------------------------

def test_save_writes_the_definition_and_the_generated_class(client, sketch_dir):
    body = post(client, 'save', definition=pad()).json()
    assert body['name'] == 'TestPad' and body['warnings'] == []
    assert (sketch_dir / 'designs' / 'TestPad.sketch.json').is_file()
    generated = sketch_dir / 'metal' / 'test_pad.py'
    assert generated.read_text(encoding='utf-8').startswith(codegen_metal.MARKER)
    assert body['module_path'] == str(generated)


def test_save_warns_about_a_component_without_pins_or_shapes(client):
    assert 'no pins' in ' '.join(post(client, 'save', definition=pad(pins=False)).json()['warnings'])
    empty = copy.deepcopy(cases.base('Nothing'))
    assert 'no shapes' in ' '.join(post(client, 'save', definition=empty).json()['warnings'])


def test_save_refuses_a_definition_with_a_formula_that_does_not_work(client, sketch_dir):
    bad = pad()
    bad['shapes'][0]['points'][0]['y'] = 'nope * 2'
    res = post(client, 'save', definition=bad)
    assert res.status_code == 400 and 'nope' in res.json()['detail']
    assert not (sketch_dir / 'metal').exists()  # nothing half-written


def test_save_refuses_to_overwrite_a_file_the_builder_did_not_make(client, sketch_dir):
    (sketch_dir / 'metal').mkdir(parents=True)
    (sketch_dir / 'metal' / 'test_pad.py').write_text('# my own component\n', encoding='utf-8')
    res = post(client, 'save', definition=pad())
    assert res.status_code == 400 and 'was not made by the builder' in res.json()['detail']
    assert (sketch_dir / 'metal' / 'test_pad.py').read_text(encoding='utf-8') == '# my own component\n'


def test_save_refuses_a_name_that_would_shadow_an_installed_package(client):
    d = pad('Math')
    res = post(client, 'save', definition=d)
    assert res.status_code == 400 and 'clashes' in res.json()['detail']


def test_saving_again_replaces_the_generated_class(client, sketch_dir):
    post(client, 'save', definition=pad())
    d = pad()
    d['params'][3]['value'] = 123  # pad_width
    post(client, 'save', definition=d)
    assert "pad_width='123um'" in (sketch_dir / 'metal' / 'test_pad.py').read_text(encoding='utf-8')


def test_renaming_removes_the_old_files(client, sketch_dir):
    post(client, 'save', definition=pad('OldName'))
    post(client, 'save', definition=pad('NewName'), previous_name='OldName')
    assert not (sketch_dir / 'designs' / 'OldName.sketch.json').exists() and not (sketch_dir / 'metal' / 'old_name.py').exists()
    assert (sketch_dir / 'designs' / 'NewName.sketch.json').is_file() and (sketch_dir / 'metal' / 'new_name.py').is_file()


def test_list_get_and_delete(client, sketch_dir):
    assert client.get('/api/sketch/list').json()['components'] == []
    post(client, 'save', definition=pad('Alpha'))
    post(client, 'save', definition=pad('Beta'))
    listing = client.get('/api/sketch/list').json()
    assert {c['name'] for c in listing['components']} == {'Alpha', 'Beta'}
    alpha = next(c for c in listing['components'] if c['name'] == 'Alpha')
    assert (alpha['params'], alpha['shapes'], alpha['pins']) == (8, 2, 1)
    assert client.get('/api/sketch/Alpha').json()['name'] == 'Alpha'
    assert client.get('/api/sketch/Missing').status_code == 404
    assert client.get('/api/sketch/not valid').status_code == 400
    assert client.delete('/api/sketch/Alpha').json() == {'deleted': True}
    assert client.delete('/api/sketch/Alpha').json() == {'deleted': False}
    assert not (sketch_dir / 'metal' / 'alpha.py').exists()
    assert [c['name'] for c in client.get('/api/sketch/list').json()['components']] == ['Beta']


def test_delete_leaves_a_hand_written_file_alone(client, sketch_dir):
    post(client, 'save', definition=pad('Gamma'))
    (sketch_dir / 'metal' / 'gamma.py').write_text('# mine now\n', encoding='utf-8')
    client.delete('/api/sketch/Gamma')
    assert (sketch_dir / 'metal' / 'gamma.py').read_text(encoding='utf-8') == '# mine now\n'


# --- into the Design tab ------------------------------------------------------------------------------------------

def test_a_saved_component_is_in_the_metal_library_under_custom(client):
    post(client, 'save', definition=pad('LibPad'))
    body = client.get('/api/layout/library/metal').json()
    comp = next(c for c in body['components'] if c['name'] == 'LibPad')
    assert comp['category'] == 'Custom' and body['warnings'] == []
    assert {p['name']: p['default'] for p in comp['params']}['pad_width'] == '80um'
    assert {p['name']: p['default'] for p in comp['params']}['trace_width'] == 'cpw_width'


def test_a_saved_component_builds_in_a_layout_and_snaps_by_its_pin(client):
    post(client, 'save', definition=pad('BuildPad'))
    doc = {'tool': 'metal', 'name': 'bp', 'chip': {'size_x': 3, 'size_y': 2},
           'instances': [{'id': 'A', 'component': 'BuildPad', 'params': {'pad_width': '120um'}},
                         {'id': 'B', 'component': 'BuildPad', 'x': 1.0}],
           'connections': [{'id': 'c1', 'a': {'instance': 'A', 'port': 'tie'}, 'b': {'instance': 'B', 'port': 'tie'}, 'kind': 'snap'}]}
    body = client.post('/api/layout/build', json={'doc': doc}).json()
    assert body['errors'] == {} and all(c['ok'] for c in body['connections'])
    a, b = body['instances']['A']['ports'][0], body['instances']['B']['ports'][0]
    assert (a['x'], a['y']) == pytest.approx((b['x'], b['y']), abs=1e-9)


def test_editing_and_saving_again_changes_what_the_library_offers(client):
    post(client, 'save', definition=pad('EditPad'))
    first = next(c for c in client.get('/api/layout/library/metal').json()['components'] if c['name'] == 'EditPad')
    d = pad('EditPad')
    d['params'].append({'name': 'extra', 'value': 7, 'unit': 'um', 'exposed': True})
    post(client, 'save', definition=d)
    second = next(c for c in client.get('/api/layout/library/metal').json()['components'] if c['name'] == 'EditPad')
    assert 'extra' not in {p['name'] for p in first['params']} and 'extra' in {p['name'] for p in second['params']}


def test_deleting_removes_it_from_the_library(client):
    post(client, 'save', definition=pad('GonePad'))
    assert 'GonePad' in {c['name'] for c in client.get('/api/layout/library/metal').json()['components']}
    client.delete('/api/sketch/GonePad')
    assert 'GonePad' not in {c['name'] for c in client.get('/api/layout/library/metal').json()['components']}


# --- the Code tab: the saved code, edited by hand ---------------------------------------------------------------

def test_saved_code_edited_by_hand_is_kept_by_save_until_the_generated_code_is_asked_for_again(client, sketch_dir):
    assert client.put('/api/sketch/TestPad/code', json={'target': 'metal', 'source': 'x = 1\n'}).status_code == 400  # not saved yet
    post(client, 'save', definition=pad())
    got = client.get('/api/sketch/TestPad/code', params={'target': 'metal'}).json()
    assert got['exists'] and not got['edited'] and got['source'].startswith(codegen_metal.MARKER)
    bad = client.put('/api/sketch/TestPad/code', json={'target': 'metal', 'source': 'def broken(:\n'})
    assert bad.status_code == 400 and 'syntax error on line 1' in bad.json()['detail']
    edited = got['source'] + '\nEXTRA = 3\n'
    body = client.put('/api/sketch/TestPad/code', json={'target': 'metal', 'source': edited}).json()
    text = (sketch_dir / 'metal' / 'test_pad.py').read_text(encoding='utf-8')
    assert body['edited'] and text.startswith('# Started from the QuDeS Component Builder (TestPad.sketch.json) and edited by hand')
    assert 'EXTRA = 3' in text and not text.startswith(codegen_metal.MARKER)
    # Save refuses to replace it, and says why
    again = post(client, 'save', definition=pad())
    assert again.status_code == 400 and 'edited by hand' in again.json()['detail']
    # until the generated code is asked for again
    back = client.put('/api/sketch/TestPad/code', json={'target': 'metal', 'source': None}).json()
    assert not back['edited'] and back['source'].startswith(codegen_metal.MARKER) and 'EXTRA' not in back['source']
    assert post(client, 'save', definition=pad()).status_code == 200
