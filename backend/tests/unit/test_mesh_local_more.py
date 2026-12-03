"""The mesh job on this machine (services/mesh/local.py): where the mesh lives, which interpreter makes it, and the one
background job - start, its log and progress, finishing, failing and canceling.

The mesher and the export run as two separate processes of the sidecar's Python (`<python> mesher.py spec.json`, then
`<python> export.py <folder> view/view.npz`). Here the sidecar is this test's own Python (QUDES_MESH_PYTHON) and both
scripts are small stand-ins written per test, so every path of the job runs in a second, without Gmsh.

Rules:
- the interpreter: QUDES_MESH_PYTHON when set (None if that file does not exist - no fallback), else the sidecar's
  .venv (Scripts/python.exe on Windows, bin/python elsewhere), else None
- the folder: <project dir>/<project name>_mesh (name trimmed); a missing project name is a MeshSpecError
- view/meta.json says which spec a mesh belongs to: a missing or broken one reads as None; a folder 'matches' a spec when
  the signature is the spec's and mesh.msh and mesh_tags.json are both there
- set_current shows a folder made earlier: 'done' when it has the viewer file, else 'idle'; never while a job runs
- start: no sidecar -> MeshError with the setup hint; a job running -> MeshError; bad settings -> MeshSpecError before
  anything changes. Otherwise it writes spec.json, deletes the mesh files and meta of an earlier mesh (nothing old can
  be mistaken for the new one), sets state 'running' with progress 1 % 'Starting' and meshes in a thread
- the job: the mesher's exit code must be 0 and it must leave mesh.msh; then 'exporting the mesh for the viewer' is
  logged and the export runs; at the end meta.json gets the signature, the time it took, the size of mesh.msh and the
  number of fine-mesh rules, and the state is 'done' at 100 %. Each failure is state 'error' with a message saying
  which step; a cancel kills the process tree and ends in 'Canceled.'; an unexpected exception is 'error' with its
  type name (the thread never dies silently)
- the log keeps the last LOG_LINES lines without Gmsh's per-entity percentage lines (those only move the bar)
"""
import json
import sys
import textwrap
import time
from pathlib import Path

import pytest

from backend.services.mesh import local
from backend.services.mesh import spec as ms
from backend.tests.unit.test_palace import SETTINGS, design  # noqa: F401  (the design fixture)


@pytest.fixture(autouse=True)
def fresh_job():
    """Every test starts with no job and leaves none running."""
    local._job.update(state='idle', dir=None, log=[], error=None, started=None, finished=None, meta=None, progress=None)
    local._cancel.clear()
    yield
    t0 = time.time()
    while local.status()['state'] == 'running' and time.time() - t0 < 20:
        local.cancel()
        time.sleep(0.1)
    local._job.update(state='idle', dir=None, log=[], error=None, meta=None, progress=None)


def _wait(timeout=30):
    t0 = time.time()
    while time.time() - t0 < timeout:
        st = local.status()
        if st['state'] != 'running':
            return st
        time.sleep(0.05)
    pytest.fail('the mesh job did not finish')


def _settings(tmp_path, **model):
    return {**SETTINGS, 'model': {**SETTINGS['model'], 'project_dir': str(tmp_path), **model}}


def _script(path: Path, body: str) -> Path:
    path.write_text(textwrap.dedent(body), encoding='utf-8')
    return path


GOOD_MESHER = '''
    import sys, pathlib
    spec = pathlib.Path(sys.argv[1])
    print('[qudes-mesh] stage: reading the GDS', flush=True)
    print('Info    : Meshing 2D...', flush=True)
    print('Info    : [ 50%] Meshing surface 3 (Plane, Frontal-Delaunay)', flush=True)
    print('', flush=True)
    (spec.parent / 'mesh.msh').write_text('$MeshFormat')
    (spec.parent / 'mesh_tags.json').write_text('{}')
    print('[qudes-mesh] wrote mesh.msh, mesh_tags.json', flush=True)
'''
GOOD_EXPORT = '''
    import sys, pathlib
    pathlib.Path(sys.argv[2]).write_bytes(b'npz')
    print('{"points": 1}')
'''


