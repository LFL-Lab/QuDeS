"""LOM analysis (services/lom.py) against exact results."""
import math

import numpy as np
import pytest

from backend.services import lom

H = lom.H_PLANCK
E = lom.E_CHARGE


def charge_basis_transmon(ej_ghz, ec_ghz, n_max=40, ng=0.0):
    """Exact transmon: H = 4 E_C (n - n_g)^2 - E_J cos(phi)."""
    n = np.arange(-n_max, n_max + 1)
    h = np.diag(4 * ec_ghz * (n - ng) ** 2.0) - ej_ghz / 2 * (np.eye(len(n), k=1) + np.eye(len(n), k=-1))
    e = np.linalg.eigvalsh(h)
    return e[1] - e[0], (e[2] - e[1]) - (e[1] - e[0])


def test_grounded_transmon_matches_charge_basis():
    c_ff, lj_nh = 80.0, 12.0
    res = lom.analyze({'nets': ['q'], 'matrix': [[c_ff]], 'unit': 'fF',
                       'junctions': [{'name': 'J1', 'a': 'q', 'b': 'ground', 'lj': lj_nh}],
                       'fock': {'nonlinear': 20}})
    j = res['junctions'][0]
    assert j['ec_ghz'] == pytest.approx(E ** 2 / (2 * c_ff * 1e-15) / H / 1e9, rel=1e-9)
    assert j['c_sigma_ff'] == pytest.approx(c_ff, rel=1e-9)
    f01, alpha = charge_basis_transmon(j['ej_ghz'], j['ec_ghz'])
    (mode,) = res['modes']
    assert mode['f_ghz'] == pytest.approx(f01, abs=2e-4)
    assert mode['alpha_mhz'] == pytest.approx(alpha * 1e3, abs=0.5)
    assert mode['participation']['J1'] == pytest.approx(1.0)


def test_floating_transmon_uses_series_capacitance():
    # Two pads to ground (c1, c2) and to each other (c12): C_sigma = c12 + c1 c2 / (c1 + c2).
    c1, c2, c12 = 60.0, 40.0, 10.0
    maxwell = [[c1 + c12, -c12], [-c12, c2 + c12]]
    res = lom.analyze({'nets': ['a', 'b'], 'matrix': maxwell, 'unit': 'fF',
                       'junctions': [{'a': 'a', 'b': 'b', 'lj': '14nH'}], 'fock': {'nonlinear': 20}})
    assert res['free_coordinates'] == 1  # the common mode
    j = res['junctions'][0]
    assert j['c_sigma_ff'] == pytest.approx(c12 + c1 * c2 / (c1 + c2), rel=1e-9)
    # E_J / E_C ~ 20 here: the exact levels still depend on the offset charge
    # by a few MHz; LOM (no offset charge) must land inside that spread.
    lo, hi = sorted(charge_basis_transmon(j['ej_ghz'], j['ec_ghz'], ng=g)[0] for g in (0.0, 0.5))
    assert lo - 1e-3 <= res['modes'][0]['f_ghz'] <= hi + 1e-3
    f01, alpha = charge_basis_transmon(j['ej_ghz'], j['ec_ghz'], ng=0.25)
    assert res['modes'][0]['f_ghz'] == pytest.approx(f01, abs=2e-3)
    assert res['modes'][0]['alpha_mhz'] == pytest.approx(alpha * 1e3, abs=5)


def test_grounding_a_net_and_junction_capacitance():
    base = {'nets': ['q', 'line'], 'matrix': [[70.0, -5.0], [-5.0, 200.0]], 'unit': 'fF'}
    res = lom.analyze({**base, 'grounded': ['line'], 'junctions': [{'a': 'q', 'b': 'ground', 'lj': 10, 'cj': 3}]})
    assert res['junctions'][0]['c_sigma_ff'] == pytest.approx(73.0, rel=1e-9)  # C_qq (incl. 5 fF to line) + Cj


