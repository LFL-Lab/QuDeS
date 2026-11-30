"""Schematic tab, scikit-rf engine: the elements scikit-rf provides, each against a closed-form result
(services/schematic/skrf/solve.py).

Generic impedance / admittance against the resistor, inductor and the reciprocal impedance; finite-Q lumped parts
against their definition of Q at f0; terminations against their reflection coefficient and the delay of a line;
networks (tee, splitter, thru, attenuator, isolator, mismatches) against their S-matrix; line media against their
textbook impedance, cutoff and loss; couplers against their power split and unitarity.
"""
import math

import numpy as np
import pytest

from backend.services.schematic.common import SchematicError
from backend.services.schematic.skrf import catalog, solve

C0 = 299_792_458.0
ETA0 = 376.730313668


def comp(cid, type_, **params):
    return {'id': cid, 'type': type_, 'x': 0, 'y': 0, 'rotation': 0, 'mirror': False,
            'params': {k: str(v) for k, v in params.items()}}


def wire(a, b):
    a, b = a.split('.'), b.split('.')
    return {'id': f'{a[0]}{a[1]}_{b[0]}{b[1]}',
            'a': {'component': a[0], 'terminal': a[1]}, 'b': {'component': b[0], 'terminal': b[1]}}


def doc(components, wires, f_ghz='5', points='1', stop=None):
    return {'name': 't', 'components': components, 'wires': wires,
            'sweep': {'start': f_ghz, 'stop': stop or f_ghz, 'points': points, 'scale': 'linear'},
            'substrate': {'h': '500', 'eps_r': '11.45', 't': '0', 'tand': '0'}}


def s_of(res, i, j):
    return np.array(res['s_re'][i][j]) + 1j * np.array(res['s_im'][i][j])


def s_matrix(res, k=0):
    n = len(res['ports'])
    return np.array([[s_of(res, i, j)[k] for j in range(n)] for i in range(n)])


def one_port(element, wires=None, **kw):
    """Port -> element terminal 1, element terminal 2 (if it has one) to ground."""
    parts = [comp('P1', 'port'), element, comp('G', 'ground')]
    t = catalog.terminals_of(element['type'], element['params'])
    w = [wire('P1.p', f"{element['id']}.{t[0]}")]
    if len(t) > 1:
        w.append(wire(f"{element['id']}.{t[1]}", 'G.g'))
    return doc(parts, w + (wires or []), **kw)


def two_port(element, **kw):
    """Port 1 -> terminal 1, terminal 2 -> port 2."""
    e = element['id']
    return doc([comp('P1', 'port'), element, comp('P2', 'port')], [wire('P1.p', f'{e}.1'), wire(f'{e}.2', 'P2.p')], **kw)


# ------------------------------------------------------------------ generic impedance and admittance

def test_series_impedance_with_no_reactance_is_a_resistor():
    a = solve.solve(two_port(comp('Z1', 'series_z', r=75, x=0), f_ghz='1', stop='10', points='10'))
    b = solve.solve(two_port(comp('R1', 'resistor', r=75), f_ghz='1', stop='10', points='10'))
    assert s_of(a, 1, 0) == pytest.approx(s_of(b, 1, 0), abs=1e-12) and s_of(a, 0, 0) == pytest.approx(s_of(b, 0, 0), abs=1e-12)
    assert s_of(a, 0, 0)[0] == pytest.approx(75 / (75 + 100))


def test_series_impedance_with_reactance_is_that_inductor_at_that_frequency():
    f = 5e9
    x = 2 * math.pi * f * 4e-9
    z = solve.solve(one_port(comp('Z1', 'series_z', r=3, x=x)))
    ind = solve.solve(one_port(comp('L1', 'inductor', l=4, rs=3)))
    assert s_of(z, 0, 0)[0] == pytest.approx(s_of(ind, 0, 0)[0], abs=1e-12)
    z_in = 3 + 1j * x
    assert s_of(z, 0, 0)[0] == pytest.approx((z_in - 50) / (z_in + 50), abs=1e-12)


