"""services/sim_worker.py - the child-process entrypoint of a build job.

    python sim_worker.py <job.json> <result.json>

It imports backend.services.ansys_build.build (replaced here by a fake
module, so no pyaedt/AEDT is loaded), calls build(job, log), and writes
{'ok': True, **result} - or {'ok': False, 'error', 'traceback'} for ANY
exception - to result.json, then prints DONE_MARKER as the last stdout
line (the parent stops reading there; see sim_jobs._read_log).
"""
from __future__ import annotations

import json
import os
import subprocess
import sys
import types
from pathlib import Path

import pytest

from backend.services import sim_jobs, sim_worker

JOB = {'action': 'build', 'run': False, 'design': {}, 'settings': {'model': {'project_name': 'c'}},
       'paths': {'aedt': 'c.aedt'}}


@pytest.fixture
def files(tmp_path):
    job = tmp_path / 'job.json'
    job.write_text(json.dumps(JOB), encoding='utf-8')
    return job, tmp_path / 'result.json'


@pytest.fixture
def fake_build(monkeypatch):
    """Install a fake backend.services.ansys_build; protect sys.path[0],
    which main() overwrites with the project root."""
    monkeypatch.setattr(sys, 'path', list(sys.path))
    mod = types.ModuleType('backend.services.ansys_build')
    monkeypatch.setitem(sys.modules, 'backend.services.ansys_build', mod)

    def use(fn):
        mod.build = fn
    return use


def test_success_writes_ok_result_and_marker_last(files, fake_build, capsys):
    """build() gets the job dict and a log function; its dict is merged
    into {'ok': True}; log lines are '[   t s] msg'; DONE_MARKER is the
    last stdout line; exit code 0."""
    seen = {}

    def build(job, log):
        seen['job'] = job
        log('building')
        return {'project': job['paths']['aedt'], 'designs': {'Q': 1}}

    fake_build(build)
    job_path, out_path = files
    assert sim_worker.main(str(job_path), str(out_path)) == 0
    assert seen['job'] == JOB
    assert json.loads(out_path.read_text()) == {'ok': True, 'project': 'c.aedt', 'designs': {'Q': 1}}
    lines = capsys.readouterr().out.splitlines()
    assert lines[-1] == sim_worker.DONE_MARKER
    assert lines[0].endswith('s] building') and lines[0].startswith('[')


def test_marker_matches_the_parent(files):
    """sim_jobs looks for the same marker string the worker prints."""
    assert sim_worker.DONE_MARKER == sim_jobs.DONE_MARKER


def test_exception_becomes_error_result(files, fake_build, capsys):
    """build() raising: result ok False with 'Type: message' and the
    traceback; a 'FAILED:' log line; marker still printed; exit code 0 (the
    result file carries the failure)."""
    def build(job, log):
        raise RuntimeError('license server down')

    fake_build(build)
    job_path, out_path = files
    assert sim_worker.main(str(job_path), str(out_path)) == 0
    r = json.loads(out_path.read_text())
    assert r['ok'] is False and r['error'] == 'RuntimeError: license server down'
    assert 'Traceback' in r['traceback'] and 'license server down' in r['traceback']
    out = capsys.readouterr().out.splitlines()
    assert any(ln.endswith('FAILED: RuntimeError: license server down') for ln in out)
    assert out[-1] == sim_worker.DONE_MARKER


@pytest.mark.parametrize('exc', [SystemExit(3), KeyboardInterrupt()])
def test_base_exceptions_are_reported_too(files, fake_build, exc):
    """Even SystemExit / KeyboardInterrupt from inside pyaedt end up in the
    result file instead of killing the worker without a result."""
    def build(job, log):
        raise exc

    fake_build(build)
    job_path, out_path = files
    sim_worker.main(str(job_path), str(out_path))
    assert json.loads(out_path.read_text())['error'].startswith(type(exc).__name__)


def test_import_error_of_the_builder_is_reported(files, monkeypatch):
    """If ansys_build itself can't be imported (pyaedt missing), that is
    the error in the result."""
    monkeypatch.setattr(sys, 'path', list(sys.path))
    monkeypatch.setitem(sys.modules, 'backend.services.ansys_build', None)  # import -> ImportError
    job_path, out_path = files
    sim_worker.main(str(job_path), str(out_path))
    r = json.loads(out_path.read_text())
    assert r['ok'] is False and r['error'].startswith(('ImportError', 'ModuleNotFoundError'))


