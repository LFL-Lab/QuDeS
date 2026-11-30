"""Schematic tab, JosephsonCircuits engine: harmonic balance with JosephsonCircuits.jl (services/schematic/jc/hb.py,
jc_worker.jl), against physics that is known without running the solver:

  * the package's own JPA example: 13.3 dB of gain at the pump frequency,
  * a lossless one-port parametric amplifier: idler power gain = signal power gain - 1, quantum efficiency 1, commutation 1,
  * with no pump the answer is the linear circuit, which the scikit-rf engine also solves (so lumped elements and a
    junction treated as an inductor must agree) - the engines share no code for this, they are two solvers of the
    same physics,
  * a lossy capacitor / inductor is the package's complex value, a mutual inductance gives the transformer's input
    impedance, a SQUID the junction at its effective critical current,
  * more pump power -> less gain (saturation) and more phase across the junction,
  * the pump's power and the junction's phase mean what the scikit-rf engine's harmonic balance means by them, and a DC
    bias gives the junction Lj / cos(phi0).

Needs Julia and the JosephsonCircuits project (tools/schematic_env/julia): skipped when they are not installed.
"""
import math

import numpy as np
import pytest
from scipy import constants

from backend.services.schematic.common import SchematicError
from backend.services.schematic.jc import hb as jc_hb
from backend.services.schematic.jc import worker
from backend.services.schematic.skrf import hb as skrf_hb
from backend.services.schematic.skrf import solve as skrf_solve
from backend.tests.unit.test_schematic_jc_netlist import comp, doc, jpa, wire

pytestmark = pytest.mark.skipif(not worker.status()['available'], reason='JosephsonCircuits.jl is not installed (tools/schematic_env/julia)')

PHI0 = constants.h / (2 * constants.e)


def dbm_for_current(i_a, z0=50.0):
    """The available power whose Norton current has the peak amplitude i_a."""
    return 10 * math.log10(i_a ** 2 * z0 / 8 / 1e-3)


def jpa_doc(points='5', start='4.74', stop='4.76', current=5.65e-9, **setup):
    """The package's JPA example; `current` is its source value Ip, a two-sided phasor, so the peak current is 2 Ip."""
    d = jpa()
    d['hb'].update({'signal': {'start': start, 'stop': stop, 'points': points}, 'npump': '20', 'nmod': '10', **setup})
    d['hb']['pumps'][0]['power'] = repr(dbm_for_current(2 * current))
    return d


def s_of(res, i, j):
    return np.array(res['s_re'][i][j]) + 1j * np.array(res['s_im'][i][j])


def test_the_package_jpa_example_gives_its_gain_at_the_pump_frequency():
    res = jc_hb.solve_hb(jpa_doc(points='11', start='4.7', stop='4.8'))
    assert res['ok'] and res['pumped'] and res['version'] and res['engine'] == 'jc'
    g = 20 * np.log10(abs(s_of(res, 0, 0)))
    f = np.array(res['freq_ghz'])
    assert g.max() == pytest.approx(13.30, abs=0.05)
    assert f[np.argmax(g)] == pytest.approx(4.75, abs=0.011)
    assert res['pumps'][0]['current_ua'] == pytest.approx(0.0113, rel=1e-9)  # the peak of the package's Ip = 5.65 nA


def test_a_lossless_parametric_amplifier_is_physical_and_converts_signal_to_idler():
    res = jc_hb.solve_hb(jpa_doc(points='3', start='4.749', stop='4.751'))
    s11 = s_of(res, 0, 0)
    gain = abs(s11) ** 2
    assert gain.max() > 10
    idler = next(c for c in res['conversion'] if c['mode'] == [-2])
    s_idler = np.array(idler['s_re'][0][0]) + 1j * np.array(idler['s_im'][0][0])
    assert abs(s_idler) ** 2 == pytest.approx(gain - 1, rel=2e-3)  # photon number conservation for a phase-preserving amplifier
    assert min(res['qe'][0][0]) > 0.999 and res['cm'][0] == pytest.approx([1.0] * 3, abs=1e-6)
    assert res['modes'][0] == [0] and res['signal_mode'] == [0] and [-2] in res['modes']


def test_the_pump_drives_a_phase_across_the_junction_that_grows_with_power():
    def phase(current):
        return jc_hb.solve_hb(jpa_doc(points='1', start='4.7', stop='4.7', current=current))['junction_drive'][0]
    weak, weaker, strong = phase(8e-10), phase(2e-10), phase(8e-9)
    assert weak['id'] == 'J1' and len(weak['phase']) == 1
    assert weak['phase'][0] / weaker['phase'][0] == pytest.approx(4, rel=0.02)  # weak drive: linear in the pump current
    assert weaker['phase'][0] < weak['phase'][0] < strong['phase'][0] < 1.0


