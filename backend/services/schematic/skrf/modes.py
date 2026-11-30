"""Modes of a scikit-rf circuit as seen by one Josephson junction (black-box quantization of the linear schematic).

The junction (``jj`` or ``squid``) is taken out of the circuit and the admittance ``Y_env(f)`` of everything else
is read across its two terminals (the schematic's own ports are terminated in their impedance). The junction goes
back in as its linear model, ``Y_J = jωCj + 1/(jωLj)``, and the modes are where the total susceptance vanishes::

    Im[Y_env(f) + Y_J(f)] = 0 , rising with f.

At a mode ``f0`` of the parallel-resonance kind seen from the junction::

    C_eff = (1/2) d Im Y / dω          effective capacitance across the junction
    Q     = (ω/2) (d Im Y / dω) / Re Y
    φ_zpf² = 4 E_C / (h f0),  E_C = e² / (2 C_eff)       zero-point phase across the junction
    p     = (1/(ω² Lj)) / C_eff                          share of the mode's magnetic energy in the junction

and the first-order Kerr terms of the cosine expansion are ``α_m = -E_J φ_m⁴ / 2`` and ``χ_mn = -E_J φ_m² φ_n²``
(E_J = Φ0² / (4π² Lj)). For a lone transmon this is α = -E_C. Higher orders (charge dispersion, the full cosine)
are what the LOM tab's Fock-space diagonalization is for.
"""
from __future__ import annotations

import math

import numpy as np
import skrf as rf
from scipy import constants

from backend.services.schematic.common import GND, SchematicError
from backend.services.schematic.skrf import catalog, document, solve

GRID_POINTS = 2001     # points of the coarse scan for modes over the whole range
REFINE_POINTS = 41     # points of each finer scan round one mode
MAX_MODES = 12
_REFINE_PASSES = 4     # finer scans round each mode
_MIN_CONDUCTANCE = 1e-30   # S; below this a mode counts as lossless and gets no Q


def environment_admittance(doc: dict, comp: dict, freq: rf.Frequency) -> np.ndarray:
    """Return the admittance (S) of the circuit seen across the terminals of `comp`, with `comp` removed.

    A terminal on ground needs no probe, so a grounded junction is read with one probe and a floating one with two,
    whose differential impedance is taken.

    Raises
    ------
    SchematicError
        If both terminals of `comp` are on the same node.
    """
    nets = solve.net_map(doc)
    node_1, node_2 = nets[(comp['id'], '1')], nets[(comp['id'], '2')]
    ground = nets[GND]
    if node_1 == node_2:
        raise SchematicError(f"{comp['id']}: both terminals are on the same node", comp['id'])
    if node_1 == ground:
        probes = [(comp['id'], '2')]
    elif node_2 == ground:
        probes = [(comp['id'], '1')]
    else:
        probes = [(comp['id'], '1'), (comp['id'], '2')]
    built = solve.build(doc, freq, probes=probes, omit=comp['id'])
    s = solve.external_s(built)

    # S to Z, referred to the probes' reference impedance.
    z0 = solve.REF_Z0
    eye = np.eye(len(probes))
    z = np.full((len(s), len(probes), len(probes)), np.nan, dtype=complex)
    for k, s_k in enumerate(s):
        try:
            z[k] = z0 * np.linalg.solve(eye - s_k, eye + s_k)
        except np.linalg.LinAlgError:
            # An exact open circuit at this frequency has no finite impedance; the point stays NaN.
            pass
    if len(probes) == 1:
        z_across = z[:, 0, 0]
    else:
        z_across = z[:, 0, 0] + z[:, 1, 1] - z[:, 0, 1] - z[:, 1, 0]
    with np.errstate(all='ignore'):
        return 1 / z_across


def _crossings(b: np.ndarray) -> list[int]:
    """Indices i where the susceptance `b` rises through zero between samples i and i+1."""
    ok = np.isfinite(b[:-1]) & np.isfinite(b[1:])
    return [int(i) for i in np.nonzero(ok & (b[:-1] < 0) & (b[1:] >= 0))[0]]


