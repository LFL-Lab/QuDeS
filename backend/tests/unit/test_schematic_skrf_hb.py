"""Harmonic balance of one junction in a scikit-rf circuit (services/schematic/skrf/hb.py) against closed forms.

A weak drive or a pump that is off must give the linear S-parameter solve; a DC bias Ib must give the solve with the
junction's inductance Lj / cos φ0, sin φ0 = Ib / Ic. With one harmonic the junction's phase is a pure sinusoid of
amplitude A, its current Ic 2 J1(A) at the tone, so the circuit must answer as the linear one with Lj A / (2 J1(A)).
"""
import math

import numpy as np
import pytest
from scipy import special

from backend.services.schematic.common import SchematicError
from backend.services.schematic.skrf import hb, modes, solve
from backend.tests.unit.test_schematic_skrf_modes import comp, doc, wire

IC_NA = 200


def transmon(ic=IC_NA, start='6.6', stop='7.0', points='81'):
    """Port - 20 fF - island; the island to ground through 300 fF and the junction (resonance near 6.88 GHz, Q ~ 500)."""
    return doc([comp('P1', 'port'), comp('Cc', 'capacitor', c=20), comp('Cs', 'capacitor', c=300),
                comp('J1', 'jj', ic=ic, cj=5), comp('G', 'ground')],
               [wire('P1.p', 'Cc.1'), wire('Cc.2', 'J1.1'), wire('Cc.2', 'Cs.1'), wire('J1.2', 'G.g'), wire('Cs.2', 'G.g')],
               start=start, stop=stop) | {'sweep': {'start': start, 'stop': stop, 'points': points, 'scale': 'linear'}}


def spec(d):
    sw = d['sweep']
    return {'start': float(sw['start']), 'stop': float(sw['stop']), 'points': int(sw['points'])}


def s11(res, o=0, run=None):
    src = res['runs'][run] if run else res
    return np.array(src['s_re'][o][0], float) + 1j * np.array(src['s_im'][o][0], float)


def linear_s11(d):
    r = solve.solve(d)
    return np.array(r['s_re'][0][0]) + 1j * np.array(r['s_im'][0][0])


def test_pump_off_is_the_linear_solve():
    d = transmon()
    r = hb.pumped(d, 'J1', pump_port='P1', pump_ghz=6.8, power_dbm=None, signal_port='P1', freq=spec(d))
    assert r['ok'] and r['analysis'] == 'pumped' and r['l_dc_nh'] is None
    assert np.max(np.abs(s11(r) - linear_s11(d))) < 1e-6
    assert r['junction']['lj_small_nh'][0] == pytest.approx(hb.PHI0_2PI / (IC_NA * 1e-9) * 1e9, rel=1e-9)


def test_a_weak_drive_is_the_linear_solve():
    d = transmon()
    r = hb.drive(d, 'J1', port='P1', freq=spec(d), power_dbm=-230)
    assert np.max(np.abs(s11(r, run='up') - linear_s11(d))) < 1e-6
    assert all(all(row) for row in r['runs']['up']['converged'])


@pytest.mark.parametrize('analysis', ['pumped', 'drive'])
def test_a_dc_bias_shows_lj_over_cos_phi0(analysis):
    d = transmon()
    ib = 0.6 * IC_NA * 1e-3  # uA
    if analysis == 'pumped':
        r = hb.pumped(d, 'J1', pump_port='P1', pump_ghz=6.8, power_dbm=None, signal_port='P1', freq=spec(d), dc_ua=ib)
        s = s11(r)
        assert r['junction']['phi_dc'][0] == pytest.approx(math.asin(0.6), rel=1e-9)
    else:
        r = hb.drive(d, 'J1', port='P1', freq=spec(d), power_dbm=-230, dc_ua=ib)
        s = s11(r, run='up')
    expected = linear_s11(transmon(ic=IC_NA * math.sqrt(1 - 0.36)))  # Lj / cos(phi0) = Phi0 / (2 pi Ic cos(phi0))
    assert np.max(np.abs(s - expected)) < 1e-6


