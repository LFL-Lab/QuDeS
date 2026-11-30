"""QCap on the app's conductors.

A Problem from geometry.py goes in, and the Maxwell matrix of its nets comes out, with ground excluded.
"""
from __future__ import annotations

import tempfile
import time
from pathlib import Path

import numpy as np

from backend.services import app_paths
from backend.services.qcap.geometry import GROUND, Problem
from backend.services.qcap import host, layout

MODELS = {'qcap': 'qcap', 'qcap-fast': 'qcap-fast'}


class QcapSolveError(ValueError):
    """QCap could not solve the layout: an unknown model, a layout it cannot take, or a result that does not fit it."""


def ground_rim(prob: Problem) -> tuple[bool, float]:
    """Whether the ground closes around the selected conductors, and how much ground lies beyond.

    Returns
    -------
    tuple
        ``(enclosed, rim)``. ``enclosed`` is True when a hole of the window's ground holds the selected conductors.
        ``rim`` is the narrowest strip of ground from those pockets to the window's edge, in um (0 when not enclosed).

    Notes
    -----
    QCap's correction reads the shape of the ground around the conductors, and its training layouts had the
    conductors in a closed pocket of ground. A window that cuts through the pocket is outside that, and QCap may read
    low there. A thin ring of ground beyond the pocket also makes the estimate less reliable; the rim is reported
    so that the reader can judge it, and no threshold is applied.
    """
    from shapely.geometry import Polygon
    from shapely.ops import unary_union

    selected = [c for c in prob.conductors if c.selected]
    holes = []
    for conductor in prob.conductors:
        if not conductor.ground:
            continue
        for polygon in conductor.polygons():
            for ring in polygon.interiors:
                hole = Polygon(ring)
                if any(hole.contains(s.geom.representative_point()) for s in selected):
                    holes.append(hole)
    if not holes:
        return False, 0.0
    hx0, hy0, hx1, hy1 = unary_union(holes).bounds
    x0, y0, x1, y1 = prob.window
    return True, float(min(hx0 - x0, hy0 - y0, x1 - hx1, y1 - hy1))


def range_notes(prob: Problem, eps_r: float, thickness_um: float) -> list[str]:
    """Notes on where this layout sits against what QCap was trained on.

    The network's own checks come back separately, as warnings.
    """
    notes = []
    enclosed, rim = ground_rim(prob)
    if not enclosed:
        notes.append('The window cuts through the ground pocket around the selection: QCap was trained on conductors '
                     'in closed pockets and may read low here. '
                     'Widen the margin until the ground closes around the selection.')
    n_signals = sum(1 for c in prob.nets if c != GROUND)
    if n_signals > layout.VALIDATED_SIGNALS:
        notes.append(f'{n_signals} conductors besides ground: the limit is {layout.VALIDATED_SIGNALS}, '
                     'the most the training layouts had')
    if abs(eps_r - layout.TRAIN_EPS_R) > 1e-6 or abs(thickness_um - layout.TRAIN_THICKNESS_UM) > 1e-6:
        notes.append(f'Substrate eps_r {eps_r:g}, {thickness_um:g} um: QCap was trained on 11.45 and 350 um and '
                     'solves its physics prior at this stack; results are less certain outside the training substrate')
    return notes


def _predict(prob: Problem, model: str, eps_r: float, thickness_um: float) -> dict:
    """Write the Problem to a temporary QCap GDS and run the worker on it."""
    tmp_root = app_paths.temp_dir()
    tmp_root.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=tmp_root, prefix='qcap_') as folder:
        gds = Path(folder) / 'layout.gds'
        try:
            layout.problem_to_gds(prob, gds)
        except layout.QcapLayoutError as exc:
            raise QcapSolveError(str(exc)) from exc
        try:
            return host.predict(str(gds), model, eps_r, thickness_um)
        except host.QcapInputError as exc:
            raise QcapSolveError(str(exc)) from exc


def solve(prob: Problem, method: str = 'qcap', thickness_um: float = layout.TRAIN_THICKNESS_UM) -> dict:
    """QCap's capacitance matrix of the problem's nets, ground excluded.

    Parameters
    ----------
    prob : Problem
        The layout, one chip face. Its lower permittivity is the substrate's.
    method : str
        'qcap' or 'qcap-fast'.
    thickness_um : float
        Substrate thickness, in um.

    Returns
    -------
    dict
        ``nets``, ``matrix_fF``, ``error_fF`` (always None), ``qcap`` (model details, warnings and range notes),
        ``mesh_settings`` and ``seconds``.

    Raises
    ------
    QcapSolveError
        For an unknown model, a layout QCap cannot take, or bodies that do not map onto the layout's nets.
    """
    if method not in MODELS:
        raise QcapSolveError(f'Unknown QCap model {method!r}')
    t0 = time.perf_counter()
    eps_r = float(prob.stack.eps_lo)
    prediction = _predict(prob, MODELS[method], eps_r, float(thickness_um))
    try:
        body_nets = layout.assign_bodies([tuple(p) for p in prediction['points']], prob)
        nets, full = layout.merge_bodies(np.asarray(prediction['matrix_fF']), body_nets)
    except layout.QcapLayoutError as exc:
        raise QcapSolveError(str(exc)) from exc
    order = [n for n in prob.nets if n != GROUND]
    idx = [nets.index(n) for n in order]
    matrix = full[np.ix_(idx, idx)]
    split = sorted({n for n in body_nets if body_nets.count(n) > 1})
    notes = range_notes(prob, eps_r, float(thickness_um))
    enclosed, rim = ground_rim(prob)
    ground = {'enclosed': enclosed, 'rim_um': round(rim, 3) if enclosed else None,
              'note': notes[0] if notes and not enclosed else None}
    if split:
        notes.append(f'{", ".join(split)}: cut into separate pieces by the window; QCap solved the pieces as nets '
                     'and they were joined (rows and columns added)')
    return {
        'nets': order, 'matrix_fF': matrix.tolist(), 'error_fF': None,
        'qcap': {'model': prediction.get('model'), 'title': prediction.get('title'),
                 'warnings': prediction.get('warnings') or [], 'checks': prediction.get('checks'),
                 'timing_s': prediction.get('timing_s'), 'cached': prediction.get('cached'),
                 'substrate': {'eps_r': eps_r, 'thickness_um': float(thickness_um)}, 'notes': notes,
                 'bodies': len(body_nets), 'min_gap_um': prediction.get('min_gap_um'), 'ground': ground},
        'mesh_settings': {'model': prediction.get('model'), 'eps_r': eps_r, 'thickness_um': float(thickness_um),
                          'window_um': [round(v, 3) for v in prob.window]},
        'seconds': round(time.perf_counter() - t0, 3),
    }
