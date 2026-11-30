"""Schematic tab, scqubits engine: sweeps, coherence, wavefunctions and the symbolic Hamiltonian
(services/schematic/scq/sweep.py, coherence.py, wave.py, symbolic.py).

Rules: a sweep of one subsystem is scqubits' ``get_spectrum_vs_paramvals`` / ``get_dispersion_vs_paramvals`` and of the coupled system
a ParameterSweep, and both equal diagonalizing directly at the sample points; a two-parameter map is drawn z[y][x]; avoided crossings are found
where the levels meet (the gap of a qubit and a resonator is twice the coupling); coherence times are the values of scqubits' own
``t1_*`` / ``tphi_1_over_f_*`` methods for the same parameters; wavefunctions are normalized, equal to scqubits' and drawn with the right
axes (checked against an independent Fourier sum); the symbolic Hamiltonian is that of the circuit; requests beyond the limits fail with a message.
"""
# pylint: disable=redefined-outer-name,unused-argument
import math

import numpy as np
import pytest

from backend.services.schematic.common import SchematicError
from backend.services.schematic.scq import coherence, runtime, spectrum, sweep, symbolic, wave
from scq_support import built, comp, doc, fluxonium_circuit, transmon_circuit, wire


@pytest.fixture(scope='module')
def lib():
    return runtime.scq()


def ax(pid, start, stop, points):
    return {'id': pid, 'start': start, 'stop': stop, 'points': points}


def tunable_with_resonator(g=0.1):
    parts = [comp('Q1', 'tunable_transmon', EJmax=20, EC=0.3, d=0.2, flux=0.1, ncut=30, truncated_dim=5), comp('R1', 'oscillator', E_osc=6.0, truncated_dim=6),
             comp('g1', 'coupling', g=g, op1='n_operator', op2='a_plus_adag')]
    return doc(parts, [wire('g1.1', 'Q1.l'), wire('g1.2', 'R1.l')])


# ------------------------------------------------------------------ sweeps

def test_a_sweep_of_one_qubit_equals_diagonalizing_at_each_point(lib):
    fluxes = np.linspace(-0.5, 0.5, 9)
    with built(doc([comp('Q1', 'tunable_transmon', EJmax=20, EC=0.3, d=0.1, ncut=30)])) as m:
        res = sweep.spectrum_sweep(m, 'Q1', [ax('Q1.flux', -0.5, 0.5, 9)], 4)
    assert np.allclose(res['x'], fluxes) and [s['level'] for s in res['series']] == [0, 1, 2, 3]
    for i in (0, 3, 4, 8):
        direct = lib.TunableTransmon(EJmax=20, EC=0.3, d=0.1, flux=fluxes[i], ng=0, ncut=30).eigenvals(4)
        assert np.allclose([s['y'][i] for s in res['series']], direct, atol=1e-10)
    e01 = np.array(res['series'][1]['y']) - np.array(res['series'][0]['y'])
    assert e01[4] == pytest.approx(e01.max(), rel=1e-9) and e01[0] == pytest.approx(e01[8]) and e01[0] < e01[4] / 2       # flux periodic and smallest at half a flux quantum


def test_a_sweep_of_the_coupled_system_equals_the_direct_hilbert_space_at_each_point(lib):
    with built(tunable_with_resonator()) as m:
        res = sweep.spectrum_sweep(m, None, [ax('Q1.flux', 0.0, 0.4, 5)], 8)
    for i, flux in enumerate(np.linspace(0, 0.4, 5)):
        q = lib.TunableTransmon(EJmax=20, EC=0.3, d=0.2, flux=flux, ng=0, ncut=30, truncated_dim=5, id_str='a')
        r = lib.Oscillator(E_osc=6.0, truncated_dim=6, id_str='b')
        hs = lib.HilbertSpace([q, r])
        hs.add_interaction(g=0.1, op1=q.n_operator, op2=(lambda r=r: r.annihilation_operator() + r.creation_operator(), r))
        assert np.allclose([s['y'][i] for s in res['series']], hs.eigenvals(8).real, atol=1e-9)
    assert res['dispersive'] and any('ac-Stark' in d['name'] for d in res['dispersive'])


