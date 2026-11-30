"""One dataset design solved by QCap (and QCap-Fast) beside its Ansys Q3D matrix (the dataset's label).

Nothing is fitted. QCap gets the design's GDS and the substrate of the Q3D run, and the matrices are compared entry by
entry on the signal nets. Ground is excluded because its row follows from the others by charge closure.

QCap's served model was trained on every labeled design, so on a dataset design it is in-sample. Its agreement with
Q3D there says how well it learned the data, not how it does on a new layout.
"""
from __future__ import annotations

import time

import numpy as np

from backend.services.qcap import dataset, host, layout

COUPLING_FLOOR_FF = 1.0  # couplings smaller than this are left out of the percentage summary (they are noise-level)
METHODS = ('qcap', 'qcap-fast')


class CompareError(ValueError):
    """The dataset's Q3D matrix and the design's layout disagree on the number of nets."""


def _signal(names: list[str], matrix) -> tuple[list[str], np.ndarray]:
    """Drop the ground net (always first) from a net list and its capacitance matrix."""
    full = np.asarray(matrix, float)
    return list(names[1:]), full[1:, 1:]


def _summary(ref: np.ndarray, got: np.ndarray) -> dict:
    """How far ``got`` is from ``ref``.

    Returns
    -------
    dict
        The largest and median absolute relative difference in % of the diagonal and of the couplings of at least
        ``COUPLING_FLOOR_FF`` (None when there are none), and the mean and largest absolute difference in fF over the
        upper triangle.
    """
    n = ref.shape[0]
    diag = [abs(got[i, i] / ref[i, i] - 1) * 100 for i in range(n) if ref[i, i]]
    couplings = [abs(got[i, j] / ref[i, j] - 1) * 100
                 for i in range(n) for j in range(i + 1, n) if abs(ref[i, j]) >= COUPLING_FLOOR_FF]
    upper = np.triu_indices(n)
    return {
        'diag_max_pct': round(max(diag), 3) if diag else None,
        'diag_median_pct': round(float(np.median(diag)), 3) if diag else None,
        'coupling_max_pct': round(max(couplings), 3) if couplings else None,
        'coupling_median_pct': round(float(np.median(couplings)), 3) if couplings else None,
        'mae_fF': round(float(np.mean(np.abs(got[upper] - ref[upper]))), 4),
        'max_abs_fF': round(float(np.max(np.abs(got[upper] - ref[upper]))), 4),
    }


def _qcap_results(methods, gds, eps_r: float, thickness: float, n: int) -> dict:
    """Run each requested QCap model (``METHODS``) on the GDS; an error entry for a model that fails."""
    results = {}
    for method in [x for x in methods if x in METHODS]:
        t0 = time.perf_counter()
        try:
            prediction = host.predict(str(gds), method, eps_r, thickness)
        except host.QcapInputError as exc:
            results[method] = {'error': str(exc)}
            continue
        if len(prediction['names']) != n + 1:
            results[method] = {'error': f'QCap read {len(prediction["names"]) - 1} conductors, the app {n}'}
            continue
        results[method] = {'matrix_fF': _signal(prediction['names'], prediction['matrix_fF'])[1],
                           'seconds': round(time.perf_counter() - t0, 3),
                           'warnings': prediction.get('warnings') or [], 'cached': prediction.get('cached'),
                           'timing_s': prediction.get('timing_s')}
    return results


def compare(design_id: str, methods=('qcap',)) -> dict:
    """Solve one dataset design with QCap and compare it with its Q3D matrix.

    Parameters
    ----------
    design_id : str
        The dataset design.
    methods : sequence of str
        Any of ``METHODS``. Other names are ignored.

    Returns
    -------
    dict
        ``design``, ``simulation``, ``nets`` (signal nets in the dataset's names), ``q3d`` (signal block in fF or None),
        ``results`` (per method: ``matrix_fF``, ``seconds``, ``vs_q3d`` and method details, or ``error``), ``vs``
        (QCap-Fast against QCap when both ran), ``notes`` and ``coupling_floor_fF``.

    Raises
    ------
    CompareError
        If the Q3D matrix has a different number of nets than the layout.
    """
    info = dataset.design(design_id, with_layout=False)
    q3d = info['q3d']
    sim = info['simulation'] or {}
    eps_r = float(sim.get('eps_r') or layout.TRAIN_EPS_R)
    thickness = float(sim.get('substrate_um') or layout.TRAIN_THICKNESS_UM)
    gds = dataset.gds_path(design_id)
    _, bodies = layout.read_gds(gds)
    n = len(bodies)
    names = list(info['design'].get('net_order') or [])
    if len(names) != n + 1:
        names = ['G'] + [f'C{i + 1}' for i in range(n)]
    notes = []
    if q3d is not None and len(q3d['names']) != n + 1:
        raise CompareError(f'The Q3D matrix has {len(q3d["names"])} nets, the layout {n + 1}')

    results: dict = _qcap_results(methods, gds, eps_r, thickness, n)

    ref = _signal(q3d['names'], q3d['matrix_fF'])[1] if q3d is not None else None
    for result in results.values():
        if 'matrix_fF' in result:
            if ref is not None:
                result['vs_q3d'] = _summary(ref, result['matrix_fF'])
            result['matrix_fF'] = np.asarray(result['matrix_fF']).tolist()
    vs = {}
    if all('matrix_fF' in results.get(method, {}) for method in METHODS):
        vs['qcap_fast_vs_qcap'] = _summary(np.asarray(results['qcap']['matrix_fF']),
                                           np.asarray(results['qcap-fast']['matrix_fF']))

    if q3d is None:
        notes.append('The dataset holds no Q3D matrix for this design (a held-out test design): QCap only')
    if info['design'].get('split') in ('train', 'val', 'test') and q3d is not None:
        notes.append('QCap was trained on every labeled design, this one included: its match to Q3D here is in-sample')
    notes.append(f'Q3D: {sim.get("substrate_um") or "?"} um {sim.get("substrate_material") or "substrate"} '
                 f'(eps_r {eps_r:g}), {sim.get("metal_model") or "sheet"} metal; QCap: the same substrate')
    return {
        'design': info['design'], 'simulation': sim, 'nets': names[1:],
        'q3d': ref.tolist() if ref is not None else None, 'results': results, 'vs': vs, 'notes': notes,
        'coupling_floor_fF': COUPLING_FLOOR_FF,
    }
