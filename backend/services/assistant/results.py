"""The assistant's tools on simulation results.

They read what the Results page reads (``backend/api/results.py``): the exports under ``<project>_results/native``,
with no Ansys needed. The results are made small enough for the model, with convergence and resonances instead of
every frequency point, and one trace at a time, resampled.
"""
from __future__ import annotations

import math

from fastapi import HTTPException

from backend.api import results as api
from backend.services import sim_jobs

# Floor for |S| before taking the logarithm, so an exact zero gives -240 dB instead of an error.
_MIN_MAGNITUDE = 1e-12
# Convergence rows and mesh-statistics rows kept from the end of each table.
_CONVERGENCE_ROWS = 12
_MESH_STATS_ROWS = 3
# Half-width of the neighborhood a resonance's prominence is measured against: at least this many points, or 1/50 of
# the trace.
_EXTREMA_MIN_WINDOW = 3
_EXTREMA_WINDOW_FRACTION = 50


def _call(fn, *args, **kw):
    """Call an API function, turning its HTTPException into a ValueError the tool reports."""
    try:
        return fn(*args, **kw)
    except HTTPException as exc:
        raise ValueError(exc.detail) from None


def results_index(aedt_path: str) -> dict:
    """Return the Results page's index of the exported designs and setups of a project."""
    return _call(api.index, aedt_path)


def _db(re: float, im: float) -> float:
    """Magnitude of a complex S-parameter in dB."""
    return 20 * math.log10(max(math.hypot(re, im), _MIN_MAGNITUDE))