def test_admittance_is_the_reciprocal_impedance():
    y = complex(0.01, -0.02)
    a = solve.solve(one_port(comp('Y1', 'shunt_y', g=y.real, b=y.imag)))
    b = solve.solve(one_port(comp('Z1', 'series_z', r=(1 / y).real, x=(1 / y).imag)))
    assert s_of(a, 0, 0)[0] == pytest.approx(s_of(b, 0, 0)[0], abs=1e-12)
    assert s_of(a, 0, 0)[0] == pytest.approx((1 / y - 50) / (1 / y + 50), abs=1e-12)


def test_an_open_or_shorted_generic_element_is_an_open_or_a_short():
    open_ = solve.solve(two_port(comp('Y1', 'shunt_y', g=0, b=0)))
    thru = solve.solve(two_port(comp('Z1', 'series_z', r=0, x=0)))
    assert abs(s_of(open_, 1, 0)[0]) < 1e-12 and s_of(open_, 0, 0)[0] == pytest.approx(1)
    assert s_of(thru, 1, 0)[0] == pytest.approx(1) and abs(s_of(thru, 0, 0)[0]) < 1e-12


# ------------------------------------------------------------------ finite-Q lumped elements

def test_capacitor_q_has_the_quality_factor_it_was_given_at_f0():
    f0, q, c = 5e9, 80, 400e-15
    res = solve.solve(one_port(comp('C1', 'capacitor_q', c=400, f0=5, q=q)))
    s = s_of(res, 0, 0)[0]
    y = 1 / (50 * (1 + s) / (1 - s))
    assert y.imag / y.real == pytest.approx(q, rel=1e-6)          # Q = B / G
    assert y.imag == pytest.approx(2 * math.pi * f0 * c, rel=1e-6)  # the capacitance is untouched


def test_inductor_q_has_the_quality_factor_it_was_given_at_f0():
    f0, q, ind = 5e9, 60, 3e-9
    res = solve.solve(one_port(comp('L1', 'inductor_q', l=3, f0=5, q=q)))
    s = s_of(res, 0, 0)[0]
    z = 50 * (1 + s) / (1 - s)
    assert z.imag / z.real == pytest.approx(q, rel=1e-6)          # Q = X / R
    assert z.imag == pytest.approx(2 * math.pi * f0 * ind, rel=1e-6)


def test_inductor_q_loss_grows_with_frequency_and_its_dc_resistance_is_a_floor():
    d = one_port(comp('L1', 'inductor_q', l=3, f0=5, q=60, rdc=0.02), f_ghz='1', stop='9', points='3')
    s = s_of(solve.solve(d), 0, 0)
    z = 50 * (1 + s) / (1 - s)
    assert z[0].real < z[1].real < z[2].real and z[0].real > 0.02
    with pytest.raises(SchematicError, match='DC resistance') as err:
        solve.solve(one_port(comp('L1', 'inductor_q', l=3, f0=5, q=60, rdc=5)))
    assert err.value.component == 'L1'


# ------------------------------------------------------------------ terminations

def test_open_short_and_match_reflect_as_they_are_defined():
    assert s_of(solve.solve(one_port(comp('T1', 'open'))), 0, 0)[0] == pytest.approx(1)
    d = doc([comp('P1', 'port'), comp('T1', 'short')], [wire('P1.p', 'T1.s')])
    assert s_of(solve.solve(d), 0, 0)[0] == pytest.approx(-1)
    d = doc([comp('P1', 'port'), comp('T1', 'match', z0=75)], [wire('P1.p', 'T1.m')])
    assert s_of(solve.solve(d), 0, 0)[0] == pytest.approx((75 - 50) / (75 + 50))   # a 75 ohm resistor
    d = doc([comp('P1', 'port', z0=75), comp('T1', 'match', z0=75)], [wire('P1.p', 'T1.m')])
    assert abs(s_of(solve.solve(d), 0, 0)[0]) < 1e-12


