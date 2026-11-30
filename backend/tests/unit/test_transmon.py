"""Transmon design and coherence (services/transmon), each against a known answer:

- the charge-basis transmon against scqubits (single junction and an asymmetric SQUID at a flux), the asymptotic
  f01 = sqrt(8 EJ EC) - EC and Koch's charge dispersion; any two of f01 / α / EJ / EC / EJ/EC give back the others;
- the SQUID's flux split: the symmetric gauge reproduces Koch et al. 2007's flux-line T1 (EJΣ 20 GHz, EC 0.35, d 0.1,
  M 140 Φ0/A: about 1 s at the top sweet spot, 20 ms at half a flux quantum), the irrotational one has no decay at the
  sweet spot (C ∝ EJ);
- the coherence channels against the literature's worked numbers: Yan et al. 2016's thermal-photon rate, a 1/f
  Tφ of 36 µs (A 1 µΦ0, 1 GHz/Φ0), a drive line against ω² Cc² R / CΣ, the Purcell correction (0.5 at 5 / 7 GHz),
  Catelani's quasiparticle rate;
- targets: g <-> β, χ from the dressed levels against Koch's χ = g²/Δ α/(Δ + α) far off resonance; the
  circuit's CΣ, junction and coupling capacitance.
"""
import math

import pytest

from backend.services.transmon import coherence as co
from backend.services.transmon import hamiltonian as hm
from backend.services.transmon import targets
from backend.services.transmon.hamiltonian import PHI0, TransmonError


# ------------------------------------------------------------------ the Hamiltonian

def test_transmon_matches_scqubits():
    scq = pytest.importorskip('scqubits')
    q = hm.Qubit(0.2, 10.0)
    r = q.report()
    tm = scq.Transmon(EJ=10.0, EC=0.2, ng=0.0, ncut=30)
    ev = tm.eigenvals(4)
    assert r['f01_ghz'] == pytest.approx(ev[1] - ev[0], rel=1e-10)
    assert r['alpha_ghz'] == pytest.approx(ev[2] - 2 * ev[1] + ev[0], rel=1e-9)
    assert r['n01'] == pytest.approx(abs(tm.matrixelement_table('n_operator', evals_count=2)[0, 1]), rel=1e-9)
    s = scq.TunableTransmon(EJmax=20.0, EC=0.2, d=0.3, flux=0.2, ng=0.0, ncut=30)
    ev = s.eigenvals(3)
    assert hm.Qubit(0.2, 20 * 1.3 / 2, 20 * 0.7 / 2, 0.2).f01() == pytest.approx(ev[1] - ev[0], rel=1e-10)


def test_asymptotics_and_charge_dispersion():
    ej, ec = 30.0, 0.25
    r = hm.Qubit(ec, ej).report()
    assert r['f01_ghz'] == pytest.approx(math.sqrt(8 * ej * ec) - ec, rel=3e-3)
    assert r['alpha_ghz'] == pytest.approx(-ec, rel=0.15)

    def koch(m):  # peak-to-peak band of level m (Koch et al. 2007, eq. 2.5)
        return ec * 2 ** (4 * m + 5) / math.factorial(m) * math.sqrt(2 / math.pi) * (ej / (2 * ec)) ** (m / 2 + 0.75) \
            * math.exp(-math.sqrt(8 * ej / ec))

    assert r['dispersion_ghz'][1] == pytest.approx(koch(1), rel=0.15)  # (asymptotic: 11 % at EJ/EC 120)
    assert r['dispersion01_ghz'] == pytest.approx(koch(1) + koch(0), rel=0.15)


@pytest.mark.parametrize('given', [
    {'f01_ghz': 5.0, 'alpha_ghz': -0.22}, {'f01_ghz': 5.0, 'ec_ghz': 0.22}, {'f01_ghz': 5.0, 'ej_ghz': 15.0},
    {'ej_ec': 60.0, 'alpha_ghz': -0.2}, {'f01_ghz': 6.0, 'ej_ec': 40.0}, {'ej_ghz': 18.0, 'ec_ghz': 0.3},
])
def test_any_two_targets_give_back_the_others(given):
    ej, ec = hm.solve_ej_ec(**given)
    r = hm.Qubit(ec, ej).report()
    got = {'f01_ghz': r['f01_ghz'], 'alpha_ghz': r['alpha_ghz'], 'ej_ghz': ej, 'ec_ghz': ec, 'ej_ec': ej / ec}
    for k, v in given.items():
        assert got[k] == pytest.approx(v, rel=1e-6)


