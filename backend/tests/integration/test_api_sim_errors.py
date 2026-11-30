"""/api/sim/* error contract and the small endpoints that never start AEDT.

Rules pinned down here:
- Geometry always comes from the backend's current design. Without one,
  export-gds / jobs / delete-project answer 409 "No design is loaded."
  (a *failed* load does not count as a design).
- Bad settings (blank or illegal project name) are 400 with the message the
  Model & GDS tab shows; an export the GDS writer rejects, or that cannot be
  written to disk, is also 400.
- Unknown job ids are 404 for both polling and canceling; there is simply no
  current job before the first start.
- /reveal opens the file manager on a build output (services/reveal.py: Explorer in front through win_reveal.py,
  Finder, or the Linux desktop's): 404 for a path that does not exist, 501 when no file manager can be started.
  These tests replace reveal so no window opens; tests/unit/test_reveal.py and test_win_reveal.py check it.
"""
import pytest

from backend.services import design_loader, gds_export
from backend.services.geometry_export import compute_ground


def _sq(x0, y0, s):
    return [[[x0, y0], [x0 + s, y0], [x0 + s, y0 + s], [x0, y0 + s], [x0, y0]]]


SETTINGS = {'model': {'project_name': 'chip', 'project_dir': '', 'gds_file': '', 'top_cell': 'TOP',
                      'ground_as_metal': True, 'junction_layer': 14}}


@pytest.fixture
def loaded(tmp_path):
    shapes = [{'id': 0, 'component': 'Q1', 'element': 'pad', 'kind': 'poly', 'layer': 1, 'chip': 'main',
               'subtract': False, 'helper': False, 'polygons': [_sq(-0.1, -0.1, 0.2)], 'lines': []}]
    chips = [{'name': 'main', 'bounds': [-1.0, -1.0, 1.0, 1.0]}]
    design = {'units': 'mm', 'bounds': [-1, -1, 1, 1], 'chips': chips, 'layers': [1], 'shapes': shapes,
              'ground': compute_ground(chips, shapes), 'components': [], 'variables': {}}
    script = tmp_path / 'chip.py'
    script.write_text('# design', encoding='utf-8')
    design_loader._current = {'ok': True, 'script_path': str(script), 'log': '', 'design': design}
    return tmp_path


@pytest.mark.parametrize('url,body', [
    ('/api/sim/export-gds', {'settings': SETTINGS}),
    ('/api/sim/jobs', {'settings': SETTINGS}),
    ('/api/sim/delete-project', {'settings': SETTINGS}),
])
def test_needs_a_loaded_design_409(client, url, body):
    res = client.post(url, json=body)
    assert res.status_code == 409 and res.json()['detail'] == 'No design is loaded.'


def test_failed_load_is_not_a_design_409(client, tmp_path):
    """A current result without geometry (failed script) cannot be simulated."""
    design_loader._current = {'ok': False, 'script_path': str(tmp_path / 'x.py'), 'log': '', 'design': None}
    assert client.post('/api/sim/jobs', json={'settings': SETTINGS}).status_code == 409


@pytest.mark.parametrize('name,message', [('', 'Project name is required'), ('   ', 'Project name is required'),
                                          ('a/b', 'not allowed in file names'), ('q?', 'not allowed in file names')])
def test_export_gds_bad_project_name_400(client, loaded, name, message):
    settings = {'model': {**SETTINGS['model'], 'project_name': name}}
    res = client.post('/api/sim/export-gds', json={'settings': settings})
    assert res.status_code == 400 and message in res.json()['detail']


def test_delete_project_bad_project_name_400(client, loaded):
    settings = {'model': {**SETTINGS['model'], 'project_name': 'a:b'}}
    assert client.post('/api/sim/delete-project', json={'settings': settings}).status_code == 400


def test_export_gds_writer_rejection_400(client, loaded, monkeypatch):
    """The GDS writer's own validation (e.g. nothing to export) reaches the UI."""
    def refuse(*a, **k):
        raise gds_export.GdsExportError('Nothing to export: the design has no polygon geometry.')
    monkeypatch.setattr(gds_export, 'write_gds', refuse)
    res = client.post('/api/sim/export-gds', json={'settings': SETTINGS})
    assert res.status_code == 400 and 'Nothing to export' in res.json()['detail']


def test_export_gds_unwritable_target_400(client, loaded):
    """A GDS path inside a *file* (not a folder) cannot be created: OSError -> 400."""
    blocker = loaded / 'blocker'
    blocker.write_text('x', encoding='utf-8')
    model = {**SETTINGS['model'], 'gds_file': str(blocker / 'out.gds')}
    res = client.post('/api/sim/export-gds', json={'settings': {'model': model}})
    assert res.status_code == 400 and 'Could not write GDS' in res.json()['detail']


def test_cancel_unknown_job_404(client):
    res = client.post('/api/sim/jobs/nope/cancel')
    assert res.status_code == 404 and res.json()['detail'] == 'Unknown job.'


def test_get_unknown_job_message(client):
    assert client.get('/api/sim/jobs/nope').json()['detail'] == 'Unknown job.'


# --- reveal in Explorer ------------------------------------------------------

@pytest.fixture
def explorer(monkeypatch):
    """A recording stand-in for services/reveal.reveal (no window opens)."""
    from backend.services import reveal

    calls = []
    monkeypatch.setattr(reveal, 'reveal', lambda p: calls.append(('reveal', str(p))))
    return calls


def test_reveal_missing_path_404(client, tmp_path, explorer):
    res = client.post('/api/sim/reveal', json={'path': str(tmp_path / 'gone.aedt')})
    assert res.status_code == 404 and 'Not found' in res.json()['detail']
    assert explorer == []


def test_reveal_folder_and_file_go_to_the_file_manager(client, tmp_path, explorer):
    f = tmp_path / 'chip.gds'
    f.write_text('x', encoding='utf-8')
    assert client.post('/api/sim/reveal', json={'path': str(tmp_path)}).status_code == 204
    assert client.post('/api/sim/reveal', json={'path': str(f)}).status_code == 204
    assert explorer == [('reveal', str(tmp_path)), ('reveal', str(f))]


def test_reveal_still_answers_when_bringing_the_window_forward_fails(client, tmp_path, monkeypatch):
    from backend.services import reveal, win_reveal

    def boom(p):
        raise OSError('no COM')

    monkeypatch.setattr(reveal.sys, 'platform', 'win32')
    monkeypatch.setattr(win_reveal, 'reveal', boom)
    assert client.post('/api/sim/reveal', json={'path': str(tmp_path)}).status_code == 204


def test_reveal_without_a_file_manager_is_501(client, tmp_path, monkeypatch):
    from backend.services import reveal

    def none(p):
        raise reveal.RevealError('No file manager found: xdg-open is not installed (package xdg-utils).')

    monkeypatch.setattr(reveal, 'reveal', none)
    res = client.post('/api/sim/reveal', json={'path': str(tmp_path)})
    assert res.status_code == 501 and 'xdg-open' in res.json()['detail']
