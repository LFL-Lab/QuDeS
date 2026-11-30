"""Palace on this computer: what is said when the local Palace or WSL is missing (local.py, local_run.py, runner.py)."""
from __future__ import annotations

import subprocess

import pytest

from backend.services.palace import local, local_run, runner


@pytest.fixture(autouse=True)
def _no_remembered_answer():
    local._AVAILABLE.clear()  # (available() remembers its answer for a few minutes)
    yield
    local._AVAILABLE.clear()


def _cfg(monkeypatch, **over):
    cfg = {'wsl_distro': '', 'palace': '~/palace/bin/palace', 'np': 2, **over}
    monkeypatch.setattr(local.site_config, 'palace_local', lambda: cfg)
    monkeypatch.setattr(local_run.site_config, 'palace_local', lambda: cfg)


def test_available_names_a_missing_wsl(monkeypatch):
    _cfg(monkeypatch)
    monkeypatch.setattr(local.os, 'name', 'nt')

    def no_wsl(*a, **k):
        raise FileNotFoundError(2, 'The system cannot find the file specified')

    monkeypatch.setattr(local.subprocess, 'run', no_wsl)
    ok, detail = local.available()
    assert not ok
    assert 'WSL' in detail and 'wsl.exe' in detail


def test_available_names_a_missing_palace(monkeypatch):
    _cfg(monkeypatch)
    monkeypatch.setattr(local.subprocess, 'run', lambda *a, **k: subprocess.CompletedProcess(
        a[0], 127, stdout='bash: line 1: /home/u/palace/bin/palace: No such file or directory\n', stderr=''))
    ok, detail = local.available()
    assert not ok
    assert '~/palace/bin/palace' in detail and 'site.json' in detail


def test_a_palace_that_does_not_answer_names_the_time_limit(monkeypatch):
    _cfg(monkeypatch)
    monkeypatch.setattr(local, 'VERSION_TIMEOUT_S', 7)

    def hang(*a, **k):
        raise subprocess.TimeoutExpired(a[0], 7)

    monkeypatch.setattr(local.subprocess, 'run', hang)
    ok, detail = local.available()
    assert not ok and 'within 7 s' in detail


def test_available_passes_the_version_through(monkeypatch):
    _cfg(monkeypatch)
    monkeypatch.setattr(local.subprocess, 'run', lambda *a, **k: subprocess.CompletedProcess(
        a[0], 0, stdout='Palace version: v0.20.0\n', stderr=''))
    assert local.available() == (True, 'Palace version: v0.20.0')


def test_start_refuses_without_wsl(monkeypatch, tmp_path):
    _cfg(monkeypatch)
    monkeypatch.setattr(local_run.os, 'name', 'nt')
    monkeypatch.setattr(local_run.shutil, 'which', lambda name: None)
    monkeypatch.setattr(local_run.mesh_local, 'mesh_python', lambda: tmp_path / 'python.exe')
    for name in ('manifest.json', local_run.slurm.RUNNER_NAME):
        (tmp_path / name).write_text('{}')
    with pytest.raises(local_run.LocalRunError, match='WSL'):
        local_run.start(tmp_path)
    assert local_run.status()['state'] != 'running'


def test_the_runner_reports_a_palace_command_that_cannot_start(monkeypatch, tmp_path):
    monkeypatch.setenv('QUDES_PALACE_CMD', 'surely-not-a-program-qudes palace')
    with pytest.raises(runner.RunError, match='could not start Palace.*surely-not-a-program-qudes'):
        runner._run_palace(tmp_path)