def test_target_errors():
    with pytest.raises(TransmonError):
        hm.solve_ej_ec(f01_ghz=5.0)
    with pytest.raises(TransmonError):
        hm.solve_ej_ec(f01_ghz=5.0, alpha_ghz=0.2)  # positive α: not a transmon
    with pytest.raises(TransmonError):
        hm.squid_junctions(10.0, 0.0, 0.5)  # a symmetric SQUID has no EJ at Φ0 / 2


def test_squid_junctions_give_the_ej_at_the_flux():
    ej1, ej2 = hm.squid_junctions(12.0, 0.25, 0.2)
    assert (ej1 - ej2) / (ej1 + ej2) == pytest.approx(0.25)
    assert hm.ej_eff(ej1 + ej2, 0.25, 0.2) == pytest.approx(12.0)
    q = hm.Qubit(0.25, ej1, ej2, 0.2)
    assert q.f01() == pytest.approx(hm.Qubit(0.25, 12.0).f01(), rel=1e-9)  # the spectrum is EJ(Φ)'s


def test_conversions_round_trip():
    assert hm.ej_from_lj(hm.lj_from_ej(17.0)) == pytest.approx(17.0)
    assert hm.lj_from_ej(16.3462) == pytest.approx(10.0, rel=1e-4)  # 10 nH ~ 16.35 GHz
    assert hm.ej_from_ic(hm.ic_from_ej(20.0)) == pytest.approx(20.0)
    assert hm.c_from_ec(hm.ec_from_c(80.0)) == pytest.approx(80.0)
    assert hm.ec_from_c(193.7) == pytest.approx(0.1, rel=1e-3)
    assert hm.rn_from_ic(30.0) * 30e-9 == pytest.approx(math.pi * 180e-6 / 2)


# ------------------------------------------------------------------ flux line

def test_flux_line_t1_koch_example_in_the_symmetric_gauge():
    m_ph = 140 * PHI0 * 1e12  # 140 Φ0 / A
    top = hm.Qubit(0.35, 11.0, 9.0, 0.0, 'symmetric').report()
    half = hm.Qubit(0.35, 11.0, 9.0, 0.5, 'symmetric').report()
    assert 0.5e6 < co.flux_line_t1_us(top, m_ph) < 2e6  # Koch: 20 ms to 1 s
    assert co.flux_line_t1_us(half, m_ph) == pytest.approx(2e4, rel=0.3)


def test_irrotational_gauge_has_no_flux_line_decay_at_the_sweet_spot():
    top = hm.Qubit(0.35, 11.0, 9.0, 0.0).report()
    assert top['dphi01_ghz'] < 1e-9
    assert co.flux_line_t1_us(top, 1.0) is None
    off = hm.Qubit(0.35, 11.0, 9.0, 0.25).report()
    assert off['dphi01_ghz'] > 0
    m = co.flux_line_m_for_t1(off, 1000.0)
    assert co.flux_line_t1_us(off, m) == pytest.approx(1000.0, rel=1e-9)


# ------------------------------------------------------------------ coherence channels

def test_thermal_photon_dephasing_yan_2016():
    # 2χ/2π 0.9 MHz, κ/2π 1.5 MHz, n 0.006 -> 1.5e4 / s
    assert co.thermal_photon_gamma(0.45, 1.5, 0.006) == pytest.approx(1.5e4, rel=0.01)
    # small n: n κ 4χ² / (κ² + 4χ²)
    k, c = 2 * math.pi * 1.5e6, 2 * math.pi * 0.45e6
    assert co.thermal_photon_gamma(0.45, 1.5, 1e-5) == pytest.approx(1e-5 * k * 4 * c * c / (k * k + 4 * c * c), rel=1e-3)


