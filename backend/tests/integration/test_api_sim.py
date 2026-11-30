"""/api/sim/* with a fake worker (no AEDT): job lifecycle, log streaming,
cancel, busy guard, GDS export against the current design."""
import sys
import textwrap
import time

import pytest

from backend.services import design_loader, sim_jobs
from backend.services.geometry_export import compute_ground


def _sq(x0, y0, s):
    return [[[x0, y0], [x0 + s, y0], [x0 + s, y0 + s], [x0, y0 + s], [x0, y0]]]


@pytest.fixture
def loaded(tmp_path):
    shapes = [
        {'id': 0, 'component': 'Q1', 'element': 'pad', 'kind': 'poly', 'layer': 1, 'chip': 'main',
         'subtract': False, 'helper': False, 'polygons': [_sq(-0.1, -0.1, 0.2)], 'lines': []},
        {'id': 1, 'component': 'Q1', 'element': 'gap', 'kind': 'poly', 'layer': 1, 'chip': 'main',
         'subtract': True, 'helper': False, 'polygons': [_sq(-0.2, -0.2, 0.4)], 'lines': []},
    ]
    chips = [{'name': 'main', 'bounds': [-1.0, -1.0, 1.0, 1.0]}]
    design = {'units': 'mm', 'bounds': [-1, -1, 1, 1], 'chips': chips, 'layers': [1], 'shapes': shapes,
              'ground': compute_ground(chips, shapes), 'components': [], 'variables': {}}
    script = tmp_path / 'chip.py'
    script.write_text('# design', encoding='utf-8')
    (tmp_path / 'simulations').mkdir()  # where a blank project folder puts the builds
    design_loader._current = {'ok': True, 'script_path': str(script), 'log': '', 'design': design}
    return tmp_path


SETTINGS = {
    'model': {'project_name': 'chip', 'project_dir': '', 'gds_file': '', 'top_cell': 'TOP',
              'ground_as_metal': True, 'junction_layer': 14},
    'eigenmode': {'enabled': True},
}

FAKE_WORKER = '''
import json, sys, time
job = json.load(open(sys.argv[1], encoding='utf-8'))
mode = job['settings']['model'].get('fake', 'ok')
print('starting', job['action'], 'run=%s' % job['run'], flush=True)
for i in range(3):
    print('step', i, flush=True)
    time.sleep(0.05)
if mode == 'slow':
    time.sleep(30)
json.dump({'ok': mode == 'ok', 'error': None if mode == 'ok' else 'boom', 'project': job['paths']['aedt'],
           'designs': {}, 'warnings': []}, open(sys.argv[2], 'w'))
'''


@pytest.fixture
def fake_worker(tmp_path, monkeypatch):
    w = tmp_path / 'fake_worker.py'
    w.write_text(textwrap.dedent(FAKE_WORKER), encoding='utf-8')
    monkeypatch.setattr(sim_jobs, 'WORKER_PATH', w)
    yield
    # Make sure nothing keeps running into the next test.
    cur = sim_jobs.current()
    if cur and cur['status'] == 'running':
        sim_jobs.cancel(cur['id'])


def _wait(client, job_id, timeout=20):
    t0 = time.time()
    while time.time() - t0 < timeout:
        j = client.get(f'/api/sim/jobs/{job_id}').json()
        if j['status'] != 'running':
            return j
        time.sleep(0.1)
    raise AssertionError('job did not finish')


def test_export_gds_uses_current_design(client, loaded):
    res = client.post('/api/sim/export-gds', json={'settings': SETTINGS})
    assert res.status_code == 200, res.text
    body = res.json()
    assert body['path'] == str(loaded / 'simulations' / 'chip.gds')
    assert (loaded / 'simulations' / 'chip.gds').is_file()
    assert body['layers'] == {'1': 2}  # ground plane + pad


def test_export_gds_without_design_is_409(client):
    design_loader._current = None
    assert client.post('/api/sim/export-gds', json={'settings': SETTINGS}).status_code == 409


