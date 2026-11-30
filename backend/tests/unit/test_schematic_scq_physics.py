"""Schematic tab, scqubits engine: spectra against physics that does not depend on the code under test
(services/schematic/scq/spectrum.py, model.py).

Rules: a Transmon block is scqubits' Transmon, whose level spacing is √(8 EJ EC) - EC for EJ >> EC and whose charge dispersion falls
exponentially with EJ/EC (compared with an independent charge-basis matrix); a Fluxonium is periodic and even in flux and its
two lowest levels nearly meet at half a flux quantum; a netlist circuit (C + JJ to ground, or C + JJ + L in parallel) is the same
Hamiltonian as the Transmon / Fluxonium class once EC is the series energy of C and the junction's own capacitance; values typed with
a physical suffix are the energies e²/2C, Φ0²/4π²L and Φ0 Ic/2π; a qubit coupled to a resonator splits by 2g at resonance (Jaynes-Cummings)
and shifts by the dispersive amount, both checked against an exact diagonalization built here with NumPy.
"""
# pylint: disable=redefined-outer-name,unused-argument
import math

import numpy as np
import pytest
from scipy import constants

from backend.services.schematic.scq import runtime, spectrum, sweep
from scq_support import built, comp, doc, fluxonium_circuit, transmon_circuit, wire

H, E = constants.h, constants.e


@pytest.fixture(scope='module')
def lib():
    return runtime.scq()


def single(parts, wires=(), target=None, n=6, **settings):
    with built(doc(parts, wires, **settings)) as m:
        return spectrum.analyze(m, target or m.subs[0].id, n)


def charge_basis_transmon(ej, ec, ng, ncut):
    n = np.arange(-ncut, ncut + 1)
    h = np.diag(4 * ec * (n - ng) ** 2) - ej / 2 * (np.eye(len(n), k=1) + np.eye(len(n), k=-1))
    return h, np.diag(n.astype(float))


# ------------------------------------------------------------------ transmon

def test_a_transmon_block_gives_the_eigenvalues_of_the_scqubits_class(lib):
    res = single([comp('Q1', 'transmon', EJ=15, EC=0.3, ng=0.2, ncut=30, truncated_dim=6)], n=6)
    direct = lib.Transmon(EJ=15, EC=0.3, ng=0.2, ncut=30).eigenvals(6)
    assert np.allclose(res['evals'], direct, atol=1e-12)
    assert res['e01'] == pytest.approx(direct[1] - direct[0])
    assert res['anharmonicity'] == pytest.approx(direct[2] - 2 * direct[1] + direct[0])


def test_the_level_spacing_is_sqrt_8ejec_minus_ec_for_large_ej_over_ec():
    ec = 0.3
    for ratio in (50, 100, 200):
        res = single([comp('Q1', 'transmon', EJ=ratio * ec, EC=ec, ncut=40)])
        approx = math.sqrt(8 * ratio * ec * ec) - ec
        assert abs(res['e01'] - approx) < 0.07 * ec, (ratio, res['e01'], approx)      # the next term is of order EC (EC/EJ)^(1/2)
    assert single([comp('Q1', 'transmon', EJ=30, EC=0.3)])['anharmonicity'] == pytest.approx(-0.3, abs=0.05)   # ~ -EC


def test_charge_dispersion_follows_an_independent_charge_basis_matrix_and_falls_with_ej_over_ec():
    parts = [comp('Q1', 'transmon', EJ=15, EC=0.3, ncut=40)]
    with built(doc(parts)) as m:
        res = sweep.dispersion_sweep(m, 'Q1', [{'id': 'Q1.EJ', 'start': 6, 'stop': 18, 'points': 5}], 'ng', (0, 1), 41)
    ejs = res['x']
    values = res['dispersion_values']
    assert all(a > b for a, b in zip(values, values[1:])) and values[0] / values[-1] > 100
    for ej, got in zip(ejs, values):
        gap = []
        for ng in np.linspace(0, 1, 41):
            h, _ = charge_basis_transmon(ej, 0.3, ng, 40)
            w = np.linalg.eigvalsh(h)
            gap.append(w[1] - w[0])
        assert got == pytest.approx(max(gap) - min(gap), rel=1e-4)       # scans ng over 0..1 including the ng = 1/2 extremum


# ------------------------------------------------------------------ fluxonium

def test_the_fluxonium_is_even_and_periodic_in_flux_and_its_lowest_levels_nearly_meet_at_half_a_flux_quantum():
    def levels(flux):
        return single([comp('Q1', 'fluxonium', flux=flux)], n=4)['evals']
    base = levels(0.25)
    assert np.allclose(base, levels(-0.25), atol=1e-9) and np.allclose(base, levels(0.75), atol=1e-9)
    zero, half = single([comp('Q1', 'fluxonium', flux=0.0)], n=4), single([comp('Q1', 'fluxonium', flux=0.5)], n=4)
    assert half['e01'] < 0.5 and half['e01'] == pytest.approx(0.3634, abs=0.005)     # scqubits' Fluxonium(EJ=8.9, EC=2.5, EL=0.5) at flux 0.5
    assert zero['e01'] > 8.5 and zero['evals'][0] < half['evals'][0] + 2.5