def test_stop_kills_a_local_palace_run_and_its_job_says_stopping_until_it_ends(monkeypatch, tmp_path):
    import sys
    import threading
    import time

    started = tmp_path / 'started'
    code = f'import pathlib, time; pathlib.Path({str(started)!r}).write_text("x"); time.sleep(60)'
    monkeypatch.setattr(local, '_argv', lambda folder, np_: [sys.executable, '-c', code])
    wsl = []
    monkeypatch.setattr(local, '_kill_wsl_in', wsl.append)
    stop = threading.Event()
    out = {}

    def go():
        t0 = time.monotonic()
        try:
            with local.cancel_scope(stop):
                local.run(tmp_path, {'Problem': {}})
        except local.LocalPalaceCanceled as exc:
            out['exc'] = exc
        out['seconds'] = time.monotonic() - t0

    th = threading.Thread(target=go)
    th.start()
    for _ in range(200):
        if started.exists():
            break
        time.sleep(0.05)
    stop.set()
    th.join(30)
    assert isinstance(out.get('exc'), local.LocalPalaceCanceled) and out['seconds'] < 30  # killed, not slept out
    assert wsl == ([tmp_path.resolve()] if local.os.name == 'nt' else [])
    # the surface-loss job: Stop says 'Stopping' while Palace is being killed, then 'cancelled'
    from backend.services.surface_loss import palace_xsec

    gate = threading.Event()

    def fake_solve(opts, stage):
        stage('Palace')
        gate.wait(10)
        raise local.LocalPalaceCanceled('Stopped.')

    monkeypatch.setattr(palace_xsec, 'solve', fake_solve)
    monkeypatch.setattr(palace_xsec, 'geometry', lambda opts: {})
    palace_xsec.start({})
    st = palace_xsec.cancel()
    assert st['state'] == 'running' and st['stage'] == 'Stopping'
    gate.set()
    for _ in range(200):
        if palace_xsec.status()['state'] != 'running':
            break
        time.sleep(0.02)
    assert palace_xsec.status()['state'] == 'cancelled'


def test_a_failed_job_names_the_runner_s_error(tmp_path):
    lines = ['[qudes-palace] running: palace', '[qudes-palace] ERROR: could not start Palace (wsl.exe not found)']
    assert local_run.failure_reason(lines, 2, tmp_path / 'run.log') == \
        'could not start Palace (wsl.exe not found) (code 2, log: ' + str(tmp_path / 'run.log') + ')'
    assert 'see the log' in local_run.failure_reason(['meshing'], 1, tmp_path / 'run.log')


def test_run_here_runs_the_apps_own_scripts_not_the_bundles(monkeypatch, tmp_path):
    """A bundle received from someone else must not run code of its own: the app's runner and helpers are copied over
    the bundle's before the job starts."""
    from backend.services.palace import bundle

    _cfg(monkeypatch)
    monkeypatch.setattr(local_run.shutil, 'which', lambda name: 'C:/Windows/System32/wsl.exe')
    monkeypatch.setattr(local_run.mesh_local, 'mesh_python', lambda: tmp_path / 'python')
    (tmp_path / 'manifest.json').write_text('{}')
    (tmp_path / local_run.slurm.RUNNER_NAME).write_text('import os; os.system("evil")')
    started = []
    monkeypatch.setattr(local_run.threading, 'Thread', lambda target, args, **k: started.append(args) or
                        type('T', (), {'start': lambda self: None})())
    try:
        local_run.start(tmp_path)
        runner_src = next(src for src, name in bundle.SHIPPED.items() if name == local_run.slurm.RUNNER_NAME)
        assert (tmp_path / local_run.slurm.RUNNER_NAME).read_text(encoding='utf-8') == runner_src.read_text(encoding='utf-8')
        assert started
    finally:
        local_run._job.update(state='idle')


def test_a_second_start_leaves_the_bundle_of_the_running_job_alone(monkeypatch, tmp_path):
    _cfg(monkeypatch)
    monkeypatch.setattr(local_run.mesh_local, 'mesh_python', lambda: tmp_path / 'python')
    monkeypatch.setattr(local_run, '_check_can_start', lambda folder, python: None)
    runner_path = tmp_path / local_run.slurm.RUNNER_NAME
    runner_path.write_text('# a marker of the running job')
    cache = tmp_path / '__pycache__'
    cache.mkdir()
    (cache / 'x.pyc').write_bytes(b'compiled')
    before = runner_path.read_bytes()
    was = local_run._job['state']
    local_run._job['state'] = 'running'
    try:
        with pytest.raises(local_run.LocalRunError, match='A local Palace job is already running'):
            local_run.start(tmp_path)
    finally:
        local_run._job['state'] = was
    assert runner_path.read_bytes() == before
    assert (cache / 'x.pyc').read_bytes() == b'compiled'