def test_without_coupling_the_levels_are_the_sums_of_the_bare_levels():
    with built(tunable_with_resonator(g=0.0)) as m:
        res = sweep.spectrum_sweep(m, None, [ax('g1.g', 0.0, 0.2, 3)], 6)
        bare = np.array(spectrum.single(m, m.sub('Q1'), 5)['evals'])
    e = np.array([s['y'][0] for s in res['series']])
    expected = sorted(bare[i] + 6.0 * n for i in range(5) for n in range(6))[:6]
    assert np.allclose(e, expected, atol=1e-10)
    assert not np.allclose([s['y'][2] for s in res['series']], [s['y'][0] for s in res['series']], atol=1e-3)         # the coupling moves the levels


def test_the_avoided_crossing_of_a_qubit_and_a_resonator_has_a_gap_of_twice_the_coupling():
    g, wr, ec = 0.05, 6.0, 0.3
    parts = [comp('Q1', 'transmon', EJ=15, EC=ec, ncut=30, truncated_dim=6), comp('R1', 'oscillator', E_osc=wr, truncated_dim=6),
             comp('g1', 'coupling', g=g, op1='n_operator', op2='a_plus_adag')]
    with built(doc(parts, [wire('g1.1', 'Q1.l'), wire('g1.2', 'R1.l')])) as m:
        res = sweep.spectrum_sweep(m, None, [ax('Q1.EJ', 12, 20, 161)], 5)
    first = next(r for r in res['avoided'] if r['levels'] == [1, 2])
    n = np.arange(-30, 31)

    def e01_n01(ej):
        h = np.diag(4 * ec * n.astype(float) ** 2) - ej / 2 * (np.eye(61, k=1) + np.eye(61, k=-1))
        w, v = np.linalg.eigh(h)
        return w[1] - w[0], abs(v[:, 0] @ np.diag(n.astype(float)) @ v[:, 1])
    ejs = np.linspace(12, 20, 2001)
    resonant = ejs[int(np.argmin([abs(e01_n01(e)[0] - wr) for e in ejs]))]
    assert first['at'] == pytest.approx(resonant, abs=0.1)
    assert first['gap'] == pytest.approx(2 * g * e01_n01(resonant)[1], rel=0.08)


def test_a_two_parameter_map_is_drawn_with_the_first_parameter_along_x():
    with built(doc([comp('Q1', 'transmon', EJ=15, EC=0.3, ncut=30)])) as m:
        res = sweep.map_sweep(m, 'Q1', [ax('Q1.EJ', 10, 25, 4), ax('Q1.EC', 0.2, 0.4, 3)], {'type': 'transition', 'i': 0, 'j': 1})
    assert len(res['x']) == 4 and len(res['y']) == 3 and np.shape(res['z']) == (3, 4)
    for j, ec in enumerate(res['y']):
        for i, ej in enumerate(res['x']):
            n = np.arange(-30, 31)
            w = np.linalg.eigvalsh(np.diag(4 * ec * n.astype(float) ** 2) - ej / 2 * (np.eye(61, k=1) + np.eye(61, k=-1)))
            assert res['z'][j][i] == pytest.approx(w[1] - w[0], abs=1e-9)
    with built(doc([comp('Q1', 'transmon')])) as m:
        an = sweep.map_sweep(m, 'Q1', [ax('Q1.EJ', 10, 25, 3), ax('Q1.EC', 0.2, 0.4, 3)], {'type': 'anharmonicity'})
        lv = sweep.map_sweep(m, 'Q1', [ax('Q1.EJ', 10, 25, 3), ax('Q1.EC', 0.2, 0.4, 3)], {'type': 'level', 'i': 2})
    assert np.all(np.array(an['z']) < 0) and np.all(np.array(lv['z']) > 0)


def test_the_map_of_the_coupled_system_matches_a_direct_diagonalization(lib):
    with built(tunable_with_resonator()) as m:
        res = sweep.map_sweep(m, None, [ax('Q1.flux', 0, 0.3, 3), ax('g1.g', 0.05, 0.15, 2)], {'type': 'transition', 'i': 0, 'j': 1})
    for j, g in enumerate(res['y']):
        for i, flux in enumerate(res['x']):
            q = lib.TunableTransmon(EJmax=20, EC=0.3, d=0.2, flux=flux, ng=0, ncut=30, truncated_dim=5, id_str='a')
            r = lib.Oscillator(E_osc=6.0, truncated_dim=6, id_str='b')
            hs = lib.HilbertSpace([q, r])
            hs.add_interaction(g=g, op1=q.n_operator, op2=(lambda r=r: r.annihilation_operator() + r.creation_operator(), r))
            ev = hs.eigenvals(2).real
            assert res['z'][j][i] == pytest.approx(ev[1] - ev[0], abs=1e-9)


