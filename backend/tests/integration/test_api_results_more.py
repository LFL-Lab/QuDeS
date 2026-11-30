"""/api/results/*: the project picker, starting an export, closing background AEDT and reading damaged exports.

The Results tab works on an .aedt project the user picks. "Export results" starts a background job (sim_jobs.start_results,
tracked apart from builds) that writes <project>_results/native/; the tab then only reads those JSON files.

Rules specified here:
- /pick-file opens a native dialog filtered to *.aedt, starting in `initial_dir` only when that folder exists; a dialog that
  cannot open is a 500 with the reason.
- /export passes the designs and AEDT version on to the job; another AEDT job running is 409, a path that is not an
  existing .aedt is 400. The air (vacuum) mesh is always exported: an `include_air` setting is
  accepted and ignored.
- /close-aedt is 409 while a job runs (sim_jobs.ProjectInUse).
- /jobs/current returns the last export job (log lines from `since`), or null before the first.
- An exported file that cannot be parsed is a 500 naming the file (not a 404: it exists), and a mesh entry without a
  file (skipped object) is a 404 "No mesh exported for <object>".
"""
import json

import pytest

from backend.services import file_dialog, results_export as rx, sim_jobs


def test_pick_file_starts_in_an_existing_folder_and_returns_the_choice(client, tmp_path, monkeypatch):
    seen = []
    monkeypatch.setattr(file_dialog, 'pick_file', lambda title, types, start: seen.append((title, types, start)) or 'C:/p.aedt')
    assert client.post('/api/results/pick-file', json={'initial_dir': str(tmp_path)}).json() == {'path': 'C:/p.aedt'}
    client.post('/api/results/pick-file', json={'initial_dir': str(tmp_path / 'missing')})
    client.post('/api/results/pick-file', json={})
    assert seen[0] == ('Open an AEDT project', [('AEDT project', '*.aedt')], str(tmp_path))
    assert seen[1][2] is None and seen[2][2] is None


def test_pick_file_without_a_display_is_a_500(client, monkeypatch):
    def broken(*a):
        raise RuntimeError('Tk missing')

    monkeypatch.setattr(file_dialog, 'pick_file', broken)
    res = client.post('/api/results/pick-file', json={})
    assert res.status_code == 500 and res.json()['detail'] == 'Could not open a file dialog: Tk missing'


def test_export_passes_the_options_to_the_job(client, monkeypatch):
    got = []
    monkeypatch.setattr(sim_jobs, 'start_results', lambda path, opts: got.append((path, opts)) or {'id': 'j1', 'status': 'running'})
    res = client.post('/api/results/export', json={'aedt_path': 'C:/p.aedt', 'designs': ['HFSS'],
                                                   'aedt_version': '2025.1'})
    assert res.json() == {'id': 'j1', 'status': 'running'}
    assert got == [('C:/p.aedt', {'designs': ['HFSS'], 'aedt_version': '2025.1'})]
    client.post('/api/results/export', json={'aedt_path': 'C:/p.aedt'})
    assert got[1][1] == {'designs': None, 'aedt_version': None}  # defaults: every design


def test_an_unknown_include_air_field_is_ignored(client, monkeypatch):
    got = []
    monkeypatch.setattr(sim_jobs, 'start_results', lambda path, opts: got.append((path, opts)) or {'id': 'j1', 'status': 'running'})
    for flag in (True, False):
        res = client.post('/api/results/export', json={'aedt_path': 'C:/p.aedt', 'include_air': flag})
        assert res.status_code == 200 and res.json() == {'id': 'j1', 'status': 'running'}
    assert [opts for _, opts in got] == [{'designs': None, 'aedt_version': None}] * 2  # the flag is dropped


def test_export_while_another_job_runs_is_a_409(client, monkeypatch):
    def busy(*a):
        raise sim_jobs.JobBusy('Another AEDT job is still running')

    monkeypatch.setattr(sim_jobs, 'start_results', busy)
    res = client.post('/api/results/export', json={'aedt_path': 'C:/p.aedt'})
    assert res.status_code == 409 and res.json()['detail'] == 'Another AEDT job is still running'


def test_close_aedt_while_a_job_runs_is_a_409(client, tmp_path, monkeypatch):
    def in_use(path):
        raise sim_jobs.ProjectInUse('A job is running - wait for it or cancel it first.')

    monkeypatch.setattr(sim_jobs, 'close_background_aedt', in_use)
    res = client.post('/api/results/close-aedt', json={'aedt_path': str(tmp_path / 'p.aedt')})
    assert res.status_code == 409 and 'A job is running' in res.json()['detail']


def test_current_export_job_is_null_before_the_first_and_follows_since(client, monkeypatch):
    asked = []
    monkeypatch.setattr(sim_jobs, 'current_results', lambda since: asked.append(since) or None)
    assert client.get('/api/results/jobs/current').json() is None
    monkeypatch.setattr(sim_jobs, 'current_results', lambda since: asked.append(since) or {'id': 'j', 'log': ['line 5']})
    assert client.get('/api/results/jobs/current', params={'since': 5}).json() == {'id': 'j', 'log': ['line 5']}
    assert asked == [0, 5]


@pytest.fixture
def exported(tmp_path):
    aedt = tmp_path / 'p.aedt'
    aedt.write_text('x')
    folder = rx.setup_dir(tmp_path / 'p_results', 'D1', 'S1')
    (folder / 'mesh').mkdir(parents=True)
    return aedt, folder


def test_a_damaged_index_or_summary_is_a_500_naming_the_file(client, exported):
    aedt, folder = exported
    (rx.native_dir(folder.parents[1].parent) / 'index.json').write_text('{oops')
    res = client.get('/api/results/index', params={'aedt_path': str(aedt)})
    assert res.status_code == 500 and res.json()['detail'].startswith('Could not read index.json:')
    (folder / 'summary.json').write_text('not json')
    res = client.get('/api/results/setup', params={'aedt_path': str(aedt), 'design': 'D1', 'setup': 'S1'})
    assert res.status_code == 500 and 'summary.json' in res.json()['detail']


def test_a_skipped_object_or_an_unexported_setup_has_no_mesh(client, exported):
    aedt, folder = exported
    (folder / 'summary.json').write_text(json.dumps({'mesh': {'objects': [{'name': 'air', 'skipped': 'vacuum'}]}}))
    q = {'aedt_path': str(aedt), 'design': 'D1', 'setup': 'S1'}
    res = client.get('/api/results/mesh', params={**q, 'object': 'air'})
    assert res.status_code == 404 and res.json()['detail'] == 'No mesh exported for air.'
    (folder / 'summary.json').write_text(json.dumps({'mesh': None}))  # the mesh step failed for the whole setup
    assert client.get('/api/results/mesh', params={**q, 'object': 'chip'}).status_code == 404
    res = client.get('/api/results/setup', params={**q, 'setup': 'S2'})
    assert res.status_code == 404 and res.json()['detail'] == 'Not exported yet - run "Export results" first.'


def test_a_mesh_entry_cannot_point_outside_the_mesh_folder(client, exported):
    aedt, folder = exported
    (folder / 'secret.json').write_text(json.dumps({'leak': True}))
    (folder / 'summary.json').write_text(json.dumps({'mesh': {'objects': [{'name': 'x', 'file': '../secret.json'}]}}))
    res = client.get('/api/results/mesh', params={'aedt_path': str(aedt), 'design': 'D1', 'setup': 'S1', 'object': 'x'})
    assert res.status_code == 404  # only the file name is used: mesh/secret.json does not exist
