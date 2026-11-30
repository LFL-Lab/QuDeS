"""/api/results/*: what the Results tab reads (files written by services/results_export.py).

Rules: before an export the index says so (not an error); setup / mesh reads
return the exported JSON; unknown names are 404; only .aedt paths are accepted;
starting an export of a missing project is a 400.
"""
import json

from backend.services import results_export as rx


def make_export(tmp_path):
    aedt = tmp_path / 'proj.aedt'
    aedt.write_text('x')
    results = tmp_path / 'proj_results'
    folder = rx.setup_dir(results, 'HFSS Design', 'Setup 1')
    (folder / 'mesh').mkdir(parents=True)
    (folder / 'summary.json').write_text(json.dumps({
        'design': 'HFSS Design', 'setup': 'Setup 1',
        'mesh': {'units': 'mm', 'objects': [{'name': 'chip', 'file': 'chip.json'}, {'name': 'air', 'skipped': 'vacuum'}]},
    }))
    (folder / 'mesh' / 'chip.json').write_text(json.dumps({'name': 'chip', 'vertices': [0, 0, 0], 'triangles': []}))
    (rx.native_dir(results) / 'index.json').write_text(json.dumps(
        {'project': str(aedt), 'designs': [{'name': 'HFSS Design', 'setups': [{'name': 'Setup 1', 'solved': True}]}]}))
    return str(aedt)


def test_index_before_and_after_export(client, tmp_path):
    aedt = tmp_path / 'proj.aedt'
    assert client.get('/api/results/index', params={'aedt_path': str(aedt)}).json() == {
        'exported': False, 'project': str(aedt), 'designs': []}
    path = make_export(tmp_path)
    body = client.get('/api/results/index', params={'aedt_path': path}).json()
    assert body['exported'] and body['designs'][0]['name'] == 'HFSS Design'


def test_setup_and_mesh(client, tmp_path):
    path = make_export(tmp_path)
    q = {'aedt_path': path, 'design': 'HFSS Design', 'setup': 'Setup 1'}
    assert client.get('/api/results/setup', params=q).json()['design'] == 'HFSS Design'
    assert client.get('/api/results/mesh', params={**q, 'object': 'chip'}).json()['name'] == 'chip'
    assert client.get('/api/results/mesh', params={**q, 'object': 'air'}).status_code == 404
    assert client.get('/api/results/mesh', params={**q, 'object': 'nope'}).status_code == 404
    assert client.get('/api/results/setup', params={**q, 'setup': 'other'}).status_code == 404


def test_names_cannot_escape_the_native_folder(client, tmp_path):
    path = make_export(tmp_path)
    r = client.get('/api/results/setup', params={'aedt_path': path, 'design': '../..', 'setup': 'x'})
    assert r.status_code == 404


def test_rejects_non_aedt_and_missing_project(client, tmp_path):
    assert client.get('/api/results/index', params={'aedt_path': str(tmp_path / 'a.txt')}).status_code == 400
    r = client.post('/api/results/export', json={'aedt_path': str(tmp_path / 'missing.aedt')})
    assert r.status_code == 400


def test_close_aedt_endpoint(client, tmp_path, monkeypatch):
    from backend.services import sim_jobs
    monkeypatch.setattr(sim_jobs, 'close_background_aedt',
                        lambda p: {'killed': [5], 'graphical': 0, 'lock_removed': True, 'locked': False})
    r = client.post('/api/results/close-aedt', json={'aedt_path': str(tmp_path / 'p.aedt')})
    assert r.json()['killed'] == [5]
    assert client.post('/api/results/close-aedt', json={'aedt_path': str(tmp_path / 'p.txt')}).status_code == 400


def test_setup_reparses_the_convergence_of_an_export(client, tmp_path):
    # an export whose convergence table uses '|' and a stop criterion still shows both
    path = make_export(tmp_path)
    folder = rx.setup_dir(tmp_path / 'proj_results', 'HFSS Design', 'Setup 1')
    raw = ('Criterion : Max Mag. Delta S\nTarget    : 0.002\nConverged : Yes\n==================\n'
           'Pass Number|Max Mag. Delta S|\n          1|             N/A|\n          2|            0.02|\n')
    summary = json.loads((folder / 'summary.json').read_text())
    (folder / 'summary.json').write_text(json.dumps({**summary, 'convergence': {'tables': [], 'raw': raw}}))
    conv = client.get('/api/results/setup', params={'aedt_path': path, 'design': 'HFSS Design', 'setup': 'Setup 1'}).json()['convergence']
    assert conv['tables'][0]['rows'] == [[1, None], [2, 0.02]]
    assert conv['criteria'] == [{'name': 'Max Mag. Delta S', 'target': 0.002, 'current': None, 'converged': True}]
    assert conv['raw'] == raw


def test_a_project_moved_with_its_results_folder_still_shows_them(client, tmp_path):
    import shutil

    old = tmp_path / 'old'
    old.mkdir()
    make_export(old)
    new = tmp_path / 'moved'
    shutil.copytree(old, new)  # the project and proj_results copied elsewhere (the index still names the old place)
    path = str(new / 'proj.aedt')
    body = client.get('/api/results/index', params={'aedt_path': path}).json()
    assert body['project'] == path and body['exported_from'] == str(old / 'proj.aedt')
    q = {'aedt_path': body['project'], 'design': 'HFSS Design', 'setup': 'Setup 1'}  # what the page asks with next
    assert client.get('/api/results/setup', params=q).json()['design'] == 'HFSS Design'
