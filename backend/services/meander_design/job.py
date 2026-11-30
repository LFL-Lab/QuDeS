"""Modules > Meander resonator, "From the design": read a design's meander, fill Chen's inputs and find the resonances.

``read_route`` maps a route of the design onto Chen's profile without any field solve (``extract.read``). ``estimate``
then solves the 2D cross-sections that give Chen's L and C (N traces side by side) and the lone CPW's L1 and C1, builds
Chen's network with the connecting lines (``compose``) and finds its resonances. The cross-sections can take tens of
seconds each with Palace, so the estimate runs as a background job: ``start`` returns at once and ``status`` reports it.
Only one job runs at a time.
"""
from __future__ import annotations

import threading
import time
import traceback

import numpy as np

from backend.services import blas, chen_meander, stack_sim
from backend.services.mesh import spec as mesh_spec
from backend.services.meander_design import compose, extract
from backend.services.meander_design import xsec as xsec_mod
from backend.services.palace import local

_lock = threading.Lock()
_job: dict = {'state': 'idle', 'error': None, 'started': None, 'finished': None, 'progress': None, 'result': None,
              'request': None}
_cancel = threading.Event()

DEFAULT_R_BEND = 0.3
DEFAULT_F_MIN_GHZ = 2.0
DEFAULT_F_MAX_GHZ = 12.0
TRACEBACK_FRAMES = -6  # the innermost frames of an unexpected error, shown on the page


class Canceled(RuntimeError):
    """The page's Stop ended the job."""


class JobError(RuntimeError):
    """A job that cannot start; the message tells the user why."""


def xsec_settings(model: dict) -> dict:
    """The cross-section settings, from the Simulate page's model settings.

    Parameters
    ----------
    model : dict
        Substrate material, thickness and permittivity, and the vacuum below it.

    Returns
    -------
    dict
        Keyword arguments for ``xsec.CrossSection``.
    """
    material = model.get('substrate_material') or 'silicon'
    eps = stack_sim.SUBSTRATE_DEFAULTS.get(material, stack_sim.SUBSTRATE_DEFAULTS['silicon'])[0]
    below = mesh_spec._num(model.get('vacuum_below'), 1000.0)
    return {'substrate_um': mesh_spec._num(model.get('substrate_thickness'), 350.0),
            'eps_r': mesh_spec._num(model.get('substrate_permittivity'), eps),
            'vacuum_below_um': min(max(below, 1.0), 1000.0)}


def _opt(opts: dict, key: str, default=None):
    """opts[key] as a float, or `default` when it is missing or blank."""
    v = opts.get(key)
    return default if v in (None, '') else float(v)


def read_route(design: dict, route: str) -> dict:
    """The mapping of a route onto Chen's profile as plain data for the page (no field solve).

    Returns
    -------
    dict
        'route', 'profile' (``extract.map_profile``), 'ends' (start first), 'far' ('short' or 'open') and 'notes'.

    Raises
    ------
    extract.ExtractError
        When the route cannot be read.
    """
    r = extract.read(design, route)
    return {'route': route, 'profile': r['profile'], 'ends': r['ends'], 'far': r['far'], 'notes': r['notes']}


def _single(width: float, gap: float, kw: dict, cache: dict):
    """The lone CPW's cross-section result, solved once per (w, g)."""
    key = (round(width, 3), round(gap, 3))
    if key not in cache:
        xs = xsec_mod.CrossSection([xsec_mod.Trace(0.0, width, gap)], **kw)
        cache[key] = (xs, xsec_mod.solve(xs))
    return cache[key]


def _cut_row(index: int, xs, lines: list, length_um: float, label: str) -> dict:
    return {'index': index, 'traces': len(xs.traces), 'samples': 1, 'length_um': round(length_um, 3),
            'lines': [lines], 'views': [{'label': label, **xsec_mod.view(xs)}]}