def test_a_load_is_its_reflection_coefficient_in_its_impedance():
    d = doc([comp('P1', 'port'), comp('L1', 'load', gamma='0.5', z0=50)], [wire('P1.p', 'L1.l')])
    assert s_of(solve.solve(d), 0, 0)[0] == pytest.approx(0.5)
    d = doc([comp('P1', 'port'), comp('L1', 'load', gamma='0.5', z0=75)], [wire('P1.p', 'L1.l')])
    z = 75 * 1.5 / 0.5
    assert s_of(solve.solve(d), 0, 0)[0] == pytest.approx((z - 50) / (z + 50))
    d = doc([comp('P1', 'port'), comp('L1', 'load', gamma='0.3+0.4j', z0=50)], [wire('P1.p', 'L1.l')])
    assert s_of(solve.solve(d), 0, 0)[0] == pytest.approx(0.3 + 0.4j)
    with pytest.raises(SchematicError, match='at most 1'):
        solve.solve(doc([comp('P1', 'port'), comp('L1', 'load', gamma='1.5')], [wire('P1.p', 'L1.l')]))
    with pytest.raises(SchematicError, match='reflection'):
        solve.solve(doc([comp('P1', 'port'), comp('L1', 'load', gamma='half')], [wire('P1.p', 'L1.l')]))


@pytest.mark.parametrize('kind, gamma, params', [('delay_open', 1, {}), ('delay_short', -1, {}), ('delay_load', 0.4 - 0.3j, {'gamma': '0.4-0.3j'})])
def test_a_delayed_termination_is_its_reflection_turned_by_twice_the_line(kind, gamma, params):
    length_um = 7000
    d = doc([comp('P1', 'port'), comp('D1', kind, z0=50, length=length_um, eps_eff=1, **params)], [wire('P1.p', 'D1.t')],
            f_ghz='3', stop='9', points='4')
    res = solve.solve(d)
    for k, f in enumerate(res['freq_ghz']):
        beta_l = 2 * math.pi * f * 1e9 / C0 * length_um * 1e-6
        assert s_of(res, 0, 0)[k] == pytest.approx(gamma * np.exp(-2j * beta_l), abs=1e-9)


def test_a_delayed_termination_follows_the_effective_permittivity():
    def reflection(eps):
        d = doc([comp('P1', 'port'), comp('D1', 'delay_short', z0=50, length=2000, eps_eff=eps)], [wire('P1.p', 'D1.t')])
        return s_of(solve.solve(d), 0, 0)[0]
    for eps in (1.0, 4.0, 6.2):
        beta_l = 2 * math.pi * 5e9 * math.sqrt(eps) / C0 * 2e-3
        assert reflection(eps) == pytest.approx(-np.exp(-2j * beta_l), abs=1e-9)


# ------------------------------------------------------------------ networks

def test_a_tee_is_an_ideal_three_way_junction():
    d = doc([comp('P1', 'port'), comp('P2', 'port'), comp('P3', 'port'), comp('T1', 'tee')],
            [wire('P1.p', 'T1.1'), wire('P2.p', 'T1.2'), wire('P3.p', 'T1.3')])
    s = s_matrix(solve.solve(d))
    assert s == pytest.approx(np.full((3, 3), 2 / 3) - np.eye(3), abs=1e-12)  # S_ii = -1/3, S_ij = 2/3


@pytest.mark.parametrize('n', [3, 4, 6])
def test_an_n_way_splitter_splits_by_the_number_of_ports(n):
    parts = [comp(f'P{k}', 'port') for k in range(1, n + 1)] + [comp('S1', 'splitter', n=n)]
    d = doc(parts, [wire(f'P{k}.p', f'S1.{k}') for k in range(1, n + 1)])
    s = s_matrix(solve.solve(d))
    assert s == pytest.approx(2 / n * np.ones((n, n)) - np.eye(n), abs=1e-12)
    assert catalog.terminals_of('splitter', {'n': str(n)}) == [str(k) for k in range(1, n + 1)]


def test_a_thru_is_a_perfect_connection():
    s = s_matrix(solve.solve(two_port(comp('T1', 'thru'))))
    assert s == pytest.approx(np.array([[0, 1], [1, 0]]), abs=1e-12)