@pytest.fixture
def sidecar(tmp_path, monkeypatch):
    """This Python as the sidecar; the stand-in scripts in a folder of their own (set per test)."""
    monkeypatch.setenv('QUDES_MESH_PYTHON', sys.executable)
    scripts = tmp_path / 'scripts'
    scripts.mkdir()

    def use(mesher=GOOD_MESHER, export=GOOD_EXPORT):
        monkeypatch.setattr(local, 'MESHER_SCRIPT', _script(scripts / 'mesher.py', mesher))
        monkeypatch.setattr(local, 'EXPORT_SCRIPT', _script(scripts / 'export.py', export))
    use()
    return use


# ---------------------------------------------------------------- the interpreter and the folder

def test_the_override_names_the_interpreter_or_nothing(tmp_path, monkeypatch):
    py = tmp_path / 'python.exe'
    py.write_text('')
    monkeypatch.setenv('QUDES_MESH_PYTHON', str(py))
    assert local.mesh_python() == py
    monkeypatch.setenv('QUDES_MESH_PYTHON', str(tmp_path / 'missing.exe'))
    assert local.mesh_python() is None  # a wrong override is not set up, even when the sidecar exists


@pytest.mark.parametrize('rel', ['.venv/Scripts/python.exe', '.venv/bin/python'])
def test_without_override_the_sidecars_venv_is_used(tmp_path, monkeypatch, rel):
    monkeypatch.delenv('QUDES_MESH_PYTHON', raising=False)
    monkeypatch.setattr(local, 'MESH_ENV_DIR', tmp_path)
    assert local.mesh_python() is None
    (tmp_path / rel).parent.mkdir(parents=True)
    (tmp_path / rel).write_text('')
    assert local.mesh_python() == tmp_path / rel


def test_the_mesh_folder_is_next_to_the_project(tmp_path):
    model = {'project_name': ' chip ', 'project_dir': str(tmp_path)}
    assert local.mesh_dir(model, str(tmp_path / 's.py')) == tmp_path / 'chip_mesh'
    assert local.view_path(tmp_path / 'chip_mesh') == tmp_path / 'chip_mesh' / 'view' / 'view.npz'


def test_a_missing_project_name_is_a_spec_error(tmp_path):
    with pytest.raises(ms.MeshSpecError, match='Project name is required'):
        local.mesh_dir({'project_name': ''}, str(tmp_path / 's.py'))


def test_a_missing_or_broken_meta_reads_as_none(tmp_path):
    assert local.read_meta(tmp_path) is None
    (tmp_path / 'view').mkdir()
    (tmp_path / 'view' / 'meta.json').write_text('{not json')
    assert local.read_meta(tmp_path) is None


def test_a_folder_matches_a_spec_by_signature_and_both_mesh_files(tmp_path):
    spec = {'layers': [], 'substrate': {}, 'nets': {}, 'domain': {}, 'mesh': {'min_um': 1}}
    (tmp_path / 'view').mkdir()
    (tmp_path / 'view' / 'meta.json').write_text(json.dumps({'signature': ms.signature(spec)}))
    assert not local.matches(tmp_path, spec)  # no mesh files yet
    (tmp_path / 'mesh.msh').write_text('')
    assert not local.matches(tmp_path, spec)  # mesh_tags.json missing
    (tmp_path / 'mesh_tags.json').write_text('{}')
    assert local.matches(tmp_path, spec)
    assert not local.matches(tmp_path, {**spec, 'mesh': {'min_um': 2}})  # other mesh settings: another mesh


# ---------------------------------------------------------------- showing an earlier mesh

def test_set_current_shows_a_finished_mesh_or_nothing(tmp_path):
    (tmp_path / 'view').mkdir()
    (tmp_path / 'view' / 'meta.json').write_text('{"signature": "abc"}')
    local.set_current(tmp_path)
    st = local.status()
    assert st['state'] == 'idle' and st['dir'] == str(tmp_path)  # no viewer file: nothing to show yet
    (tmp_path / 'view' / 'view.npz').write_bytes(b'')
    local.set_current(tmp_path)
    st = local.status()
    assert st['state'] == 'done' and st['meta'] == {'signature': 'abc'} and local.current_dir() == tmp_path
    local.set_current(None)
    assert local.status()['state'] == 'idle' and local.current_dir() is None


def test_set_current_does_not_touch_a_running_job(tmp_path):
    local._job.update(state='running', dir='X')
    local.set_current(tmp_path)
    assert local.status()['dir'] == 'X'
    local._job.update(state='idle')


# ---------------------------------------------------------------- the log