def test_job_runs_and_streams_log(client, loaded, fake_worker):
    res = client.post('/api/sim/jobs', json={'settings': SETTINGS, 'run': True})
    assert res.status_code == 200, res.text
    job = res.json()
    assert job['status'] == 'running' and job['action'] == 'build_run'
    done = _wait(client, job['id'])
    assert done['status'] == 'succeeded'
    assert done['log'][0] == 'starting build run=True'
    assert done['result']['project'] == str(loaded / 'simulations' / 'chip.aedt')
    # Incremental log fetch.
    tail = client.get(f"/api/sim/jobs/{job['id']}?since=2").json()
    assert tail['log'] == done['log'][2:]
    assert client.get('/api/sim/jobs/current').json()['id'] == job['id']


def test_failed_job(client, loaded, fake_worker):
    settings = {**SETTINGS, 'model': {**SETTINGS['model'], 'fake': 'fail'}}
    job = client.post('/api/sim/jobs', json={'settings': settings}).json()
    done = _wait(client, job['id'])
    assert done['status'] == 'failed'
    assert done['result']['error'] == 'boom'


def test_busy_guard_and_cancel(client, loaded, fake_worker):
    settings = {**SETTINGS, 'model': {**SETTINGS['model'], 'fake': 'slow'}}
    job = client.post('/api/sim/jobs', json={'settings': settings}).json()
    second = client.post('/api/sim/jobs', json={'settings': SETTINGS})
    assert second.status_code == 409
    # The killed AEDT would leave its project lock behind.
    lock = loaded / 'simulations' / 'chip.aedt.lock'
    lock.write_text('', encoding='utf-8')
    canceled = client.post(f"/api/sim/jobs/{job['id']}/cancel").json()
    assert canceled['status'] == 'cancelled'
    done = _wait(client, job['id'])
    assert done['status'] == 'cancelled'
    assert done['result'] is None
    assert not lock.exists()


def test_bad_project_name_is_400(client, loaded, fake_worker):
    settings = {**SETTINGS, 'model': {**SETTINGS['model'], 'project_name': 'a:b'}}
    assert client.post('/api/sim/jobs', json={'settings': settings}).status_code == 400


def test_unknown_job_is_404(client):
    assert client.get('/api/sim/jobs/nope').status_code == 404


LINGERING_CHILD_WORKER = '''
import json, subprocess, sys
job = json.load(open(sys.argv[1], encoding='utf-8'))
# Like a graphical AEDT left open: a child that inherits our stdout and
# outlives us, so the pipe never reaches EOF while it runs.
subprocess.Popen([sys.executable, '-c', 'import time; time.sleep(30)'])
print('built', flush=True)
json.dump({'ok': True, 'designs': {}, 'warnings': []}, open(sys.argv[2], 'w'))
if job['settings']['model'].get('fake') != 'no-marker':
    print('__SIM_WORKER_DONE__', flush=True)
'''


@pytest.mark.parametrize('mode', ['marker', 'no-marker'])
def test_job_finishes_while_a_child_keeps_stdout_open(client, loaded, tmp_path, monkeypatch, mode):
    w = tmp_path / 'lingering_worker.py'
    w.write_text(textwrap.dedent(LINGERING_CHILD_WORKER), encoding='utf-8')
    monkeypatch.setattr(sim_jobs, 'WORKER_PATH', w)
    monkeypatch.setattr(sim_jobs, '_EOF_GRACE_S', 0.5)
    settings = {**SETTINGS, 'model': {**SETTINGS['model'], 'fake': mode}}
    t0 = time.time()
    job = client.post('/api/sim/jobs', json={'settings': settings}).json()
    done = _wait(client, job['id'], timeout=15)
    assert done['status'] == 'succeeded'
    assert time.time() - t0 < 15  # not the child's 30 s
    assert done['log'] == ['built']  # marker itself is not logged