def test_matrix_elements_against_a_parameter_equal_scqubits_own_sweep(lib):
    with built(doc([comp('Q1', 'transmon', EJ=15, EC=0.3, ncut=30)])) as m:
        res = sweep.matelem_sweep(m, 'Q1', [ax('Q1.EJ', 10, 30, 5)], 'n_operator', 4)
    tm = lib.Transmon(EJ=15, EC=0.3, ng=0, ncut=30)
    data = tm.get_matelements_vs_paramvals('n_operator', 'EJ', np.linspace(10, 30, 5), evals_count=4, num_cpus=1)
    assert np.allclose(res['abs'], np.abs(np.asarray(data.matrixelem_table)), atol=1e-9)
    assert res['levels'] == 4


def test_transitions_from_a_bare_state_equal_dressed_energy_differences(lib):
    parts = [comp('Q1', 'tunable_transmon', EJmax=20, EC=0.3, d=0.2, flux=0.1, ncut=30, truncated_dim=5), comp('R1', 'oscillator', E_osc=9.0, truncated_dim=6),
             comp('g1', 'coupling', g=0.1, op1='n_operator', op2='a_plus_adag')]
    with built(doc(parts, [wire('g1.1', 'Q1.l'), wire('g1.2', 'R1.l')])) as m:
        res = sweep.transitions_sweep(m, [ax('Q1.flux', 0.0, 0.2, 5)], 10, initial=[0, 0], final=[1, 0])
        two = sweep.transitions_sweep(m, [ax('Q1.flux', 0.0, 0.2, 5)], 10, initial=[0, 0], final=[2, 0], photon_number=2)
        every = sweep.transitions_sweep(m, [ax('Q1.flux', 0.0, 0.2, 5)], 10, initial=[0, 0])
    assert [(t['initial'], t['final']) for t in res['transitions']] == [([0, 0], [1, 0])]
    assert {tuple(t['final']) for t in every['transitions']} >= {(1, 0), (2, 0), (0, 1)}
    for i, flux in enumerate(np.linspace(0, 0.2, 5)):
        q = lib.TunableTransmon(EJmax=20, EC=0.3, d=0.2, flux=flux, ng=0, ncut=30, truncated_dim=5, id_str='a')
        r = lib.Oscillator(E_osc=9.0, truncated_dim=6, id_str='b')
        hs = lib.HilbertSpace([q, r])
        hs.add_interaction(g=0.1, op1=q.n_operator, op2=(lambda r=r: r.annihilation_operator() + r.creation_operator(), r))
        ev = hs.eigenvals(8).real                # far below the resonator: the dressed order is |0,0>, |1,0>, |0,1>, |2,0>
        assert res['transitions'][0]['y'][i] == pytest.approx(ev[1] - ev[0], abs=1e-9)
        assert two['transitions'][0]['y'][i] == pytest.approx((ev[3] - ev[0]) / 2, abs=1e-9)


def test_dispersion_against_flux_of_a_tunable_transmon_is_largest_where_the_slope_is():
    with built(doc([comp('Q1', 'tunable_transmon', EJmax=20, EC=0.3, d=0.05, ncut=30)])) as m:
        res = sweep.dispersion_sweep(m, 'Q1', [ax('Q1.EJmax', 10, 30, 3)], 'flux', (0, 1), 21)
    assert res['dispersion'] == 'flux' and np.all(np.array(res['dispersion_values']) > 0) and res['transition'] == [0, 1]
    with built(doc([comp('Q1', 'transmon')])) as m, pytest.raises(SchematicError, match='no dispersion against flux'):
        sweep.dispersion_sweep(m, 'Q1', [ax('Q1.EJ', 10, 30, 3)], 'flux', (0, 1), 21)


def test_a_circuit_can_be_swept_in_its_external_flux_and_a_part_value():
    parts, wires = fluxonium_circuit(truncated_dim=4, cutoffs='cutoff_ext_1=80')
    with built(doc(parts, wires)) as m:
        res = sweep.spectrum_sweep(m, 'CIR1', [ax('CIR1.Φ1', 0, 0.5, 6)], 3, subtract_ground=True)
        disp = sweep.dispersion_sweep(m, 'CIR1', [ax('J1.ej', 8, 10, 2)], 'Φ1', (0, 1), 11)
    e01 = np.array(res['series'][1]['y'])
    assert res['series'][0]['y'] == [0.0] * 6 and e01[0] > 8 and e01[-1] < 0.5          # E01: ~8.8 GHz at zero flux, a fraction of a GHz at half flux
    assert all(v > 1 for v in disp['dispersion_values'])


