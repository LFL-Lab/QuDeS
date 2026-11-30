"""services/sim_jobs.py - the local AEDT build job runner - without AEDT.

How it works:
* ``start()`` resolves the project paths, refuses if a job is running
  (one at a time), writes ``job.json`` into a temp dir and launches
  ``python <WORKER_PATH> job.json result.json`` with stdout piped. Tests
  swap WORKER_PATH for a tiny script.
* ``_pump`` (thread) waits for the *process* to end - not for stdout EOF,
  since a graphical AEDT left open inherits the pipe - then reads
  result.json: ok -> 'succeeded', else 'failed'; no result -> 'failed'
  with the exit code. A canceled job stays 'cancelled'.
* ``_read_log`` (thread) streams stdout lines into the job log until the
  worker's DONE_MARKER, dropping blank lines and 'PyAEDT INFO' chatter and
  keeping at most _MAX_LOG_LINES.
* ``cancel()`` kills the worker's process tree (proc_util.kill_tree: taskkill /T on Windows, the process
  group elsewhere)
  and removes the ``.aedt.lock`` the killed AEDT leaves behind.

The API-level lifecycle (start/poll/cancel over HTTP) is in
integration/test_api_sim.py; these tests pin the pieces directly.
"""
from __future__ import annotations

import io
import json
import os
import subprocess
import sys
import textwrap
import threading
import time
from pathlib import Path

import pytest

from backend.services import sim_jobs


@pytest.fixture(autouse=True)
def isolated_jobs(monkeypatch):
    """A private job table per test, so nothing leaks into the API tests."""
    monkeypatch.setattr(sim_jobs, '_jobs', {})
    monkeypatch.setattr(sim_jobs, '_current_id', None)
    monkeypatch.setattr(sim_jobs, '_results_id', None)
    monkeypatch.setattr(sim_jobs, '_epr_id', None)
    monkeypatch.setattr(sim_jobs.platform_caps, 'aedt_supported', lambda: True)  # the start tests run on macOS too
    yield
    for job in list(sim_jobs._jobs.values()):
        proc = job.get('proc')
        if job['status'] == 'running' and isinstance(proc, subprocess.Popen):
            proc.kill()


def _wait_done(job_id, timeout=20):
    t0 = time.time()
    while time.time() - t0 < timeout:
        j = sim_jobs.get(job_id)
        if j['status'] != 'running' and j['finished_at']:
            return j
        time.sleep(0.05)
    raise AssertionError('job did not finish')


# ---------------------------------------------------------------- resolve_paths

def test_resolve_paths_defaults_to_the_simulations_folder_beside_the_script(tmp_path):
    """Blank folder and GDS: everything in <script folder>/simulations (a
    design in its own folder keeps its simulations inside it), named after
    the project; results in <name>_results/."""
    script = tmp_path / 'designs' / 'chip.py'
    p = sim_jobs.resolve_paths({'project_name': ' chip ', 'project_dir': '', 'gds_file': ''}, str(script))
    d = tmp_path / 'designs' / 'simulations'
    assert p == {'project_dir': str(d), 'aedt': str(d / 'chip.aedt'), 'gds': str(d / 'chip.gds'),
                 'results_dir': str(d / 'chip_results')}


def test_resolve_paths_relative_absolute_and_home(tmp_path, monkeypatch):
    """A relative project folder is relative to the script's folder; a
    relative GDS path is relative to the project folder; '~' expands;
    absolute paths are kept."""
    script = tmp_path / 's' / 'chip.py'
    p = sim_jobs.resolve_paths({'project_name': 'c', 'project_dir': 'out', 'gds_file': 'g/x.gds'}, str(script))
    assert p['project_dir'] == str(tmp_path / 's' / 'out')
    assert p['gds'] == str(tmp_path / 's' / 'out' / 'g' / 'x.gds')
    absolute = tmp_path / 'abs'
    p = sim_jobs.resolve_paths({'project_name': 'c', 'project_dir': str(absolute), 'gds_file': str(tmp_path / 'y.gds')},
                               str(script))
    assert p['aedt'] == str(absolute / 'c.aedt') and p['gds'] == str(tmp_path / 'y.gds')
    monkeypatch.setenv('USERPROFILE', str(tmp_path / 'home'))
    monkeypatch.setenv('HOME', str(tmp_path / 'home'))
    p = sim_jobs.resolve_paths({'project_name': 'c', 'project_dir': '~/sims'}, str(script))
    assert p['project_dir'] == str(tmp_path / 'home' / 'sims')


