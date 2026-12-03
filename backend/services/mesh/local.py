"""Make the initial mesh of the loaded design on this machine and prepare it for the Mesh page's viewer.

The mesh lives in one folder per project::

    <project dir>/<project name>_mesh/
        design.gds, spec.json      what the mesh is made from (spec.py)
        mesh.msh, mesh_tags.json   the mesh, written by mesher.py (Meshwell) in the mesh environment
        view/view.npz              what the viewer reads (export.py, then view.py)
        view/meta.json             the signature of the spec this mesh belongs to, and how long it took

``mesher.py`` meshes with Meshwell. It runs in the sidecar environment ``tools/mesh_env`` (Meshwell, Gmsh and meshio
on numpy 2), because Qiskit Metal holds the main app on numpy 1. A solver takes the mesh file as its input: Palace's bundle carries this
mesh while its signature still matches the design and the mesh settings (``palace/bundle.py``).

There is one mesh job at a time. ``start()`` writes the spec, so bad settings fail right away, then meshes in a
background thread. ``status()`` reports the state and the log.
"""
from __future__ import annotations

import json
import os
import re
import subprocess
import tempfile
import threading
import time
from pathlib import Path

from backend.services import child_env, proc_util, sim_jobs
from backend.services.mesh import spec as ms

ROOT = Path(__file__).resolve().parents[3]
MESH_ENV_DIR = ROOT / 'tools' / 'mesh_env'
HERE = Path(__file__).resolve().parent
MESHER_SCRIPT = HERE / 'mesher.py'
EXPORT_SCRIPT = HERE / 'export.py'
SUBDIR = 'view'
VIEW_NAME = 'view.npz'
META_NAME = 'meta.json'
SPEC_NAME = 'spec.json'
MESH_FILES = ('mesh.msh', 'mesh_tags.json')
TIMEOUT_S = float(os.environ.get('QUDES_MESH_TIMEOUT_S', '3600'))
SETUP_HINT = ('Set it up with Set up on the Mesh subtab, or run `python launcher/layout_setup.py --tool mesh-env` '
              '(or point QUDES_MESH_PYTHON at a Python that has meshwell, gmsh, meshio, gdstk and shapely).')
LOG_LINES = 400


class MeshError(RuntimeError):
    """The mesh job cannot start or did not finish, with a message for the user."""


# The progress bar: (line pattern, fraction of the whole job where the step starts, label). The mesher marks its own
# steps with '[qudes-mesh] stage: ...'. Gmsh prints its own ('Meshing 2D...'), and a '[ 40%] Meshing surface 12' line
# for each curve and surface, which moves the bar within its step (STEP_SPAN).
STEPS = [
    (r'stage: reading the GDS', 0.03, 'Reading the GDS'),
    (r'stage: sizing the metal edges', 0.05, 'Sizing the metal edges'),
    (r'stage: building the geometry', 0.08, 'Building the geometry'),
    (r'Meshing 1D\.\.\.', 0.30, 'Meshing the edges'),
    (r'Meshing 2D\.\.\.', 0.36, 'Meshing the surfaces'),
    (r'Meshing 3D\.\.\.', 0.62, 'Meshing the volumes'),
    (r'Tetrahedrizing', 0.66, 'Meshing the volumes'),
    (r'Reconstructing mesh', 0.70, 'Meshing the volumes'),
    (r'3D refinement terminated', 0.80, 'Meshing the volumes'),
    (r'Optimizing mesh', 0.84, 'Optimizing the mesh'),
    (r'stage: writing the mesh', 0.92, 'Writing the mesh'),
    (r'exporting the mesh for the viewer', 0.95, 'Preparing the view'),
]
# The steps Gmsh's '[ n%]' lines move the bar through: label -> (start, end fraction).
STEP_SPAN = {'Meshing the edges': (0.30, 0.36), 'Meshing the surfaces': (0.36, 0.62)}
PERCENT = re.compile(r'\[\s*(\d+)%\]')


def progress_of(line: str, current: dict) -> dict:
    """The progress after one line of the job's output.

    Parameters
    ----------
    line : str
        A line of the mesher's output.
    current : dict
        The progress so far, ``{'fraction', 'stage'}``.

    Returns
    -------
    dict
        The new progress. A step's line moves the bar to that step, and Gmsh's per-entity percentage moves it within
        the edge and surface steps.

    Notes
    -----
    The bar never moves backwards, because Meshwell may mesh twice.
    """
    progress = dict(current)
    for pattern, fraction, label in STEPS:
        if re.search(pattern, line):
            if fraction >= progress['fraction']:
                progress = {'fraction': fraction, 'stage': label}
            return progress
    match = PERCENT.search(line)
    if match and progress['stage'] in STEP_SPAN:
        low, high = STEP_SPAN[progress['stage']]
        progress['fraction'] = max(progress['fraction'], low + (high - low) * int(match.group(1)) / 100.0)
    return progress