def test_delete_project_removes_aedt_and_exported_results_keeps_gds(client, loaded, monkeypatch):
    monkeypatch.setattr(sim_jobs, '_aedt_running', lambda: False)
    (loaded / 'simulations' / 'chip.aedt').write_text('x', encoding='utf-8')
    (loaded / 'simulations' / 'chip.aedt.lock').write_text('', encoding='utf-8')
    res_dir = loaded / 'simulations' / 'chip.aedtresults'
    (res_dir / 'sub').mkdir(parents=True)
    (res_dir / 'sub' / 'f.txt').write_text('x', encoding='utf-8')
    (loaded / 'simulations' / 'chip.gds').write_text('x', encoding='utf-8')
    (loaded / 'simulations' / 'chip_results').mkdir()

    preview = client.post('/api/sim/delete-project', json={'settings': SETTINGS, 'dry_run': True}).json()
    assert sorted(preview['paths']) == sorted(str(loaded / 'simulations' / n) for n in ('chip.aedt', 'chip.aedtresults', 'chip.aedt.lock',
                                                                        'chip_results'))
    assert (loaded / 'simulations' / 'chip.aedt').exists()

    done = client.post('/api/sim/delete-project', json={'settings': SETTINGS}).json()
    assert done['deleted'] and len(done['paths']) == 4
    assert not (loaded / 'simulations' / 'chip.aedt').exists() and not res_dir.exists() and not (loaded / 'simulations' / 'chip.aedt.lock').exists()
    assert (loaded / 'simulations' / 'chip.gds').exists() and not (loaded / 'simulations' / 'chip_results').exists()
    assert client.post('/api/sim/delete-project', json={'settings': SETTINGS}).json()['paths'] == []


def test_delete_project_refuses_while_open_in_aedt(client, loaded, monkeypatch):
    monkeypatch.setattr(sim_jobs, '_aedt_running', lambda: True)
    (loaded / 'simulations' / 'chip.aedt').write_text('x', encoding='utf-8')
    (loaded / 'simulations' / 'chip.aedt.lock').write_text('', encoding='utf-8')
    res = client.post('/api/sim/delete-project', json={'settings': SETTINGS})
    assert res.status_code == 409 and 'open in AEDT' in res.json()['detail']
    assert (loaded / 'simulations' / 'chip.aedt').exists()


def test_pick_aedt_save_starts_at_project_name_and_returns_the_choice(client, loaded, monkeypatch):
    from backend.services import file_dialog

    seen = {}

    def fake(title, filetypes, initial_dir=None, name='x', confirm_overwrite=True):
        seen['confirm'] = confirm_overwrite
        seen.update(initial_dir=initial_dir, name=name)
        return 'C:/runs/other_name.aedt'

    monkeypatch.setattr(file_dialog, 'pick_save_file', fake)
    res = client.post('/api/sim/pick-aedt-save', json={'settings': SETTINGS})
    assert res.status_code == 200
    assert seen['name'].endswith('.aedt') and seen['confirm'] is False  # replacing is asked about by the page, only when something would change
    from pathlib import Path
    assert res.json() == {'path': str(Path('C:/runs/other_name.aedt')), 'directory': str(Path('C:/runs')), 'name': 'other_name',
                          }
    monkeypatch.setattr(file_dialog, 'pick_save_file', lambda *a, **k: None)
    assert client.post('/api/sim/pick-aedt-save', json={'settings': SETTINGS}).json() == {'path': None}


def test_aedt_path_is_the_settings_project_without_a_dialog(client, loaded, monkeypatch, tmp_path):
    """A build saves where the settings say (blank folder: the simulations folder beside the design script) - no dialog is
    opened."""
    from pathlib import Path

    from backend.services import file_dialog

    monkeypatch.setattr(file_dialog, 'pick_save_file', lambda *a, **k: (_ for _ in ()).throw(AssertionError('a dialog')))
    res = client.post('/api/sim/aedt-path', json={'settings': SETTINGS}).json()
    assert res == {'path': str(loaded / 'simulations' / 'chip.aedt'), 'directory': str(loaded / 'simulations'), 'name': 'chip'}
    other = {**SETTINGS, 'model': {**SETTINGS['model'], 'project_name': 'run2', 'project_dir': str(tmp_path)}}
    res = client.post('/api/sim/aedt-path', json={'settings': other}).json()
    assert Path(res['path']) == tmp_path / 'run2.aedt' and res['name'] == 'run2'