@pytest.mark.parametrize('name', ['', '   ', None])
def test_resolve_paths_requires_a_name(name):
    """No project name -> SettingsError pointing at the Model & GDS tab."""
    with pytest.raises(sim_jobs.SettingsError, match='Project name is required'):
        sim_jobs.resolve_paths({'project_name': name}, 'x/y.py')


@pytest.mark.parametrize('ch', list('\\/:*?"<>|'))
def test_resolve_paths_rejects_file_name_characters(ch):
    """Characters Windows forbids in file names are refused up front."""
    with pytest.raises(sim_jobs.SettingsError, match='not allowed in file names'):
        sim_jobs.resolve_paths({'project_name': f'a{ch}b'}, 'x/y.py')


# ---------------------------------------------------------------- delete_project

MODEL = {'project_name': 'chip'}


def _project_files(d: Path):
    (d / 'chip.aedt').write_text('x')
    (d / 'chip.aedt.auto').write_text('x')
    (d / 'chip.aedtresults').mkdir()
    (d / 'chip_results').mkdir()
    (d / 'chip_results' / 'S.s2p').write_text('x')
    (d / 'chip.gds').write_text('x')
    return d.parent / 'chip.py'


def test_delete_project_includes_auto_file_and_dry_run(tmp_path, monkeypatch):
    """dry_run lists existing targets (.aedt, .aedtresults, .lock, .auto, the exported <name>_results/) and
    deletes nothing; deleted=False in the reply. The GDS is never a target."""
    sims = tmp_path / 'simulations'  # (a blank project folder: <script folder>/simulations)
    sims.mkdir()
    script = _project_files(sims)
    res = sim_jobs.delete_project(MODEL, str(script), dry_run=True)
    assert res['deleted'] is False
    assert sorted(Path(p).name for p in res['paths']) == ['chip.aedt', 'chip.aedt.auto', 'chip.aedtresults', 'chip_results']
    assert (sims / 'chip.aedt').exists()


def test_delete_project_refused_while_a_build_runs(tmp_path):
    """A running build uses the project: ProjectInUse, nothing deleted."""
    sims = tmp_path / 'simulations'  # (a blank project folder: <script folder>/simulations)
    sims.mkdir()
    script = _project_files(sims)
    sim_jobs._jobs['j'] = {'status': 'running'}
    sim_jobs._current_id = 'j'
    with pytest.raises(sim_jobs.ProjectInUse, match='build is running'):
        sim_jobs.delete_project(MODEL, str(script))
    assert (sims / 'chip.aedt').exists()


def test_delete_project_lock_without_running_aedt_is_deleted(tmp_path, monkeypatch):
    """A stale .lock with no AEDT process running is just deleted too."""
    monkeypatch.setattr(sim_jobs, '_aedt_running', lambda: False)
    sims = tmp_path / 'simulations'  # (a blank project folder: <script folder>/simulations)
    sims.mkdir()
    script = _project_files(sims)
    (sims / 'chip.aedt.lock').write_text('')
    res = sim_jobs.delete_project(MODEL, str(script))
    assert res['deleted'] and len(res['paths']) == 5
    assert not any(sims.glob('chip.aedt*')) and not (sims / 'chip_results').exists()
    assert (sims / 'chip.gds').exists()  # the GDS is kept


