"""Surface participation of a CPW or a pad pair from a 2D Palace cross-section, run on this computer.

The cross-section is meshed by ``palace.runner.build_mode_mesh`` with the interfaces split out: every metal outline as
its vacuum-facing part (MA) and its bottom on the substrate (MS), and the bare substrate top surface (SA). Palace's
Electrostatic solve puts the signal metal at 1 V, and the rest (the CPW's ground, or the second pad) and the outer
walls at 0 V. Its interface-dielectric postprocessing (``Boundaries.Postprocessing.Dielectric``, surface-Q.csv; Wang et
al. 2015) gives each interface's participation p and Q = 1 / (p tan delta). The substrate's share of the energy comes
from domain-E.csv. Adaptive mesh refinement can converge the corner fields; each AMR iteration's numbers are kept, so
the convergence shows.

A pad pair is solved with one pad at 1 V and the other at 0 V, with the walls far away. That is close to the pads' own
odd mode when the box is wide.

Runs go one at a time in the background (start, status and cancel, like the app's other jobs). Each run's folder is kept
under ``user_data/surface_loss_runs``, the newest ``RUNS_KEPT`` of them.

Notes
-----
The field at a metal edge on the substrate is nearly as singular as a sheet's, ``|E|² ~ 1/r``, so the interface integrals
grow like ln(1/h) as the corner elements h shrink. That growth has no end. The
thin-layer model itself stops holding within about a layer thickness of the corner, so that is where the mesh cuts it
off; the analytic model's edge cutoff is the same length. AMR refines the corners without limit, so it is off by
default.
"""
from __future__ import annotations

import csv
import io
import math
import shutil
import threading
import time
import traceback
from pathlib import Path

from backend.services import app_paths
from backend.services.palace import config as palace_config
from backend.services.palace import local, runner
from backend.services.surface_loss import analytic

RUNS_KEPT = 20
INTERFACE_TYPES = {'ma': 'MA', 'ms': 'MS', 'sa': 'SA'}

# Example starting values for the form; replace the metal and substrate thickness with the process's.
DEFAULTS = {
    'kind': 'cpw', 'width_um': 10.0, 'gap_um': 6.0, 'metal_um': 0.2, 'substrate_um': 500.0, 'eps_s': 11.45,
    # The CPW ground beyond each gap. For pads, the free space to the walls is 10 times the pads' span instead.
    'ground_um': 200.0,
    'vacuum_above_um': 500.0, 'vacuum_below_um': 500.0,
    # Element size at the metal. None: a quarter of the metal thickness, at most 1/20 of a feature.
    'mesh_min_um': None,
    # Element size at the metal's corners. None: the thinnest interface layer (see the module Notes).
    'corner_um': None,
    'order': 2, 'amr_iterations': 0, 'amr_tolerance': 1e-4,
}

# The geometry's sizes that must be positive, each with a description for the error message.
_POSITIVE = {
    'metal_um': "the metal's thickness: the Palace cross-section has thick metal, and MA and MS need it",
    'substrate_um': "the substrate's thickness",
    'eps_s': "the substrate's relative permittivity",
    'ground_um': 'the ground beyond each gap of a CPW, or the free space beside the pads',
    'vacuum_above_um': 'the vacuum above the chip',
    'vacuum_below_um': 'the vacuum below the substrate',
}

# um: gap between the CPW's metal and the side walls of the 2D domain, because metal touching a wall crashes Palace
_CPW_WALL_MARGIN_UM = 1.0
_PAD_SIDE_SPANS = 10  # free space beside a pad pair, in units of the pads' total span

_lock = threading.Lock()
_job: dict = {'state': 'idle', 'error': None, 'started': None, 'finished': None, 'stage': None, 'result': None,
              'request': None}
_cancel = threading.Event()


class JobError(RuntimeError):
    """A run cannot start because another is still going."""


def _num(opts: dict, key: str):
    """One numeric option as a float, or its default when missing or empty."""
    value = opts.get(key)
    if value in (None, ''):
        return DEFAULTS[key]
    try:
        value = float(value)
    except (TypeError, ValueError):
        raise analytic.SurfaceLossError(f'{key}: not a number') from None
    if not math.isfinite(value):
        raise analytic.SurfaceLossError(f'{key}: not a number')
    return value