def test_one_over_f_dephasing_worked_number():
    ram, echo = co.one_over_f(1e-6, 2 * math.pi * 1e9, 0.0, 10e-6, 2 * math.pi, 2 * math.pi * 3e9)
    assert 1e6 / math.sqrt(ram) == pytest.approx(36.2, rel=0.01)
    assert echo == pytest.approx(2 * math.log(2) * (2 * math.pi * 1e9 * 1e-6) ** 2)


def test_drive_line_t1_is_the_classical_one():
    ej, ec = hm.solve_ej_ec(f01_ghz=5.0, ec_ghz=hm.ec_from_c(80.0))
    rep = hm.Qubit(ec, ej).report()
    classical = 1e6 / ((2 * math.pi * 5e9) ** 2 * (0.1e-15) ** 2 * 50 / 80e-15)
    assert 1e6 / co.line_gamma(rep, 0.1 / 80, 50.0) == pytest.approx(classical, rel=0.01)


def test_purcell_counter_rotating_correction():
    plain = 2 * math.pi * 1e6 * (50 / 2000) ** 2
    assert co.purcell_gamma(5, 7, 50, 1, 'quarter', 'resistive') / plain == pytest.approx(0.496, rel=1e-3)
    # the feed coupling's frequency scaling
    assert co.purcell_gamma(5, 7, 50, 1, 'quarter', 'capacitive') / co.purcell_gamma(5, 7, 50, 1, 'quarter', 'resistive') \
        == pytest.approx((5 / 7) ** 2)


def test_quasiparticle_rate():
    ej, ec = hm.solve_ej_ec(f01_ghz=5.0, ec_ghz=0.25)
    q = hm.Qubit(ec, ej)
    g = co.qp_gamma(q, q.report(), 1e-6, 180.0)
    assert 3.5e10 < g / 1e-6 < 5.5e10  # (ω/π) sqrt(2Δ/ħω) ~ 4e10 x_qp
    # a SQUID at zero flux is a junction of EJΣ
    qs = hm.Qubit(ec, ej / 2, ej / 2, 0.0)
    assert co.qp_gamma(qs, qs.report(), 1e-6, 180.0) == pytest.approx(g, rel=0.15)


def test_decay_time():
    assert co.decay_time(1e4, 0.0) == pytest.approx(1e-4)
    assert co.decay_time(0.0, 2e8) == pytest.approx(1e-4)
    t = co.decay_time(1e4, 2e8)
    assert 1e4 * t + 2e8 * t * t / 2 == pytest.approx(1.0)


def test_budget_adds_up_and_sweeps():
    circ = {'ec_ghz': 0.2, 'ej1_ghz': 12.0, 'ej2_ghz': 6.0, 'flux': 0.1,
            'resonators': [{'name': 'r', 'f_ghz': 7.0, 'g_mhz': 60.0, 'kappa_mhz': 1.0}],
            'lines': [{'name': 'drive', 'beta': 1e-3, 'r_ohm': 50.0}], 'flux_line': {'m_ph': 1.0},
            'participation': {'interfaces': [{'name': 'ms', 'p': 1e-3, 'tan_delta': 1e-3}], 'substrate': [{'p': 0.9}]},
            'q_other': 5e6}
    b = co.budget(circ)
    assert 1 / b['t1_us'] == pytest.approx(sum(1 / c['t_us'] for c in b['t1'] if c['t_us']), rel=1e-9)
    assert sum(c['share'] for c in b['t1']) == pytest.approx(1.0)
    assert b['t2_ramsey_us'] <= b['t2_echo_us'] <= b['t2_limit_us']
    names = {c['name'] for c in b['t1']}
    assert {'Purcell: r', 'Line: drive', 'Flux line (M)', 'Dielectric: MS', 'Dielectric: substrate', 'Quasiparticles',
            'Other (Q)'} <= names
    sw = co.sweep(circ, points=11)
    assert len(sw) == 11 and sw[0]['f01_ghz'] > sw[-1]['f01_ghz']
    assert sw[0]['tphi_flux_us'] > sw[5]['tphi_flux_us']  # second order only at the sweet spot
    assert co.sweep({'ec_ghz': 0.2, 'ej1_ghz': 12.0}) == []


# ------------------------------------------------------------------ targets