def shown_in_log(line: str) -> bool:
    """Whether a line goes into the log. Gmsh's thousands of per-entity percentage lines only move the bar."""
    return not PERCENT.search(line)


def mesh_python() -> Path | None:
    """The sidecar environment's interpreter, or None if it is not set up. QUDES_MESH_PYTHON overrides it."""
    override = os.environ.get('QUDES_MESH_PYTHON')
    if override:
        path = Path(override)
        return path if path.is_file() else None
    for relative in ('.venv/Scripts/python.exe', '.venv/bin/python'):
        path = MESH_ENV_DIR / relative
        if path.is_file():
            return path
    return None


def mesh_dir(model: dict, script_path: str) -> Path:
    """The folder of the design's mesh, ``<project dir>/<project name>_mesh``.

    Raises
    ------
    MeshSpecError
        When the project paths in the model cannot be resolved.
    """
    try:
        paths = sim_jobs.resolve_paths(model, script_path)
    except sim_jobs.SettingsError as exc:
        raise ms.MeshSpecError(str(exc)) from exc
    return Path(paths['project_dir']) / f"{model['project_name'].strip()}_mesh"


def view_path(folder: Path) -> Path:
    """The viewer arrays of the mesh in ``folder``."""
    return Path(folder) / SUBDIR / VIEW_NAME


def read_meta(folder: Path) -> dict | None:
    """The meta.json of the mesh in ``folder``, or None if it is missing or unreadable."""
    try:
        return json.loads((Path(folder) / SUBDIR / META_NAME).read_text(encoding='utf-8'))
    except (OSError, ValueError):
        return None


def matches(folder: Path, spec: dict) -> bool:
    """Whether the mesh in ``folder`` is complete and was made from this spec."""
    meta = read_meta(folder)
    folder = Path(folder)
    return bool(meta and meta.get('signature') == ms.signature(spec)
                and all((folder / name).is_file() for name in MESH_FILES))


def spec_of(design: dict, settings: dict) -> dict:
    """The spec these settings would mesh. Its GDS goes to a scratch folder that is dropped afterwards."""
    with tempfile.TemporaryDirectory() as tmp:
        return ms.build(design, settings, str(Path(tmp) / ms.GDS_NAME))[0]


# The one running job.

_lock = threading.Lock()
_job: dict = {'state': 'idle', 'dir': None, 'log': [], 'error': None, 'started': None, 'finished': None, 'meta': None,
              'progress': None}
_proc: subprocess.Popen | None = None
_cancel = threading.Event()
_timed_out = threading.Event()  # the timer stopped the process that ran last


def status() -> dict:
    """A copy of the job's state, log included."""
    with _lock:
        return {**_job, 'log': list(_job['log'])}


def current_dir() -> Path | None:
    """The folder of the mesh the page shows, or None."""
    with _lock:
        return Path(_job['dir']) if _job['dir'] else None


def set_current(folder: Path | None) -> None:
    """Show the mesh in this folder, for example one made before a restart. Does nothing while a job runs."""
    with _lock:
        if _job['state'] == 'running':
            return
        if folder:
            state = 'done' if view_path(folder).is_file() else 'idle'
            _job.update(state=state, dir=str(folder), log=[], error=None, meta=read_meta(folder))
        else:
            _job.update(state='idle', dir=None, log=[], error=None, meta=None)


def _log(line: str) -> None:
    with _lock:
        if _job.get('progress') is not None:
            _job['progress'] = progress_of(line, _job['progress'])
        if shown_in_log(line):
            _job['log'].append(line.rstrip())
            del _job['log'][:-LOG_LINES]


def _prepare_folder(design: dict, settings: dict, script_path: str) -> tuple[Path, dict]:
    """Write the spec and GDS into the mesh folder and clear every file of an earlier mesh."""
    folder = mesh_dir(settings.get('model') or {}, script_path)
    folder.mkdir(parents=True, exist_ok=True)
    spec, _ = ms.build(design, settings, str(folder / ms.GDS_NAME))
    if spec.get('stack'):
        raise ms.MeshSpecError(ms.STACK_REFUSED)
    (folder / SPEC_NAME).write_text(json.dumps(spec, indent=1), encoding='utf-8')
    # Nothing of an earlier mesh may be mistaken for this one.
    for name in MESH_FILES:
        (folder / name).unlink(missing_ok=True)
    (folder / SUBDIR).mkdir(exist_ok=True)
    (folder / SUBDIR / META_NAME).unlink(missing_ok=True)
    return folder, spec