def geometry(opts: dict) -> dict:
    """Check the geometry and solver settings and fill in the defaults.

    Parameters
    ----------
    opts : dict
        The request: the keys of ``DEFAULTS``, plus 'layers' for the default corner size.

    Returns
    -------
    dict
        Every key of ``DEFAULTS``, with the mesh sizes resolved and the corner size at most the metal mesh size.

    Raises
    ------
    analytic.SurfaceLossError
        For any invalid value.
    """
    g = {k: _num(opts, k) for k in DEFAULTS if k != 'kind'}
    g['kind'] = opts.get('kind') or 'cpw'
    analytic.geometry(g['kind'], g['width_um'], g['gap_um'])
    for key, what in _POSITIVE.items():
        if not g[key] > 0:
            raise analytic.SurfaceLossError(f'{key} must be positive ({what})')
    g['order'] = int(g['order'])
    g['amr_iterations'] = int(g['amr_iterations'])
    if not 1 <= g['order'] <= 4:
        raise analytic.SurfaceLossError('order: 1 to 4')
    if not 0 <= g['amr_iterations'] <= 10:
        raise analytic.SurfaceLossError('AMR iterations: 0 to 10')
    features = [g['width_um'], g['gap_um']]
    if g['mesh_min_um'] is None:
        g['mesh_min_um'] = min(g['metal_um'] / 4, min(features) / 20)
    elif not g['mesh_min_um'] > 0:
        raise analytic.SurfaceLossError('the mesh size must be positive')
    if g['corner_um'] is None:
        layers = opts.get('layers')
        g['corner_um'] = min(analytic._layer(layers, n)['thickness_nm'] for n in analytic.INTERFACES) * 1e-3
    if not g['corner_um'] > 0:
        raise analytic.SurfaceLossError('the corner mesh size must be positive (the layers need a thickness)')
    g['corner_um'] = min(g['corner_um'], g['mesh_min_um'])
    return g


def manifest(g: dict) -> dict:
    """Describe the cross-section in the shape ``runner.build_mode_mesh`` meshes.

    x runs from 0 and the metal from z = 0 up to its thickness, in um.
    """
    width, gap = g['width_um'], g['gap_um']
    if g['kind'] == 'cpw':
        side = g['ground_um']
        length = 2 * side + 2 * gap + width
        center = length / 2
        conductors = [{'net': 'signal', 'ground': False, 'intervals': [[center - width / 2, center + width / 2]]},
                      {'net': 'ground', 'ground': True,
                       'intervals': [[0.0, center - width / 2 - gap], [center + width / 2 + gap, length]]}]
        margin = _CPW_WALL_MARGIN_UM
    else:
        span = 2 * width + gap
        side = _PAD_SIDE_SPANS * span
        length = 2 * side + span
        center = length / 2
        conductors = [{'net': 'signal', 'ground': False, 'intervals': [[center - gap / 2 - width, center - gap / 2]]},
                      {'net': 'ground', 'ground': True, 'intervals': [[center + gap / 2, center + gap / 2 + width]]}]
        margin = 0.0
    grow = 3 * max(width, gap)
    metal_layer = {'layer': 1, 'sheet': False, 'thickness_um': g['metal_um'], 'z0_um': 0.0, 'z1_um': g['metal_um'],
                   'conductors': conductors}
    return {
        'kind': 'electrostatic',
        'cross_section': {'length_um': length, 'layers': [metal_layer]},
        'domain': {'side_margin_um': margin, 'vacuum_above_um': g['vacuum_above_um'],
                   'vacuum_below_um': g['vacuum_below_um']},
        'substrate': {'thickness_um': g['substrate_um'], 'permittivity': g['eps_s']},
        'mesh': {'min_um': g['mesh_min_um'], 'max_um': grow, 'grow_um': grow, 'corner_um': g['corner_um']},
        'nets': {'signals': [{'name': 'signal'}]},
        'solver': {'order': g['order'], 'amr_iterations': g['amr_iterations'], 'amr_tolerance': g['amr_tolerance'],
                   'linear_tolerance': 1e-12},
    }