def test_delete_project_os_error_is_project_in_use(tmp_path, monkeypatch):
    """A file that can't be removed (held open) -> ProjectInUse with its name."""
    sims = tmp_path / 'simulations'  # (a blank project folder: <script folder>/simulations)
    sims.mkdir()
    script = _project_files(sims)

    def locked(self, *a, **k):
        raise PermissionError(13, 'in use')

    monkeypatch.setattr(Path, 'unlink', locked)
    with pytest.raises(sim_jobs.ProjectInUse, match='Could not delete chip.aedt'):
        sim_jobs.delete_project(MODEL, str(script))


def test_delete_project_nothing_there(tmp_path):
    """No project files: empty list, no error (and no AEDT check)."""
    assert sim_jobs.delete_project(MODEL, str(tmp_path / 'chip.py')) == {'paths': [], 'deleted': True}


def test_aedt_running_asks_the_process_list(monkeypatch):
    """_aedt_running is whether aedt_processes lists anything (psutil, every OS)."""
    monkeypatch.setattr(sim_jobs, 'aedt_processes', lambda: [{'pid': 1, 'cmd': 'ansysedt', 'graphical': True}])
    assert sim_jobs._aedt_running() is True
    monkeypatch.setattr(sim_jobs, 'aedt_processes', lambda: [])
    assert sim_jobs._aedt_running() is False


# ---------------------------------------------------------------- _public / get / current

def _fake_job(**kw):
    job = {'id': 'j1', 'action': 'build', 'status': 'running', 'started_at': 100.0, 'finished_at': None,
           'paths': {'aedt': 'x.aedt'}, 'log': ['a', 'b', 'c'], 'result': None, 'proc': None}
    job.update(kw)
    sim_jobs._jobs[job['id']] = job
    return job


def test_public_view_hides_the_process_and_slices_the_log():
    """_public: no 'proc' (not JSON-able), log from `since`, log_total for
    the next poll, elapsed from finished_at when finished."""
    job = _fake_job(finished_at=112.34)
    pub = sim_jobs._public(job, since=1)
    assert 'proc' not in pub
    assert pub['log'] == ['b', 'c'] and pub['log_total'] == 3 and pub['elapsed_s'] == 12.3
    assert sim_jobs._public(job, since=10)['log'] == []


def test_public_elapsed_while_running(monkeypatch):
    """Still running: elapsed is measured to now."""
    job = _fake_job(started_at=time.time() - 5)
    assert 4 <= sim_jobs._public(job)['elapsed_s'] <= 30


def test_get_and_current():
    """get() by id (None when unknown); current() is the last started job,
    None before any."""
    assert sim_jobs.current() is None and sim_jobs.get('nope') is None
    _fake_job()
    sim_jobs._current_id = 'j1'
    assert sim_jobs.get('j1', since=2)['log'] == ['c']
    assert sim_jobs.current(since=1)['log'] == ['b', 'c']


class _LockedReads(dict):
    """A job table that fails any read made without sim_jobs._lock held."""

    def _check(self):
        assert sim_jobs._lock.locked(), 'the job table was read without the lock'

    def get(self, *args):
        self._check()
        return super().get(*args)

    def values(self):
        self._check()
        return super().values()

    def __getitem__(self, key):
        self._check()
        return super().__getitem__(key)


def test_the_job_table_is_read_under_its_lock(monkeypatch, tmp_path):
    """_launch writes the table under _lock, so every reader takes it too (no 'dict changed size' mid-iteration)."""
    monkeypatch.setattr(sim_jobs, '_jobs', _LockedReads())
    monkeypatch.setattr(sim_jobs, 'aedt_processes', lambda: [])
    sim_jobs._current_id = 'nope'
    assert sim_jobs.get('nope') is None and sim_jobs.current() is None and sim_jobs.cancel('nope') is None
    sim_jobs.close_background_aedt(str(tmp_path / 'chip.aedt'))
    monkeypatch.setattr(sim_jobs, '_jobs', {})  # the fixture's cleanup reads the table without the lock


