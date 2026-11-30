"""Harmonic balance of the JosephsonCircuits engine's circuit.

The solve runs in JosephsonCircuits.jl, driven by worker.py and jc_worker.jl. The junctions are taken as they are, a
nonlinear inductor ``Lj / cos(phi)``. The package finds the steady state of the circuit under strong pump tones by
harmonic balance and then linearizes around it. That gives what a parametric amplifier needs and a linear solver
cannot:

- the gain and the frequency conversion (signal to idler and so on) of every port pair;
- the quantum efficiency and the commutation check, which tell whether the answer is a physical amplifier;
- the phase the pump drives across each junction, which tells how close it is to the nonlinearity;
- the response with no pump at all (the linear circuit).

Notes
-----
The drive is a port current. A pump tone of ``P`` dBm available from a port of impedance ``Z0`` is the Norton current
of peak amplitude ``I = sqrt(8 P / Z0)`` across the port, and the DC bias is a zero-frequency current into a port.
The package works with two-sided phasors, ``x(t) = X exp(jwt) + conj(X) exp(-jwt)``, so a tone's source value is
``I / 2`` and the phase it reports across a junction is half the peak swing (``2 |X|`` is reported here). The two
engines' harmonic balance agree on the same circuit (see backend/tests/unit/test_schematic_jc_hb.py).
"""
from __future__ import annotations

import math

import numpy as np

from backend.services.schematic.common import SchematicError
from backend.services.schematic.jc import document, netlist, worker

MAX_PUMP_SWEEP_POINTS = 81

_MILLIWATT = 1e-3  # W per mW, for dBm
# Newton iteration limits handed to the package's harmonic-balance solver.
_HB_ITERATIONS = 1000
_HB_FTOL = 1e-8


def sources(setup: netlist.HbSetup, ports: list[dict],
            dbm_override: dict[int, float] | None = None) -> tuple[list[dict], list[dict]]:
    """Return the package's current sources and a per-tone summary.

    Parameters
    ----------
    setup : netlist.HbSetup
        The parsed harmonic-balance setup.
    ports : list of dict
        The ports of the translated circuit, in port-number order, with their ``z0`` in ohm.
    dbm_override : dict, optional
        Pump tone index (0-based) -> available power in dBm, replacing the setup's.

    Returns
    -------
    sources : list of dict
        The pump currents as the Norton equivalents of the available power, as the package's two-sided phasor
        (half the peak current, in A). With three-wave mixing a DC source follows.
    summary : list of dict
        Per pump tone: ``freq_ghz``, ``port``, ``dbm`` and the peak current ``current_ua``.
    """
    tones = setup.tones
    overrides = dbm_override or {}
    package_sources, summary = [], []
    for tone, pump in enumerate(setup.pumps):
        dbm = overrides.get(tone, pump['dbm'])
        z0 = ports[pump['port'] - 1]['z0']
        peak_amps = math.sqrt(8 * _MILLIWATT * 10 ** (dbm / 10) / z0)
        mode = [1 if i == tone else 0 for i in range(tones)]
        package_sources.append({'mode': mode, 'port': pump['port'], 'current': peak_amps / 2})
        summary.append({'freq_ghz': pump['hz'] / 1e9, 'port': pump['port'], 'dbm': dbm,
                        'current_ua': peak_amps * 1e6})
    # With DC in the problem the DC term is there even when the bias current is zero.
    if setup.mixing == 'both':
        package_sources.append({'mode': [0] * tones, 'port': setup.dc_port, 'current': setup.dc_a})
    return package_sources, summary


def _value(v):
    """A netlist value as JSON: a complex one as {re, im}, which the worker turns back into a Julia complex."""
    if isinstance(v, complex):
        return {'re': v.real, 'im': v.imag}
    return v


def payload(tr: netlist.Translation, setup: netlist.HbSetup, signal_hz, srcs) -> dict:
    """Return the worker request that solves circuit `tr` at the signal frequencies `signal_hz` (Hz)."""
    mixing = setup.mixing
    return {
        'kind': 'solve', 'circuit': [[*row[:3], _value(row[3])] for row in tr.circuit], 'nports': tr.nports,
        'signal_hz': [float(f) for f in signal_hz],
        'pump_hz': [pump['hz'] for pump in setup.pumps], 'sources': srcs,
        'npump': [setup.npump] * setup.tones, 'nmod': [setup.nmod] * setup.tones,
        'dc': mixing == 'both', 'threewave': mixing == 'both', 'fourwave': True,
        'iterations': _HB_ITERATIONS, 'ftol': _HB_FTOL,
        'junctions': [{'name': j['name'], 'a': j['a'], 'b': j['b']} for j in tr.junctions],
    }


def run(req: dict) -> dict:
    """Send `req` to the Julia worker and return its answer.

    Raises
    ------
    SchematicError
        If the worker reports a failure.
    """
    answer = worker.request(req)
    if not answer.get('ok'):
        raise SchematicError(f"JosephsonCircuits.jl: {answer.get('error', 'failed')}")
    return answer