def palace_config_for(man: dict, groups: dict, layers: dict | None) -> dict:
    """Build palace.json: the electrostatic problem plus the three interface layers and the domain energies.

    Raises
    ------
    analytic.SurfaceLossError
        If the mesh lacks an MA, MS or SA surface.
    """
    tag = {name: t for name, (t, _dim) in groups.items()}
    volumes = {'substrate': tag['substrate'], 'vacuum': tag['vacuum']}

    def conductor_tags(suffix):
        return sorted(t for n, t in tag.items() if n.startswith('conductor_') and n.endswith(suffix))

    cfg = palace_config.electrostatic(
        man, mesh_file='mesh.msh', volume_tags=volumes,
        ground_tags=[tag[n] for n in tag if n.startswith('conductor_ground_')] + [tag['wall']],
        terminal_tags={'signal': [tag[n] for n in tag if n.startswith('conductor_signal_')]})
    cfg['Solver']['Electrostatic']['Save'] = 0
    # In 2D this makes Palace report C per meter. The ratios do not need it; it is kept for the log.
    cfg['Model']['Lc'] = 1.0 / palace_config.L0_M
    attributes = {'ma': conductor_tags('_ma'), 'ms': conductor_tags('_ms'), 'sa': [tag['sa']] if 'sa' in tag else []}
    dielectric = []
    for index, name in enumerate(analytic.INTERFACES, start=1):
        if not attributes[name]:
            raise analytic.SurfaceLossError(f'the mesh has no {name.upper()} surface')
        layer = analytic._layer(layers, name)
        # The mesh units are um.
        dielectric.append({'Index': index, 'Attributes': attributes[name], 'Type': INTERFACE_TYPES[name],
                           'Thickness': layer['thickness_nm'] * 1e-3, 'Permittivity': layer['eps_r'],
                           'LossTan': layer['tan_delta']})
    cfg['Boundaries']['Postprocessing'] = {'Dielectric': dielectric}
    cfg['Domains']['Postprocessing'] = {'Energy': [{'Index': 1, 'Attributes': [volumes['substrate']]},
                                                   {'Index': 2, 'Attributes': [volumes['vacuum']]}]}
    return cfg


def _csv(path: Path) -> list[dict]:
    """Read a Palace CSV as rows of {column name: float}."""
    with open(path, newline='', encoding='utf-8', errors='replace') as fh:
        rows = [[c.strip() for c in r] for r in csv.reader(io.StringIO(fh.read()), skipinitialspace=True) if r]
    header = rows[0]
    return [{h: float(v) for h, v in zip(header, r)} for r in rows[1:]]


def read_post(post: Path) -> dict:
    """Read p of MA, MS and SA (surface-Q.csv, indices 1-3) and of the substrate (domain-E.csv) from a postpro folder."""
    surface = _csv(post / 'surface-Q.csv')[0]
    domain = _csv(post / 'domain-E.csv')[0]
    p = {name: surface[f'p_surf[{i}]'] for i, name in enumerate(analytic.INTERFACES, start=1)}
    p['substrate'] = domain['p_elec[1]']
    return p


def _iteration_number(folder: Path) -> int:
    """The AMR iteration of an 'iteration<N>' folder, 0 for a bare 'iteration'."""
    return int(folder.name.removeprefix('iteration') or 0)


def results(post: Path, g: dict, layers: dict | None, substrate_tan: float, freq_ghz: float | None) -> dict:
    """Collect the final numbers in the shape of ``analytic.participation``, plus each AMR iteration's.

    Palace writes the iterations to iteration1, iteration2, ... and the final mesh's numbers to the folder itself.
    An iteration that cannot be read is skipped. 'c_F_per_m' is None when terminal-C.csv is missing.
    """
    final = read_post(post)
    history = []
    iterations = sorted((d for d in post.iterdir() if d.is_dir() and d.name.startswith('iteration')),
                        key=_iteration_number)
    for folder in iterations:
        try:
            history.append({'iteration': _iteration_number(folder), **read_post(folder)})
        except (OSError, KeyError, IndexError):
            continue
    history.append({'iteration': len(iterations) + 1 if iterations else 1, **final})
    rows = [{'name': n, **analytic._layer(layers, n), 'p': final[n]} for n in analytic.INTERFACES]
    rows.append({'name': 'substrate', 'eps_r': g['eps_s'], 'tan_delta': float(substrate_tan), 'p': final['substrate']})
    summary = analytic._summary(rows, freq_ghz, {k: g[k] for k in ('kind', 'width_um', 'gap_um', 'metal_um', 'eps_s')})
    summary['history'] = history
    try:
        summary['c_F_per_m'] = float(_csv(post / 'terminal-C.csv')[0]['C[i][1] (F)'])
    except (OSError, KeyError, IndexError):
        summary['c_F_per_m'] = None
    return summary


def runs_dir() -> Path:
    """The folder of the runs, ``<user_data>/surface_loss_runs``, created if missing."""
    folder = app_paths.user_data_dir() / 'surface_loss_runs'
    folder.mkdir(parents=True, exist_ok=True)
    return folder


