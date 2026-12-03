"""Background Ansys build jobs.

One job runs at a time, each in a sim_worker.py child process whose stdout is streamed into the job log for the UI to
poll. Besides builds, the same machinery runs a results export (results_export.py) and an EPR read
(quantum/epr_aedt.py), which are tracked by id only.
"""
from __future__ import annotations

import json
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import uuid
from pathlib import Path

from backend.services import child_env, platform_caps, proc_util, sim_compare

WORKER_PATH = Path(__file__).resolve().with_name('sim_worker.py')
DONE_MARKER = '__SIM_WORKER_DONE__'  # see sim_worker.py
_EOF_GRACE_S = 5.0
_MAX_LOG_LINES = 5000
_LOCK_RELEASE_S = 1.0  # time a killed AEDT may need to let go of the project's .lock
_CANCEL_WAIT_S = 10  # how long cancel() waits for the killed worker before removing the lock

_lock = threading.Lock()
_jobs: dict[str, dict] = {}
_current_id: str | None = None
_results_id: str | None = None  # the last results export (not a build: see start_results)
_epr_id: str | None = None  # the last EPR read (start_epr)


class JobBusy(RuntimeError):
    """Another AEDT job is still running."""


class SettingsError(ValueError):
    """The model settings or the project path are not valid."""


SIMULATIONS = 'simulations'  # a design's simulations: <design script's folder>/simulations/


def resolve_paths(model: dict, script_path: str) -> dict:
    """The project's files from the Model & GDS settings.

    Parameters
    ----------
    model : dict
        ``project_name`` (required), and optionally ``project_dir`` and ``gds_file``.
    script_path : str
        The design script.

    Returns
    -------
    dict
        ``{'project_dir', 'aedt', 'gds', 'results_dir'}`` as strings.

    Raises
    ------
    SettingsError
        When the project name is missing or not a valid file name.

    Notes
    -----
    A blank project folder is the simulations folder beside the design script (``<script folder>/simulations``), so a
    design saved in its own folder keeps its simulations inside it. A relative one is under the script's folder. A
    blank GDS path is ``<project folder>/<project name>.gds``, and a relative one is under the project folder. Results
    go in ``<project>_results/``.
    """
    name = (model.get('project_name') or '').strip()
    if not name:
        raise SettingsError('Project name is required (Model & GDS tab).')
    if any(c in name for c in '\\/:*?"<>|'):
        raise SettingsError(f'Project name contains characters not allowed in file names: {name!r}')
    folder = (model.get('project_dir') or '').strip()
    project_dir = Path(folder).expanduser() if folder else Path(script_path).parent / SIMULATIONS
    if not project_dir.is_absolute():
        project_dir = Path(script_path).parent / project_dir
    gds = (model.get('gds_file') or '').strip()
    gds_path = Path(gds).expanduser() if gds else project_dir / f'{name}.gds'
    if not gds_path.is_absolute():
        gds_path = project_dir / gds_path
    return {
        'project_dir': str(project_dir),
        'aedt': str(project_dir / f'{name}.aedt'),
        'gds': str(gds_path),
        'results_dir': str(project_dir / f'{name}_results'),
    }


class ProjectInUse(RuntimeError):
    """The project is open in AEDT or used by a running job."""


AEDT_NAMES = ('ansysedt.exe', 'ansysedt')  # Windows, Linux


def _aedt_running() -> bool:
    """Whether any AEDT process is running."""
    return bool(aedt_processes())


def aedt_processes() -> list[dict]:
    """The running AEDT processes (ansysedt.exe on Windows, ansysedt on Linux).

    Returns
    -------
    list of dict
        ``[{'pid', 'cmd', 'graphical'}]``. A non-graphical session, which is what a build or results export starts,
        has -ng on its command line.

    Notes
    -----
    The processes are listed with psutil, which works the same on every OS. macOS has no AEDT, so the list is empty
    there.
    """
    import psutil

    processes = []
    for process in psutil.process_iter(['pid', 'name', 'cmdline']):
        if (process.info.get('name') or '').lower() not in AEDT_NAMES:
            continue
        cmd = ' '.join(process.info.get('cmdline') or [])
        processes.append({'pid': process.info['pid'], 'cmd': cmd, 'graphical': ' -ng' not in f' {cmd.lower()} '})
    return processes