# ---------------------------------------------------------------- _read_log

class FakeProc:
    def __init__(self, lines=(), rc=0, pid=4321, wait_exc=None):
        self.stdout = io.StringIO(''.join(lines))
        self.returncode = rc
        self.pid = pid
        self.killed = False
        self.wait_exc = wait_exc

    def wait(self, timeout=None):
        if self.wait_exc:
            raise self.wait_exc
        return self.returncode

    def kill(self):
        self.killed = True


def test_read_log_filters_and_stops_at_marker():
    """Blank lines and 'PyAEDT INFO' are dropped (warnings kept), CRLF is
    trimmed, and nothing after DONE_MARKER is read; done is set."""
    job = _fake_job(log=[])
    proc = FakeProc(['step 1\r\n', '\n', 'PyAEDT INFO: noise\n', 'PyAEDT WARNING: keep\n',
                     sim_jobs.DONE_MARKER + '\n', 'after marker\n'])
    done = threading.Event()
    sim_jobs._read_log(job, proc, done)
    assert job['log'] == ['step 1', 'PyAEDT WARNING: keep'] and done.is_set()


def test_read_log_keeps_only_the_newest_lines(monkeypatch):
    """The log is capped at _MAX_LOG_LINES (oldest dropped)."""
    monkeypatch.setattr(sim_jobs, '_MAX_LOG_LINES', 3)
    job = _fake_job(log=[])
    sim_jobs._read_log(job, FakeProc([f'l{i}\n' for i in range(6)]), threading.Event())
    assert job['log'] == ['l3', 'l4', 'l5']


def test_read_log_survives_a_closed_pipe():
    """A pipe closed under the reader (ValueError/OSError) just ends the
    read and still signals done."""
    class Broken:
        stdout = iter(())

    def gen():
        yield 'one\n'
        raise ValueError('I/O operation on closed file')

    Broken.stdout = gen()
    job = _fake_job(log=[])
    done = threading.Event()
    sim_jobs._read_log(job, Broken(), done)
    assert job['log'] == ['one'] and done.is_set()


# ---------------------------------------------------------------- _pump

class Tmp:
    def __init__(self):
        self.cleaned = False

    def cleanup(self):
        self.cleaned = True


def test_pump_result_ok_and_failed(tmp_path):
    """result.json with ok -> succeeded, ok False -> failed; the result
    is stored, finished_at set and the temp dir cleaned up."""
    for ok, status in ((True, 'succeeded'), (False, 'failed')):
        out = tmp_path / f'{ok}.json'
        out.write_text(json.dumps({'ok': ok, 'x': 1}))
        job, tmp = _fake_job(), Tmp()
        sim_jobs._pump(job, FakeProc(['x\n']), out, tmp)
        assert job['status'] == status and job['result'] == {'ok': ok, 'x': 1}
        assert job['finished_at'] and tmp.cleaned


def test_pump_without_result_reports_exit_code(tmp_path):
    """Worker died without writing result.json (crash, killed): failed with
    its exit code."""
    job, tmp = _fake_job(), Tmp()
    sim_jobs._pump(job, FakeProc([], rc=3), tmp_path / 'none.json', tmp)
    assert job['status'] == 'failed'
    assert job['result'] == {'ok': False, 'error': 'Worker exited with code 3 without a result.'}
    assert tmp.cleaned


def test_pump_keeps_canceled(tmp_path):
    """A job canceled meanwhile stays 'cancelled' even if a result exists."""
    out = tmp_path / 'r.json'
    out.write_text('{"ok": true}')
    job = _fake_job(status='cancelled')
    sim_jobs._pump(job, FakeProc([]), out, Tmp())
    assert job['status'] == 'cancelled' and job['result'] is None and job['finished_at']


