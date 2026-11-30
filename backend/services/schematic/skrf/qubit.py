"""A scikit-rf circuit as a transmon coupled to oscillators, for the scqubits engine.

This is the series Foster form of what one Josephson junction sees. The junction's inductance is taken out, its
capacitance Cj stays in, and the impedance ``Z_env(ω)`` of the rest is read across its terminals, with the
schematic's own ports terminated in their impedance. With no DC path across the junction it is a series Foster
network, a capacitor in series with parallel LC sections::

    Z_env(s) = 1/(s C0) + Σ_k  1 / (s C_k + 1/(s L_k))

The poles ω_k are the circuit's modes with the junction open, here the resonators' bare frequencies, and
``C_k = (1/2) d Im Y_env / dω`` at each. C0 is what is left at low frequency after the sections found are taken out.
It comes from fitting ``-1/(ωC0) + ωL_rest`` at two frequencies well below the first pole. L_rest, the sections above
the range in series, is reported but not modeled. The junction across this network gives exactly, with Q_J the
junction's charge::

    H = Q_J² / (2 C_Σ) - E_J cos φ + Σ_k ħω_k a_k†a_k + Σ_k (Q_J Q_k / C_k)
    1/C_Σ = 1/C0 + Σ_k 1/C_k ,   E_C = e² / (2 C_Σ) ,   g_k = 2e Q_zpf,k / (C_k h) ,   Q_zpf,k = √(ħ ω_k C_k / 2)

That is a scqubits Transmon (E_J, E_C) and Oscillators (ω_k) coupled by g_k n (a_k + a_k†). Each oscillator's phase
is free, since i(a† - a) and a + a† give the same spectrum. The modes' loss, Re Y_env at the pole, is reported as Q_k
and κ_k.
"""
from __future__ import annotations

import math

import numpy as np
import skrf as rf
from scipy import constants

from backend.services.schematic.common import SchematicError
from backend.services.schematic.skrf import catalog, document, modes, solve

GRID_POINTS = 4001
LOW_GHZ = 0.05  # the pole search starts here, so every section below the top of the range is found and kept
MAX_OSCILLATORS = 8
E, H, HBAR = constants.e, constants.h, constants.hbar

_POLE_PASSES = 5            # finer scans round each pole
_MIN_CONDUCTANCE = 1e-30    # S; below this a section counts as lossless and gets no Q
_TRANSMON_DIM = 6
# Truncated dimension of each oscillator by the number of oscillators, so the product stays a few thousand.
_OSCILLATOR_DIMS = {0: 2, 1: 10, 2: 8, 3: 6, 4: 5, 5: 4}
_OSCILLATOR_DIM_MANY = 3


def _y_env(doc: dict, comp: dict, f: np.ndarray) -> np.ndarray:
    """Y across the junction without its inductance, with Cj kept."""
    freq = rf.Frequency.from_f(f, unit='hz')
    _, cj = solve.junction_model(comp)
    return modes.environment_admittance(doc, comp, freq) + 1j * 2 * math.pi * f * cj


def _pole(doc: dict, comp: dict, lo: float, hi: float) -> tuple[float, float, complex] | None:
    """A zero of Im Y_env (a pole of Z_env) in [lo, hi] Hz, refined, as (f_k, d Im Y / dω, Y(f_k))."""
    bracket = np.array([lo, hi])
    for _ in range(_POLE_PASSES):
        grid = np.linspace(bracket[0], bracket[-1], modes.REFINE_POINTS)
        y = _y_env(doc, comp, grid)
        crossings = modes._crossings(y.imag)  # pylint: disable=protected-access
        if not crossings:
            return None
        i = crossings[0]
        span = grid[i + 1] - grid[i]
        bracket = np.array([grid[i] - span, grid[i + 1] + span])
    t = -y.imag[i] / (y.imag[i + 1] - y.imag[i])
    f_pole = float(grid[i] + t * span)
    slope = float((y.imag[i + 1] - y.imag[i]) / (2 * math.pi * span))
    y_pole = complex(y[i] + t * (y[i + 1] - y[i]))
    return f_pole, slope, y_pole


def _sections(doc: dict, comp: dict, grid: np.ndarray) -> list[dict]:
    """The parallel LC sections of Z_env, one per rising zero of Im Y_env on `grid` Hz."""
    y = _y_env(doc, comp, grid)
    sections = []
    for i in modes._crossings(y.imag):  # pylint: disable=protected-access
        found = _pole(doc, comp, float(grid[i]), float(grid[i + 1]))
        if found is None or found[1] <= 0:
            continue
        f_k, slope, y_k = found
        c_k = slope / 2
        w_k = 2 * math.pi * f_k
        if y_k.real > _MIN_CONDUCTANCE:
            q = w_k * c_k / y_k.real
        else:
            q = None
        sections.append({'f': f_k, 'c': c_k, 'l': 1 / (w_k ** 2 * c_k), 'q': q})
    return sections


