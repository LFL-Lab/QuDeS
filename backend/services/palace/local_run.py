"""A Palace job on this computer: the bundle's own runner (qudes_palace_run.py) run here instead of in a Slurm job.

It is the same script the cluster runs. It meshes when no mesh came along, writes palace.json, runs Palace and writes
results.json. Here it runs with:

- the mesh environment's Python (tools/mesh_env, with Gmsh, Meshwell and numpy, which the runner needs to mesh);
- ``$QUDES_PALACE_CMD`` set to the local Palace (site.json "palace_local"; on Windows through WSL, which starts in the
  bundle folder's ``/mnt/<drive>`` path), ``$SLURM_NTASKS`` to its MPI process count and ``$SLURM_CPUS_PER_TASK`` to
  the mesher's threads.

One job runs at a time. The answer goes where an HPC download puts it, ``<bundle>/results`` (``jobs.RESULT_FILES``, the
Touchstone file and ``postpro/*.csv|json``), so the results look the same wherever Palace ran.
"""
from __future__ import annotations

import os
import re
import shlex
import shutil
import subprocess
import threading
import time
from pathlib import Path

from backend.services import child_env, proc_util, site_config
from backend.services.mesh import local as mesh_local
from backend.services.palace import jobs, slurm
from backend.services.palace import local as palace_local

LOG_NAME = 'run.log'
KEEP_LINES = 400
STATUS_LINES = 80  # log lines a status() call returns
MAX_MESH_THREADS = 8  # default cap on mesher threads, so a mesh leaves cores free for other work on the computer

_lock = threading.Lock()
_cancel = threading.Event()
_proc: subprocess.Popen | None = None
_job: dict = {'state': 'idle', 'dir': None, 'log': [], 'error': None, 'started': None, 'finished': None}

_TOUCHSTONE_NAME = re.compile(r'.+\.s\d+p')  # a driven run's <name>.s<N>p


class LocalRunError(RuntimeError):
    """A local Palace job cannot start, or failed."""


def palace_command() -> str:
    """``$QUDES_PALACE_CMD`` for the local Palace. The runner appends ``-np N palace.json``."""
    cfg = site_config.palace_local()
    inner = f'exec {palace_local.shell_path(cfg["palace"])} "$@"'
    if os.name == 'nt':
        argv = ['wsl.exe']
        if cfg['wsl_distro']:
            argv += ['-d', cfg['wsl_distro']]
        argv += ['-e', 'bash', '-lc', inner, 'palace']
    else:
        argv = ['bash', '-lc', inner, 'palace']
    return shlex.join(argv)


def environment(np_: int | None = None, threads: int | None = None) -> dict:
    """The runner's environment: this process's, plus the Palace command, the MPI process count and mesher threads.

    Parameters
    ----------
    np\\_ : int, optional
        MPI process count. Defaults to site.json's.
    threads : int, optional
        Mesher threads. Defaults to the CPU count, at most ``MAX_MESH_THREADS``.
    """
    cfg = site_config.palace_local()
    ranks = int(np_ or cfg['np'])
    mesh_threads = int(threads or min(MAX_MESH_THREADS, os.cpu_count() or 1))
    return child_env.clean_env(PYTHONIOENCODING='utf-8', PYTHONUNBUFFERED='1', QUDES_PALACE_CMD=palace_command(),
                QUDES_PALACE_DEVICE='CPU', SLURM_NTASKS=str(ranks), SLURM_CPUS_PER_TASK=str(mesh_threads))


def status() -> dict:
    """The job's state, with the last ``STATUS_LINES`` log lines."""
    with _lock:
        return {**_job, 'log': list(_job['log'][-STATUS_LINES:])}


def _log(line: str) -> None:
    """Add a line to the job's log, keeping the last ``KEEP_LINES``."""
    with _lock:
        _job['log'].append(line.rstrip())
        del _job['log'][:-KEEP_LINES]


def _check_can_start(folder: Path, python) -> None:
    """Raise LocalRunError when the mesh environment, WSL or a bundle file is missing."""
    if python is None:
        raise LocalRunError(f'The mesh environment is not set up. {mesh_local.SETUP_HINT}')
    if os.name == 'nt' and shutil.which('wsl.exe') is None:
        raise LocalRunError('WSL is not installed on this computer (wsl.exe was not found). On Windows Palace runs '
                            'inside WSL: install WSL with Palace in it, or send the job to the HPC.')
    for needed in ('manifest.json', slurm.RUNNER_NAME):
        if not (folder / needed).is_file():
            raise LocalRunError(f'{needed} is missing in {folder} - build the Palace bundle first.')


def _replace_scripts(folder: Path) -> None:
    """Make the bundle run only the app's own code.

    A bundle carries copies of the app's scripts (``bundle.SHIPPED``, unchanged), and one received from someone else
    must not run code of its own here, so the copies are overwritten. The runner also starts with the bundle folder
    first on its import path, so any other module there (a csv.py, a numpy/ package, a compiled copy in __pycache__)
    would be imported in place of the real one. Such code is refused.
    """
    from backend.services.palace import bundle as bundle_mod

    for source, name in bundle_mod.SHIPPED.items():
        if Path(source).is_file():
            shutil.copyfile(source, folder / name)
    shutil.rmtree(folder / '__pycache__', ignore_errors=True)
    foreign = foreign_code(folder, set(bundle_mod.SHIPPED.values()))
    if foreign:
        raise LocalRunError(f"This bundle folder holds Python code that is not the app's ({', '.join(foreign[:5])}): it "
                            f'would run in place of modules the job imports. Remove it from {folder}, or build the '
                            'bundle again.')