# ------------------------------------------------------------------ limits

def test_requests_beyond_the_limits_are_refused_with_the_limit_named():
    with built(doc([comp('Q1', 'transmon')])) as m:
        for call, match in (
            (lambda: sweep.spectrum_sweep(m, 'Q1', [ax('Q1.EJ', 5, 25, runtime.MAX_SWEEP_POINTS + 1)], 4), 'at most'),
            (lambda: sweep.map_sweep(m, 'Q1', [ax('Q1.EJ', 5, 25, 60), ax('Q1.EC', 0.2, 0.4, 60)], {'type': 'level', 'i': 1}), 'at most'),
            (lambda: spectrum.single(m, m.sub('Q1'), runtime.MAX_EVALS + 1), 'At most'),
            (lambda: sweep.spectrum_sweep(m, 'Q1', [ax('Q1.EJ', 5, 5, 4)], 4), 'must be different|must differ'),
            (lambda: sweep.spectrum_sweep(m, 'Q1', [ax('Q1.EJ', 5, 6, 1)], 4), 'at least 2'),
            (lambda: sweep.spectrum_sweep(m, 'Q1', [ax('nope.x', 5, 6, 4)], 4), 'not a parameter'),
            (lambda: sweep.spectrum_sweep(m, 'Q1', [{'id': 'Q1.EJ'}], 4), 'start, a stop'),
        ):
            with pytest.raises(SchematicError, match=match):
                call()
    with built(tunable_with_resonator()) as m, pytest.raises(SchematicError, match='one subsystem'):
        sweep.matelem_sweep(m, None, [ax('Q1.EJmax', 5, 6, 4)], 'n_operator', 3)


def test_a_sweep_that_runs_out_of_time_stops_with_a_message(monkeypatch):
    original = runtime.Deadline
    monkeypatch.setattr(runtime, 'Deadline', lambda *a: original(0.0))
    with built(doc([comp('Q1', 'transmon')])) as m, pytest.raises(SchematicError, match='took longer'):
        sweep.spectrum_sweep(m, 'Q1', [ax('Q1.EJ', 5, 25, 40)], 4)
    with built(tunable_with_resonator()) as m, pytest.raises(SchematicError, match='took longer'):
        sweep.spectrum_sweep(m, None, [ax('Q1.flux', 0, 0.4, 5)], 6)


def test_a_huge_hilbert_space_is_refused_before_it_is_built():
    big = doc([comp('Q1', 'zeropi', ncut=200, grid_pts=1000)])
    with pytest.raises(SchematicError, match='dimension'):
        with built(big):
            pass
    parts = [comp('Q1', 'transmon', truncated_dim=150, ncut=200), comp('R1', 'oscillator', truncated_dim=150), comp('g1', 'coupling', op1='n_operator', op2='a_plus_adag')]
    with pytest.raises(SchematicError, match='composite Hilbert space'):
        with built(doc(parts, [wire('g1.1', 'Q1.l'), wire('g1.2', 'R1.l')])):
            pass


def test_dense_diagonalization_is_refused_for_large_spaces():
    with built(doc([comp('Q1', 'zeropi', ncut=30, grid_pts=200)], diag='dense')) as m, pytest.raises(SchematicError, match='Dense diagonalization'):
        spectrum.single(m, m.sub('Q1'), 4)
    with built(doc([comp('Q1', 'transmon')], diag='dense')) as m:
        dense = spectrum.single(m, m.sub('Q1'), 4)['evals']
    with built(doc([comp('Q1', 'transmon')], diag='sparse')) as m:
        sparse = spectrum.single(m, m.sub('Q1'), 4)['evals']
    assert np.allclose(dense, sparse, atol=1e-9)


# ------------------------------------------------------------------ coherence