def skrf_equivalent(d, start, stop, points):
    """The same circuit as a scikit-rf document, for the elements both engines have (same names, same values)."""
    keep = {'port', 'ground', 'node', 'resistor', 'capacitor', 'inductor', 'jj', 'squid'}
    comps = []
    for c in d['components']:
        if c['type'] in keep:
            params = {k: v for k, v in c['params'].items() if k != 'tand'}
            if c['type'] == 'inductor':
                params['rs'] = '0'
            comps.append({**c, 'params': params})
    return {'name': 't', 'components': comps, 'wires': d['wires'], 'sweep': {'start': start, 'stop': stop, 'points': points, 'scale': 'linear'}}


def test_without_a_pump_the_answer_is_the_linear_circuit_that_the_other_engine_also_solves():
    d = doc([comp('P1', 'port', num=1), comp('P2', 'port', num=2, z0=75), comp('C1', 'capacitor', c=40), comp('J1', 'jj', ic=30, cj=2),
             comp('C2', 'capacitor', c=60), comp('L1', 'inductor', l=3), comp('R1', 'resistor', r=500), comp('G', 'ground')],
            [wire('P1.p', 'C1.1'), wire('C1.2', 'J1.1'), wire('J1.2', 'G.g'), wire('C1.2', 'C2.1'), wire('C2.2', 'P2.p'),
             wire('P2.p', 'L1.1'), wire('L1.2', 'G.g'), wire('C2.2', 'R1.1'), wire('R1.2', 'G.g')],
            signal={'start': '3', 'stop': '8', 'points': '11'})
    res = jc_hb.solve_hb(d)
    ref = skrf_solve.solve(skrf_equivalent(d, '3', '8', '11'))
    assert not res['pumped'] and res['qe'] is None and res['conversion'] == []
    for i in range(2):
        for j in range(2):
            assert s_of(res, i, j) == pytest.approx(s_of(ref, i, j), abs=1e-6)


def tank(tand=0.0, l_tand=0.0, points='5'):
    return doc([comp('P1', 'port'), comp('C1', 'capacitor', c=400, tand=tand), comp('L1', 'inductor', l=2.5, tand=l_tand), comp('G', 'ground')],
               [wire('P1.p', 'C1.1'), wire('C1.2', 'G.g'), wire('P1.p', 'L1.1'), wire('L1.2', 'G.g')], signal={'start': '4', 'stop': '8', 'points': points})


def test_a_lossy_capacitor_is_the_complex_capacitance_the_package_takes():
    tand = 0.02
    res = jc_hb.solve_hb(tank(tand=tand))
    for k, f in enumerate(res['freq_ghz']):
        w = 2 * math.pi * f * 1e9
        y = 1j * w * 400e-15 / (1 + 1j * tand) + 1 / (1j * w * 2.5e-9)
        assert s_of(res, 0, 0)[k] == pytest.approx((1 - 50 * y) / (1 + 50 * y), abs=1e-6)
    lossless = jc_hb.solve_hb(tank())
    assert np.all(abs(s_of(res, 0, 0)) < abs(s_of(lossless, 0, 0)) + 1e-9)   # dielectric loss absorbs power the ideal tank reflects


def test_a_lossy_inductor_is_the_complex_inductance_the_package_takes():
    tand = 0.05
    res = jc_hb.solve_hb(tank(l_tand=tand))
    for k, f in enumerate(res['freq_ghz']):
        w = 2 * math.pi * f * 1e9
        y = 1j * w * 400e-15 + 1 / (1j * w * 2.5e-9 / (1 + 1j * tand))
        assert s_of(res, 0, 0)[k] == pytest.approx((1 - 50 * y) / (1 + 50 * y), abs=1e-6)


def test_a_mutual_inductance_gives_the_transformers_input_impedance():
    l1, l2, k, r = 5e-9, 7e-9, 0.6, 12.0
    d = doc([comp('P1', 'port'), comp('L1', 'inductor', l=5), comp('L2', 'inductor', l=7), comp('R1', 'resistor', r=r), comp('G', 'ground'),
             comp('K1', 'mutual', l1='L1', l2='L2', k=k)],
            [wire('P1.p', 'L1.1'), wire('L1.2', 'G.g'), wire('L2.1', 'G.g'), wire('L2.2', 'R1.1'), wire('R1.2', 'G.g')],
            signal={'start': '2', 'stop': '9', 'points': '6'})
    res = jc_hb.solve_hb(d)
    m = k * math.sqrt(l1 * l2)
    for i, f in enumerate(res['freq_ghz']):
        w = 2 * math.pi * f * 1e9
        z_in = 1j * w * l1 + (w * m) ** 2 / (1j * w * l2 + r)       # primary + the loop of L2 and R reflected through M
        assert s_of(res, 0, 0)[i] == pytest.approx((z_in - 50) / (z_in + 50), abs=1e-6)
    uncoupled = jc_hb.solve_hb({**d, 'components': [c for c in d['components'] if c['type'] != 'mutual']})
    assert abs(s_of(res, 0, 0) - s_of(uncoupled, 0, 0)).max() > 0.05   # the coupling changes the answer