def test_g_and_beta_invert_and_chi_far_off_resonance():
    q = hm.Qubit(*reversed(hm.solve_ej_ec(f01_ghz=5.0, alpha_ghz=-0.22)))
    rep = q.report()
    b = targets.beta_from_g(80.0, rep['n01'], 7.0)
    assert targets.g_from_beta(b, rep['n01'], 7.0) == pytest.approx(80.0)
    # Koch's χ01 - χ12/2 with the transmon's own n12 / n01 (1.38 here, not √2: far off resonance the two terms nearly
    # cancel and g²/Δ α/(Δ + α) is 40 % off); the counter-rotating terms the dressed levels keep add ~8 %
    g = 30.0
    d = targets.dressed(q, 9.0, g)
    delta, alpha = (rep['f01_ghz'] - 9.0) * 1e3, rep['alpha_ghz'] * 1e3
    g12 = g * rep['n12'] / rep['n01']
    assert d['chi_mhz'] == pytest.approx(g * g / delta - g12 * g12 / 2 / (delta + alpha), rel=0.12)
    near = targets.dressed(q, 5.6, g)  # nearer, the textbook form holds
    dn = (rep['f01_ghz'] - 5.6) * 1e3
    assert near['chi_mhz'] == pytest.approx(g * g / dn * alpha / (dn + alpha), rel=0.12)
    assert targets.dressed(q, 9.0, targets.g_for_chi(q, 9.0, -0.5))['chi_mhz'] == pytest.approx(-0.5, rel=1e-4)


def test_beta_is_cg_over_csum_for_a_harmonic_grounded_qubit():
    # g = (Cg / 2) sqrt(ωq ωr / CΣ Cr) for the harmonic lumped circuit
    csum, cg, fr = 80e-15, 5e-15, 7.0
    ej, ec = hm.solve_ej_ec(ec_ghz=hm.ec_from_c(80.0), ej_ec=300.0)
    rep = hm.Qubit(ec, ej).report()
    cr = targets.resonator_c(fr)
    wq, wr = 2 * math.pi * rep['f01_ghz'] * 1e9, 2 * math.pi * fr * 1e9
    g_lumped = cg / 2 * math.sqrt(wq * wr / (csum * cr)) / (2 * math.pi) / 1e6
    assert targets.g_from_beta(cg / csum, rep['n01'], fr) == pytest.approx(g_lumped, rel=0.01)


def test_synthesize():
    out = targets.synthesize({'f01_ghz': 5.0, 'alpha_ghz': -0.2, 'squid': True, 'd': 0.3, 'flux': 0.1,
                              'resonators': [{'f_ghz': 7.0, 'g_mhz': 70.0, 'kappa_mhz': 0.5}], 'flux_line': {'i_phi0_ma': 2.0}})
    q = out['qubit']
    assert q['f01_ghz'] == pytest.approx(5.0, rel=1e-6) and q['alpha_ghz'] == pytest.approx(-0.2, rel=1e-6)
    assert out['c_sum_ff'] == pytest.approx(hm.c_from_ec(q['ec_ghz']))
    j1, j2 = out['junctions']
    assert (j1['ej_ghz'] - j2['ej_ghz']) / (j1['ej_ghz'] + j2['ej_ghz']) == pytest.approx(0.3)
    assert j1['area_um2'] == pytest.approx(j1['ic_na'] * 1e-3 / 0.5)
    assert out['c_shunt_ff'] == pytest.approx(out['c_sum_ff'] - j1['cj_ff'] - j2['cj_ff'])
    assert out['squid']['f_max_ghz'] > 5.0 > out['squid']['f_min_ghz']
    r = out['resonators'][0]
    assert r['cg_ff'] == pytest.approx(r['beta'] * out['c_sum_ff']) and r['t1_purcell_us'] > 0
    assert out['flux_line']['m_ph'] == pytest.approx(PHI0 / 2e-3 * 1e12)
    chi = targets.synthesize({'f01_ghz': 5.0, 'alpha_ghz': -0.2, 'resonators': [{'f_ghz': 7.0, 'chi_mhz': -0.3}]})
    assert chi['resonators'][0]['chi_mhz'] == pytest.approx(-0.3, rel=1e-4)