ALREADY_RUNNING = 'A local Palace job is already running - wait for it or stop it.'


def running() -> bool:
    """Whether a local Palace job is running now."""
    with _lock:
        return _job['state'] == 'running'


def start(bundle_dir: str | Path) -> dict:
    """Run the bundle in ``bundle_dir`` here, in the background.

    Returns
    -------
    dict
        The job's ``status()``.

    Raises
    ------
    LocalRunError
        When the job cannot start, the bundle holds foreign code, or a job is already running.
    """
    if running():
        raise LocalRunError(ALREADY_RUNNING)
    folder = Path(bundle_dir)
    python = mesh_local.mesh_python()
    _check_can_start(folder, python)
    _replace_scripts(folder)
    with _lock:
        if _job['state'] == 'running':
            raise LocalRunError(ALREADY_RUNNING)
        _cancel.clear()
        _job.update(state='running', dir=str(folder), log=[], error=None, started=time.time(), finished=None)
    threading.Thread(target=_work, args=(python, folder), daemon=True).start()
    return status()


IMPORTABLE = {'.py', '.pyc', '.pyw', '.pyd', '.so'}


def _is_package(path: Path) -> bool:
    """Whether a folder is an importable Python package."""
    return any((path / f'__init__{suffix}').is_file() for suffix in IMPORTABLE)


def foreign_code(folder: Path, shipped: set[str]) -> list[str]:
    """The names of what Python could import from the bundle folder besides the app's own scripts, sorted.

    That is modules (files with an importable suffix) and packages.
    """
    foreign = []
    for path in folder.iterdir():
        if path.is_file() and path.suffix.lower() in IMPORTABLE and path.name not in shipped:
            foreign.append(path.name)
        elif path.is_dir() and _is_package(path):
            foreign.append(path.name)
    return sorted(foreign)


def cancel() -> dict:
    """Stop the running job and return its status."""
    _cancel.set()
    proc = _proc
    if proc is not None:
        # The whole tree: the venv launcher, the runner, and wsl.exe or bash with Palace under it.
        mesh_local._kill(proc)
    return status()


def _is_result_file(path: Path) -> bool:
    """Whether a file of the run folder belongs in the results folder."""
    return path.name in jobs.RESULT_FILES or path.name == LOG_NAME or bool(_TOUCHSTONE_NAME.fullmatch(path.name))


def collect(folder: Path) -> Path:
    """Copy the answer into ``<bundle>/results``, as an HPC download would, and return that folder.

    The view/ files (the mesh and the fields) and the postpro/ tables come along too.
    """
    target = folder / 'results'
    target.mkdir(exist_ok=True)
    for path in folder.iterdir():
        if path.is_file() and _is_result_file(path):
            shutil.copyfile(path, target / path.name)
    for subfolder, suffixes in (('view', ('.npz',)), ('postpro', ('.csv', '.json'))):
        source = folder / subfolder
        if not source.is_dir():
            continue
        (target / subfolder).mkdir(exist_ok=True)
        for path in source.iterdir():
            if path.is_file() and path.suffix in suffixes:
                shutil.copyfile(path, target / subfolder / path.name)
    return target


def failure_reason(lines: list[str], rc: int, log_path: Path) -> str:
    """Why the job stopped: the runner's own ERROR line when it wrote one, else the exit code and the log."""
    for line in reversed(lines):
        match = re.search(r'ERROR:\s*(.+)', line)
        if match:
            return f'{match.group(1).strip()} (code {rc}, log: {log_path})'
    return f'The Palace job stopped with code {rc} - see the log ({log_path}).'


def _run_runner(python: Path, folder: Path) -> int:
    """Run the bundle's runner, teeing its output to the log file and the shown lines to the job's log."""
    global _proc
    with open(folder / LOG_NAME, 'w', encoding='utf-8', errors='replace') as log:
        # A process group of its own, so Stop ends the runner with the bash, mpirun and Palace ranks under it.
        proc = proc_util.popen_group([str(python), slurm.RUNNER_NAME, 'manifest.json'], no_window=True,
                                     cwd=str(folder), env=environment(), stdout=subprocess.PIPE,
                                     stderr=subprocess.STDOUT, text=True, encoding='utf-8', errors='replace')
        _proc = proc
        if _cancel.is_set():
            mesh_local._kill(proc)
        assert proc.stdout is not None
        for line in proc.stdout:
            log.write(line)
            if line.strip() and mesh_local.shown_in_log(line):
                _log(line)
        return proc.wait()


def _work(py: Path, folder: Path) -> None:
    """The job thread: run the runner, collect the answer and record the outcome."""
    global _proc
    try:
        # Never mistake an earlier answer for this one.
        (folder / 'results.json').unlink(missing_ok=True)
        returncode = _run_runner(py, folder)
        if _cancel.is_set():
            raise LocalRunError('Stopped.')
        if returncode or not (folder / 'results.json').is_file():
            raise LocalRunError(failure_reason(status()['log'], returncode, folder / LOG_NAME))
        target = collect(folder)
        _log(f'results in {target}')
        with _lock:
            _job.update(state='done', finished=time.time())
    except (LocalRunError, OSError) as exc:
        with _lock:
            _job.update(state='error', finished=time.time(), error=str(exc))
    except Exception as exc:  # noqa: BLE001 - the job thread must never die silently
        with _lock:
            _job.update(state='error', finished=time.time(), error=f'{type(exc).__name__}: {exc}')
    finally:
        _proc = None