def test_resonator_dispersive_shift_sign_and_size():
    # Transmon ~5 GHz capacitively coupled to a 7 GHz lambda/4 resonator.
    maxwell = [[75.0, -5.0], [-5.0, 25.0]]
    res = lom.analyze({'nets': ['q', 'claw'], 'matrix': maxwell, 'unit': 'fF',
                       'junctions': [{'name': 'J', 'a': 'q', 'b': 'ground', 'lj': 13}],
                       'resonators': [{'name': 'R', 'net': 'claw', 'freq_ghz': 7.0, 'z0': 50, 'kind': 'quarter'}],
                       'fock': {'nonlinear': 12, 'linear': 6}})
    q = next(m for m in res['modes'] if m['label'] == 'J')
    r = next(m for m in res['modes'] if m['label'] == 'R')
    assert r['kind'] == 'resonator' and q['kind'] == 'qubit'
    assert 6.0 < r['f_ghz'] < 7.0  # the claw loads the resonator down
    chi = res['chi_mhz'][q['mode'] - 1][r['mode'] - 1]
    assert r['participation']['J'] < 0.05

    # Independent exact check: transmon in the charge basis, resonator in a
    # Fock basis, charge coupling through the inverse capacitance matrix.
    rr = res['resonators'][0]
    lr, cr = rr['l_nh'] * 1e-9, rr['c_ff'] * 1e-15
    ci = np.linalg.inv(np.array([[75.0, -5.0], [-5.0, 25.0]]) * 1e-15 + np.diag([0, cr]))
    ej = res['junctions'][0]['ej_ghz'] * 1e9 * H
    n = np.arange(-15, 16)
    hq = np.diag(0.5 * ci[0, 0] * (2 * E * n) ** 2) - ej / 2 * (np.eye(len(n), k=1) + np.eye(len(n), k=-1))
    crp = 1 / ci[1, 1]
    wr = 1 / math.sqrt(lr * crp)
    a = np.diag(np.sqrt(np.arange(1, 10)), 1)
    qr = 1j * math.sqrt(lom.HBAR * wr * crp / 2) * (a.T - a)
    hfull = (np.kron(hq, np.eye(10)) + np.kron(np.eye(len(n)), lom.HBAR * wr * a.T @ a)
             + ci[0, 1] * np.kron(np.diag(2 * E * n), qr))
    lv = np.linalg.eigvalsh(hfull) / H / 1e9
    lv = lv - lv[0]
    # Levels: 0, qubit, resonator, 2 x qubit, qubit + resonator.
    assert q['f_ghz'] == pytest.approx(lv[1], abs=2e-4)
    assert r['f_ghz'] == pytest.approx(lv[2], abs=2e-4)
    assert chi == pytest.approx((lv[4] - lv[1] - lv[2]) * 1e3, abs=0.02)
    assert -20 < chi < 0


def test_errors():
    with pytest.raises(lom.LomError):
        lom.analyze({'nets': ['q'], 'matrix': [[80.0]], 'unit': 'fF', 'junctions': []})
    with pytest.raises(lom.LomError):
        lom.analyze({'nets': ['q'], 'matrix': [[80.0]], 'unit': 'fF',
                     'junctions': [{'a': 'x', 'b': 'ground', 'lj': 10}]})


def test_parse_q3d_export():
    text = '''Setup1:LastAdaptive
Problem Type:  C
C Units:fF, G Units:mSie

Capacitance Matrix
\ta\tb\t
a\t8.0E+01\t-1.0E+01
b\t-1.0E+01\t6.0E+01

Capacitance Matrix Coupling Coefficient
\ta\tb\t
a\t1\t0.1
b\t0.1\t1
'''
    out = lom.parse_cap_file(text)
    assert out['nets'] == ['a', 'b'] and out['unit'] == 'fF'
    assert out['matrix'] == [[80.0, -10.0], [-10.0, 60.0]]
    assert out['solution'] == 'Setup1:LastAdaptive'


def test_quantity_parsing():
    assert lom.quantity('10nH', 'H', 'n') == pytest.approx(10e-9)
    assert lom.quantity(10, 'H', 'n') == pytest.approx(10e-9)
    assert lom.quantity('2 fF', 'F', 'f') == pytest.approx(2e-15)
    assert lom.quantity('12', 'H', 'n') == pytest.approx(12e-9)
    assert math.isclose(lom.quantity('1.5pF', 'F', 'f'), 1.5e-12)