def need_julia() -> None:
    """Raise SchematicError, with the reason, if Julia with JosephsonCircuits is not available."""
    status = worker.status()
    if not status['available']:
        raise SchematicError(status['note'])


def _nports(doc: dict) -> int:
    """Number of port components in the document."""
    return len([c for c in doc['components'] if c['type'] == 'port'])


def _drive_by_component(tr: netlist.Translation, drive: list[dict]) -> list[dict]:
    """The pump phase across each component; a SQUID's two junctions share one phase, so it is listed once."""
    by_component: dict[str, dict] = {}
    for junction in drive:
        component_id = next((q['id'] for q in tr.junctions if q['name'] == junction['name']), junction['name'])
        by_component.setdefault(component_id, {**junction, 'id': component_id})
    return list(by_component.values())


def solve_hb(doc: dict) -> dict:
    """Return the harmonic-balance S-parameters over the signal sweep.

    With no pump tone this is the linear solve of the circuit.

    Raises
    ------
    SchematicError
        If the document is invalid, Julia is missing, or the solve fails.
    """
    doc = document.normalize(doc)
    need_julia()
    setup = netlist.parse_setup(doc, _nports(doc))
    tr = netlist.translate(doc, setup)
    package_sources, summary = sources(setup, tr.ports)
    answer = run(payload(tr, setup, setup.signal_hz, package_sources))
    return {
        'ok': True,
        'engine': 'jc',
        'freq_ghz': (setup.signal_hz / 1e9).tolist(),
        'ports': tr.ports,
        'pumped': answer['pumped'],
        'pumps': summary,
        'modes': answer['modes'], 'signal_mode': answer['signal_mode'],
        's_re': answer['s_re'], 's_im': answer['s_im'],
        'conversion': answer['conversion'],
        'qe': answer.get('qe'), 'cm': answer.get('cm'),
        'junction_drive': _drive_by_component(tr, answer.get('junction_drive', [])),
        'warnings': tr.warnings,
        'version': worker.info().get('version'),
    }


def pump_sweep(doc: dict, start_dbm: float, stop_dbm: float, points: int, signal_ghz: float | None = None,
               tone: int = 1) -> dict:
    """Return the S-parameters at one signal frequency against the power of one pump tone.

    This shows gain compression and saturation.

    Parameters
    ----------
    doc : dict
        The document.
    start_dbm, stop_dbm : float
        The swept available pump power, in dBm.
    points : int
        Number of powers, 2 to `MAX_PUMP_SWEEP_POINTS`.
    signal_ghz : float, optional
        The signal frequency in GHz; the middle of the signal sweep if not given.
    tone : int
        The swept pump tone, counted from 1.

    Raises
    ------
    SchematicError
        On a bad setup, missing Julia or a failed solve.
    """
    doc = document.normalize(doc)
    need_julia()
    if not 2 <= points <= MAX_PUMP_SWEEP_POINTS:
        raise SchematicError(f'A pump sweep takes 2 to {MAX_PUMP_SWEEP_POINTS} points')
    setup = netlist.parse_setup(doc, _nports(doc))
    if not setup.pumps:
        raise SchematicError('Add a pump tone to sweep its power')
    if not 1 <= tone <= setup.tones:
        raise SchematicError(f'There is no pump tone {tone}')
    tr = netlist.translate(doc, setup)
    if signal_ghz:
        signal_hz = float(signal_ghz) * 1e9
    else:
        signal_hz = float(np.mean(setup.signal_hz))
    powers = np.linspace(start_dbm, stop_dbm, points)
    nports = tr.nports
    s_re = [[[] for _ in range(nports)] for _ in range(nports)]
    s_im = [[[] for _ in range(nports)] for _ in range(nports)]
    phase_by_junction: dict[str, list] = {j['id']: [] for j in tr.junctions}
    currents = []
    for dbm in powers:
        package_sources, summary = sources(setup, tr.ports, {tone - 1: float(dbm)})
        answer = run(payload(tr, setup, [signal_hz], package_sources))
        currents.append(summary[tone - 1]['current_ua'])
        for i in range(nports):
            for j in range(nports):
                s_re[i][j].append(answer['s_re'][i][j][0])
                s_im[i][j].append(answer['s_im'][i][j][0])
        for junction in _drive_by_component(tr, answer.get('junction_drive', [])):
            phase_by_junction[junction['id']].append(junction['phase'][tone - 1])
    return {'ok': True, 'engine': 'jc', 'signal_ghz': signal_hz / 1e9, 'tone': tone,
            'power_dbm': powers.tolist(), 'current_ua': currents,
            'ports': tr.ports, 's_re': s_re, 's_im': s_im, 'junction_phase': phase_by_junction,
            'warnings': tr.warnings}