def test_corrupt_result_marks_job_failed(tmp_path):
    """A result.json that isn't valid JSON should end the job as failed."""
    out = tmp_path / 'r.json'
    out.write_text('{not json')
    job = _fake_job()
    sim_jobs._pump(job, FakeProc([]), out, Tmp())
    assert job['status'] == 'failed'
    assert job['result']['error'].startswith('Unreadable worker result')


# ---------------------------------------------------------------- start (real child process, fake worker)

ENV_WORKER = '''
import json, os, sys
job = json.load(open(sys.argv[1], encoding='utf-8'))
print('cwd=' + os.getcwd(), flush=True)
print('PyAEDT INFO hidden', flush=True)
json.dump({'ok': True, 'job': job, 'cwd': os.getcwd(),
           'env': {k: os.environ.get(k) for k in ('PYTHONIOENCODING', 'PYTHONUNBUFFERED', 'PYEPR_USE_PYAEDT',
                                                  'MPLBACKEND')}}, open(sys.argv[2], 'w'))
print('__SIM_WORKER_DONE__', flush=True)
'''


@pytest.fixture
def worker(tmp_path, monkeypatch):
    def use(code):
        w = tmp_path / 'worker.py'
        w.write_text(textwrap.dedent(code), encoding='utf-8')
        monkeypatch.setattr(sim_jobs, 'WORKER_PATH', w)
        return w
    return use


def test_start_passes_the_job_file_env_and_cwd(tmp_path, worker):
    """start() writes action/run/design/settings/paths to job.json, runs the
    worker in the project folder (when it exists) with UTF-8 unbuffered
    output, PyAEDT mode and a headless matplotlib, and labels a
    build-and-run job 'build_run'."""
    worker(ENV_WORKER)
    proj = tmp_path / 'proj'
    proj.mkdir()
    settings = {'model': {'project_name': 'chip', 'project_dir': str(proj)}}
    job = sim_jobs.start('build', {'shapes': []}, settings, str(tmp_path / 'chip.py'), run=True)
    assert job['status'] == 'running' and job['action'] == 'build_run' and job['log'] == []
    done = _wait_done(job['id'])
    assert done['status'] == 'succeeded', done
    r = done['result']
    assert r['job'] == {'action': 'build', 'run': True, 'design': {'shapes': []}, 'settings': settings,
                        'paths': sim_jobs.resolve_paths(settings['model'], str(tmp_path / 'chip.py'))}
    assert Path(r['cwd']) == proj
    assert r['env'] == {'PYTHONIOENCODING': 'utf-8', 'PYTHONUNBUFFERED': '1', 'PYEPR_USE_PYAEDT': '1',
                        'MPLBACKEND': 'Agg'}
    assert done['log'] == [f'cwd={r["cwd"]}']


def test_start_without_project_folder_uses_inherited_cwd(tmp_path, worker):
    """A project folder that doesn't exist yet (the build creates it):
    the worker runs in the server's cwd instead of failing to start."""
    worker(ENV_WORKER)
    settings = {'model': {'project_name': 'c', 'project_dir': str(tmp_path / 'not_yet')}}
    done = _wait_done(sim_jobs.start('build', {}, settings, str(tmp_path / 'c.py'))['id'])
    assert Path(done['result']['cwd']) == Path.cwd()
    assert done['action'] == 'build'


def test_start_refuses_a_second_job_and_validates_first(tmp_path, worker):
    """Only one job at a time (JobBusy); settings errors are raised before
    any process starts; after the first finishes a new one may start."""
    worker('import time, sys; time.sleep(0.5); open(sys.argv[2], "w").write("{\\"ok\\": true}")')
    settings = {'model': {'project_name': 'c'}}
    first = sim_jobs.start('build', {}, settings, str(tmp_path / 'c.py'))
    with pytest.raises(sim_jobs.JobBusy):
        sim_jobs.start('build', {}, settings, str(tmp_path / 'c.py'))
    with pytest.raises(sim_jobs.SettingsError):
        sim_jobs.start('build', {}, {'model': {}}, str(tmp_path / 'c.py'))
    assert len(sim_jobs._jobs) == 1
    assert _wait_done(first['id'])['status'] == 'succeeded'
    second = sim_jobs.start('build', {}, settings, str(tmp_path / 'c.py'))
    assert sim_jobs.current()['id'] == second['id'] != first['id']
    _wait_done(second['id'])