# ------------------------------------------------------------------ circuits from the sheet

def test_a_circuit_of_c_and_jj_is_the_transmon_class_with_the_series_charging_energy(lib):
    ej, ec, ecj = 15.0, 0.3, 20.0
    parts, wires = transmon_circuit(ej=str(ej), ec=str(ec), ecj=str(ecj), truncated_dim=6, cutoffs='cutoff_n_1=30')
    res = single(parts, wires, n=6)
    ec_total = ec * ecj / (ec + ecj)          # two charging energies in parallel capacitance add as inverse energies
    direct = lib.Transmon(EJ=ej, EC=ec_total, ng=0, ncut=30).eigenvals(6)
    assert np.allclose(res['evals'], direct, atol=1e-8)
    assert res['target'] == 'CIR1'


def test_a_circuit_of_c_jj_and_l_in_parallel_is_the_fluxonium_class(lib):
    parts, wires = fluxonium_circuit(truncated_dim=6, cutoffs='cutoff_ext_1=110')
    res = single(parts, wires, n=6)
    ec_total = 2.5 * 1e6 / (2.5 + 1e6)
    direct = lib.Fluxonium(EJ=8.9, EC=ec_total, EL=0.5, flux=0.0, cutoff=110).eigenvals(6)
    assert np.allclose(res['evals'], direct, atol=1e-3)
    assert res['e01'] == pytest.approx(direct[1] - direct[0], abs=1e-3)


def test_the_external_flux_of_the_loop_moves_the_circuit_as_it_moves_the_fluxonium(lib):
    parts, wires = fluxonium_circuit(truncated_dim=4, cutoffs='cutoff_ext_1=110', values='Φ1=0.5')
    res = single(parts, wires, n=4)
    direct = lib.Fluxonium(EJ=8.9, EC=2.5, EL=0.5, flux=0.5, cutoff=110).eigenvals(4)
    assert np.allclose(res['evals'], direct, atol=2e-3) and res['e01'] < 0.5


def test_values_typed_with_units_are_the_energies_of_the_physical_elements():
    c, ic = 80e-15, 30e-9
    parts, wires = transmon_circuit(ej='30nA', ec='80fF', ecj='1e6', truncated_dim=5, cutoffs='cutoff_n_1=25')
    res = single(parts, wires, n=4)
    ej = ic * (H / (2 * E)) / (2 * math.pi * H) * 1e-9
    ec = E**2 / (2 * c * H) * 1e-9
    h, _ = charge_basis_transmon(ej, ec * 1e6 / (ec + 1e6), 0.0, 25)
    assert np.allclose(res['evals'], np.linalg.eigvalsh(h)[:4], atol=1e-6)
    assert ej == pytest.approx(14.9, abs=0.05) and ec == pytest.approx(0.2421, abs=1e-3)


def lc_pair(**settings):
    """Two LC oscillators coupled by a capacitor, all extended variables."""
    parts = [comp('C1', 'capacitor', ec='0.5'), comp('L1', 'inductor', el='0.3'), comp('C2', 'capacitor', ec='0.8'), comp('L2', 'inductor', el='0.2'),
             comp('Cc', 'capacitor', ec='2'), comp('G', 'ground')]
    if settings:
        parts.append(comp('CIR1', 'circuit', part='C1', **settings))
    wires = [wire('C1.1', 'G.g'), wire('L1.1', 'G.g'), wire('C1.2', 'L1.2'), wire('C2.1', 'G.g'), wire('L2.1', 'G.g'), wire('C2.2', 'L2.2'),
             wire('Cc.1', 'C1.2'), wire('Cc.2', 'C2.2')]
    return parts, wires


def test_coupled_lc_circuit_levels_are_the_normal_modes_with_and_without_hierarchical_diagonalization():
    # H = 4 n.A.n + 1/2 phi.B.phi has the normal modes w = sqrt(8 eig(A B)); with C_i = 1/EC_i, A is the inverse capacitance matrix
    cm = np.array([[1 / 0.5 + 1 / 2, -1 / 2], [-1 / 2, 1 / 0.8 + 1 / 2]])
    w = np.sqrt(8 * np.sort(np.linalg.eigvals(np.linalg.inv(cm) @ np.diag([0.3, 0.2])).real))
    expected = sorted(i * w[0] + j * w[1] for i in range(4) for j in range(4))[:8]
    cutoffs = 'cutoff_ext_1=12, cutoff_ext_2=12'
    flat = single(*lc_pair(cutoffs=cutoffs, truncated_dim=8), n=8)
    hier = single(*lc_pair(cutoffs=cutoffs, truncated_dim=8, hierarchy='[[1],[2]]', subsystem_dims='[8, 8]'), n=8)
    assert np.allclose(flat['relative'], expected, atol=1e-6) and np.allclose(hier['relative'], expected, atol=1e-6)