def start(design: dict, settings: dict, script_path: str) -> dict:
    """Write the spec and start meshing it in a background thread.

    Parameters
    ----------
    design : dict
        The loaded design.
    settings : dict
        The mesh settings, with the project model under ``'model'``.
    script_path : str
        Path of the design script, used to resolve the project folder.

    Returns
    -------
    dict
        The job status right after the start.

    Raises
    ------
    MeshSpecError
        For bad settings.
    MeshError
        When the sidecar environment is missing or a mesh is already being made.
    """
    python = mesh_python()
    if python is None:
        raise MeshError(f'The mesh environment is not set up. {SETUP_HINT}')
    # The job is claimed in the same locked step as the check, so two quick clicks on Mesh cannot both get past it
    # and mesh into the same folder.
    with _lock:
        if _job['state'] == 'running':
            raise MeshError('A mesh is already being generated - wait for it or cancel it.')
        before = dict(_job)
        # Cleared before the state says 'running', so a cancel from then on is not lost.
        _cancel.clear()
        _job.update(state='running', log=[], error=None, started=time.time(), finished=None, meta=None,
                    progress={'fraction': 0.0, 'stage': 'Preparing'})
    try:
        folder, spec = _prepare_folder(design, settings, script_path)
    except BaseException:
        # Nothing started, so the page keeps showing what it showed before (the last mesh).
        with _lock:
            _job.clear()
            _job.update(before)
        raise
    with _lock:
        _job.update(dir=str(folder), progress={'fraction': 0.01, 'stage': 'Starting'})
    threading.Thread(target=_work, args=(python, folder, spec), daemon=True).start()
    return status()


def _kill_on_timeout(proc: subprocess.Popen) -> None:
    """Stop a process that ran longer than TIMEOUT_S, and remember that the timer did it."""
    _timed_out.set()
    _kill(proc)


def _kill(proc: subprocess.Popen) -> None:
    """Stop the process and everything it started.

    On Windows a venv's python.exe is a launcher that runs the real interpreter as a child. Killing only the launcher
    would leave the mesher running and the log pipe open. On Linux and macOS this kills the process group.
    """
    proc_util.kill_tree(proc)


def cancel() -> dict:
    """Cancel the running job, if any, and return the status."""
    _cancel.set()
    proc = _proc
    if proc is not None:
        _kill(proc)
    return status()


def _run(cmd: list[str], cwd: Path) -> int:
    """Run one step of the job, feeding its output to the log, and return its exit code."""
    global _proc
    env = child_env.clean_env(PYTHONIOENCODING='utf-8', PYTHONUNBUFFERED='1')
    proc = proc_util.popen_group(cmd, cwd=str(cwd), stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True,
                                 encoding='utf-8', errors='replace', env=env)
    _proc = proc
    if _cancel.is_set():
        # Canceled before the process existed, when cancel() had nothing to kill.
        _kill(proc)
    _timed_out.clear()
    timer = threading.Timer(TIMEOUT_S, _kill_on_timeout, args=(proc,))
    timer.start()
    try:
        assert proc.stdout is not None
        for line in proc.stdout:
            if line.strip():
                _log(line)
        return proc.wait()
    finally:
        timer.cancel()
        _proc = None


def _mesh_meta(folder: Path, spec: dict, started: float) -> dict:
    """The meta.json content of a finished mesh."""
    mesh_settings = spec.get('mesh') or {}
    return {'signature': ms.signature(spec), 'created': time.time(), 'seconds': round(time.time() - started, 1),
            'mesh_bytes': (folder / 'mesh.msh').stat().st_size,
            'rules': len(mesh_settings.get('rules') or []),
            'mesher': 'meshwell'}


def _work(py: Path, folder: Path, spec: dict) -> None:
    """The job thread: mesh, export for the viewer, write meta.json, and record the outcome."""
    started = time.time()
    try:
        exit_code = _run([str(py), str(MESHER_SCRIPT), str(folder / SPEC_NAME)], folder)
        if _cancel.is_set():
            raise MeshError('Canceled.')
        if exit_code:
            if _timed_out.is_set():
                raise MeshError(f'The mesher was stopped after {TIMEOUT_S} s (the limit is set by QUDES_MESH_TIMEOUT_S).')
            raise MeshError(f'The mesher stopped with code {exit_code} - see the log.')
        if not (folder / 'mesh.msh').is_file():
            raise MeshError('The mesher wrote no mesh.msh.')
        _log('exporting the mesh for the viewer')
        exit_code = _run([str(py), str(EXPORT_SCRIPT), str(folder), str(view_path(folder))], folder)
        if exit_code:
            raise MeshError(f'Preparing the mesh for the viewer stopped with code {exit_code} - see the log.')
        meta = _mesh_meta(folder, spec, started)
        (folder / SUBDIR / META_NAME).write_text(json.dumps(meta, indent=1), encoding='utf-8')
        with _lock:
            _job.update(state='done', finished=time.time(), meta=meta, progress={'fraction': 1.0, 'stage': 'Done'})
    except (MeshError, OSError) as exc:
        with _lock:
            _job.update(state='error', finished=time.time(), error=str(exc))
    except Exception as exc:  # noqa: BLE001 - the job thread must never die silently
        with _lock:
            _job.update(state='error', finished=time.time(), error=f'{type(exc).__name__}: {exc}')