def test_a_squid_is_the_junction_at_its_effective_critical_current_even_under_a_strong_pump():
    ic_sum, asym, flux = 700.0, 0.2, 0.15
    ic_eff = ic_sum * math.sqrt(math.cos(math.pi * flux) ** 2 + asym ** 2 * math.sin(math.pi * flux) ** 2)
    pump = [{'freq': '4.75001', 'port': '1', 'power': '-120'}]
    setup = {'pumps': pump, 'signal': {'start': '4.5', 'stop': '5', 'points': '5'}, 'npump': '12', 'nmod': '6'}
    squid = doc([comp('P1', 'port'), comp('Cc', 'capacitor', c=100), comp('S1', 'squid', ic=ic_sum, asym=asym, flux=flux, cj=1000, lloop=0.001), comp('G', 'ground')],
                [wire('P1.p', 'Cc.1'), wire('Cc.2', 'S1.1'), wire('S1.2', 'G.g')], **setup)
    single = doc([comp('P1', 'port'), comp('Cc', 'capacitor', c=100), comp('J1', 'jj', ic=ic_eff, cj=1000), comp('G', 'ground')],
                 [wire('P1.p', 'Cc.1'), wire('Cc.2', 'J1.1'), wire('J1.2', 'G.g')], **setup)
    a, b = jc_hb.solve_hb(squid), jc_hb.solve_hb(single)
    assert a['pumped'] and s_of(a, 0, 0) == pytest.approx(s_of(b, 0, 0), abs=1e-4)   # 1 fH of loop inductance against nH of Lj
    assert [j['id'] for j in a['junction_drive']] == ['S1']                       # both junctions share one phase: listed once
    assert a['junction_drive'][0]['phase'][0] == pytest.approx(b['junction_drive'][0]['phase'][0], rel=1e-3)


def test_more_pump_power_means_less_gain():
    res = jc_hb.pump_sweep(jpa_doc(), dbm_for_current(4e-9), dbm_for_current(1.2e-7), 25, signal_ghz=4.75)
    assert res['ok'] and len(res['power_dbm']) == 25 and res['signal_ghz'] == 4.75
    gain = 20 * np.log10(np.hypot(res['s_re'][0][0], res['s_im'][0][0]))
    assert gain.max() > 9 and gain[-1] < 2.0 and np.argmax(gain) not in (0, 24)  # a peak, then compression
    phase = res['junction_phase']['J1']
    assert phase == sorted(phase) and phase[-1] > phase[0]
    assert res['current_ua'][0] == pytest.approx(4e-3, rel=1e-6)


def skrf_transmon():
    """Port - 20 fF - island; the island to ground through 300 fF and a 200 nA junction (resonance near 6.87 GHz)."""
    return doc([comp('P1', 'port'), comp('Cc', 'capacitor', c=20), comp('Cs', 'capacitor', c=300), comp('J1', 'jj', ic=200, cj=5),
                comp('G', 'ground')],
               [wire('P1.p', 'Cc.1'), wire('Cc.2', 'J1.1'), wire('Cc.2', 'Cs.1'), wire('J1.2', 'G.g'), wire('Cs.2', 'G.g')])


def test_the_pump_power_and_the_junction_phase_mean_what_the_other_engine_means():
    """At the same labeled pump power both engines give the same gain and the same peak phase swing. The package takes
    the two-sided phasor I/2, as test_schematic_jc_netlist checks."""
    fp, dbm = 6.867513, -133.0
    sig = {'start': fp - 0.06, 'stop': fp + 0.06, 'points': 25}
    d = skrf_transmon()
    d['hb'].update({'signal': {k: str(v) for k, v in sig.items()}, 'pumps': [{'freq': str(fp), 'port': '1', 'power': repr(dbm)}],
                    'npump': '16', 'nmod': '8'})
    res = jc_hb.solve_hb(d)
    ref = skrf_hb.pumped(skrf_equivalent(d, str(sig['start']), str(sig['stop']), '25'), 'J1', pump_port='P1', pump_ghz=fp,
                         power_dbm=dbm, signal_port='P1', freq=sig, harmonics=16, sidebands=8)
    assert 20 * np.log10(abs(s_of(res, 0, 0))).max() > 4  # well into the gain
    assert s_of(res, 0, 0) == pytest.approx(np.array(ref['s_re'][0][0]) + 1j * np.array(ref['s_im'][0][0]), abs=1e-3)
    assert res['junction_drive'][0]['phase'][0] == pytest.approx(ref['junction']['phi_amp'][0], rel=1e-4)


