"""Saved design states (services/design_states.py, /api/design/states)."""
import json

import pytest
from fastapi.testclient import TestClient

from backend.main import app
from backend.services import design_loader, design_states


@pytest.fixture
def loaded(tmp_path, monkeypatch):
    script = tmp_path / 'chip.py'
    script.write_text('# design script\n')
    design = {'units': 'mm', 'shapes': [{'id': 0, 'ground': True}], 'mesh_rules': [{'name': 'mesh1'}],
              'jj_wires': [], 'open_ends': [{'id': 'o1'}]}
    monkeypatch.setattr(design_loader, '_save_cache', lambda: None)
    monkeypatch.setattr(design_loader, '_current', {'ok': True, 'script_path': str(script), 'design': design,
                                                     'region': None})
    return script


def test_save_list_load_delete_roundtrip(loaded):
    client = TestClient(app)
    settings = {'model': {'build_sim': 'q3d', 'simulator': 'ansys'}, 'q3d': {'max_passes': 20}}
    r = client.post('/api/design/states', json={'name': 'Q3D run 1', 'settings': settings})
    assert r.status_code == 200, r.text
    sid = r.json()['id']
    # Kept next to the script, not in the app's cache.
    f = loaded.parent / '.sim_states' / 'chip' / f'{sid}.json'
    assert f.is_file()
    (entry,) = client.get('/api/design/states').json()
    assert entry['name'] == 'Q3D run 1' and not entry['script_changed']
    assert entry['summary'] == {'shapes': 1, 'merged': 1, 'junction_wires': 0, 'open_ends': 1, 'mesh_rules': 1, 'ports': 0,
                                'region': False, 'simulation': 'q3d', 'simulator': 'ansys'}

    # Edits after saving, then Close (clears the cache): the state survives.
    design_loader._current['design']['mesh_rules'] = []
    client.post('/api/design/clear')
    assert f.is_file()
    design_loader._current = {'ok': True, 'script_path': str(loaded), 'design': {'shapes': []}}
    loaded.write_text('# edited script\n')
    assert client.get('/api/design/states').json()[0]['script_changed']

    r = client.post(f'/api/design/states/{sid}/load')
    assert r.status_code == 200, r.text
    body = r.json()
    assert body['settings'] == settings and body['script_changed']
    assert body['design']['design']['mesh_rules'] == [{'name': 'mesh1'}]
    assert 'script has changed' in body['design']['notice']
    assert design_loader.current()['design']['open_ends'] == [{'id': 'o1'}]

    assert client.delete(f'/api/design/states/{sid}').status_code == 204
    assert client.get('/api/design/states').json() == []
    assert client.post(f'/api/design/states/{sid}/load').status_code == 404


def test_bad_ids_and_names(loaded):
    client = TestClient(app)
    assert client.post('/api/design/states', json={'name': '  '}).status_code == 400
    assert client.post('/api/design/states/..%2F..%2Fx/load').status_code in (404, 405)
    with pytest.raises(design_states.StateError):
        design_states.read(str(loaded), '../evil')


# --- services/design_states.py in isolation ----------------------------------

def test_script_hash_is_none_for_a_missing_script(tmp_path):
    """No script file (moved/deleted) -> no hash; a state saved with a hash then reads as 'script changed'."""
    assert design_states.script_hash(str(tmp_path / 'gone.py')) is None
    f = tmp_path / 's.py'
    f.write_text('a', encoding='utf-8')
    assert design_states.script_hash(str(f)) == design_states.script_hash(str(f))
    f.write_text('b', encoding='utf-8')
    assert design_states.script_hash(str(f)) != design_states.script_hash(str(tmp_path / 'gone.py'))


def test_state_of_a_deleted_script_is_flagged_changed(tmp_path):
    script = tmp_path / 's.py'
    script.write_text('x', encoding='utf-8')
    entry = design_states.save(str(script), 'a', {'ok': True, 'design': {'shapes': []}}, None)
    script.unlink()
    (listed,) = design_states.list_states(str(script))
    assert entry['id'] == listed['id']
    # The recorded hash no longer matches (script gone) -> flagged changed.
    assert listed['script_changed'] is True