def test_one_harmonic_is_the_describing_function():
    d = transmon(start='6.84', stop='6.84', points='1')
    r = hb.drive(d, 'J1', port='P1', freq=spec(d), power_dbm=-128, harmonics=1)
    j = r['runs']['up']['junction']
    a = j['phi_amp'][0][0]
    assert 0.05 < a < 0.5  # well into the nonlinearity
    assert j['i1'][0][0] == pytest.approx(2 * special.j1(a), rel=1e-9)
    # the circuit answers as the linear one with the junction's large-signal inductance Lj A / (2 J1(A))
    ic_eff = IC_NA * 2 * special.j1(a) / a
    assert j['lj_tone_nh'][0][0] == pytest.approx(hb.PHI0_2PI / (ic_eff * 1e-9) * 1e9, rel=1e-9)
    assert s11(r, run='up')[0] == pytest.approx(linear_s11(transmon(ic=ic_eff, start='6.84', stop='6.84', points='1'))[0], abs=1e-8)


def test_power_pulls_the_resonance_down_and_a_strong_drive_is_bistable():
    d = transmon(start='6.5', stop='6.95', points='91')
    r = hb.drive(d, 'J1', port='P1', freq=spec(d), power_dbm=None, sweep={'var': 'power', 'start': -150, 'stop': -110, 'points': 3},
                 direction='both')
    f = np.array(r['freq_ghz'])
    peaks = [f[np.nanargmax(np.array(r['runs']['down']['junction']['phi_amp'][o], float))] for o in range(3)]
    assert peaks[0] > peaks[1] > peaks[2]  # a softening (Kerr) resonance
    up = np.array(r['runs']['up']['junction']['phi_amp'][2], float)
    down = np.array(r['runs']['down']['junction']['phi_amp'][2], float)
    assert np.nanmax(np.abs(up - down)) > 0.05  # hysteresis between the sweeps
    assert np.allclose(np.array(r['runs']['up']['junction']['phi_amp'][0], float),
                       np.array(r['runs']['down']['junction']['phi_amp'][0], float), atol=1e-9)  # weak: one state


def test_a_lossless_circuit_sends_what_the_tone_loses_out_at_the_harmonics():
    """With the junction at the center of a lambda/2 line its third harmonic falls on the third mode: |S11| < 1 at the
    tone, and |S11|^2 + the power out at 2f .. 4f is the power in (every harmonic of the solve reported)."""
    d = doc([comp('P1', 'port'), comp('Cc', 'capacitor', c=8), comp('T1', 'cpw', w=10, s=6, length=6000),
             comp('J1', 'jj', ic=2000, cj=0), comp('T2', 'cpw', w=10, s=6, length=6000), comp('O', 'open')],
            [wire('P1.p', 'Cc.1'), wire('Cc.2', 'T1.1'), wire('T1.2', 'J1.1'), wire('J1.2', 'T2.1'), wire('T2.2', 'O.o')])
    r = hb.drive(d, 'J1', port='P1', freq={'start': 4.826, 'stop': 4.832, 'points': 61}, power_dbm=-125, harmonics=4)
    assert r['harmonic_orders'] == [2, 3, 4]
    run = r['runs']['up']
    refl = np.abs(s11(r, run='up')) ** 2
    out = sum(10 ** (np.array(run['harmonics_db'][0][k][0], float) / 10) for k in range(3))
    assert refl.min() < 0.9  # power really leaves at the harmonics near the resonance
    assert np.max(np.abs(refl + out - 1)) < 1e-8


def test_a_pump_near_the_resonance_amplifies_and_makes_an_idler():
    d = transmon()
    fp = 6.867513
    r = hb.pumped(d, 'J1', pump_port='P1', pump_ghz=fp, power_dbm=-136, signal_port='P1',
                  freq={'start': fp - 0.06, 'stop': fp + 0.06, 'points': 61}, harmonics=12, sidebands=6)
    gain = 20 * np.log10(np.abs(s11(r)))
    assert gain.max() > 3  # about 4.8 dB here
    idler = next(i for i in r['idlers'] if i['m'] == -2)  # 2 fp - fs: four-wave mixing
    assert np.nanmax(np.array(idler['db'][0][0], float)) > -10
    assert idler['f_ghz'][0] == pytest.approx(fp + 0.06, rel=1e-9)


