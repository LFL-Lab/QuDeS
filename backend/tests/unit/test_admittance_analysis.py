"""Black-box quantization of a Touchstone file with the junctions as ports (services/admittance/analysis.py), on
lumped circuits written to Touchstone here.

A transmon (port 1 across it) capacitively coupled to an LC resonator that a capacitor couples to a 50 ohm feed (port
2): the modes and linewidths match the circuit's exact complex eigenfrequencies (det Y(s) = 0, mpmath), the qubit's
zero-point phase, anharmonicity and dispersive shift match the LOM normal-mode solution of the same lossless circuit,
and the Purcell T1 curve at the qubit equals the qubit mode's T1. Two transmons coupled by a capacitor, both junction
ports and nothing else: their exchange-split modes and the static ZZ match the LOM.
"""
import math

import mpmath as mp
import numpy as np
import pytest
import skrf as rf

from backend.services import lom
from backend.services.admittance import analysis as an

CQ, CG, CR, CK, LR, LJ, R = 80e-15, 5e-15, 400e-15, 10e-15, 1.2e-9, 12e-9, 50.0


def _kron(y, keep, drop):
    """Eliminate the `drop` nodes of a nodal admittance matrix (F, N, N)."""
    k, d = np.ix_(keep, keep), np.ix_(keep, drop)
    return y[(slice(None),) + k] - y[(slice(None),) + d] @ np.linalg.inv(y[(slice(None),) + np.ix_(drop, drop)]) @ \
        y[(slice(None),) + np.ix_(drop, keep)]


def _add(y, a, b, val):
    y[:, a, a] += val
    if b is not None:
        y[:, b, b] += val
        y[:, a, b] -= val
        y[:, b, a] -= val


@pytest.fixture(scope='module')
def readout(tmp_path_factory):
    f = np.linspace(4e9, 9e9, 20001)
    w = 2 * np.pi * f
    y = np.zeros((len(f), 3, 3), complex)  # nodes: qubit (port 1), resonator, feed (port 2)
    _add(y, 0, None, 1j * w * CQ)
    _add(y, 0, 1, 1j * w * CG)
    _add(y, 1, None, 1j * w * CR + 1 / (1j * w * LR))
    _add(y, 1, 2, 1j * w * CK)
    nw = rf.Network(frequency=rf.Frequency.from_f(f, unit='hz'), y=_kron(y, [0, 2], [1]), z0=50)
    path = tmp_path_factory.mktemp('adm') / 'readout'
    nw.write_touchstone(str(path))
    return str(path) + '.s2p'


def _exact_modes():
    def det(s):
        m = mp.matrix(3, 3)
        for a, b, val in ((0, None, s * CQ + 1 / (s * LJ)), (0, 1, s * CG), (1, None, s * CR + 1 / (s * LR)),
                          (1, 2, s * CK), (2, None, 1 / R)):
            m[a, a] += val
            if b is not None:
                m[b, b] += val
                m[a, b] -= val
                m[b, a] -= val
        return mp.det(m)
    out = []
    for f0 in (4.98e9, 7.137e9):
        s = mp.findroot(det, mp.mpc(-1e6, 2 * mp.pi * f0))
        out.append((float(s.imag) / (2 * math.pi), -2 * float(s.real)))  # (f, κ)
    return out


def test_modes_and_linewidths_are_the_circuit_eigenfrequencies(readout):
    r = an.analyze(readout, [{'role': 'junction', 'lj_nh': LJ * 1e9}, {'role': 'load', 'z_re': 50}])
    assert [m['kind'] for m in r['modes']] == ['qubit', 'resonator']
    for m, (f, kappa) in zip(r['modes'], _exact_modes()):
        assert m['f_ghz'] * 1e9 == pytest.approx(f, rel=1e-7)
        assert m['kappa_mhz'] * 1e6 * 2 * math.pi == pytest.approx(kappa, rel=2e-3)
        assert m['t1_us'] * 1e-6 == pytest.approx(1 / kappa, rel=2e-3)
    assert r['warnings'] == []


def test_kerr_terms_match_the_lom_of_the_lossless_circuit(readout):
    r = an.analyze(readout, [{'role': 'junction', 'lj_nh': LJ * 1e9}, {'role': 'load', 'z_re': 50}])
    # the feed node grounded (ωCkR ~ 0.02: the 50 ohm is nearly a short at these frequencies)
    nm = lom.normal_modes({'c': np.array([[CQ + CG, -CG], [-CG, CR + CG + CK]]), 'linv': np.diag([1 / LJ, 1 / LR])})
    zpf = nm['phi_nodes'][0] / lom.PHI0_RED
    for m, z in zip(r['modes'], zpf):
        assert abs(m['phi_zpf'][0]) == pytest.approx(abs(z), rel=2e-3)
    q, res = r['modes']
    assert q['alpha_mhz'] == pytest.approx(-256.16, abs=0.05)
    assert r['chi_mhz'][0][1] == pytest.approx(-0.7065, rel=5e-3)
    assert q['participation'][0] > 0.99 and res['participation'][0] < 0.01