def test_list_skips_foreign_and_broken_files_and_sorts_newest_first(tmp_path):
    """Only files whose stored id equals their file name count; unreadable or
    hand-edited files are skipped instead of breaking the list."""
    script = tmp_path / 's.py'
    script.write_text('x', encoding='utf-8')
    a = design_states.save(str(script), 'older', {'ok': True, 'design': {}}, None)
    b = design_states.save(str(script), 'newer', {'ok': True, 'design': {}}, None)
    folder = design_states.states_dir(str(script))
    for sid, ts in ((a['id'], 100.0), (b['id'], 200.0)):
        rec = json.loads((folder / f'{sid}.json').read_text(encoding='utf-8'))
        rec['saved_at'] = ts
        (folder / f'{sid}.json').write_text(json.dumps(rec), encoding='utf-8')
    (folder / 'renamed.json').write_text(json.dumps({'id': 'other', 'name': 'x'}), encoding='utf-8')
    (folder / 'broken.json').write_text('{nope', encoding='utf-8')
    assert [e['name'] for e in design_states.list_states(str(script))] == ['newer', 'older']


def test_list_skips_a_state_file_that_is_not_a_json_object(tmp_path):
    script = tmp_path / 's.py'
    script.write_text('x', encoding='utf-8')
    design_states.save(str(script), 'ok', {'ok': True, 'design': {}}, None)
    (design_states.states_dir(str(script)) / 'list.json').write_text('[]', encoding='utf-8')
    assert [e['name'] for e in design_states.list_states(str(script))] == ['ok']


def test_list_without_states_folder_is_empty(tmp_path):
    assert design_states.list_states(str(tmp_path / 's.py')) == []


def test_same_name_in_the_same_second_gets_a_numbered_id(tmp_path, monkeypatch):
    """Saving two states with one name within a second must not overwrite."""
    monkeypatch.setattr(design_states.time, 'strftime', lambda fmt: '20260101-000000')
    script = tmp_path / 's.py'
    script.write_text('x', encoding='utf-8')
    ids = [design_states.save(str(script), 'My state!', {'ok': True, 'design': {}}, None)['id'] for _ in range(3)]
    assert ids == ['20260101-000000_My-state', '20260101-000000_My-state-2', '20260101-000000_My-state-3']


@pytest.mark.parametrize('name,slug', [('  Q3D run 1 ', 'Q3D-run-1'), ('!!!', 'state'), ('a' * 100, 'a' * 60)])
def test_state_name_becomes_a_safe_file_name(name, slug):
    assert design_states._slug(name) == slug


@pytest.mark.parametrize('sid', ['', '../evil', 'a/b', 'a b', 'x' * 121])
def test_malformed_state_ids_are_rejected(tmp_path, sid):
    """State ids are used in file names: anything outside [A-Za-z0-9_.-]{1,120}
    is 'Unknown state.' (no path traversal)."""
    with pytest.raises(design_states.StateError, match='Unknown state'):
        design_states.read(str(tmp_path / 's.py'), sid)


def test_read_or_delete_of_missing_state_says_it_no_longer_exists(tmp_path):
    with pytest.raises(design_states.StateError, match='no longer exists'):
        design_states.read(str(tmp_path / 's.py'), 'gone')
    with pytest.raises(design_states.StateError, match='no longer exists'):
        design_states.delete(str(tmp_path / 's.py'), 'gone')


def test_summary_counts_what_the_state_holds():
    r = {'design': {'shapes': [{'ground': True}, {}], 'jj_wires': [1], 'open_ends': [1, 2], 'mesh_rules': [1],
                    'ports': [1, 2, 3]}, 'region': {'method': 'box'}}
    assert design_states._summary(r, {'model': {'build_sim': 'hfss', 'simulator': 'ansys'}}) == {
        'shapes': 2, 'merged': 1, 'junction_wires': 1, 'open_ends': 2, 'mesh_rules': 1, 'ports': 3,
        'region': True, 'simulation': 'hfss', 'simulator': 'ansys'}
    empty = design_states._summary({}, None)
    assert empty['shapes'] == 0 and empty['region'] is False and empty['simulation'] is None
