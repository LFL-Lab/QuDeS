"""Modules > QCap capacitance: the Maxwell matrix of the nets around picked components of a Design-tab build, by QCap.

The build's conductors around the selection (``geometry.problem``) go to QCap as one GDS (``solve.py``). The answer is
the matrix of the app's nets with ground excluded. It comes with the junctions in the window (for the LOM under the
result), the substrate QCap was given, and notes where the layout leaves QCap's training range.
"""
from __future__ import annotations

import time
from typing import Any

from backend.services.qcap import geometry, layout, solve

METHODS = tuple(solve.MODELS)
ASSUMPTIONS = [
    'QCap: a coarse thin-film method of moments corrected by networks trained on the SQuADDS_PlanarCapacitance Ansys Q3D designs',
    'Trained on one chip face, 350 um silicon (eps_r 11.45), zero-thickness metal; other substrates re-solve the prior',
    'Junctions are open: the two sides of a junction are separate nets',
    'Only metal inside the window is included (the ground is clipped to it); other nets in it are held at 0 V',
]
_UM_PER_MM = 1000.0
# Keys of the solver's result that the estimate reports itself; the rest go under "details".
_TOP_LEVEL_KEYS = ('nets', 'matrix_fF', 'error_fF', 'seconds', 'mesh_settings')


class EstimateError(ValueError):
    """An estimate that cannot be made, with the reason the panel shows."""


def _nets_by_name(conductors) -> dict[str, dict]:
    """Return each net's components, whether it is selected, and the faces it is on, by net name."""
    by_name: dict[str, dict] = {}
    for conductor in conductors:
        entry = by_name.setdefault(conductor.name, {'name': conductor.name, 'components': [], 'selected': False,
                                                    'faces': []})
        entry['components'] = sorted(set(entry['components']) | set(conductor.components))
        entry['selected'] = entry['selected'] or conductor.selected
        if conductor.face not in entry['faces']:
            entry['faces'].append(conductor.face)
    return by_name


def estimate(design: dict, instances: list[str], method: str = 'qcap', margin_um: float = 200.0,
             eps: dict | None = None) -> dict[str, Any]:
    """Return the Maxwell capacitance matrix (fF) of the nets around the selected components, ground excluded.

    Parameters
    ----------
    design : dict
        The ``design`` of a Design-tab build result.
    instances : list of str
        The selected instance ids.
    method : str
        One of ``METHODS``.
    margin_um : float
        How far the window reaches past the selection on every side (um).
    eps : dict, optional
        Substrate permittivities that replace the design's (see ``geometry.problem``).

    Returns
    -------
    dict
        ``{method, nets: [{name, components, selected, faces}], matrix_fF, error_fF (None), junctions: [{name,
        component, nets, lj_nh}], stack, window_um, notes, assumptions, seconds, details: {qcap: {...}},
        mesh_settings}``.

    Raises
    ------
    EstimateError
        For an unknown method, an empty selection, a design not yet built, or a geometry or solver error.
    """
    if method not in METHODS:
        raise EstimateError(f'Unknown method {method!r}; one of {", ".join(METHODS)}')
    if not instances:
        raise EstimateError('Select one or more components first')
    if not design or not design.get('shapes'):
        raise EstimateError('Build the design first: there is no geometry yet')
    started = time.perf_counter()
    try:
        prob = geometry.problem(design, list(instances), float(margin_um), eps)
    except geometry.GeometryError as exc:
        raise EstimateError(str(exc)) from exc
    try:
        result = solve.solve(prob, method, _thickness_um(design, prob))
    except solve.QcapSolveError as exc:
        raise EstimateError(str(exc)) from exc
    by_name = _nets_by_name(prob.conductors)
    details = {key: value for key, value in result.items() if key not in _TOP_LEVEL_KEYS}
    junctions = [{'name': j.name, 'component': j.component, 'nets': j.nets, 'lj_nh': j.lj_nh} for j in prob.junctions]
    return {
        'method': method,
        'nets': [by_name[name] for name in result['nets']],
        'matrix_fF': result['matrix_fF'], 'error_fF': None,
        'junctions': junctions,
        'stack': {'faces': prob.stack.faces, 'eps_lower': prob.stack.eps_lo},
        'window_um': [round(v, 3) for v in prob.window],
        'notes': prob.notes + (result.get('qcap') or {}).get('notes', []),
        'assumptions': ASSUMPTIONS,
        'seconds': round(time.perf_counter() - started, 3),
        'details': details,
        'mesh_settings': {'method': method, **result.get('mesh_settings', {})},
    }


def _thickness_um(design: dict, prob) -> float:
    """Return the substrate thickness (um) of the chip on face 0.

    Chips give it in mm, as ``stack_sim`` reads it. When the design gives none, QCap's training substrate
    (``layout.TRAIN_THICKNESS_UM``) is used.
    """
    name = prob.face_chips.get(0)
    for chip in design.get('chips') or []:
        if chip.get('name', 'main') == name and chip.get('thickness'):
            return float(chip['thickness']) * _UM_PER_MM
    return layout.TRAIN_THICKNESS_UM