def test_an_inductive_path_across_the_junction_shares_the_dc_bias():
    d = doc([comp('P1', 'port'), comp('Cc', 'capacitor', c=20), comp('Cs', 'capacitor', c=300), comp('L1', 'inductor', l=10),
             comp('J1', 'jj', ic=IC_NA, cj=5), comp('G', 'ground')],
            [wire('P1.p', 'Cc.1'), wire('Cc.2', 'J1.1'), wire('Cc.2', 'Cs.1'), wire('Cc.2', 'L1.1'), wire('J1.2', 'G.g'),
             wire('Cs.2', 'G.g'), wire('L1.2', 'G.g')], start='4', stop='12')
    r = hb.pumped(d, 'J1', pump_port='P1', pump_ghz=7, power_dbm=None, signal_port='P1', freq={'start': 4, 'stop': 12, 'points': 21},
                  dc_ua=0.1)
    assert r['l_dc_nh'] == pytest.approx(10, rel=1e-5)
    phi0 = r['junction']['phi_dc'][0]
    assert IC_NA * 1e-9 * math.sin(phi0) + hb.PHI0_2PI * phi0 / 10e-9 == pytest.approx(0.1e-6, rel=1e-6)


def test_a_series_junction_in_a_line_is_probed_across_both_terminals():
    """A junction in the center conductor of a lambda/2 CPW resonator: weak drive is the linear solve, and the
    junction at the current antinode (the center) is pulled further by the same power than one near the end."""
    def res(x):
        return doc([comp('P1', 'port'), comp('Cc', 'capacitor', c=8), comp('T1', 'cpw', w=10, s=6, length=x),
                    comp('J1', 'jj', ic=2000, cj=0), comp('T2', 'cpw', w=10, s=6, length=12000 - x), comp('O', 'open')],
                   [wire('P1.p', 'Cc.1'), wire('Cc.2', 'T1.1'), wire('T1.2', 'J1.1'), wire('J1.2', 'T2.1'), wire('T2.2', 'O.o')],
                   start='4.8', stop='5.0')
    d = res(6000)
    d['sweep']['points'] = '41'
    r = hb.drive(d, 'J1', port='P1', freq=spec(d), power_dbm=-230, harmonics=4)
    assert np.max(np.abs(s11(r, run='up') - linear_s11(d))) < 1e-6
    swing = {}
    for x in (6000, 1500):
        dx = res(x)
        f0 = modes.junction_modes(dx, 'J1')['modes'][0]['f_ghz']  # driven on its resonance (linewidth about 0.5 MHz)
        r = hb.drive(dx, 'J1', port='P1', freq={'start': f0, 'stop': f0, 'points': 1}, power_dbm=-145, harmonics=4)
        swing[x] = r['runs']['up']['junction']['i_peak'][0][0]
    assert swing[6000] / swing[1500] == pytest.approx(1 / math.sin(math.pi / 8), rel=0.15)  # the standing wave's current


def test_problems_are_reported():
    d = transmon()
    with pytest.raises(SchematicError, match='not a Josephson junction'):
        hb.drive(d, 'Cc', port='P1', freq=spec(d), power_dbm=-130)
    with pytest.raises(SchematicError, match='not below the critical current'):
        hb.pumped(d, 'J1', pump_port='P1', pump_ghz=6.8, power_dbm=None, signal_port='P1', freq=spec(d), dc_ua=0.25)
    with pytest.raises(SchematicError, match="no port 'P9'"):
        hb.drive(d, 'J1', port='P9', freq=spec(d), power_dbm=-130)
    with pytest.raises(SchematicError, match='power of the drive'):
        hb.drive(d, 'J1', port='P1', freq=spec(d), power_dbm=None)
    with pytest.raises(SchematicError, match='Harmonics'):
        hb.drive(d, 'J1', port='P1', freq=spec(d), power_dbm=-130, harmonics=0)
