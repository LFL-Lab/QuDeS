"""Fitting a resonance (skrf/resfit.py): Probst et al.'s circle fit, the magnitude-only fit of the same model, and Chen et
al.'s conformal map - on synthetic data of known parameters (a notch and a reflection, with an environment: amplitude,
phase, cable delay, and an impedance mismatch phi), with noise; and on a circuit the engine solves."""
import math

import numpy as np
import pytest

from backend.services.schematic.common import SchematicError
from backend.services.schematic.skrf import resfit, solve

FR, QL, QC, PHI = 6.5e9, 1.2e4, 2.0e4, 0.35
QI = 1 / (1 / QL - math.cos(PHI) / QC)


def data(kind='notch', noise=0.002, seed=1, span=8, n=1601):
    rng = np.random.default_rng(seed)
    f = np.linspace(FR - span * FR / QL, FR + span * FR / QL, n)
    s = resfit.model(f, FR, QL, QC, PHI, a=0.7, alpha=1.1, tau=42e-9, kind=kind)
    return f, s + (rng.normal(size=n) + 1j * rng.normal(size=n)) * noise


@pytest.mark.parametrize('kind', ['notch', 'reflection'])
def test_the_circle_fit_finds_the_parameters_and_the_cable_delay(kind):
    r = resfit.fit(*data(kind), 'circle', kind)
    assert r['fr'] == pytest.approx(FR, abs=500) and r['ql'] == pytest.approx(QL, rel=0.01)
    assert r['qc'] == pytest.approx(QC, rel=0.01) and r['phi'] == pytest.approx(PHI, abs=0.01)
    assert r['qi'] == pytest.approx(QI, rel=0.01) and r['tau'] == pytest.approx(42e-9, rel=1e-3)
    # the amplitude of the environment (its phase alpha goes with the delay at the absolute frequency: not checked)
    assert r['a'] == pytest.approx(0.7, rel=0.01)
    assert abs(r['qi'] - QI) < 4 * r['errors']['qi']  # its error bar covers the truth


def test_the_magnitude_alone_gives_the_same_parameters_for_a_notch():
    f, s = data('notch')
    r = resfit.fit(f, np.abs(s), 'magnitude', 'notch')
    assert r['fr'] == pytest.approx(FR, abs=500) and r['ql'] == pytest.approx(QL, rel=0.01)
    assert r['qc'] == pytest.approx(QC, rel=0.01) and r['phi'] == pytest.approx(PHI, abs=0.02)  # its sign from the asymmetry
    assert r['qi'] == pytest.approx(QI, rel=0.02) and abs(r['qi'] - QI) < 4 * r['errors']['qi']
    mirrored = resfit.fit(f, np.abs(resfit.model(f, FR, QL, QC, -PHI)), 'magnitude', 'notch')
    assert mirrored['phi'] == pytest.approx(-PHI, abs=0.01)


def test_a_reflection_magnitude_cannot_tell_over_from_under_coupled_and_says_so():
    f, s = data('reflection')  # 2 Ql / Qc = 1.2: over-coupled
    r = resfit.fit(f, s, 'magnitude', 'reflection')
    assert r['ambiguous']
    both = [r, r['alternative']]
    over = next(x for x in both if x['overcoupled'])
    assert over['qi'] == pytest.approx(QI, rel=0.02) and over['qc'] == pytest.approx(QC, rel=0.02)
    assert any(not x['overcoupled'] for x in both)


@pytest.mark.parametrize('kind', ['notch', 'reflection'])
def test_the_conformal_map_gives_qi_point_by_point(kind):
    f, s = data(kind)
    r = resfit.fit(f, s, 'conformal', kind)
    assert r['qi'] == pytest.approx(QI, rel=0.02) and r['fr'] == pytest.approx(FR, abs=500)
    used = np.array(r['used'])
    assert used.sum() >= 3 and np.allclose(np.array(r['w2_re'])[used], 1 / QI, atol=10 * r['inv_qi_std'])
    # without noise every point is exactly 1/Qi
    clean = resfit.conformal_map(*data(kind, noise=0), kind=kind)
    assert clean['inv_qi_std'] < 1e-9 and clean['qi'] == pytest.approx(QI, rel=1e-6)


def test_the_circle_fit_of_a_notch_the_engine_solves():
    from backend.tests.unit.test_schematic_skrf_refine import notch
    res = solve.solve(notch(points='401', mode='auto'))
    (line,) = res['resonances']
    f = np.array(res['freq_ghz']) * 1e9
    s21 = np.array(res['s_re'][1][0]) + 1j * np.array(res['s_im'][1][0])
    kappa = line['kappa_mhz'] * 1e6
    r = resfit.fit(f, s21, 'circle', 'notch', center=line['f_ghz'] * 1e9, width=20 * kappa)
    # a lossless resonator: all its loss is the coupling - Qi (numerically) infinite
    assert r['qc'] == pytest.approx(r['ql'], rel=1e-3) and (r['qi'] == math.inf or r['qi'] > 1e7)
    assert r['kappa'] == pytest.approx(kappa, rel=0.02)


def test_bad_requests_say_why():
    f, s = data()
    with pytest.raises(SchematicError, match='circle'):
        resfit.fit(f, s, 'best', 'notch')
    with pytest.raises(SchematicError, match='notch'):
        resfit.fit(f, s, 'circle', 'hanger')
    with pytest.raises(SchematicError, match='at least 10'):
        resfit.fit(f[:5], s[:5], 'circle')


def test_the_fit_endpoint():
    from fastapi.testclient import TestClient

    from backend.main import app
    f, s = data()
    body = {'f_ghz': (f / 1e9).tolist(), 's_re': s.real.tolist(), 's_im': s.imag.tolist(), 'method': 'circle', 'kind': 'notch'}
    c = TestClient(app)
    r = c.post('/api/schematic/skrf/fit', json=body).json()
    assert r['ok'] and r['qi'] == pytest.approx(QI, rel=0.01)
    r = c.post('/api/schematic/skrf/fit', json={**body, 'method': 'nope'}).json()
    assert not r['ok'] and 'circle' in r['error']