def test_the_log_keeps_the_last_lines_and_leaves_out_percentages():
    local._job.update(progress={'fraction': 0.01, 'stage': 'Starting'})
    for i in range(local.LOG_LINES + 5):
        local._log(f'line {i}\n')
    local._log('Info    : Meshing 2D...')
    local._log('Info    : [ 50%] Meshing surface 1')
    st = local.status()
    assert len(st['log']) == local.LOG_LINES and st['log'][0] == 'line 6' and st['log'][-1] == 'Info    : Meshing 2D...'
    assert st['progress'] == {'fraction': pytest.approx(0.36 + 0.26 * 0.5), 'stage': 'Meshing the surfaces'}


def test_without_a_job_the_log_moves_no_progress():
    local._log('Info    : Meshing 3D...')
    assert local.status()['progress'] is None and local.status()['log'] == ['Info    : Meshing 3D...']


def test_status_is_a_copy():
    st = local.status()
    st['log'].append('x')
    assert local.status()['log'] == []


# ---------------------------------------------------------------- start refusals

def test_start_without_the_sidecar_says_how_to_set_it_up(design, tmp_path, monkeypatch):  # noqa: F811
    monkeypatch.setenv('QUDES_MESH_PYTHON', str(tmp_path / 'none.exe'))
    with pytest.raises(local.MeshError, match=r'The mesh environment is not set up. Set it up with Set up on the Mesh subtab, or run `python launcher/layout_setup.py --tool mesh-env`'):
        local.start(design, _settings(tmp_path), str(tmp_path / 's.py'))


def test_start_while_a_job_runs_is_refused(design, tmp_path, sidecar):  # noqa: F811
    local._job.update(state='running')
    with pytest.raises(local.MeshError, match='already being generated'):
        local.start(design, _settings(tmp_path), str(tmp_path / 's.py'))
    local._job.update(state='idle')


def test_bad_settings_fail_before_anything_runs(design, tmp_path, sidecar):  # noqa: F811
    with pytest.raises(ms.MeshSpecError, match='vacuum box'):
        local.start(design, _settings(tmp_path, include_vacuum_box=False), str(tmp_path / 's.py'))
    assert local.status()['state'] == 'idle' and not (tmp_path / 'chip_mesh' / 'spec.json').exists()


def test_a_second_start_while_the_first_prepares_is_refused(design, tmp_path, sidecar, monkeypatch):  # noqa: F811
    """The job is claimed with the check: a second click while the first one builds its spec is refused."""
    seen = []

    def build(*a, **k):
        with pytest.raises(local.MeshError, match='already being generated'):
            local.start(design, _settings(tmp_path), str(tmp_path / 's.py'))
        seen.append(local.status()['state'])
        raise ms.MeshSpecError('stop here')

    monkeypatch.setattr(local.ms, 'build', build)
    with pytest.raises(ms.MeshSpecError):
        local.start(design, _settings(tmp_path), str(tmp_path / 's.py'))
    assert seen == ['running'] and local.status()['state'] == 'idle'  # put back as it was

# ---------------------------------------------------------------- the job

def test_a_job_writes_the_spec_meshes_exports_and_records_the_meta(design, tmp_path, sidecar):  # noqa: F811
    st = local.start(design, _settings(tmp_path), str(tmp_path / 's.py'))
    folder = tmp_path / 'chip_mesh'
    assert st['state'] == 'running' and st['dir'] == str(folder) and st['error'] is None
    assert st['progress']['stage'] in ('Starting', 'Reading the GDS', 'Meshing the surfaces')
    spec = json.loads((folder / 'spec.json').read_text())
    done = _wait()
    assert done['state'] == 'done' and done['error'] is None and done['progress'] == {'fraction': 1.0, 'stage': 'Done'}
    assert done['log'] == ['[qudes-mesh] stage: reading the GDS', 'Info    : Meshing 2D...',
                           '[qudes-mesh] wrote mesh.msh, mesh_tags.json', 'exporting the mesh for the viewer',
                           '{"points": 1}']
    meta = local.read_meta(folder)
    assert meta == done['meta'] and meta['signature'] == ms.signature(spec)
    assert meta['mesh_bytes'] == len('$MeshFormat') and meta['rules'] == 0 and meta['seconds'] >= 0
    assert local.view_path(folder).read_bytes() == b'npz' and local.matches(folder, spec)
    assert done['finished'] >= done['started']