def test_results_export_job_is_tracked_apart_from_builds(tmp_path, worker):
    """start_results() runs the worker with action 'results' and the project's paths + options, but is not the
    build page's "current job" (current_results() finds it); it shares the one-job-at-a-time rule with builds;
    only an existing .aedt is accepted."""
    worker(ENV_WORKER)
    aedt = tmp_path / 'chip.aedt'
    aedt.write_text('x')
    with pytest.raises(sim_jobs.SettingsError):
        sim_jobs.start_results(str(tmp_path / 'nope.aedt'), {})
    job = sim_jobs.start_results(str(aedt), {'designs': ['HFSS']})
    assert job['action'] == 'results'
    assert sim_jobs.current() is None and sim_jobs.current_results()['id'] == job['id']
    with pytest.raises(sim_jobs.JobBusy):
        sim_jobs.start('build', {}, {'model': {'project_name': 'c'}}, str(tmp_path / 'c.py'))
    done = _wait_done(job['id'])
    sent = done['result']['job']
    assert sent['action'] == 'results' and sent['options'] == {'designs': ['HFSS']}
    assert sent['paths'] == sim_jobs.resolve_paths({'project_name': 'chip', 'project_dir': str(tmp_path)}, str(aedt))
    assert sent['paths']['results_dir'] == str(tmp_path / 'chip_results')


def test_worker_crash_is_a_failed_job(tmp_path, worker):
    """A worker that raises (traceback on stdout, no result) -> failed
    with its exit code; the traceback lines are in the log."""
    worker('print("working", flush=True)\nraise SystemExit(7)')
    done = _wait_done(sim_jobs.start('build', {}, {'model': {'project_name': 'c'}}, str(tmp_path / 'c.py'))['id'])
    assert done['status'] == 'failed' and 'code 7' in done['result']['error'] and done['log'] == ['working']


# ---------------------------------------------------------------- cancel

def test_cancel_unknown_and_finished_jobs():
    """Unknown id -> None; a finished job is returned unchanged (no kill)."""
    assert sim_jobs.cancel('nope') is None
    proc = FakeProc()
    _fake_job(status='succeeded', proc=proc)
    assert sim_jobs.cancel('j1')['status'] == 'succeeded' and not proc.killed


def test_cancel_kills_the_process_tree_and_removes_the_lock(tmp_path, monkeypatch):
    """Cancel: status 'cancelled' with a log line, the worker's whole tree
    killed (proc_util.kill_tree) and the stale .aedt.lock removed and logged."""
    aedt = tmp_path / 'chip.aedt'
    Path(f'{aedt}.lock').write_text('')
    calls = []
    monkeypatch.setattr(sim_jobs.proc_util, 'kill_tree', calls.append)
    proc = FakeProc(pid=999)
    _fake_job(proc=proc, paths={'aedt': str(aedt)}, log=[])
    job = sim_jobs.cancel('j1')
    assert job['status'] == 'cancelled'
    assert calls == [proc]
    assert not Path(f'{aedt}.lock').exists()
    assert job['log'] == ['Canceled by user - stopping the worker and the AEDT session it started.',
                          'Removed stale lock chip.aedt.lock']