def test_a_floating_circuit_has_the_harmonic_mode_of_its_free_variable():
    from scq_support import zeropi_circuit
    parts, wires = zeropi_circuit(cutoffs='cutoff_n_1=6, cutoff_ext_2=14, cutoff_ext_3=12', truncated_dim=4)
    res = single(parts, wires, n=4)
    assert res['relative'][1] == pytest.approx(math.sqrt(8 * 0.005 * 0.32), rel=1e-3)     # the θ2 mode: EC = 0.005, EL = 0.32 in the transformed variables


# ------------------------------------------------------------------ coupled systems

def qubit_resonator_exact(h_q, n_q, h_r_levels, a_plus_adag_dim, g):
    """Exact diagonalization of h_q + w a†a + g n (a + a†) with NumPy: returns the eigenvalues."""
    dim_r = a_plus_adag_dim
    a = np.diag(np.sqrt(np.arange(1, dim_r)), k=1)
    h_r = h_r_levels * a.T @ a
    x = a + a.T
    h = np.kron(h_q, np.eye(dim_r)) + np.kron(np.eye(len(h_q)), h_r) + g * np.kron(n_q, x)
    return np.linalg.eigvalsh(h)


def test_a_qubit_resonant_with_a_resonator_splits_by_2g():
    g = 0.05
    parts = [comp('Q1', 'generic_qubit', E=6), comp('R1', 'oscillator', E_osc=6, truncated_dim=8), comp('g1', 'coupling', g=g, op1='sx_operator', op2='a_plus_adag')]
    with built(doc(parts, [wire('g1.1', 'Q1.l'), wire('g1.2', 'R1.l')])) as m:
        res = spectrum.analyze(m, None, 6)
    e = res['evals']
    assert res['kind'] == 'system' and e[2] - e[1] == pytest.approx(2 * g, abs=5e-4)       # the one-excitation doublet (JC, up to Bloch-Siegert)
    sx = np.array([[0, 1.0], [1.0, 0]])
    exact = qubit_resonator_exact(np.diag([-3.0, 3.0]), sx, 6.0, 8, g)
    assert np.allclose(e, exact[:6], atol=1e-10)
    assert [lv['bare'] for lv in res['levels'][1:3]] in ([[0, 1], [1, 0]], [[1, 0], [0, 1]])


def test_the_transmon_resonator_energies_and_dispersive_shift_match_an_exact_diagonalization():
    ej, ec, g, wr = 15.0, 0.3, 0.1, 6.5
    parts = [comp('Q1', 'transmon', EJ=ej, EC=ec, ncut=30, truncated_dim=8), comp('R1', 'oscillator', E_osc=wr, truncated_dim=14),
             comp('g1', 'coupling', g=g, op1='n_operator', op2='a_plus_adag')]
    with built(doc(parts, [wire('g1.1', 'Q1.l'), wire('g1.2', 'R1.l')])) as m:
        res = spectrum.analyze(m, None, 30)
    h, n_op = charge_basis_transmon(ej, ec, 0.0, 30)
    exact = qubit_resonator_exact(h, n_op, wr, 40, g)
    assert np.allclose(res['evals'][:12], exact[:12], atol=2e-4)
    label = {tuple(lv['bare']): lv['energy'] for lv in res['levels'] if lv['bare']}
    stark = label[(1, 1)] + label[(0, 0)] - label[(1, 0)] - label[(0, 1)]
    got = res['dispersive']['ac_stark'][0]['by_photon'][1]
    assert got == pytest.approx(stark, abs=1e-12)
    # Koch et al.: chi = g_eff² alpha / (Delta (Delta + alpha)), the qubit line moving by 2 chi per photon
    w, v = np.linalg.eigh(h)
    g_eff = g * abs(v[:, 0] @ n_op @ v[:, 1])
    delta, alpha = (w[1] - w[0]) - wr, (w[2] - 2 * w[1] + w[0])
    chi = g_eff**2 * alpha / (delta * (delta + alpha))
    assert stark == pytest.approx(2 * chi, rel=0.15) and stark < 0