def estimate(design: dict, route: str, f_min_ghz: float, f_max_ghz: float, r_bend: float = DEFAULT_R_BEND,
             xsec_kw: dict | None = None, progress=None) -> dict:
    """Chen's resonances of the meander read from `route`.

    Parameters
    ----------
    design : dict
        The Simulate page's design.
    route : str
        The resonator's component.
    f_min_ghz, f_max_ghz : float
        Search range (GHz).
    r_bend : float, optional
        Share of each bend counted as coupled line, as in ``chen_meander``.
    xsec_kw : dict, optional
        Cross-section settings (``xsec_settings``).
    progress : callable, optional
        ``progress(fraction, text)`` before each cross-section solve.

    Returns
    -------
    dict
        ``read_route``'s fields plus 'modes_ghz', 'length_um' (the model's total), 'unmeandered_f0_ghz', the lone CPW's
        'z0_single_ohm' and 'v_single_over_c', 'lines' (L and C per meter of the N-trace cross-section and of each
        connecting line) and 'mesh' {cuts} for the page.
    """
    kw = dict(xsec_kw or {})
    r = extract.read(design, route)
    m, prof = r['meander'], r['profile']
    say = progress or (lambda fraction, text: None)
    say(0.1, f'cross-section of {m.n} trace(s)')
    xs = xsec_mod.CrossSection([xsec_mod.Trace(i * m.s_um, m.w_um, m.g_um) for i in range(m.n)], **kw)
    res = xsec_mod.solve(xs)
    cache: dict = {}
    say(0.4, 'cross-section of the single CPW')
    xs1, res1 = _single(m.w_um, m.g_um, kw, cache)
    if m.n == 1:
        res = res1
    leads = []
    for k, (name, groups) in enumerate((('lead_in', prof['lead_in']), ('tail', prof['tail']))):
        lines = []
        for x in groups:
            _, rx = _single(x['w_um'], x['g_um'], kw, cache)
            lines.append(compose.Line(x['length_um'], float(rx.L[0, 0]), float(rx.C[0, 0])))
        leads.append(lines)
    say(0.8, 'resonances')
    meander = chen_meander.Meander(n=m.n, d_um=m.d_um, s_um=m.s_um, r_bend=r_bend, L=res.L, C=res.C,
                                   L1=float(res1.L[0, 0]), C1=float(res1.C[0, 0]), end=r['far'])
    comp = compose.Composite(meander, leads[0], leads[1])
    out = compose.run(comp, f_min_ghz, f_max_ghz)
    cuts = [_cut_row(0, xs, prof['cut_lines']['meander'], m.d_um, f'{m.n} traces: the coupled block')]
    if m.n > 1:
        cuts.append(_cut_row(1, xs1, prof['cut_lines']['single'], m.d_um, 'one trace: the connecting lines'))
    settings = dict(cuts[0]['views'][0]['settings'])
    return {'route': route, 'profile': prof, 'ends': r['ends'], 'far': r['far'], 'notes': r['notes'],
            'r_bend': r_bend, **out,
            'lines': {'L_nH_m': np.round(res.L * 1e9, 3).tolist(), 'C_pF_m': np.round(res.C * 1e12, 4).tolist(),
                      'L1_nH_m': round(meander.L1 * 1e9, 3), 'C1_pF_m': round(meander.C1 * 1e12, 4)},
            'mesh': {'cuts': cuts}, 'mesh_settings': settings}


def status() -> dict:
    """A copy of the job's state."""
    with _lock:
        return dict(_job)


def start(design: dict, model: dict, opts: dict) -> dict:
    """Start the estimate of one route as the background job.

    Parameters
    ----------
    design : dict
        The Simulate page's design.
    model : dict
        The model settings (``xsec_settings``).
    opts : dict
        ``route``, and optionally ``f_min_ghz``, ``f_max_ghz`` and ``r_bend``.

    Raises
    ------
    JobError
        When no route is given, Palace cannot run on this computer, or a job is already running.
    """
    route = str(opts.get('route') or '')
    if not route:
        raise JobError('Pick a resonator.')
    ok, detail = local.available()
    if not ok:
        raise JobError(f'Palace is not available on this computer, and the cross-sections need it: {detail}')
    with _lock:
        if _job['state'] == 'running':
            raise JobError('An estimate is already running: wait for it or cancel it.')
        _cancel.clear()
        _job.update(state='running', error=None, started=time.time(), finished=None, result=None, request=dict(opts),
                    progress={'fraction': 0.0, 'stage': 'Reading the route', 'route': route})
    threading.Thread(target=_scoped, args=(design, model, opts, route), daemon=True).start()
    return status()


def cancel() -> dict:
    """Stop the job at its next step; a Palace solve in progress is killed."""
    _cancel.set()
    with _lock:
        if _job['state'] == 'running' and _job.get('progress'):
            _job['progress'] = {**_job['progress'], 'stage': 'Stopping'}
    return status()


def _scoped(*args) -> None:
    """Run the work so that a Stop kills a Palace cross-section solve in progress."""
    with local.cancel_scope(_cancel):
        _work(*args)


@blas.one_thread  # many small dense solves: one BLAS thread
def _work(design: dict, model: dict, opts: dict, route: str) -> None:
    """The job's thread."""
    def progress(fraction, stage):
        if _cancel.is_set():
            raise Canceled()
        with _lock:
            _job['progress'] = {'fraction': round(fraction, 3), 'stage': stage, 'route': route}

    try:
        result = estimate(design, route, _opt(opts, 'f_min_ghz', DEFAULT_F_MIN_GHZ),
                          _opt(opts, 'f_max_ghz', DEFAULT_F_MAX_GHZ), r_bend=_opt(opts, 'r_bend', DEFAULT_R_BEND),
                          xsec_kw=xsec_settings(model), progress=progress)
        with _lock:
            _job.update(state='done', finished=time.time(), result=result, progress={'fraction': 1.0, 'stage': 'Done'})
    except Canceled:
        with _lock:
            _job.update(state='cancelled', finished=time.time(), error='Stopped.')
    except (extract.ExtractError, chen_meander.MeanderError) as exc:
        with _lock:
            _job.update(state='error', finished=time.time(), error=str(exc))
    except Exception as exc:  # noqa: BLE001 - reported to the page, not raised in a thread
        with _lock:
            if _cancel.is_set():
                _job.update(state='cancelled', finished=time.time(), error='Stopped.')
            else:
                _job.update(state='error', finished=time.time(),
                            error=f'{exc}\n{traceback.format_exc(limit=TRACEBACK_FRAMES)}')