def test_cancel_keeps_the_lock_if_the_worker_does_not_exit(tmp_path, monkeypatch):
    """If the worker doesn't die within the wait, the lock is left alone
    (AEDT may still hold it) - the job is still marked canceled."""
    aedt = tmp_path / 'chip.aedt'
    Path(f'{aedt}.lock').write_text('')
    monkeypatch.setattr(sim_jobs.proc_util, 'kill_tree', lambda proc: None)
    _fake_job(proc=FakeProc(wait_exc=subprocess.TimeoutExpired('x', 10)), paths={'aedt': str(aedt)}, log=[])
    assert sim_jobs.cancel('j1')['status'] == 'cancelled'
    assert Path(f'{aedt}.lock').exists()


def test_cancel_real_worker_process(tmp_path, worker):
    """End to end with a real child: a sleeping worker is killed and the
    job ends 'cancelled' (not 'failed'), with no result."""
    worker('import time\nprint("started", flush=True)\ntime.sleep(60)')
    job = sim_jobs.start('build', {}, {'model': {'project_name': 'c'}}, str(tmp_path / 'c.py'))
    t0 = time.time()
    while 'started' not in sim_jobs.get(job['id'])['log'] and time.time() - t0 < 15:
        time.sleep(0.05)
    sim_jobs.cancel(job['id'])
    done = _wait_done(job['id'])
    assert done['status'] == 'cancelled' and done['result'] is None
    assert time.time() - t0 < 30


def test_close_background_aedt_kills_only_non_graphical_and_clears_a_stale_lock(tmp_path, monkeypatch):
    """Non-graphical AEDT (-ng) is taskkilled; a graphical one is never touched and keeps the lock; with no
    AEDT left the stale .lock is removed; refused while a job runs."""
    aedt = tmp_path / 'p.aedt'
    lock = Path(f'{aedt}.lock')
    lock.write_text('x')
    killed = []
    monkeypatch.setattr(sim_jobs.time, 'sleep', lambda s: None)
    monkeypatch.setattr(sim_jobs.proc_util, 'kill_tree', killed.append)
    procs = [{'pid': 11, 'cmd': 'ansysedt.exe -ng', 'graphical': False},
             {'pid': 22, 'cmd': 'ansysedt.exe', 'graphical': True}]
    monkeypatch.setattr(sim_jobs, 'aedt_processes', lambda: procs)
    r = sim_jobs.close_background_aedt(str(aedt))
    assert killed == [11] and r['killed'] == [11] and r['graphical'] == 1 and lock.exists() and not r['lock_removed']
    procs[:] = [procs[0]]
    r = sim_jobs.close_background_aedt(str(aedt))
    assert r['lock_removed'] and not lock.exists() and not r['locked']
    monkeypatch.setattr(sim_jobs, '_jobs', {'a': {'status': 'running'}})
    with pytest.raises(sim_jobs.ProjectInUse):
        sim_jobs.close_background_aedt(str(aedt))


def test_the_log_keeps_coming_after_old_lines_are_dropped(monkeypatch):
    """Past _MAX_LOG_LINES the page still asks with the number of lines it has seen in all; it must keep getting the new
    ones."""
    monkeypatch.setattr(sim_jobs, '_MAX_LOG_LINES', 3)
    job = _fake_job(log=[])
    sim_jobs._read_log(job, FakeProc([f'l{i}\n' for i in range(6)]), threading.Event())
    pub = sim_jobs._public(job, since=4)  # the page has l0..l3
    assert pub['log'] == ['l4', 'l5'] and pub['log_total'] == 6
    assert sim_jobs._public(job, since=0)['log'] == ['l3', 'l4', 'l5']  # what is left of what it missed


def test_a_runner_that_breaks_still_ends_the_job(tmp_path):
    job = _fake_job(log=[])

    class Broken:
        stdout = iter(())

        def wait(self):
            raise RuntimeError('boom')

    tmp = type('T', (), {'cleanup': lambda self: None})()
    with pytest.raises(RuntimeError):
        sim_jobs._pump(job, Broken(), tmp_path / 'result.json', tmp)
    assert job['status'] == 'failed' and 'boom' in job['result']['error'] and job['finished_at']