def close_background_aedt(aedt_path: str) -> dict:
    """Stop the non-graphical AEDT sessions left running, then remove the project's stale .lock if no AEDT is left.

    A graphical session is never stopped.

    Returns
    -------
    dict
        ``{'killed': [pids], 'graphical': n still open, 'lock_removed': bool, 'locked': bool}``.

    Raises
    ------
    ProjectInUse
        When a job is running.
    """
    with _lock:
        running = any(job['status'] == 'running' for job in _jobs.values())
    if running:
        raise ProjectInUse('A job is running - wait for it or cancel it first.')
    processes = aedt_processes()
    killed = []
    for process in processes:
        if not process['graphical']:
            proc_util.kill_tree(int(process['pid']))
            killed.append(process['pid'])
    graphical = sum(1 for process in processes if process['graphical'])
    lock = Path(f'{aedt_path}.lock')
    removed = False
    if lock.exists() and not graphical:
        time.sleep(_LOCK_RELEASE_S)
        try:
            lock.unlink()
            removed = True
        except OSError:
            pass
    return {'killed': killed, 'graphical': graphical, 'lock_removed': removed, 'locked': lock.exists()}


def delete_project(model: dict, script_path: str, dry_run: bool = False) -> dict:
    """Delete the AEDT project.

    That is ``<name>.aedt``, ``<name>.aedtresults/``, its .lock, .auto and .qudes.json sidecars, and the results
    exported from it (``<name>_results/``). The GDS is kept.

    Parameters
    ----------
    model : dict
        The Model & GDS settings.
    script_path : str
        The design script.
    dry_run : bool
        Only list what exists, for the confirmation prompt.

    Returns
    -------
    dict
        ``{'paths': [existing paths], 'deleted': not dry_run}``.

    Raises
    ------
    ProjectInUse
        When a build is running, AEDT has the project open, or a file cannot be deleted.
    """
    paths = resolve_paths(model, script_path)
    aedt = Path(paths['aedt'])
    targets = [aedt, aedt.with_suffix('.aedtresults'), Path(f'{aedt}.lock'), Path(f'{aedt}.auto'),
               Path(f'{aedt}.qudes.json'), Path(paths['results_dir'])]
    existing = [path for path in targets if path.exists()]
    if not dry_run and existing:
        with _lock:
            current_job = _jobs.get(_current_id) if _current_id else None
        if current_job and current_job['status'] == 'running':
            raise ProjectInUse('A build is running - wait for it or cancel it first.')
        lock = Path(f'{aedt}.lock')
        if lock.exists() and _aedt_running():
            raise ProjectInUse(f'{aedt.name} is open in AEDT - close the project there first.')
        for path in existing:
            try:
                if path.is_dir():
                    shutil.rmtree(path)
                else:
                    path.unlink()
            except OSError as exc:
                raise ProjectInUse(f'Could not delete {path.name}: {exc}') from exc
    return {'paths': [str(path) for path in existing], 'deleted': not dry_run}


def _public(job: dict, since: int = 0) -> dict:
    """The job as the API returns it, with the log lines from ``since`` on.

    ``since`` counts every line the job ever logged (the page asks with the length of what it has). The oldest lines
    are dropped once there are more than ``_MAX_LOG_LINES``, so the index into what is kept is ``since - dropped``.
    """
    dropped = job.get('log_dropped', 0)
    return {
        'id': job['id'],
        'action': job['action'],
        'status': job['status'],
        'started_at': job['started_at'],
        'finished_at': job['finished_at'],
        'elapsed_s': round((job['finished_at'] or time.time()) - job['started_at'], 1),
        'paths': job['paths'],
        'log': job['log'][max(0, since - dropped):],
        'log_total': dropped + len(job['log']),
        'result': job['result'],
    }