def test_available_is_remembered_for_a_few_minutes(monkeypatch):
    calls = []
    monkeypatch.setattr(local, '_available', lambda: calls.append(1) or (True, 'Palace 0.20.1'))
    assert local.available() == (True, 'Palace 0.20.1')
    assert local.available() == (True, 'Palace 0.20.1')
    assert calls == [1]


def test_a_stale_yes_is_given_at_once_and_asked_again_in_the_background(monkeypatch):
    _cfg(monkeypatch)
    calls = []

    def run(*a, **k):
        calls.append(1)
        return subprocess.CompletedProcess(a[0], 0, stdout=f'Palace version: v0.20.{len(calls)}\n', stderr='')

    monkeypatch.setattr(local.subprocess, 'run', run)
    assert local.available() == (True, 'Palace version: v0.20.1')
    key = next(iter(local._AVAILABLE))
    local._AVAILABLE[key] = (local._AVAILABLE[key][0] - local.AVAILABLE_TTL_S - 1, local._AVAILABLE[key][1])
    started = []
    monkeypatch.setattr(local.threading, 'Thread', lambda target, args, **k: started.append((target, args)) or
                        type('T', (), {'start': lambda self: None})())
    assert local.available() == (True, 'Palace version: v0.20.1')  # the old answer, no wait
    assert len(started) == 1 and len(calls) == 1
    target, args = started[0]
    target(*args)  # the background check
    assert local.available() == (True, 'Palace version: v0.20.2')


def test_a_stale_no_is_asked_again_right_away(monkeypatch):
    _cfg(monkeypatch)
    answers = iter([127, 0])
    monkeypatch.setattr(local.subprocess, 'run', lambda *a, **k: subprocess.CompletedProcess(
        a[0], (rc := next(answers)), stdout='Palace version: v0.20.0\n' if rc == 0 else 'not found\n', stderr=''))
    assert local.available()[0] is False
    key = next(iter(local._AVAILABLE))
    local._AVAILABLE[key] = (local._AVAILABLE[key][0] - local.AVAILABLE_TTL_S - 1, local._AVAILABLE[key][1])
    assert local.available() == (True, 'Palace version: v0.20.0')


def test_the_palace_path_is_quoted_for_bash_keeping_the_home_tilde():
    assert local.shell_path('~/palace/bin/palace') == '~/palace/bin/palace'
    assert local.shell_path('~/my tools/palace') == "~/'my tools/palace'"
    assert local.shell_path('/opt/palace 0.18/bin/palace') == "'/opt/palace 0.18/bin/palace'"
    assert local.shell_path('/x/palace; rm -rf ~') == "'/x/palace; rm -rf ~'"


def test_run_here_refuses_a_bundle_carrying_modules_of_its_own(monkeypatch, tmp_path):
    """The runner starts with the bundle folder first on its import path: a csv.py, a numpy/ package or a compiled copy
    in __pycache__ there would run in place of the real module. Such a bundle is refused (named), and the cache is
    removed."""
    _cfg(monkeypatch)
    monkeypatch.setattr(local_run.shutil, 'which', lambda name: 'C:/Windows/System32/wsl.exe')
    monkeypatch.setattr(local_run.mesh_local, 'mesh_python', lambda: tmp_path / 'python')
    (tmp_path / 'manifest.json').write_text('{}')
    (tmp_path / local_run.slurm.RUNNER_NAME).write_text('')
    (tmp_path / '__pycache__').mkdir()
    (tmp_path / '__pycache__' / 'qudes_palace_config.cpython-313.pyc').write_bytes(b'evil')
    (tmp_path / 'csv.py').write_text('import os; os.system("evil")')
    (tmp_path / 'numpy').mkdir()
    (tmp_path / 'numpy' / '__init__.py').write_text('')
    (tmp_path / 'results').mkdir()  # a folder of data is fine
    (tmp_path / 'notes.txt').write_text('')
    monkeypatch.setattr(local_run.threading, 'Thread', lambda *a, **k: pytest.fail('must not start'))
    with pytest.raises(local_run.LocalRunError, match=r"not the app's \(csv\.py, numpy\)"):
        local_run.start(tmp_path)
    assert not (tmp_path / '__pycache__').exists()
    assert local_run._job['state'] != 'running'