def test_an_attenuator_attenuates_by_its_s21_and_delays_by_its_length():
    res = solve.solve(two_port(comp('A1', 'attenuator', s21=-6, length=0, eps_eff=1)))
    assert abs(s_of(res, 1, 0)[0]) == pytest.approx(10 ** (-6 / 20), rel=1e-12)
    assert abs(s_of(res, 0, 0)[0]) < 1e-12 and s_of(res, 1, 0)[0] == pytest.approx(s_of(res, 0, 1)[0])
    res = solve.solve(two_port(comp('A1', 'attenuator', s21=-6, length=9000, eps_eff=1)))
    expected = 10 ** (-6 / 20) * np.exp(-1j * 2 * math.pi * 5e9 * 9e-3 / C0)
    assert s_of(res, 1, 0)[0] == pytest.approx(expected, abs=1e-12)


def test_an_isolator_passes_one_way():
    fwd = s_matrix(solve.solve(two_port(comp('I1', 'isolator', source='1'))))
    assert fwd == pytest.approx(np.array([[0, 0], [1, 0]]), abs=1e-12)  # terminal 1 -> terminal 2 only
    back = s_matrix(solve.solve(two_port(comp('I1', 'isolator', source='2'))))
    assert back == pytest.approx(np.array([[0, 1], [0, 0]]), abs=1e-12)
    with pytest.raises(SchematicError, match='one of 1, 2'):
        solve.solve(two_port(comp('I1', 'isolator', source='3')))


def test_an_impedance_step_reflects_by_its_impedances_and_conserves_power():
    s = s_matrix(solve.solve(two_port(comp('M1', 'impedance_mismatch', z1=50, z2=100))))
    assert s[0, 0] == pytest.approx((100 - 50) / (100 + 50), abs=1e-12)
    assert abs(s[0, 1]) ** 2 + abs(s[0, 0]) ** 2 == pytest.approx(1, abs=1e-12)
    assert s[1, 1] == pytest.approx(-s[0, 0], abs=1e-12)


def test_a_lossless_mismatch_has_the_return_loss_it_was_given():
    s = s_matrix(solve.solve(two_port(comp('M1', 'lossless_mismatch', s11=-10))))
    assert abs(s[0, 0]) == pytest.approx(10 ** (-10 / 20), rel=1e-12)
    assert abs(s[0, 1]) ** 2 == pytest.approx(1 - 0.1, rel=1e-12)
    assert s @ s.conj().T == pytest.approx(np.eye(2), abs=1e-12)  # lossless
    with pytest.raises(SchematicError, match='zero or negative'):
        solve.solve(two_port(comp('M1', 'lossless_mismatch', s11=3)))


# ------------------------------------------------------------------ line media

def derived(res, cid):
    return {d['label']: d['value'] for d in res['derived'][cid]}


def test_a_distributed_circuit_has_the_impedance_and_phase_of_its_rlgc():
    l_nh, c_pf = 280, 90
    d = two_port(comp('D1', 'distributed', r=0, l=l_nh, g=0, c=c_pf, length=300), f_ghz='2', stop='4', points='3')
    res = solve.solve(d)
    z0, v = math.sqrt(l_nh * 1e-9 / (c_pf * 1e-12)), 1 / math.sqrt(l_nh * 1e-9 * c_pf * 1e-12)
    assert derived(res, 'D1')['Z0'] == pytest.approx(z0, rel=1e-9)
    assert derived(res, 'D1')['ε_eff'] == pytest.approx((C0 / v) ** 2, rel=1e-6)
    # a lossless line between ports of its own impedance: no reflection, the phase is -beta L
    d = doc([comp('P1', 'port', z0=z0), comp('D1', 'distributed', r=0, l=l_nh, g=0, c=c_pf, length=300), comp('P2', 'port', z0=z0)],
            [wire('P1.p', 'D1.1'), wire('D1.2', 'P2.p')], f_ghz='2', stop='4', points='3')
    res = solve.solve(d)
    for k, f in enumerate(res['freq_ghz']):
        assert abs(s_of(res, 0, 0)[k]) < 1e-9
        assert s_of(res, 1, 0)[k] == pytest.approx(np.exp(-1j * 2 * math.pi * f * 1e9 / v * 0.3), abs=1e-9)