def _low_frequency_rest(doc: dict, comp: dict, sections: list[dict], top: float) -> tuple[float, float]:
    """Fit what is left of Z_env at low frequency as ``-a/ω + b ω``, returning (a = 1/C0, b = L_rest).

    The fit uses two frequencies well below the first section, after each section's own reactance is taken out.
    """
    if sections:
        first = sections[0]['f']
    else:
        first = top
    f_low = np.array([first / 8, first / 4])
    w_low = 2 * math.pi * f_low
    x = (1 / _y_env(doc, comp, f_low)).imag
    for section in sections:
        # Minus the section's own reactance, -1/(ωC - 1/(ωL)).
        x = x + 1 / (w_low * section['c'] - 1 / (w_low * section['l']))
    m = np.array([[-1 / w_low[0], w_low[0]], [-1 / w_low[1], w_low[1]]])
    a, l_rest = np.linalg.solve(m, x)
    return a, l_rest


def foster(doc: dict, component: str, *, stop: float | None = None) -> dict:
    """Return the transmon and its oscillators as junction `component` sees the circuit.

    Parameters
    ----------
    doc : dict
        The scikit-rf document.
    component : str
        Id of a ``jj`` or ``squid`` component.
    stop : float, optional
        Top of the pole search (Hz). The document's sweep gives it when not set.

    Returns
    -------
    dict
        E_J, E_C, C0, C_Σ and L_rest of the transmon, and per oscillator its frequency, C, L, Q, κ and coupling g.

    Raises
    ------
    SchematicError
        If `component` is not a junction, a SQUID has no inductance at its flux, there are more than
        ``MAX_OSCILLATORS`` modes, or the junction sees a DC path or no capacitance.
    """
    doc = document.normalize(doc)
    comp = next((c for c in doc['components'] if c['id'] == component), None)
    if comp is None or comp['type'] not in catalog.JUNCTIONS:
        raise SchematicError(f'{component!r} is not a Josephson junction or SQUID', component)
    lj, cj = solve.junction_model(comp)
    if lj is None:
        raise SchematicError(f'{component} has no inductance at this flux (the SQUID is fully suppressed)', component)
    if stop is not None:
        top = stop
    else:
        top = float(solve.frequency(doc).f[-1])

    grid = np.linspace(LOW_GHZ * 1e9, top, GRID_POINTS)
    sections = _sections(doc, comp, grid)
    if len(sections) > MAX_OSCILLATORS:
        raise SchematicError(f'{len(sections)} modes below {top / 1e9:g} GHz; at most {MAX_OSCILLATORS} can be '
                             f'modeled - lower the top of the range')

    a, l_rest = _low_frequency_rest(doc, comp, sections, top)
    if not np.isfinite(a) or a <= 0:
        raise SchematicError(f'{component} sees a DC path (an inductive shunt) or no capacitance across it: '
                             'this is not a transmon, and only a transmon is modeled', component)
    c0 = 1 / a
    inv_c = 1 / c0 + sum(1 / s['c'] for s in sections)
    e_c = E ** 2 / 2 * inv_c / H
    e_j = (HBAR / (2 * E)) ** 2 / lj / H

    oscillators = []
    for k, section in enumerate(sections):
        w_k = 2 * math.pi * section['f']
        q_zpf = math.sqrt(HBAR * w_k * section['c'] / 2)
        if section['q']:
            kappa_khz = section['f'] / section['q'] / 1e3
        else:
            kappa_khz = None
        oscillators.append({
            'id': f'R{k + 1}',
            'f_ghz': section['f'] / 1e9,
            'c_ff': section['c'] * 1e15,
            'l_nh': section['l'] * 1e9,
            'q': section['q'],
            'kappa_khz': kappa_khz,
            'g_mhz': 2 * E * q_zpf / section['c'] / H / 1e6,
        })
    return {
        'ok': True,
        'component': component,
        'lj_nh': lj * 1e9,
        'cj_ff': cj * 1e15,
        'ej_ghz': e_j / 1e9,
        'ec_ghz': e_c / 1e9,
        'c0_ff': c0 * 1e15,
        'c_sigma_ff': 1 / inv_c * 1e15,
        'l_rest_nh': float(l_rest) * 1e9,
        'top_ghz': top / 1e9,
        'oscillators': oscillators,
    }


def _dims(n: int) -> tuple[int, int]:
    """(transmon, oscillator) truncated dimensions for a transmon and `n` oscillators."""
    oscillator_dim = _OSCILLATOR_DIMS.get(n, _OSCILLATOR_DIM_MANY)
    return _TRANSMON_DIM, oscillator_dim