def test_a_new_job_removes_the_files_of_the_last_mesh_first(design, tmp_path, sidecar):  # noqa: F811
    folder = tmp_path / 'chip_mesh'
    (folder / 'view').mkdir(parents=True)
    for name in ('mesh.msh', 'mesh_tags.json', 'view/meta.json'):
        (folder / name).write_text('old')
    sidecar(mesher='import time; time.sleep(30)\n')
    local.start(design, _settings(tmp_path), str(tmp_path / 's.py'))
    assert not (folder / 'mesh.msh').exists() and not (folder / 'mesh_tags.json').exists()
    assert not (folder / 'view' / 'meta.json').exists() and (folder / 'spec.json').is_file()


@pytest.mark.parametrize('mesher, export, error', [
    ('import sys; print("boom"); sys.exit(3)\n', GOOD_EXPORT, 'The mesher stopped with code 3 - see the log.'),
    ('print("nothing written")\n', GOOD_EXPORT, 'The mesher wrote no mesh.msh.'),
    (GOOD_MESHER, 'import sys; sys.exit(4)\n',
     'Preparing the mesh for the viewer stopped with code 4 - see the log.'),
])
def test_each_failing_step_is_named_in_the_error(design, tmp_path, sidecar, mesher, export, error):  # noqa: F811
    sidecar(mesher=mesher, export=export)
    local.start(design, _settings(tmp_path), str(tmp_path / 's.py'))
    st = _wait()
    assert st['state'] == 'error' and st['error'] == error and st['finished'] is not None
    assert local.read_meta(tmp_path / 'chip_mesh') is None  # a failed mesh is never marked as made


def test_cancel_kills_the_mesher_and_ends_canceled(design, tmp_path, sidecar):  # noqa: F811
    sidecar(mesher='import time\nprint("[qudes-mesh] stage: reading the GDS", flush=True)\ntime.sleep(60)\n')
    local.start(design, _settings(tmp_path), str(tmp_path / 's.py'))
    t0 = time.time()
    while local._proc is None and time.time() - t0 < 10:
        time.sleep(0.05)
    local.cancel()
    st = _wait(timeout=20)
    assert st['state'] == 'error' and st['error'] == 'Canceled.' and time.time() - t0 < 20


def test_a_cancel_right_after_start_stops_the_job_promptly(design, tmp_path, sidecar, monkeypatch):  # noqa: F811
    sidecar(mesher='import time; time.sleep(8)\n')
    real_run = local._run

    def cancel_first(cmd, cwd):  # the user clicks Cancel just before the mesher process is started
        local.cancel()
        return real_run(cmd, cwd)
    monkeypatch.setattr(local, '_run', cancel_first)
    t0 = time.time()
    local.start(design, _settings(tmp_path), str(tmp_path / 's.py'))
    st = _wait(timeout=20)
    assert st['error'] == 'Canceled.' and time.time() - t0 < 4


def test_a_mesher_running_past_the_time_limit_is_killed_and_the_limit_is_named(design, tmp_path, sidecar, monkeypatch):  # noqa: F811
    monkeypatch.setattr(local, 'TIMEOUT_S', 0.5)
    sidecar(mesher='import time; time.sleep(60)\n')
    local.start(design, _settings(tmp_path), str(tmp_path / 's.py'))
    st = _wait(timeout=20)
    assert st['state'] == 'error' and 'QUDES_MESH_TIMEOUT_S' in st['error'] and 'after 0.5 s' in st['error']


def test_an_unexpected_failure_is_reported_with_its_type(design, tmp_path, sidecar, monkeypatch):  # noqa: F811
    real = ms.signature

    def flaky(spec):  # broken only when the job records the meta, after the mesher has written mesh.msh
        if local.status()['state'] == 'running' and (Path(local.status()['dir']) / 'mesh.msh').exists():
            raise KeyError('signature')
        return real(spec)
    monkeypatch.setattr(ms, 'signature', flaky)
    local.start(design, _settings(tmp_path), str(tmp_path / 's.py'))
    st = _wait()
    assert st['state'] == 'error' and st['error'] == "KeyError: 'signature'"


def test_cancel_without_a_job_just_answers_the_status():
    st = local.cancel()
    assert st['state'] == 'idle'
    local._cancel.clear()


def test_killing_a_finished_process_does_nothing():
    import subprocess

    proc = subprocess.Popen([sys.executable, '-c', 'pass'])
    proc.wait()
    local._kill(proc)  # no error, no taskkill on a dead pid
    assert proc.returncode == 0