def test_channel_times_are_those_of_scqubits_methods_called_directly(lib):
    ej, ec, ng = 15.0, 0.3, 0.2
    tm = lib.Transmon(EJ=ej, EC=ec, ng=ng, ncut=30)
    with built(doc([comp('Q1', 'transmon', EJ=ej, EC=ec, ng=ng, ncut=30)]), noise=True) as m:
        res = coherence.coherence(m, 'Q1', [{'name': 't1_capacitive', 'params': {'Q_cap': '3e6', 'T': '0.02'}}, {'name': 't1_charge_impedance', 'params': {'Z': '75'}},
                                            {'name': 'tphi_1_over_f_cc', 'params': {'A_noise': '2e-7'}}, {'name': 'tphi_1_over_f_ng', 'params': {}}], (0, 1), True)
    by = {r['channel']: r for r in res['channels']}
    assert by['t1_capacitive']['time'] == pytest.approx(tm.t1_capacitive(i=1, j=0, Q_cap=3e6, T=0.02, total=True), rel=1e-9)
    assert by['t1_charge_impedance']['time'] == pytest.approx(tm.t1_charge_impedance(i=1, j=0, Z=75, total=True), rel=1e-9)
    assert by['tphi_1_over_f_cc']['time'] == pytest.approx(tm.tphi_1_over_f_cc(A_noise=2e-7, i=0, j=1), rel=1e-9)
    assert by['tphi_1_over_f_ng']['time'] == pytest.approx(tm.tphi_1_over_f_ng(i=0, j=1), rel=1e-9)
    assert by['t1_capacitive']['rate'] == pytest.approx(1 / by['t1_capacitive']['time'], rel=1e-6)
    t1_eff = tm.t1_effective(noise_channels=[('t1_capacitive', {'Q_cap': 3e6, 'T': 0.02}), ('t1_charge_impedance', {'Z': 75})], common_noise_options={'i': 1, 'j': 0, 'total': True})
    assert res['t1_effective'] == pytest.approx(t1_eff, rel=1e-9)
    t2 = tm.t2_effective(noise_channels=[('t1_capacitive', {'Q_cap': 3e6, 'T': 0.02, 'i': 1, 'j': 0, 'total': True}), ('t1_charge_impedance', {'Z': 75, 'i': 1, 'j': 0, 'total': True}),
                                         ('tphi_1_over_f_cc', {'A_noise': 2e-7, 'i': 0, 'j': 1}), ('tphi_1_over_f_ng', {'i': 0, 'j': 1})])
    assert res['t2_effective'] == pytest.approx(t2, rel=1e-9)
    assert 1 / res['t2_effective'] == pytest.approx(1 / (2 * res['t1_effective']) + 1 / res['tphi_effective'], rel=1e-6)


def test_the_higher_level_pair_and_one_direction_only_change_the_time(lib):
    tm = lib.Transmon(EJ=15, EC=0.3, ng=0, ncut=30)
    with built(doc([comp('Q1', 'transmon')]), noise=True) as m:
        both = coherence.coherence(m, 'Q1', [{'name': 't1_capacitive'}], (0, 1), True)
        down = coherence.coherence(m, 'Q1', [{'name': 't1_capacitive'}], (0, 1), False)
        upper = coherence.coherence(m, 'Q1', [{'name': 't1_capacitive'}], (1, 2), True)
    assert down['channels'][0]['time'] == pytest.approx(tm.t1_capacitive(i=1, j=0, total=False), rel=1e-9) and down['channels'][0]['time'] > both['channels'][0]['time']
    assert upper['channels'][0]['time'] == pytest.approx(tm.t1_capacitive(i=2, j=1, total=True), rel=1e-9)


def test_coherence_against_a_parameter_equals_the_direct_calls_at_each_point(lib):
    with built(doc([comp('Q1', 'tunable_transmon', EJmax=20, EC=0.3, d=0.1, ncut=30)]), noise=True) as m:
        res = coherence.coherence_sweep(m, 'Q1', [{'name': 'tphi_1_over_f_flux'}, {'name': 't1_flux_bias_line'}], [ax('Q1.flux', 0.05, 0.4, 4)], (0, 1), True)
    for i, flux in enumerate(res['x']):
        tm = lib.TunableTransmon(EJmax=20, EC=0.3, d=0.1, flux=flux, ng=0, ncut=30)
        assert res['series'][0]['y'][i] == pytest.approx(tm.tphi_1_over_f_flux(i=0, j=1), rel=1e-9)
        assert res['series'][1]['y'][i] == pytest.approx(tm.t1_flux_bias_line(i=1, j=0, total=True), rel=1e-9)
    assert res['tphi_effective'][0] > res['tphi_effective'][-1] and len(res['t2_effective']) == 4      # flux noise bites away from the sweet spot