def _read_log(job: dict, proc: subprocess.Popen, done: threading.Event) -> None:
    """Stream worker stdout into the job log until DONE_MARKER or EOF.

    This runs on its own daemon thread. A graphical AEDT left open for the user inherits the worker's stdout, so EOF
    may never come, and the job must not depend on it (see ``_pump``).
    """
    try:
        for line in proc.stdout:
            line = line.rstrip('\r\n')
            if line == DONE_MARKER:
                return
            # pyaedt's INFO chatter drowns the build steps; keep its warnings and errors.
            if line and not line.startswith('PyAEDT INFO'):
                job['log'].append(line)
                if len(job['log']) > _MAX_LOG_LINES:
                    extra = len(job['log']) - _MAX_LOG_LINES
                    del job['log'][:extra]
                    job['log_dropped'] = job.get('log_dropped', 0) + extra
    except (ValueError, OSError):
        pass
    finally:
        done.set()


def _read_result(out_path: Path, returncode) -> dict:
    """The worker's result.json; a corrupt, partial or non-object file still gives a failed result."""
    try:
        result = json.loads(out_path.read_text(encoding='utf-8'))
    except (OSError, ValueError) as exc:
        result = {'ok': False, 'error': f'Unreadable worker result (exit code {returncode}): {exc}'}
    if not isinstance(result, dict):
        result = {'ok': False, 'error': 'Worker result is not a JSON object.'}
    return result


def _pump(job: dict, proc: subprocess.Popen, out_path: Path, tmp: tempfile.TemporaryDirectory) -> None:
    """Wait for the worker, then record its result and status on the job and clean up its temporary folder.

    Whatever goes wrong, the job ends here, because a job left running blocks every new one.
    """
    try:
        done = threading.Event()
        threading.Thread(target=_read_log, args=(job, proc, done), daemon=True).start()
        # The job ends when the worker process ends, not when its stdout closes. Normally the marker has arrived by
        # then; the grace period only covers log lines still in flight from a worker that died.
        proc.wait()
        done.wait(timeout=_EOF_GRACE_S)
        if job['status'] == 'cancelled':
            pass
        elif out_path.is_file():
            job['result'] = _read_result(out_path, proc.returncode)
            job['status'] = 'succeeded' if job['result'].get('ok') else 'failed'
            if job['status'] == 'succeeded' and job.get('fingerprint'):
                sim_compare.stamp(job['paths']['aedt'], job['fingerprint'])
        else:
            job['result'] = {'ok': False, 'error': f'Worker exited with code {proc.returncode} without a result.'}
            job['status'] = 'failed'
    except Exception as exc:  # noqa: BLE001 - the job must end, whatever went wrong
        job['result'] = {'ok': False, 'error': f'The job runner failed: {type(exc).__name__}: {exc}'}
        raise
    finally:
        if job['status'] == 'running':
            job['status'] = 'failed'
            if not job.get('result'):
                job['result'] = {'ok': False, 'error': 'The job ended without a result.'}
        job['finished_at'] = time.time()
        tmp.cleanup()


def start(action: str, design: dict, settings: dict, script_path: str, run: bool = False) -> dict:
    """Start a build job, and with ``run`` also solve it. The job becomes the Simulate page's current job.

    Raises
    ------
    SettingsError
        When the settings do not resolve or AEDT is not supported here.
    JobBusy
        When another AEDT job is running.
    """
    paths = resolve_paths(settings.get('model') or {}, script_path)
    # What the project is built from, noted beside it when the build succeeds.
    fingerprint = sim_compare.build_fingerprint(design, settings)
    return _launch(action, 'build_run' if run else action, paths,
                   {'action': action, 'run': run, 'design': design, 'settings': settings, 'paths': paths},
                   is_current=True, fingerprint=fingerprint)


def _project_paths(aedt_path: str) -> dict:
    """``resolve_paths`` of an existing .aedt project; SettingsError when it is not one."""
    project = Path(aedt_path).expanduser()
    if project.suffix.lower() != '.aedt' or not project.is_file():
        raise SettingsError(f'Not an .aedt project: {aedt_path}')
    return resolve_paths({'project_name': project.stem, 'project_dir': str(project.parent)}, str(project))


def start_results(aedt_path: str, options: dict) -> dict:
    """Export the results of an existing .aedt project (results_export.py).

    The job is tracked by id only, so the Simulate page's current job stays the last build.
    """
    paths = _project_paths(aedt_path)
    return _launch('results', 'results', paths, {'action': 'results', 'options': options, 'paths': paths},
                   is_current=False)