def test_save_check_compares_the_gds_file_with_what_would_be_written(client, loaded, tmp_path):
    gds = tmp_path / 'c.gds'
    body = {'settings': SETTINGS, 'kind': 'gds', 'path': str(gds)}
    assert client.post('/api/sim/save-check', json=body).json() == {'exists': False, 'changed': True, 'results': None}
    assert client.post('/api/sim/export-gds', json={'settings': {**SETTINGS, 'model': {**SETTINGS['model'], 'gds_file': str(gds)}}}).status_code == 200
    time.sleep(1.1)  # GDSII stores dates: a new write is not byte for byte the same file, but it is the same content
    assert client.post('/api/sim/save-check', json=body).json() == {'exists': True, 'changed': False, 'results': None}
    gds.write_bytes(gds.read_bytes()[:-8] + bytes([255]) * 8)  # a different file
    assert client.post('/api/sim/save-check', json=body).json()['changed'] is True


def test_save_check_aedt_unchanged_only_while_the_file_and_inputs_are_what_the_build_left(client, loaded, tmp_path):
    from backend.services import design_loader, sim_compare

    aedt = tmp_path / 'p.aedt'
    aedt.write_text('project')
    (tmp_path / 'p.aedtresults').mkdir()
    body = {'settings': SETTINGS, 'kind': 'aedt', 'path': str(aedt)}
    # built by something else (no note beside it): changed, and its results would go
    assert client.post('/api/sim/save-check', json=body).json() == {'exists': True, 'changed': True, 'results': str(tmp_path / 'p.aedtresults')}
    design = design_loader.for_build(design_loader.current()['design'])
    sim_compare.stamp(aedt, sim_compare.build_fingerprint(design, SETTINGS))
    assert client.post('/api/sim/save-check', json=body).json() == {'exists': True, 'changed': False, 'results': None}
    # different settings -> changed
    other = {**SETTINGS, 'model': {**SETTINGS['model'], 'substrate_thickness': 123}}
    assert client.post('/api/sim/save-check', json={**body, 'settings': other}).json()['changed'] is True
    # the project file touched since (solved, edited in AEDT) -> changed
    aedt.write_text('project, solved')
    assert client.post('/api/sim/save-check', json=body).json()['changed'] is True
    assert client.post('/api/sim/save-check', json={**body, 'path': str(tmp_path / 'new.aedt')}).json()['exists'] is False


def test_save_check_ignores_which_simulation_is_built_and_where_it_runs_but_sees_a_changed_port(client, loaded, tmp_path):
    from backend.services import design_loader, sim_compare

    aedt = tmp_path / 'p.aedt'
    aedt.write_text('project')
    body = {'settings': SETTINGS, 'kind': 'aedt', 'path': str(aedt)}
    design = design_loader.for_build(design_loader.current()['design'])
    sim_compare.stamp(aedt, sim_compare.build_fingerprint(design, SETTINGS))
    other = {**SETTINGS, 'model': {**SETTINGS['model'], 'build_sim': 'q3d', 'run_on': 'hpc'}}
    assert client.post('/api/sim/save-check', json={**body, 'settings': other}).json() == {'exists': True, 'changed': False, 'results': None}
    design_loader._current['design']['ports'] = [{'id': 'p1', 'name': 'P1', 'kind': 'lumped', 'polygon': _sq(0.5, 0.5, 0.1)}]
    assert client.post('/api/sim/save-check', json=body).json()['changed'] is True


def test_delete_project_also_removes_the_note_beside_it(loaded, tmp_path):
    from backend.services import sim_jobs

    aedt = tmp_path / 'p.aedt'
    aedt.write_text('x')
    note = tmp_path / 'p.aedt.qudes.json'
    note.write_text('{}')
    sim_jobs.delete_project({'project_name': 'p', 'project_dir': str(tmp_path)}, str(tmp_path / 'd.py'))
    assert not aedt.exists() and not note.exists()