def _part(component_id, type_, x, y, **params) -> dict:
    """A placed scqubits component with its parameters as text."""
    return {'id': component_id, 'type': type_, 'x': x, 'y': y, 'rotation': 0, 'mirror': False,
            'params': {k: str(v) for k, v in params.items()}}


def _wire(wire_id, comp_a, terminal_a, comp_b, terminal_b) -> dict:
    return {'id': wire_id, 'a': {'component': comp_a, 'terminal': terminal_a},
            'b': {'component': comp_b, 'terminal': terminal_b}, 'route': 'hv'}


def scq_document(model: dict, name: str) -> dict:
    """Return the scqubits engine's document of a ``foster`` result.

    It holds a Transmon, an Oscillator per section, and a coupling n (a + a†) between the transmon and each.
    """
    transmon_dim, oscillator_dim = _dims(len(model['oscillators']))
    components = [_part('Q1', 'transmon', 160, 240, EJ=f"{model['ej_ghz']:.6g}", EC=f"{model['ec_ghz']:.6g}",
                        ng='0.0', ncut='30', truncated_dim=transmon_dim)]
    wires = []
    for k, oscillator in enumerate(model['oscillators']):
        x = 480 + 200 * k
        coupling_id = f'g{k + 1}'
        components.append(_part(oscillator['id'], 'oscillator', x, 80, E_osc=f"{oscillator['f_ghz']:.9g}",
                                l_osc='1', truncated_dim=oscillator_dim))
        components.append(_part(coupling_id, 'coupling', x, 240, g=f"{oscillator['g_mhz'] / 1e3:.6g}",
                                mode='product', op1='n_operator', op2='a_plus_adag', add_hc='no'))
        wires += [_wire(f'w{2 * k + 1}', 'Q1', 'l', coupling_id, '1'),
                  _wire(f'w{2 * k + 2}', coupling_id, '2', oscillator['id'], 'l')]
    return {'engine': 'scq', 'name': name, 'settings': {'diag': 'default'}, 'components': components, 'wires': wires}


def summary(model: dict, scq_doc: dict) -> dict:
    """Return the qubit as scqubits finds it in `scq_doc`.

    Returns
    -------
    dict
        ``f01_ghz``, ``alpha_mhz``, and per oscillator its dressed frequency with the qubit in ``|0>`` and ``|1>``, the
        dispersive shift ``chi_mhz`` and the Lamb shift ``lamb_mhz``.

    Raises
    ------
    SchematicError
        If scqubits cannot label the dressed states.

    Notes
    -----
    chi = ``f_r|1 - f_r|0`` is the full splitting. This is the chi of H = (chi/2) a†a σz. In the convention H = chi a†a σz (no 1/2), whose splitting is 2 chi, the value is chi/2.
    """
    from backend.services.schematic.scq import document as scq_document_module  # pylint: disable=import-outside-toplevel
    from backend.services.schematic.scq import model as scq_model  # pylint: disable=import-outside-toplevel
    from backend.services.schematic.scq import runtime  # pylint: disable=import-outside-toplevel

    with runtime.locked():
        built = scq_model.build(scq_document_module.normalize(scq_doc))
        n = len(model['oscillators'])
        if built.hs is None:
            # No oscillators: the transmon alone.
            evals = built.subs[0].obj.eigenvals(3)
            evals = evals - evals[0]
            return {'f01_ghz': float(evals[1]), 'alpha_mhz': float(evals[2] - 2 * evals[1]) * 1e3, 'oscillators': []}
        hilbert_space = built.hs
        hilbert_space.generate_lookup()

        def energy(qubit_level, excited_oscillator=None):
            """Dressed energy (GHz) of the state with the qubit in `qubit_level` and one oscillator excited."""
            bare = [qubit_level] + [0] * n
            if excited_oscillator is not None:
                bare[excited_oscillator + 1] = 1
            value = hilbert_space.energy_by_bare_index(tuple(bare))
            if value is None or not np.isfinite(value):
                raise SchematicError('scqubits could not label the dressed states (a resonator too close to the qubit?)')
            return float(value)

        f01 = energy(1) - energy(0)
        result = {'f01_ghz': f01, 'alpha_mhz': (energy(2) - energy(0) - 2 * f01) * 1e3, 'oscillators': []}
        for k, oscillator in enumerate(model['oscillators']):
            r0, r1 = energy(0, k) - energy(0), energy(1, k) - energy(1)
            result['oscillators'].append({'id': oscillator['id'], 'f0_ghz': r0, 'f1_ghz': r1,
                                          'chi_mhz': (r1 - r0) * 1e3, 'lamb_mhz': (r0 - oscillator['f_ghz']) * 1e3})
    return result