def test_a_dc_bias_gives_the_junction_lj_over_cos_phi0():
    """A port straight across the island: its bias current all goes through the junction (the port's 50 ohm is in
    parallel), so the small-signal answer is the linear circuit with Ic cos(phi0), sin(phi0) = Ib / Ic."""
    def island(ic):
        return doc([comp('P1', 'port'), comp('Cs', 'capacitor', c=300), comp('J1', 'jj', ic=ic, cj=5), comp('G', 'ground')],
                   [wire('P1.p', 'J1.1'), wire('P1.p', 'Cs.1'), wire('J1.2', 'G.g'), wire('Cs.2', 'G.g')],
                   signal={'start': '4', 'stop': '12', 'points': '5'})
    d = island(200)
    d['hb'].update({'pumps': [{'freq': '20', 'port': '1', 'power': '-200'}], 'dc': {'port': '1', 'current': '0.12'},
                    'npump': '4', 'nmod': '2', 'mixing': 'both'})
    ref = skrf_solve.solve(skrf_equivalent(island(200 * math.sqrt(1 - 0.6 ** 2)), '4', '12', '5'))
    assert s_of(jc_hb.solve_hb(d), 0, 0) == pytest.approx(s_of(ref, 0, 0), abs=1e-6)


def test_two_pump_tones_run_and_report_each_ones_drive():
    d = jpa_doc(points='3', start='4.5', stop='4.6', npump='3', nmod='2')
    d['hb']['pumps'].append({'freq': '7.3', 'port': '1', 'power': '-130'})
    res = jc_hb.solve_hb(d)
    assert len(res['pumps']) == 2 and len(res['junction_drive'][0]['phase']) == 2
    assert len(res['modes'][0]) == 2 and res['junction_drive'][0]['phase'][0] > res['junction_drive'][0]['phase'][1]


def test_a_dc_bias_with_three_wave_mixing_runs():
    d = jpa_doc(points='3', start='4.5', stop='4.6', npump='6', nmod='4', mixing='both')
    d['hb']['dc'] = {'port': '1', 'current': '0.05'}
    res = jc_hb.solve_hb(d)
    assert res['ok'] and any(m == [1] for m in res['modes'])  # odd modes appear with three-wave mixing
    # the DC anchor is invisible: with no bias the three-wave setup gives the four-wave result
    four = jc_hb.solve_hb(jpa_doc(points='3', start='4.74', stop='4.76'))
    both = jc_hb.solve_hb(jpa_doc(points='3', start='4.74', stop='4.76', mixing='both'))
    assert s_of(both, 0, 0) == pytest.approx(s_of(four, 0, 0), abs=5e-3)


def test_a_failure_inside_julia_is_reported_with_its_source():
    with pytest.raises(SchematicError, match='JosephsonCircuits.jl'):
        jc_hb.run({'kind': 'solve', 'circuit': [['X1', '1', '0', 1.0]], 'nports': 1, 'signal_hz': [5e9], 'pump_hz': [],
                   'sources': [], 'npump': [], 'nmod': [], 'dc': False, 'threewave': False, 'fourwave': True,
                   'iterations': 10, 'ftol': 1e-8, 'junctions': []})


def test_the_worker_is_restarted_when_it_dies():
    first = jc_hb.solve_hb(jpa_doc(points='1', start='4.7', stop='4.7'))
    worker.stop_worker()
    second = jc_hb.solve_hb(jpa_doc(points='1', start='4.7', stop='4.7'))
    assert s_of(first, 0, 0) == pytest.approx(s_of(second, 0, 0))


def test_a_pump_sweep_needs_a_tone_and_sensible_arguments():
    no_pump = jpa_doc()
    no_pump['hb']['pumps'] = []
    with pytest.raises(SchematicError, match='Add a pump tone'):
        jc_hb.pump_sweep(no_pump, -130, -120, 5)
    with pytest.raises(SchematicError, match='2 to'):
        jc_hb.pump_sweep(jpa_doc(), -130, -120, 1)
    with pytest.raises(SchematicError, match='no pump tone 2'):
        jc_hb.pump_sweep(jpa_doc(), -130, -120, 5, tone=2)