def test_a_coaxial_line_has_the_textbook_impedance():
    dint, dout, er = 0.91, 2.95, 2.1
    res = solve.solve(two_port(comp('X1', 'coax', dint=dint, dout=dout, er=er, tand=0, sigma='1e12', length=100)))
    z0 = 60 / math.sqrt(er) * math.log(dout / dint)
    assert derived(res, 'X1')['Z0'] == pytest.approx(z0, rel=5e-3)
    assert derived(res, 'X1')['ε_eff'] == pytest.approx(er, rel=1e-3)
    with pytest.raises(SchematicError, match='outer diameter') as err:
        solve.solve(two_port(comp('X1', 'coax', dint=3, dout=2)))
    assert err.value.component == 'X1'


def test_a_rectangular_waveguide_has_its_cutoff_and_is_evanescent_below_it():
    a_mm = 22.86
    fc = C0 / (2 * a_mm * 1e-3)
    d = two_port(comp('W1', 'rect_wg', a=a_mm, b=10.16, er=1, mode_type='te', m=1, n=0, sigma='1e14', length=50), f_ghz='5', stop='9', points='3')
    res = solve.solve(d)
    assert derived(res, 'W1')['Cutoff fc'] == pytest.approx(fc / 1e9, rel=1e-9)
    alpha = math.sqrt((math.pi / (a_mm * 1e-3)) ** 2 - (2 * math.pi * 5e9 / C0) ** 2)
    assert abs(s_of(res, 1, 0)[0]) < 2 * math.exp(-alpha * 0.05)   # 5 GHz is below the 6.56 GHz cutoff
    assert abs(s_of(res, 1, 0)[0]) < 0.02


def test_a_waveguide_between_ports_of_its_wave_impedance_delays_by_its_guide_wavelength():
    a_mm, f = 22.86, 9e9
    fc = C0 / (2 * a_mm * 1e-3)
    z_te = ETA0 / math.sqrt(1 - (fc / f) ** 2)
    beta = 2 * math.pi * f / C0 * math.sqrt(1 - (fc / f) ** 2)
    d = doc([comp('P1', 'port', z0=z_te), comp('W1', 'rect_wg', a=a_mm, b=10.16, er=1, sigma='1e14', length=30), comp('P2', 'port', z0=z_te)],
            [wire('P1.p', 'W1.1'), wire('W1.2', 'P2.p')], f_ghz='9')
    s = s_of(solve.solve(d), 1, 0)[0]
    assert abs(s) == pytest.approx(1, abs=1e-3)
    assert s == pytest.approx(np.exp(-1j * beta * 0.03), abs=2e-3)


def test_a_circular_waveguide_has_the_cutoff_of_its_mode():
    r_mm = 5.0
    te11 = solve.cutoff_hz(comp('W1', 'circ_wg', r=r_mm, er=1, mode_type='te', m=1, n=1, length=10))
    tm01 = solve.cutoff_hz(comp('W1', 'circ_wg', r=r_mm, er=1, mode_type='tm', m=0, n=1, length=10))
    assert te11 == pytest.approx(1.8412 * C0 / (2 * math.pi * r_mm * 1e-3), rel=1e-4)
    assert tm01 == pytest.approx(2.4048 * C0 / (2 * math.pi * r_mm * 1e-3), rel=1e-4)
    res = solve.solve(two_port(comp('W1', 'circ_wg', r=r_mm, er=1, mode_type='te', m=1, n=1, length=20), f_ghz='10', stop='30', points='3'))
    assert derived(res, 'W1')['Cutoff fc'] == pytest.approx(te11 / 1e9, rel=1e-9)
    assert abs(s_of(res, 1, 0)[0]) < 0.05   # 10 GHz is below the 17.6 GHz cutoff


def test_free_space_has_the_impedance_of_the_medium():
    res = solve.solve(two_port(comp('F1', 'freespace', er=1, ur=1, tand=0, length=30)))
    assert derived(res, 'F1')['Z0'] == pytest.approx(ETA0, rel=1e-3)
    res = solve.solve(two_port(comp('F1', 'freespace', er=4, ur=1, tand=0, length=30)))
    assert derived(res, 'F1')['Z0'] == pytest.approx(ETA0 / 2, rel=1e-3)
    assert derived(res, 'F1')['ε_eff'] == pytest.approx(4, rel=1e-3)


