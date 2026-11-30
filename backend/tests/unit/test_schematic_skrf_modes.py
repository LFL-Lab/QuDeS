"""Schematic tab: modes seen by a Josephson junction (services/schematic/skrf/modes.py) against closed-form results.

The junction is taken out, the admittance of the rest is read across its terminals, and the modes are where the
total susceptance crosses zero. For a transmon-like circuit the answers are known exactly: f = 1/(2π√(Lj·C)),
Q = ωC/G, anharmonicity = -E_C = -e²/(2C h).
"""
import math

import pytest
from scipy import constants

from backend.services.schematic.common import SchematicError
from backend.services.schematic.skrf import modes, solve

PHI0 = constants.h / (2 * constants.e)
E, H = constants.e, constants.h


def comp(cid, type_, **params):
    return {'id': cid, 'type': type_, 'x': 0, 'y': 0, 'rotation': 0, 'mirror': False,
            'params': {k: str(v) for k, v in params.items()}}


def wire(a, b):
    a, b = a.split('.'), b.split('.')
    return {'id': f'{a[0]}{a[1]}_{b[0]}{b[1]}',
            'a': {'component': a[0], 'terminal': a[1]}, 'b': {'component': b[0], 'terminal': b[1]}}


def doc(components, wires, start='1', stop='12'):
    return {'name': 't', 'components': components, 'wires': wires,
            'sweep': {'start': start, 'stop': stop, 'points': '11', 'scale': 'linear'},
            'substrate': {'h': '500', 'eps_r': '11.45', 't': '0', 'tand': '0'}}


def grounded_transmon(c_shunt=80, c_couple=5, ic=30, cj=2):
    """Port - coupling capacitor - island; island to ground through a shunt capacitor and the junction."""
    return doc([comp('P1', 'port'), comp('Cc', 'capacitor', c=c_couple), comp('Cs', 'capacitor', c=c_shunt),
                comp('J1', 'jj', ic=ic, cj=cj), comp('G', 'ground')],
               [wire('P1.p', 'Cc.1'), wire('Cc.2', 'J1.1'), wire('Cc.2', 'Cs.1'), wire('J1.2', 'G.g'), wire('Cs.2', 'G.g')])


def test_grounded_transmon_matches_the_closed_form():
    res = modes.junction_modes(grounded_transmon(), 'J1')
    assert len(res['modes']) == 1
    m = res['modes'][0]
    lj = PHI0 / (2 * math.pi * 30e-9)
    assert res['lj_nh'] == pytest.approx(lj * 1e9)
    # the 5 fF coupling capacitor reaches ground through the 50 ohm port: nearly a plain capacitance
    c_tot = 80e-15 + 2e-15 + 5e-15
    f_expected = 1 / (2 * math.pi * math.sqrt(lj * c_tot))
    assert m['f_ghz'] * 1e9 == pytest.approx(f_expected, rel=2e-3)
    assert m['c_eff_ff'] == pytest.approx(c_tot * 1e15, rel=2e-3)
    assert m['ec_mhz'] == pytest.approx(E ** 2 / (2 * c_tot) / H / 1e6, rel=2e-3)
    assert m['anharmonicity_mhz'] == pytest.approx(-m['ec_mhz'], rel=1e-5)  # alpha = -E_C for a single transmon
    assert m['participation'] == pytest.approx(1.0, abs=2e-3)
    assert res['cross_kerr_mhz'][0][0] == pytest.approx(m['anharmonicity_mhz'] * 2, rel=1e-9)  # chi_mm = 2 alpha_m