def _prune():
    """Delete all but the newest ``RUNS_KEPT`` run folders."""
    runs = sorted((p for p in runs_dir().iterdir() if p.is_dir()), key=lambda p: p.stat().st_mtime)
    for folder in runs[:-RUNS_KEPT]:
        shutil.rmtree(folder, ignore_errors=True)


def solve(opts: dict, stage=lambda s: None) -> dict:
    """Run one Palace cross-section in the calling thread.

    Parameters
    ----------
    opts : dict
        The request (see :func:`geometry`), plus 'layers', 'substrate_tan_delta' and 'freq_ghz'.
    stage : callable
        Called with a short description of each step.

    Returns
    -------
    dict
        The results (see :func:`results`), the run 'folder' and the mesh and geometry 'settings' used.
    """
    g = geometry(opts)
    layers = opts.get('layers') or {}
    substrate_tan = float(opts.get('substrate_tan_delta') or analytic.DEFAULT_SUBSTRATE_TAN)
    if opts.get('freq_ghz') not in (None, ''):
        freq = float(opts['freq_ghz'])
    else:
        freq = None
    folder = runs_dir() / time.strftime('%Y%m%d-%H%M%S')
    while folder.exists():
        folder = folder.with_name(folder.name + '_')
    folder.mkdir(parents=True)
    _prune()
    man = manifest(g)
    stage('Meshing the cross-section')
    groups = runner.build_mode_mesh(man, folder / 'mesh.msh', interfaces=True)
    cfg = palace_config_for(man, groups, layers)
    amr_note = f" (adaptive mesh, {g['amr_iterations']} refinements)" if g['amr_iterations'] else ''
    stage('Palace' + amr_note)
    post = local.run(folder, cfg)
    stage('Reading the results')
    result = results(post, g, layers, substrate_tan, freq)
    result['folder'] = str(folder)
    result['settings'] = {k: g[k] for k in ('mesh_min_um', 'corner_um', 'order', 'amr_iterations', 'substrate_um',
                                            'ground_um')}
    return result


# ------------------------------------------------------------------ background job

def status() -> dict:
    """A copy of the background job's state."""
    with _lock:
        return dict(_job)


def start(opts: dict) -> dict:
    """Start a background run and return the job state.

    The options are checked first, so bad input fails the request (a 400) instead of failing the job later.

    Raises
    ------
    analytic.SurfaceLossError
        For invalid options.
    JobError
        If a run is already going.
    """
    geometry(opts)
    with _lock:
        if _job['state'] == 'running':
            raise JobError('A Palace surface-loss run is already going - wait for it or cancel it.')
        _cancel.clear()
        _job.update(state='running', error=None, started=time.time(), finished=None, result=None,
                    request=dict(opts), stage='Starting')
    threading.Thread(target=_work, args=(dict(opts),), daemon=True).start()
    return status()


def cancel() -> dict:
    """Stop the run and return the job state.

    Palace is killed through ``local.cancel_scope``. The job says 'Stopping' until it has ended, so a new run cannot
    overlap it.
    """
    _cancel.set()
    with _lock:
        if _job['state'] == 'running':
            _job['stage'] = 'Stopping'
    return status()


def _work(opts: dict) -> None:
    """The background thread: run :func:`solve` and record the outcome in the job state."""
    def stage(description):
        with _lock:
            if _job['state'] == 'running' and not _cancel.is_set():
                _job['stage'] = description

    try:
        with local.cancel_scope(_cancel):
            result = solve(opts, stage)
        with _lock:
            if _cancel.is_set():
                _job.update(state='cancelled', finished=time.time(), error='Canceled.')
            else:
                _job.update(state='done', finished=time.time(), result=result, stage='Done')
    except Exception as exc:  # noqa: BLE001 - a mesh or Palace failure is reported to the page, not raised in a thread
        with _lock:
            if _cancel.is_set():
                _job.update(state='cancelled', finished=time.time(), error='Canceled.')
            else:
                _job.update(state='error', finished=time.time(), error=_error_message(exc))


def _error_message(exc: Exception) -> str:
    """The message shown for a failed run: the text of an expected error, else the error with a short traceback."""
    if isinstance(exc, (analytic.SurfaceLossError, local.LocalPalaceError)):
        return str(exc)
    return f'{exc}\n{traceback.format_exc(limit=3)}'