def test_a_circuit_has_the_noise_channels_of_its_branches_and_the_times_of_the_fluxonium_class(lib):
    parts, wires = fluxonium_circuit(truncated_dim=4, cutoffs='cutoff_ext_1=110', values='Φ1=0.2')
    with built(doc(parts, wires), noise=True) as m:
        names = coherence.available(m, 'CIR1')['channels']
        res = coherence.coherence(m, 'CIR1', [{'name': 't1_capacitive'}, {'name': 't1_inductive'}, {'name': 'tphi_1_over_f_flux'}], (0, 1), True)
        branch = coherence.coherence(m, 'CIR1', [{'name': 't1_capacitive0'}, {'name': 't1_capacitive1'}], (0, 1), True)
    assert {'t1_capacitive', 't1_inductive', 't1_flux_bias_line', 'tphi_1_over_f_cc', 'tphi_1_over_f_flux', 't1_capacitive0', 't1_capacitive1', 't1_inductive2'} <= set(names)
    fx = lib.Fluxonium(EJ=8.9, EC=2.5, EL=0.5, flux=0.2, cutoff=110)
    by = {r['channel']: r['time'] for r in res['channels']}
    assert by['t1_capacitive'] == pytest.approx(fx.t1_capacitive(i=1, j=0, total=True), rel=2e-3)
    assert by['t1_inductive'] == pytest.approx(fx.t1_inductive(i=1, j=0, total=True), rel=2e-3)
    assert by['tphi_1_over_f_flux'] == pytest.approx(fx.tphi_1_over_f_flux(i=0, j=1), rel=2e-2)
    rates = [1 / r['time'] for r in branch['channels']]
    assert sum(rates) == pytest.approx(1 / by['t1_capacitive'], rel=1e-6)         # the overall capacitive loss is the sum over the branches


def test_coherence_mistakes_are_explained():
    with built(doc([comp('Q1', 'transmon'), comp('R1', 'oscillator'), comp('g1', 'coupling', op1='n_operator', op2='a_plus_adag')], [wire('g1.1', 'Q1.l'), wire('g1.2', 'R1.l')]), noise=True) as m:
        for call, match in (
            (lambda: coherence.coherence(m, None, [{'name': 't1_capacitive'}]), 'one qubit or circuit'),
            (lambda: coherence.coherence(m, 'R1', [{'name': 't1_capacitive'}]), 'no noise channels|not a noise channel'),
            (lambda: coherence.coherence(m, 'Q1', [{'name': 't1_inductive'}]), 'not a noise channel'),
            (lambda: coherence.coherence(m, 'Q1', []), 'at least one'),
            (lambda: coherence.coherence(m, 'Q1', [{'name': 't1_capacitive'}], (1, 0)), 'lower level'),
            (lambda: coherence.coherence(m, 'Q1', [{'name': 't1_capacitive'}], (0, 61)), 'only 61|has only'),
            (lambda: coherence.coherence(m, 'Q1', [{'name': 't1_capacitive', 'params': {'T': '-1'}}]), 'positive'),
            (lambda: coherence.coherence_sweep(m, 'Q1', [{'name': 't1_capacitive'}], [ax('R1.E_osc', 5, 6, 3)]), 'parameter of the subsystem itself'),
        ):
            with pytest.raises(SchematicError, match=match):
                call()


# ------------------------------------------------------------------ wavefunctions

def test_the_transmon_wavefunction_is_normalized_equals_scqubits_and_sits_in_the_potential(lib):
    with built(doc([comp('Q1', 'transmon', EJ=15, EC=0.3, ng=0, ncut=30)])) as m:
        res = wave.wavefunctions(m, 'Q1', [0, 1, 2], 'abs-sqr', grid={'min': -math.pi, 'max': math.pi, 'points': 301})
    x = np.array(res['x'])
    assert res['dim'] == 1 and [s['index'] for s in res['states']] == [0, 1, 2] and np.allclose(res['potential'], -15 * np.cos(x))
    for s in res['states']:
        assert np.trapz(s['y'], x) == pytest.approx(1.0, abs=2e-3)
        assert np.allclose(np.array(s['offset']) - s['energy'], np.array(s['y']) * res['scale'], atol=1e-12)
    tm = lib.Transmon(EJ=15, EC=0.3, ng=0, ncut=30)
    esys = tm.eigensys(3)
    direct = np.abs(tm.wavefunction(esys, which=1, phi_grid=lib.Grid1d(-math.pi, math.pi, 301)).amplitudes) ** 2
    assert np.allclose(res['states'][1]['y'], direct, atol=1e-10)
    assert res['states'][0]['y'][150] > 5 * res['states'][0]['y'][0]            # the ground state sits at the bottom of the cosine well
    with built(doc([comp('Q1', 'transmon', EJ=15, EC=0.3, ng=0, ncut=30)])) as m:
        charge = wave.wavefunctions(m, 'Q1', [0], 'abs-sqr', basis='charge')
    assert charge['basis'] == 'charge' and sum(charge['states'][0]['y']) == pytest.approx(1.0, abs=1e-9) and charge['x'][0] == -30