def test_exact_frequency_and_q_against_a_direct_root_find():
    from scipy.optimize import brentq
    lj = PHI0 / (2 * math.pi * 30e-9)

    def y_total(f):
        w = 2 * math.pi * f
        y_env = 1j * w * 80e-15 + 1 / (50 + 1 / (1j * w * 5e-15))   # shunt C || (coupling C in series with the port)
        return y_env + 1j * w * 2e-15 + 1 / (1j * w * lj)

    f0 = brentq(lambda f: y_total(f).imag, 3e9, 8e9, xtol=1e-3)
    df = 1e3
    slope = (y_total(f0 + df).imag - y_total(f0 - df).imag) / (2 * math.pi * 2 * df)
    q = (2 * math.pi * f0 * slope / 2) / y_total(f0).real
    m = modes.junction_modes(grounded_transmon(), 'J1')['modes'][0]
    assert m['f_ghz'] * 1e9 == pytest.approx(f0, rel=1e-7)
    assert m['q'] == pytest.approx(q, rel=1e-4)
    assert 1e3 < m['q'] < 1e4  # Q = C_tot / (w Cc^2 50 ohm), about 2e3 for 5 fF into 50 ohm


def test_lossless_circuit_has_no_finite_q():
    # the port is not connected to the island: a bare L || C
    d = doc([comp('P1', 'port'), comp('R1', 'resistor'), comp('Cs', 'capacitor', c=80), comp('J1', 'jj'), comp('G', 'ground')],
            [wire('P1.p', 'R1.1'), wire('R1.2', 'G.g'), wire('Cs.1', 'J1.1'), wire('J1.2', 'G.g'), wire('Cs.2', 'G.g')])
    res = modes.junction_modes(d, 'J1')
    assert len(res['modes']) == 1
    assert res['modes'][0]['q'] is None or res['modes'][0]['q'] > 1e12


def test_floating_transmon_uses_the_series_capacitance_of_its_islands():
    d = doc([comp('P1', 'port'), comp('C1', 'capacitor', c=100), comp('C2', 'capacitor', c=60),
             comp('J1', 'jj', ic=25, cj=3), comp('Cc', 'capacitor', c=2), comp('G', 'ground')],
            [wire('P1.p', 'Cc.1'), wire('Cc.2', 'J1.1'), wire('J1.1', 'C1.1'), wire('C1.2', 'G.g'),
             wire('J1.2', 'C2.1'), wire('C2.2', 'G.g')])
    m = modes.junction_modes(d, 'J1')['modes'][0]
    lj = PHI0 / (2 * math.pi * 25e-9)
    # island 1 reaches ground through C1 and, via the (nearly grounded) port, the 2 fF coupling capacitor
    c1, c2 = 102e-15, 60e-15
    c_tot = 3e-15 + c1 * c2 / (c1 + c2)
    assert m['f_ghz'] * 1e9 == pytest.approx(1 / (2 * math.pi * math.sqrt(lj * c_tot)), rel=3e-3)
    assert m['c_eff_ff'] == pytest.approx(c_tot * 1e15, rel=3e-3)


def test_qubit_and_resonator_give_two_modes_with_a_dispersive_shift():
    # a quarter-wave-ish LC resonator coupled to the transmon island, read through a port
    d = doc([comp('P1', 'port'), comp('Cp', 'capacitor', c=3), comp('Lr', 'inductor', l=2), comp('Cr', 'capacitor', c=250),
             comp('Cg', 'capacitor', c=8), comp('Cs', 'capacitor', c=75), comp('J1', 'jj', ic=30, cj=2), comp('G', 'ground')],
            [wire('P1.p', 'Cp.1'), wire('Cp.2', 'Cr.1'), wire('Cr.1', 'Lr.1'), wire('Lr.2', 'G.g'), wire('Cr.2', 'G.g'),
             wire('Cr.1', 'Cg.1'), wire('Cg.2', 'J1.1'), wire('Cg.2', 'Cs.1'), wire('J1.2', 'G.g'), wire('Cs.2', 'G.g')],
            start='2', stop='12')
    res = modes.junction_modes(d, 'J1')
    f = [m['f_ghz'] for m in res['modes']]
    assert len(f) == 2 and f == sorted(f)
    assert 4 < f[0] < 6 < f[1] < 9
    qubit, resonator = res['modes']
    assert qubit['participation'] > 0.8 > 0.2 > resonator['participation'] > 0
    assert qubit['anharmonicity_mhz'] < -150 and abs(resonator['anharmonicity_mhz']) < 5
    chi = res['cross_kerr_mhz']
    assert chi[0][1] == pytest.approx(chi[1][0], rel=1e-12) and -20 < chi[0][1] < 0
    # chi_mn = -E_J phi_m^2 phi_n^2, so chi_qr^2 = chi_qq * chi_rr
    assert chi[0][1] ** 2 == pytest.approx(chi[0][0] * chi[1][1], rel=1e-6)