def test_an_expression_coupling_is_the_same_interaction_as_the_product_form():
    def levels(coupling):
        parts = [comp('R1', 'oscillator', E_osc=5, truncated_dim=6), comp('R2', 'oscillator', E_osc=5.5, truncated_dim=6), coupling]
        with built(doc(parts, [wire('g1.1', 'R1.l'), wire('g1.2', 'R2.l')])) as m:
            return spectrum.analyze(m, None, 10)['evals']
    product = levels(comp('g1', 'coupling', g=0.08, op1='a_plus_adag', op2='a_plus_adag'))
    expr = levels(comp('g1', 'coupling', g=0.08, mode='expression', expr='g*(a+a.dag())*(b+b.dag())', ops1='a=annihilation_operator', ops2='b=annihilation_operator'))
    assert np.allclose(product, expr, atol=1e-10)
    hc = levels(comp('g1', 'coupling', g=0.08, mode='expression', expr='g*a.dag()*b', add_hc='yes', ops1='a=annihilation_operator', ops2='b=annihilation_operator'))
    rwa = np.linalg.eigvalsh(np.kron(5 * np.diag(np.arange(6)), np.eye(6)) + np.kron(np.eye(6), 5.5 * np.diag(np.arange(6))) + 0.08 * (
        np.kron(np.diag(np.sqrt(np.arange(1, 6)), -1), np.diag(np.sqrt(np.arange(1, 6)), 1)) + np.kron(np.diag(np.sqrt(np.arange(1, 6)), 1), np.diag(np.sqrt(np.arange(1, 6)), -1))))
    assert np.allclose(hc, rwa[:10], atol=1e-10)           # rotating-wave coupling g (a† b + a b†) on two oscillators


def test_a_circuit_coupled_to_an_oscillator_gives_the_spectrum_of_the_same_transmon_block_coupled(lib):
    ej, ec = 15.0, 0.3
    ecj = 1e6
    parts, wires = transmon_circuit(ej=str(ej), ec=str(ec), ecj=str(ecj), truncated_dim=6, cutoffs='cutoff_n_1=30')
    parts += [comp('R1', 'oscillator', E_osc=6.5, truncated_dim=8), comp('g1', 'coupling', g=0.1, op1='n1', op2='a_plus_adag')]
    wires += [wire('g1.1', 'J1.2'), wire('g1.2', 'R1.l')]
    with built(doc(parts, wires)) as m:
        circuit_system = spectrum.analyze(m, None, 12)['evals']
    parts = [comp('Q1', 'transmon', EJ=ej, EC=ec * ecj / (ec + ecj), ncut=30, truncated_dim=6), comp('R1', 'oscillator', E_osc=6.5, truncated_dim=8),
             comp('g1', 'coupling', g=0.1, op1='n_operator', op2='a_plus_adag')]
    with built(doc(parts, [wire('g1.1', 'Q1.l'), wire('g1.2', 'R1.l')])) as m:
        block_system = spectrum.analyze(m, None, 12)['evals']
    assert np.allclose(circuit_system, block_system, atol=1e-6)


# ------------------------------------------------------------------ operators

def test_matrix_elements_of_the_charge_operator_follow_scqubits_and_the_physical_selection_rule():
    with built(doc([comp('Q1', 'transmon', EJ=30, EC=0.3, ncut=30)])) as m:
        res = spectrum.matrix_elements(m, 'Q1', 'n_operator', 4)
    absn = np.array(res['abs'])
    h, n_op = charge_basis_transmon(30, 0.3, 0.0, 30)
    _, v = np.linalg.eigh(h)
    exact = np.abs(v[:, :4].T @ n_op @ v[:, :4])
    assert np.allclose(absn, exact, atol=1e-8)
    assert absn[0, 1] == pytest.approx((30 / (8 * 0.3)) ** 0.25 / math.sqrt(2), rel=0.03) and absn[0, 2] < 1e-6      # n01 ~ (EJ/8EC)^(1/4) / sqrt 2
    mat = np.array(res['matrix']['re'])
    assert np.allclose(mat, mat.T)


def test_the_operator_in_the_dressed_basis_of_the_whole_system_is_hermitian_and_close_to_the_bare_one_for_weak_coupling():
    parts = [comp('Q1', 'transmon', truncated_dim=5), comp('R1', 'oscillator', truncated_dim=5), comp('g1', 'coupling', g=0.01, op1='n_operator', op2='a_plus_adag')]
    with built(doc(parts, [wire('g1.1', 'Q1.l'), wire('g1.2', 'R1.l')])) as m:
        res = spectrum.matrix_elements(m, None, 'Q1:n_operator', 6)
        bare = spectrum.matrix_elements(m, 'Q1', 'n_operator', 5)
    dressed = np.array(res['matrix']['re']) + 1j * np.array(res['matrix']['im'])
    assert np.allclose(dressed, dressed.conj().T, atol=1e-9)
    ground_to_excited = max(abs(dressed[0, k]) for k in range(1, 6))
    assert ground_to_excited == pytest.approx(bare['abs'][0][1], rel=0.05)