def test_a_flux_qubit_map_has_phi1_along_x_and_phi2_along_y(lib):
    kw = dict(EJ1=1.0, EJ2=1.3, EJ3=0.8, ECJ1=0.016, ECJ2=0.02, ECJ3=0.021, ECg1=0.83, ECg2=0.6, ng1=0.0, ng2=0.0, flux=0.4, ncut=10)
    with built(doc([comp('Q1', 'flux_qubit', truncated_dim=4, **kw)])) as m:
        res = wave.wavefunctions(m, 'Q1', [1], 'abs-sqr', grid={'min': -math.pi, 'max': math.pi, 'points': 41})
    fq = lib.FluxQubit(**{k: v for k, v in kw.items()}, truncated_dim=4)
    _, evecs = fq.eigensys(2)
    c = evecs[:, 1].reshape(21, 21)                               # c[n1, n2]
    n = np.arange(-10, 11)
    phi = np.linspace(-math.pi, math.pi, 41)
    psi = np.exp(1j * np.outer(phi, n)) @ c @ np.exp(1j * np.outer(n, phi)) / (2 * math.pi)       # psi[phi1, phi2]
    z = np.array(res['z'])
    assert z.shape == (41, 41) and np.allclose(z, np.abs(psi.T) ** 2, atol=1e-10)                  # z[y = phi2][x = phi1]
    assert not np.allclose(z, z.T, atol=1e-4)                       # the qubit is not symmetric, so an orientation error would show
    assert res['dim'] == 2 and res['xlabel'] == 'φ1' and res['potential']['z']


def test_a_zero_pi_map_has_phi_along_x_and_theta_along_y(lib):
    with built(doc([comp('Q1', 'zeropi', EJ=10, EL=0.04, ECJ=20, EC=0.04, ng=0.1, flux=0.23, grid_min=-12, grid_max=12, grid_pts=60, ncut=8, truncated_dim=3)])) as m:
        res = wave.wavefunctions(m, 'Q1', [0], 'abs-sqr', grid={'min': -math.pi, 'max': math.pi, 'points': 25})
    zp = lib.ZeroPi(EJ=10, EL=0.04, ECJ=20, EC=0.04, ng=0.1, flux=0.23, grid=lib.Grid1d(-12, 12, 60), ncut=8, truncated_dim=3)
    _, evecs = zp.eigensys(1)
    c = evecs[:, 0].reshape(60, 17)                               # c[phi index, n_theta]
    n = np.arange(-8, 9)
    theta = np.linspace(-math.pi, math.pi, 25)
    psi = c @ np.exp(1j * np.outer(n, theta)) / math.sqrt(2 * math.pi)       # psi[phi, theta]
    z = np.array(res['z'])
    assert z.shape == (25, 60) and np.allclose(z, np.abs(psi.T) ** 2, atol=1e-10) and res['xlabel'] == 'φ' and res['ylabel'] == 'θ'
    assert res['x'][0] == pytest.approx(-12) and res['x'][-1] == pytest.approx(12)


def test_a_circuit_wavefunction_is_normalized_and_matches_the_fluxonium_class(lib):
    parts, wires = fluxonium_circuit(truncated_dim=4, cutoffs='cutoff_ext_1=110')
    with built(doc(parts, wires)) as m:
        res = wave.wavefunctions(m, 'CIR1', [0, 1], 'abs-sqr', grid={'min': -6, 'max': 6, 'points': 241})
    x = np.array(res['x'])
    assert res['dim'] == 1 and res['xlabel'] == 'θ1' and np.trapz(res['states'][0]['y'], x) == pytest.approx(1.0, abs=5e-3)
    fx = lib.Fluxonium(EJ=8.9, EC=2.5, EL=0.5, flux=0.0, cutoff=110)
    direct = np.abs(fx.wavefunction(fx.eigensys(2), which=0, phi_grid=lib.Grid1d(-6, 6, 241)).amplitudes) ** 2
    assert np.allclose(res['states'][0]['y'], direct, atol=2e-3 * direct.max())
    assert np.allclose(res['potential'], fx.potential(x), atol=1e-9)