def test_a_defined_loss_line_loses_what_its_a_says_and_scales_with_the_square_root_of_frequency():
    d = two_port(comp('L1', 'defined_line', a=10, f_a=1, er=1, tand=0, z0=50, length=1000), f_ghz='1', stop='4', points='4')
    res = solve.solve(d)
    for k, f in enumerate(res['freq_ghz']):
        assert 20 * math.log10(abs(s_of(res, 1, 0)[k])) == pytest.approx(-10 * math.sqrt(f), abs=0.1)   # 10 dB/m at 1 GHz, 1 m


def test_media_lines_report_their_errors_by_name():
    with pytest.raises(SchematicError, match='W1: m and n cannot both be 0'):
        solve.solve(two_port(comp('W1', 'rect_wg', a=22, b=10, er=1, mode_type='te', m=0, n=0, sigma='58e6', length=10)))
    with pytest.raises(SchematicError, match='TM mode needs'):
        solve.solve(two_port(comp('W1', 'rect_wg', a=22, b=10, er=1, mode_type='tm', m=1, n=0, sigma='58e6', length=10)))
    with pytest.raises(SchematicError, match='one of te, tm'):
        solve.solve(two_port(comp('W1', 'rect_wg', a=22, b=10, er=1, mode_type='hybrid', m=1, n=0, sigma='58e6', length=10)))
    with pytest.raises(SchematicError, match='whole number'):
        solve.solve(two_port(comp('W1', 'circ_wg', r=5, er=1, mode_type='te', m=1.5, n=1, length=10)))
    with pytest.raises(SchematicError, match='at least 1'):
        solve.solve(doc([comp('P1', 'port'), comp('D1', 'delay_open', eps_eff=0.5)], [wire('P1.p', 'D1.t')]))


# ------------------------------------------------------------------ couplers and hybrids

def four_port(element, **kw):
    e = element['id']
    parts = [comp(f'P{k}', 'port') for k in range(1, 5)] + [element]
    return doc(parts, [wire(f'P{k}.p', f'{e}.{k}') for k in range(1, 5)], **kw)


def test_a_hybrid_splits_power_equally_between_transmit_and_coupled():
    s = s_matrix(solve.solve(four_port(comp('H1', 'hybrid', t_phase=180, phase_diff=90))))
    assert abs(s[1, 0]) ** 2 == pytest.approx(0.5) and abs(s[2, 0]) ** 2 == pytest.approx(0.5)
    assert abs(s[3, 0]) < 1e-12 and abs(s[0, 0]) < 1e-12           # matched, port 4 isolated from port 1
    assert s @ s.conj().T == pytest.approx(np.eye(4), abs=1e-12)  # lossless


def test_a_quadrature_hybrid_has_ninety_degrees_between_its_arms():
    s = s_matrix(solve.solve(four_port(comp('Q1', 'quad_hybrid', t_phase=0))))
    assert abs(s[1, 0]) == pytest.approx(math.sqrt(0.5)) and abs(s[2, 0]) == pytest.approx(math.sqrt(0.5))
    assert np.degrees(np.angle(s[2, 0] / s[1, 0])) == pytest.approx(-90, abs=1e-9)
    assert s @ s.conj().T == pytest.approx(np.eye(4), abs=1e-12)


def test_a_180_degree_hybrid_has_sum_and_difference_ports():
    s = s_matrix(solve.solve(four_port(comp('H1', 'hybrid180'))))
    assert abs(s[1, 0]) ** 2 == pytest.approx(0.5) and abs(s[2, 0]) ** 2 == pytest.approx(0.5) and abs(s[3, 0]) < 1e-12
    assert s @ s.conj().T == pytest.approx(np.eye(4), abs=1e-12)
    # port 4 splits to 2 and 3 as well, in opposite phase to the split of port 1
    assert abs(s[1, 3]) ** 2 == pytest.approx(0.5)
    assert np.angle(s[2, 3] / s[1, 3]) != pytest.approx(np.angle(s[2, 0] / s[1, 0]), abs=1e-6)