def test_squid_modes_move_with_flux():
    def f_at(flux):
        d = grounded_transmon()
        d['components'] = [c if c['id'] != 'J1' else comp('J1', 'squid', ic=60, asym=0, flux=flux, cj=2) for c in d['components']]
        return modes.junction_modes(d, 'J1', start=0.5e9, stop=12e9)['modes'][0]['f_ghz']
    assert f_at(0.0) > f_at(0.25) > f_at(0.4)
    ratio = (f_at(0.0) / f_at(0.25)) ** 4   # f ~ Lj^-1/2 ~ Ic^1/2 ~ cos(pi flux)^1/2 at fixed C, so (f0 / f.25) ** 4 = 1 / cos(pi/4) ** 2 = 2
    assert 1.8 < ratio < 2.2


def test_narrow_search_window_and_empty_result():
    assert modes.junction_modes(grounded_transmon(), 'J1', start=8e9, stop=12e9)['modes'] == []
    res = modes.junction_modes(grounded_transmon(), 'J1', start=4e9, stop=6e9)
    assert res['range_ghz'] == pytest.approx([4.0, 6.0]) and len(res['modes']) == 1


@pytest.mark.parametrize('target, message', [('Cs', 'not a Josephson junction'), ('nope', 'not a Josephson junction')])
def test_only_junctions_can_be_analyzed(target, message):
    with pytest.raises(SchematicError, match=message):
        modes.junction_modes(grounded_transmon(), target)


def test_junction_shorted_to_itself_or_suppressed_is_reported():
    d = doc([comp('P1', 'port'), comp('J1', 'jj'), comp('R1', 'resistor')], [wire('P1.p', 'R1.1'), wire('J1.1', 'J1.2')])
    with pytest.raises(SchematicError, match='same node'):
        modes.junction_modes(d, 'J1')
    d = grounded_transmon()
    d['components'] = [c if c['id'] != 'J1' else comp('J1', 'squid', ic=60, asym=0, flux=0.5, cj=2) for c in d['components']]
    with pytest.raises(SchematicError, match='fully suppressed'):
        modes.junction_modes(d, 'J1')


def test_the_schematic_ports_are_terminated_not_driven():
    # the same circuit with a port impedance of 50 vs 5 ohm: the frequency barely moves, the Q changes
    a = grounded_transmon()
    b = grounded_transmon()
    b['components'][0]['params']['z0'] = '5'
    ma = modes.junction_modes(a, 'J1')['modes'][0]
    mb = modes.junction_modes(b, 'J1')['modes'][0]
    assert ma['f_ghz'] == pytest.approx(mb['f_ghz'], rel=1e-5)
    assert ma['q'] != pytest.approx(mb['q'], rel=0.1)


def test_probing_a_junction_whose_terminal_goes_nowhere_is_reported():
    d = doc([comp('P1', 'port'), comp('R1', 'resistor'), comp('J1', 'jj'), comp('G', 'ground')],
            [wire('P1.p', 'R1.1'), wire('R1.2', 'G.g'), wire('J1.2', 'G.g')])
    with pytest.raises(SchematicError, match='Nothing is connected'):
        modes.junction_modes(d, 'J1')


def test_junction_modes_leave_the_document_untouched():
    d = grounded_transmon()
    before = repr(d)
    modes.junction_modes(d, 'J1')
    solve.solve(d)
    assert repr(d) == before