def test_purcell_curve_at_the_qubit_is_its_t1(readout):
    r = an.analyze(readout, [{'role': 'junction', 'lj_nh': LJ * 1e9}, {'role': 'load', 'z_re': 50}])
    c = r['curves'][0]
    q = r['modes'][0]
    i = int(np.argmin(np.abs(np.array(c['freq_ghz']) - q['f_ghz'])))
    assert c['t1_us'][i] == pytest.approx(q['t1_us'], rel=0.02)
    assert c['c_sigma_ff'] == pytest.approx((CQ + CG * (CR + CK) / (CG + CR + CK)) * 1e15, rel=0.05)
    # T1 falls towards the resonator
    j = int(np.argmin(np.abs(np.array(c['freq_ghz']) - 6.5)))
    assert c['t1_us'][j] < c['t1_us'][i]


def test_an_open_feed_leaves_the_modes_lossless(readout):
    r = an.analyze(readout, [{'role': 'junction', 'lj_nh': LJ * 1e9}, {'role': 'open'}])
    assert len(r['modes']) == 2
    assert all(m['kappa_mhz'] < 1e-6 for m in r['modes'])


def test_two_coupled_transmons_zz_matches_the_lom(tmp_path):
    c1, c2, cc, l1, l2 = 85e-15, 90e-15, 2e-15, 12e-9, 10e-9
    f = np.linspace(3.5e9, 7e9, 4001)
    w = 2 * np.pi * f
    y = np.zeros((len(f), 2, 2), complex)
    _add(y, 0, None, 1j * w * c1)
    _add(y, 1, None, 1j * w * c2)
    _add(y, 0, 1, 1j * w * cc)
    path = tmp_path / 'pair'
    rf.Network(frequency=rf.Frequency.from_f(f, unit='hz'), y=y, z0=50).write_touchstone(str(path))
    r = an.analyze(str(path) + '.s2p', [{'role': 'junction', 'lj_nh': l1 * 1e9}, {'role': 'junction', 'lj_nh': l2 * 1e9}])

    cmat = np.array([[c1 + cc, -cc], [-cc, c2 + cc]])
    nm = lom.normal_modes({'c': cmat, 'linv': np.diag([1 / l1, 1 / l2])})
    zpf = nm['phi_nodes'] / lom.PHI0_RED  # junction x mode
    ej = [lom.PHI0_RED ** 2 / l / lom.H_PLANCK / 1e9 for l in (l1, l2)]
    p = [max((lom.PHI0_RED * zpf[j, m]) ** 2 / (2 * l) / (lom.HBAR * nm['omega'][m] / 4)
             for j, l in enumerate((l1, l2))) for m in range(2)]
    q = lom.quantize(nm['omega'] / (2 * math.pi) / 1e9, zpf, ej, p, 8, 4)
    d = q['dressed']
    zz = (d[(0, 1)] - d[(0,)] - d[(1,)] + d[()]) * 1e3
    assert [m['kind'] for m in r['modes']] == ['qubit', 'qubit']
    for m, w0 in zip(r['modes'], nm['omega']):
        assert m['f_ghz'] == pytest.approx(w0 / (2 * math.pi) / 1e9, rel=1e-6)
    assert r['chi_mhz'][0][1] == pytest.approx(zz, rel=1e-3)
    assert {m['junction'] for m in r['modes']} == {'J1 (port 1)', 'J2 (port 2)'}


@pytest.mark.parametrize('ports, msg', [
    ([{'role': 'load'}, {'role': 'load'}], 'at least one port as a junction'),
    ([{'role': 'junction'}, {'role': 'load'}], 'Lj > 0'),
    ([{'role': 'junction', 'lj_nh': 10}], 'each of the 2 ports'),
    ([{'role': 'junction', 'lj_nh': 10}, {'role': 'wire'}], 'role must be'),
])
def test_bad_roles_are_reported(readout, ports, msg):
    with pytest.raises(an.AdmittanceError, match=msg):
        an.analyze(readout, ports)


def test_info_lists_the_ports(readout):
    i = an.info(readout)
    assert i['nports'] == 2 and [p['index'] for p in i['ports']] == [1, 2]
    assert i['f_start_ghz'] == pytest.approx(4.0) and i['f_stop_ghz'] == pytest.approx(9.0)
    assert i['ports'][0]['z0'] == [50.0, 0.0]