def test_non_json_values_are_stringified(files, fake_build):
    """Result values json can't encode (Paths, objects) are written with
    str() instead of failing the whole result."""
    fake_build(lambda job, log: {'project': Path('x') / 'c.aedt'})
    job_path, out_path = files
    sim_worker.main(str(job_path), str(out_path))
    assert json.loads(out_path.read_text())['project'] == str(Path('x') / 'c.aedt')


def test_main_puts_project_root_first_on_sys_path(files, fake_build):
    """The worker's own folder is sys.path[0] when run as a script; main()
    replaces it with the project root so `import backend...` works."""
    fake_build(lambda job, log: {})
    job_path, out_path = files
    sim_worker.main(str(job_path), str(out_path))
    assert Path(sys.path[0]) == Path(sim_worker.__file__).resolve().parents[2]


def test_runs_as_a_script(files, tmp_path):
    """The real command line: `python sim_worker.py job result` in a child
    process (with a fake ansys_build injected via a -c bootstrap) exits 0,
    writes the result and ends stdout with the marker."""
    job_path, out_path = files
    boot = ('import sys, types, runpy\n'
            'm = types.ModuleType("backend.services.ansys_build")\n'
            'm.build = lambda job, log: (log("hi"), {"n": 1})[1]\n'
            'sys.modules["backend.services.ansys_build"] = m\n'
            'sys.argv = [sys.argv[1]] + sys.argv[2:]\n'
            'runpy.run_path(sys.argv[0], run_name="__main__")\n')
    root = Path(sim_worker.__file__).resolve().parents[2]
    env = {**os.environ, 'PYTHONPATH': str(root)}
    p = subprocess.run([sys.executable, '-c', boot, str(Path(sim_worker.__file__)), str(job_path), str(out_path)],
                       capture_output=True, text=True, timeout=60, env=env)
    assert p.returncode == 0, p.stderr
    assert json.loads(out_path.read_text()) == {'ok': True, 'n': 1}
    assert p.stdout.splitlines()[-1] == sim_worker.DONE_MARKER and 'hi' in p.stdout


def test_run_as_a_script_uses_argv_and_exits_zero(files, fake_build, monkeypatch, capsys):
    """`python sim_worker.py job.json result.json`: the two argv paths are the
    job and result files, the exit status is 0 even if the build failed."""
    import runpy

    def build(job, log):
        raise RuntimeError('boom')

    fake_build(build)
    job_path, out_path = files
    monkeypatch.setattr(sys, 'argv', ['sim_worker.py', str(job_path), str(out_path)])
    with pytest.raises(SystemExit) as exit_info:
        runpy.run_path(sim_worker.__file__, run_name='__main__')
    assert exit_info.value.code == 0
    assert json.loads(out_path.read_text())['ok'] is False
    assert capsys.readouterr().out.splitlines()[-1] == sim_worker.DONE_MARKER


def test_results_action_runs_the_results_export_not_the_build(files, monkeypatch, capsys):
    """A job with action 'results' goes to results_export.export(job, log); the build is not touched."""
    monkeypatch.setattr(sys, 'path', list(sys.path))
    mod = types.ModuleType('backend.services.results_export')
    mod.export = lambda job, log: (log('exporting'), {'native_dir': 'n', 'designs': []})[1]
    monkeypatch.setitem(sys.modules, 'backend.services.results_export', mod)
    boom = types.ModuleType('backend.services.ansys_build')
    boom.build = lambda *a: pytest.fail('build must not run')
    monkeypatch.setitem(sys.modules, 'backend.services.ansys_build', boom)
    job_path, out_path = files
    job_path.write_text(json.dumps({**JOB, 'action': 'results'}), encoding='utf-8')
    assert sim_worker.main(str(job_path), str(out_path)) == 0
    assert json.loads(out_path.read_text(encoding='utf-8')) == {'ok': True, 'native_dir': 'n', 'designs': []}
    assert 'exporting' in capsys.readouterr().out