def _extrema(freqs: list[float], db: list[float], min_depth_db: float = 3.0, limit: int = 12) -> list[dict]:
    """Return the dips and peaks of a trace, most prominent first.

    A local extremum counts when it stands out at least `min_depth_db` from the points around it on both sides.
    """
    found = []
    n = len(db)
    window = max(_EXTREMA_MIN_WINDOW, n // _EXTREMA_WINDOW_FRACTION)
    for i in range(1, n - 1):
        is_dip = db[i] < db[i - 1] and db[i] <= db[i + 1]
        is_peak = db[i] > db[i - 1] and db[i] >= db[i + 1]
        if not (is_dip or is_peak):
            continue
        around = db[max(0, i - window):i] + db[i + 1:i + 1 + window]
        if is_peak:
            depth = db[i] - min(around)
        else:
            depth = max(around) - db[i]
        if depth >= min_depth_db:
            found.append({'kind': 'peak' if is_peak else 'dip', 'f_ghz': round(freqs[i], 6), 'db': round(db[i], 2),
                          'prominence_db': round(depth, 2)})
    found.sort(key=lambda e: -e['prominence_db'])
    return found[:limit]


def _trace_summary(freqs: list[float], t: dict) -> dict:
    """A trace's minimum and maximum in dB, where they are, and its resonances."""
    # A non-finite point is stored as None; it is left out.
    points = [(f, _db(r, i)) for f, r, i in zip(freqs, t.get('re') or [], t.get('im') or [])
              if f is not None and r is not None and i is not None]
    if not points:
        return {'name': t.get('name'), 'points': 0}
    freqs, db = [f for f, _ in points], [d for _, d in points]
    k_min = min(range(len(db)), key=db.__getitem__)
    k_max = max(range(len(db)), key=db.__getitem__)
    return {'name': t.get('name'), 'min_db': round(db[k_min], 2), 'f_min_db_ghz': round(freqs[k_min], 6),
            'max_db': round(db[k_max], 2), 'f_max_db_ghz': round(freqs[k_max], 6), 'resonances': _extrema(freqs, db)}


def _sweep_summary(sweep: dict) -> dict:
    """A sweep's point count, frequency range and per-trace summaries."""
    freqs = sweep.get('freq_ghz') or []
    return {'sweep': sweep.get('name'), 'points': len(freqs), 'f_start_ghz': freqs[0] if freqs else None,
            'f_stop_ghz': freqs[-1] if freqs else None,
            'traces': [_trace_summary(freqs, t) for t in sweep.get('traces') or []]}


def results_setup(aedt_path: str, design: str, setup: str) -> dict:
    """Return a small summary of one setup's exported results.

    It holds the setup's identity, the last convergence passes, the last mesh statistics, the profile, and per sweep
    the frequency range and each trace's extremes and resonances.
    """
    results = _call(api.setup_results, aedt_path, design, setup)
    summary = {k: results.get(k) for k in ('design', 'setup', 'design_type', 'solution_type', 'exported_at', 'ports_only')
               if results.get(k) is not None}
    if results.get('errors'):
        summary['errors'] = results['errors']
    convergence = results.get('convergence') or {}
    if convergence.get('tables'):
        summary['convergence'] = [{'title': t.get('title'), 'columns': t.get('columns'),
                                   'rows': (t.get('rows') or [])[-_CONVERGENCE_ROWS:],
                                   'passes': len(t.get('rows') or [])} for t in convergence['tables']]
    if convergence.get('criteria'):
        summary['convergence_info'] = {'criteria': convergence['criteria']}
    stats = results.get('mesh_stats') or {}
    if stats.get('tables'):
        summary['mesh_stats'] = [{'columns': t.get('columns'), 'last_rows': (t.get('rows') or [])[-_MESH_STATS_ROWS:]}
                                 for t in stats['tables']]
    profile = results.get('profile') or {}
    if profile.get('tree'):
        summary['profile'] = [{'name': node.get('name'), **(node.get('props') or {})} for node in profile['tree']]
    sweeps = [_sweep_summary(sweep) for sweep in results.get('sparams') or []]
    if sweeps:
        summary['sparams'] = sweeps
    return summary


def _named(items: list[dict], name: str) -> dict | None:
    """The first item whose 'name' is `name`, or None."""
    return next((item for item in items if item.get('name') == name), None)


def sparam_trace(aedt_path: str, design: str, setup: str, sweep: str, trace: str, f_min_ghz: float | None = None,
                 f_max_ghz: float | None = None, points: int = 200) -> dict:
    """Return one S-parameter trace in dB and degrees, resampled to about `points` points.

    Parameters
    ----------
    f_min_ghz, f_max_ghz : float, optional
        Frequency range to keep (GHz).
    points : int
        Target number of points. The deepest dip and highest peak of the range are always kept, so the result may
        have a point or two more.

    Raises
    ------
    ValueError
        When the sweep or trace does not exist, or the results cannot be read.
    """
    results = _call(api.setup_results, aedt_path, design, setup)
    sweeps = results.get('sparams') or []
    found_sweep = _named(sweeps, sweep)
    if found_sweep is None:
        raise ValueError(f'No sweep {sweep!r}. Sweeps: {", ".join(x.get("name", "") for x in sweeps)}.')
    traces = found_sweep.get('traces') or []
    found_trace = _named(traces, trace)
    if found_trace is None:
        raise ValueError(f'No trace {trace!r}. Traces: {", ".join(x.get("name", "") for x in traces)}.')
    freqs = found_sweep.get('freq_ghz') or []
    real, imag = found_trace['re'], found_trace['im']
    keep = [i for i, f in enumerate(freqs)  # a non-finite point is stored as None and left out
            if f is not None and (f_min_ghz is None or f >= f_min_ghz) and (f_max_ghz is None or f <= f_max_ghz)
            and real[i] is not None and imag[i] is not None]
    if not keep:
        return {'trace': trace, 'points': 0}
    step = max(1, math.ceil(len(keep) / points))
    picked = keep[::step]
    db_by_index = {i: _db(real[i], imag[i]) for i in keep}
    for i in (min(keep, key=db_by_index.__getitem__), max(keep, key=db_by_index.__getitem__)):
        if i not in picked:
            picked.append(i)
    picked.sort()
    return {'trace': trace, 'sweep': sweep, 'points': len(picked),
            'f_ghz': [round(freqs[i], 6) for i in picked],
            'db': [round(db_by_index[i], 3) for i in picked],
            'phase_deg': [round(math.degrees(math.atan2(imag[i], real[i])), 2) for i in picked]}


def export_results(aedt_path: str, designs: list[str] | None = None) -> dict:
    """Start the background job that exports a project's results for the Results page.

    Raises
    ------
    ValueError
        When a job already runs or the settings are invalid.
    """
    try:
        job = sim_jobs.start_results(aedt_path, {'designs': designs, 'aedt_version': None})
    except (sim_jobs.JobBusy, sim_jobs.SettingsError) as exc:
        raise ValueError(str(exc)) from None
    return {'started': True, 'job_id': job.get('id'), 'status': job.get('status'),
            'note': 'Follow it with get_simulation_job (results_export); then read it with results_index / results_setup.'}