def start_epr(aedt_path: str, options: dict) -> dict:
    """Read the junction participations of a solved HFSS eigenmode setup with pyEPR (quantum/epr_aedt.py).

    The job is tracked by id only, like a results export.
    """
    paths = _project_paths(aedt_path)
    return _launch('epr', 'epr', paths, {'action': 'epr', 'options': options, 'paths': paths}, is_current=False)


def current_epr(since: int = 0) -> dict | None:
    """The last EPR read, or None."""
    with _lock:
        job_id = _epr_id
    return get(job_id, since) if job_id else None


def _launch(action: str, label: str, paths: dict, payload: dict, is_current: bool,
            fingerprint: str | None = None) -> dict:
    """Start a sim_worker.py process on ``payload`` and track it as a new job."""
    global _current_id, _results_id, _epr_id
    if not platform_caps.aedt_supported():  # macOS has no AEDT; the pages say so before anyone gets here
        raise SettingsError(platform_caps.AEDT_NOTE)
    with _lock:
        if any(job['status'] == 'running' for job in _jobs.values()):
            raise JobBusy('Another AEDT job is still running - wait for it or cancel it first.')

        job_id = uuid.uuid4().hex[:12]
        tmp = tempfile.TemporaryDirectory(prefix='ansys_sim_job_')
        job_file = Path(tmp.name) / 'job.json'
        out_file = Path(tmp.name) / 'result.json'
        job_file.write_text(json.dumps(payload), encoding='utf-8')

        env = child_env.clean_env()
        env.update({'PYTHONIOENCODING': 'utf-8', 'PYTHONUNBUFFERED': '1', 'PYEPR_USE_PYAEDT': '1', 'MPLBACKEND': 'Agg'})
        proc = subprocess.Popen(
            [sys.executable, str(WORKER_PATH), str(job_file), str(out_file)],
            cwd=paths['project_dir'] if Path(paths['project_dir']).is_dir() else None,
            env=env,
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            stdin=subprocess.DEVNULL,
            text=True,
            encoding='utf-8',
            errors='replace',
            **proc_util.group_kwargs(),  # cancel() ends the worker and the AEDT it started together
        )
        job = {
            'id': job_id, 'action': label, 'status': 'running',
            'started_at': time.time(), 'finished_at': None, 'paths': paths, 'log': [], 'result': None,
            'proc': proc, 'fingerprint': fingerprint,
        }
        _jobs[job_id] = job
        if is_current:
            _current_id = job_id
        elif action == 'epr':
            _epr_id = job_id
        else:
            _results_id = job_id
        threading.Thread(target=_pump, args=(job, proc, out_file, tmp), daemon=True).start()
        return _public(job)


def get(job_id: str, since: int = 0) -> dict | None:
    """A job by id with its log from ``since`` on, or None."""
    with _lock:
        job = _jobs.get(job_id)
    return _public(job, since) if job else None


def current(since: int = 0) -> dict | None:
    """The last build job, or None."""
    with _lock:
        job_id = _current_id
    return get(job_id, since) if job_id else None


def current_results(since: int = 0) -> dict | None:
    """The last results export, or None."""
    with _lock:
        job_id = _results_id
    return get(job_id, since) if job_id else None


def cancel(job_id: str) -> dict | None:
    """Stop a running job with the AEDT session it started and remove the project lock that session held.

    Returns
    -------
    dict or None
        The job, or None when there is no such job.
    """
    with _lock:
        job = _jobs.get(job_id)
    if not job:
        return None
    if job['status'] == 'running':
        job['status'] = 'cancelled'
        job['log'].append('Canceled by user - stopping the worker and the AEDT session it started.')
        proc = job['proc']
        proc_util.kill_tree(proc)  # the whole tree: the AEDT session the worker started as well
        # That AEDT held the project lock and cannot release it. The next build would otherwise refuse to
        # open the project.
        try:
            proc.wait(timeout=_CANCEL_WAIT_S)
            lock = Path(job['paths']['aedt'] + '.lock')
            if lock.exists():
                lock.unlink()
                job['log'].append(f'Removed stale lock {lock.name}')
        except (OSError, subprocess.TimeoutExpired):
            pass
    return _public(job)