def test_a_circuit_with_two_variables_can_be_drawn_as_a_map_or_as_a_marginal_curve():
    from scq_support import zeropi_circuit
    parts, wires = zeropi_circuit(cutoffs='cutoff_n_1=5, cutoff_ext_2=10, cutoff_ext_3=10', truncated_dim=3)
    with built(doc(parts, wires)) as m:
        one = wave.wavefunctions(m, 'CIR1', [0], 'abs-sqr', grid={'points': 51}, variables=[2])
        two = wave.wavefunctions(m, 'CIR1', [0], 'abs-sqr', grid={'points': 31}, variables=[1, 3])
    assert one['dim'] == 1 and one['xlabel'] == 'θ2' and np.trapz(one['states'][0]['y'], one['x']) == pytest.approx(1.0, abs=2e-2)
    assert two['dim'] == 2 and (two['xlabel'], two['ylabel']) == ('θ1', 'θ3') and np.shape(two['z']) == (len(two['y']), len(two['x']))


def test_wavefunction_requests_that_scqubits_cannot_answer_are_explained():
    with built(doc([comp('Q1', 'full_zeropi', zeropi_cutoff=4, zeta_cutoff=6, ncut=4, grid_pts=20), comp('Q2', 'transmon'), comp('R1', 'oscillator'),
                    comp('g1', 'coupling', op1='n_theta_operator', op2='n_operator'), comp('g2', 'coupling', op1='n_operator', op2='n_operator')],
                   [wire('g1.1', 'Q1.l'), wire('g1.2', 'Q2.l'), wire('g2.1', 'Q2.l'), wire('g2.2', 'R1.l')])) as m:
        for call, match in (
            (lambda: wave.wavefunctions(m, 'Q1', [0]), 'no wavefunction'),
            (lambda: wave.wavefunctions(m, 'R1', [0]), 'no wavefunction'),
            (lambda: wave.wavefunctions(m, None, [0]), 'one subsystem'),
            (lambda: wave.wavefunctions(m, 'Q2', [0, 1, 2, 3, 4, 5, 6, 7, 8]), 'at most 8'),
            (lambda: wave.wavefunctions(m, 'Q2', [99]), 'has only'),
            (lambda: wave.wavefunctions(m, 'Q2', [-1]), 'from 0'),
            (lambda: wave.wavefunctions(m, 'Q2', [0], 'bogus'), 'real, imag'),
        ):
            with pytest.raises(SchematicError, match=match):
                call()
        assert wave.wavefunctions(m, 'Q2', [0], basis='charge')['basis'] == 'charge'


# ------------------------------------------------------------------ symbolic

def test_the_symbolic_hamiltonian_of_a_circuit_shows_its_named_energies_and_its_transformation():
    parts, wires = transmon_circuit()
    with built(doc(parts, wires)) as m:
        res = symbolic.hamiltonian(m, 'circuit_J1')
    text = res['hamiltonian']['text']
    assert 'EJ_J1*cos' in text and 'EC_C1' in text and 'ECJ_J1' in text and 'n1**2' in text and res['hamiltonian']['latex']
    assert res['kind'] == 'circuit' and res['variables']['periodic'] == [1] and res['transformation']['new_in_node'] == ['θ1 = φ1']
    assert res['offset_charges'] == ['ng1'] and res['external_fluxes'] == [] and res['description'].startswith('branches:')


def test_the_symbolic_side_of_a_circuit_with_a_loop_names_the_flux_and_its_loop():
    parts, wires = fluxonium_circuit(cutoffs='cutoff_ext_1=40')
    with built(doc(parts, wires)) as m:
        res = symbolic.hamiltonian(m, 'CIR1')
    assert [f['flux'] for f in res['external_fluxes']] == ['Φ1'] and set(res['external_fluxes'][0]['loop']) == {'J1', 'L1'} and res['external_fluxes'][0]['branch'] in ('J1', 'L1')
    assert 'Φ' in res['hamiltonian']['text'] and 'EL_L1' in res['hamiltonian']['text'] and res['variables']['extended'] == [1] and res['cutoffs'] == {'cutoff_ext_1': 40}
    assert 'dot' in res['lagrangian_new']['text'] and 'EL_L1' in res['lagrangian_new']['text']


def test_a_block_and_the_whole_system_show_their_formulas_and_interactions():
    with built(tunable_with_resonator()) as m:
        block = symbolic.hamiltonian(m, 'Q1')
        system = symbolic.hamiltonian(m, None)
    assert block['kind'] == 'block' and 'EJ(Φ)' in block['formula'] and block['params']['EJmax'] == 20
    assert system['kind'] == 'system' and [s['name'] for s in system['subsystems']] == ['Q1', 'R1']
    assert system['interactions'][0]['between'] == ['Q1', 'R1'] and 'n_operator' in system['interactions'][0]['text']