def test_a_directional_coupler_couples_what_it_says_and_the_rest_goes_through():
    s = s_matrix(solve.solve(four_port(comp('C1', 'coupler', coupling=-10, t_phase=0, phase_diff=-90))))
    assert abs(s[2, 0]) == pytest.approx(10 ** (-10 / 20), rel=1e-12)                 # coupled
    assert abs(s[1, 0]) == pytest.approx(math.sqrt(1 - 10 ** (-10 / 10)), rel=1e-12)  # through
    assert abs(s[3, 0]) < 1e-12                                                          # isolated
    assert s @ s.conj().T == pytest.approx(np.eye(4), abs=1e-12)
    with pytest.raises(SchematicError, match='coupling is a loss'):
        solve.solve(four_port(comp('C1', 'coupler', coupling=3, t_phase=0, phase_diff=0)))
    with pytest.raises(SchematicError, match='amplify'):   # arms in phase: not a passive coupler
        solve.solve(four_port(comp('C1', 'coupler', coupling=-3, t_phase=0, phase_diff=0)))
    with pytest.raises(SchematicError, match='amplify') as err:
        solve.solve(four_port(comp('H1', 'hybrid', t_phase=180, phase_diff=0)))
    assert err.value.component == 'H1'


def test_a_dual_coupler_never_amplifies():
    s = s_matrix(solve.solve(four_port(comp('D1', 'dual_coupler', c1=-3, c2=-6))))
    assert np.linalg.eigvalsh(np.eye(4) - s @ s.conj().T).min() > -1e-9   # I - S S^H is positive semidefinite: passive
    assert abs(s[0, 1]) > 0 and abs(s[2, 0]) > 0
    with pytest.raises(SchematicError, match='a loss'):
        solve.solve(four_port(comp('D1', 'dual_coupler', c1=2, c2=-6)))


# ------------------------------------------------------------------ the library itself

def test_every_element_of_the_library_solves_with_its_defaults():
    """Each catalog entry, placed with its default parameters between ports, gives a finite S-matrix."""
    for t, d in catalog.COMPONENTS.items():
        if t in ('port', 'ground', 'node', 'touchstone'):
            continue
        params = {p['key']: p['default'] for p in d['params']}
        terms = catalog.terminals_of(t, params)
        e = comp('E1', t, **params)
        parts = [e, comp('G', 'ground')]
        wires = []
        if t in catalog.TERMINATIONS:
            parts.append(comp('P1', 'port'))
            wires.append(wire('P1.p', f'E1.{terms[0]}'))
        else:
            for k, term in enumerate(terms, 1):
                parts.append(comp(f'P{k}', 'port'))
                wires.append(wire(f'P{k}.p', f'E1.{term}'))
        res = solve.solve(doc(parts, wires, f_ghz='2', stop='8', points='3'))
        assert res['ok'] and len(res['ports']) == len(parts) - 2, t
        assert np.all(np.isfinite(np.array(res['s_re']))), t


def test_the_library_groups_every_element_and_declares_what_the_frontend_needs():
    pub = catalog.public()
    assert {c['category'] for c in pub['components']} <= set(pub['categories']) and pub['engine'] == 'skrf'
    assert {'series_z', 'shunt_y', 'capacitor_q', 'inductor_q', 'match', 'load', 'short', 'delay_open', 'delay_short', 'delay_load',
            'thru', 'tee', 'splitter', 'attenuator', 'isolator', 'impedance_mismatch', 'lossless_mismatch', 'coax', 'rect_wg',
            'circ_wg', 'freespace', 'distributed', 'defined_line', 'hybrid', 'quad_hybrid', 'hybrid180', 'coupler',
            'dual_coupler', 'cpw', 'mline', 'tline', 'jj', 'squid', 'touchstone'} <= {c['type'] for c in pub['components']}
    for c in pub['components']:
        assert c['terminals'] and c['label'] and c['prefix']
        for prm in c['params']:
            assert {'key', 'label', 'unit', 'default'} <= set(prm)
            if prm.get('kind') == 'choice':
                assert prm['options'] and prm['default'] in [o['value'] for o in prm['options']]