def _refine(doc: dict, comp: dict, lo: float, hi: float) -> tuple[float, float, complex] | None:
    """Return the zero of the total susceptance in [lo, hi] Hz, refined on finer grids, as (f0, d ImY/dω, Y(f0)).

    Each pass scans the bracket around the previous crossing, widened by one sample on each side. The last pass is
    interpolated linearly. Returns None if a pass finds no crossing.
    """
    bracket = np.array([lo, hi])
    for _ in range(_REFINE_PASSES):
        grid = np.linspace(bracket[0], bracket[-1], REFINE_POINTS)
        freq = rf.Frequency.from_f(grid, unit='hz')
        omega = 2 * math.pi * grid
        y = environment_admittance(doc, comp, freq) + solve.junction_admittance(comp, omega)
        crossings = _crossings(y.imag)
        if not crossings:
            return None
        i = crossings[0]
        span = grid[i + 1] - grid[i]
        bracket = np.array([grid[i] - span, grid[i + 1] + span])
    i0, i1 = i, i + 1
    t = -y.imag[i0] / (y.imag[i1] - y.imag[i0])
    f0 = grid[i0] + t * (grid[i1] - grid[i0])
    y0 = y[i0] + t * (y[i1] - y[i0])
    slope = (y.imag[i1] - y.imag[i0]) / (2 * math.pi * (grid[i1] - grid[i0]))
    return float(f0), float(slope), complex(y0)


def junction_modes(doc: dict, component: str, *, start: float | None = None, stop: float | None = None) -> dict:
    """Return the modes of the circuit seen across junction `component`.

    Parameters
    ----------
    doc : dict
        The scikit-rf document.
    component : str
        Id of a ``jj`` or ``squid`` component.
    start, stop : float, optional
        Frequency range (Hz). The document's sweep gives what is not set.

    Returns
    -------
    dict
        The junction's ``lj_nh``, ``cj_ff`` and ``ej_ghz``, the ``range_ghz`` scanned, the ``modes`` (frequency, Q,
        effective capacitance, E_C, participation, zero-point phase and anharmonicity) and the ``cross_kerr_mhz``
        matrix.

    Raises
    ------
    SchematicError
        If `component` is not a junction, or a SQUID has no inductance at its flux.
    """
    doc = document.normalize(doc)
    comp = next((c for c in doc['components'] if c['id'] == component), None)
    if comp is None or comp['type'] not in catalog.JUNCTIONS:
        raise SchematicError(f'{component!r} is not a Josephson junction or SQUID', component)
    lj, cj = solve.junction_model(comp)
    if lj is None:
        raise SchematicError(f'{component} has no inductance at this flux (the SQUID is fully suppressed)', component)
    freq = solve.frequency(doc, start, stop, GRID_POINTS, 'linear')
    omega = 2 * math.pi * freq.f
    y_total = environment_admittance(doc, comp, freq) + solve.junction_admittance(comp, omega)
    e_j = (constants.hbar / (2 * constants.e)) ** 2 / lj / constants.h  # E_J / h, Hz
    modes = []
    for i in _crossings(y_total.imag)[:MAX_MODES]:
        refined = _refine(doc, comp, float(freq.f[i]), float(freq.f[i + 1]))
        if refined is None or refined[1] <= 0:
            continue
        f0, slope, y0 = refined
        c_eff = slope / 2
        e_c = constants.e ** 2 / (2 * c_eff) / constants.h  # E_C / h, Hz
        phi2 = 4 * e_c / f0
        conductance = y0.real
        if conductance > _MIN_CONDUCTANCE:
            q = (2 * math.pi * f0 * slope / 2) / conductance
        else:
            q = None
        modes.append({
            'f_ghz': f0 / 1e9,
            'q': q,
            'c_eff_ff': c_eff * 1e15,
            'ec_mhz': e_c / 1e6,
            'participation': min(1.0, (1 / ((2 * math.pi * f0) ** 2 * lj)) / c_eff),
            'phi_zpf': math.sqrt(phi2),
            'anharmonicity_mhz': -e_j * phi2 ** 2 / 2 / 1e6,
            '_phi2': phi2,
        })
    cross = [[-e_j * a['_phi2'] * b['_phi2'] / 1e6 for b in modes] for a in modes]
    for mode in modes:
        mode.pop('_phi2')
    return {
        'ok': True, 'component': component,
        'lj_nh': lj * 1e9, 'cj_ff': cj * 1e15, 'ej_ghz': e_j / 1e9,
        'range_ghz': [float(freq.f[0] / 1e9), float(freq.f[-1] / 1e9)],
        'modes': modes, 'cross_kerr_mhz': cross,
    }
