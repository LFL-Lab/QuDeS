"""Schematic tab, scqubits engine: the unit converter, the symbolic panel and the block helpers
(services/schematic/scq/info.py, symbolic.py, blocks.py) - beyond test_schematic_scq_analysis.py.

info.frequency(value, unit) converts one energy / frequency typed in GHz, MHz, kHz, Hz, K, eV, a period in ns or an
angular frequency in rad/ns into all of them (h = 1, so 1 GHz is also an energy). info.circuit_energy(kind, value)
turns a capacitance (fF), inductance (nH) or critical current (nA) into EC, EL or EJ in GHz with scqubits' own
conversion, and EC / EL / EJ back into C / L / Ic. The value must be a positive finite number.

symbolic: a block's Hamiltonian is its class's formula with its parameters; a circuit's is what scqubits' Circuit says
(Hamiltonian, Lagrangian in node and new variables, potential), the variable transformation written as equations
('θ1 = φ1 - φ2'), its external fluxes with their loops, and, when it is diagonalized hierarchically, each subsystem's
Hamiltonian. A failure to build the expressions names the circuit.

blocks: a block's φ grid needs its maximum above its minimum; to_sparse accepts a scqubits callable, a Qobj, an array or
a sparse matrix; check_operator names the operators a block has when another is asked for.
"""
import math

import numpy as np
import pytest
import scipy.sparse as sps

from backend.services.schematic.common import SchematicError
from backend.services.schematic.scq import blocks, info, symbolic
from scq_support import built, comp, doc, transmon_circuit, wire


# --- frequency and energy units --------------------------------------------------------------------------------------

@pytest.mark.parametrize('value, unit, ghz', [
    (5, 'GHz', 5.0), (250, 'MHz', 0.25), (2e6, 'kHz', 2.0), (3e9, 'Hz', 3.0),
    (0.2, 'ns', 5.0),  # a period
    (2 * math.pi, 'rad/ns', 1.0),
    (1, 'K', 20.836619),  # kB T / h
    (1e-5, 'eV', 2.417989),  # e V / h
])
def test_a_frequency_in_any_unit_is_given_in_all(value, unit, ghz):
    out = info.frequency(value, unit)
    assert out['GHz'] == pytest.approx(ghz, rel=1e-6)
    assert out['MHz'] == pytest.approx(ghz * 1e3) and out['Hz'] == pytest.approx(ghz * 1e9)
    assert out['period_ns'] == pytest.approx(1 / ghz) and out['omega_rad_per_ns'] == pytest.approx(2 * math.pi * ghz)
    assert info.frequency(out['K'], 'K')['GHz'] == pytest.approx(ghz)  # and back
    assert info.frequency(out['eV'], 'eV')['GHz'] == pytest.approx(ghz)


@pytest.mark.parametrize('value, message', [('abc', "'abc' is not a number"), (None, 'None is not a number'),
                                            (0, 'must be a positive number'), (-2, 'must be a positive number'),
                                            (float('inf'), 'must be a positive number')])
def test_the_value_must_be_a_positive_number(value, message):
    with pytest.raises(SchematicError, match=message):
        info.frequency(value, 'GHz')


def test_an_unknown_unit_is_refused_with_the_known_ones():
    with pytest.raises(SchematicError, match="Unknown unit 'mK'; use GHz, MHz, kHz, Hz, K, eV, ns or rad/ns"):
        info.frequency(1, 'mK')


def test_circuit_values_and_energies_convert_both_ways():
    ec = info.circuit_energy('capacitance', 80)
    assert ec['from'] == 'C in fF' and ec['EC_GHz'] == pytest.approx(0.2421, rel=1e-3)
    assert info.circuit_energy('EC', ec['EC_GHz'])['C_fF'] == pytest.approx(80)
    el = info.circuit_energy('inductance', 10)
    assert el['from'] == 'L in nH' and info.circuit_energy('EL', el['EL_GHz'])['L_nH'] == pytest.approx(10)
    ej = info.circuit_energy('current', 30)
    assert ej['from'] == 'Ic in nA' and ej['EJ_GHz'] == pytest.approx(14.9, abs=0.05)
    assert info.circuit_energy('EJ', ej['EJ_GHz'])['Ic_nA'] == pytest.approx(30)


def test_an_unknown_conversion_says_which_there_are():
    with pytest.raises(SchematicError, match="'capacitance', 'inductance', 'current'"):
        info.circuit_energy('resistance', 50)


# --- symbolic: formatting ---------------------------------------------------------------------------------------------

@pytest.mark.parametrize('v, name, text', [(1.0, 'φ1', '+ φ1 '), (-1.0, 'φ2', '- φ2 '), (0.5, 'θ1', '+ 0.5 θ1 '),
                                           (-2.25, 'θ2', '- 2.25 θ2 '), (1e-10, 'φ3', '')])
def test_a_term_of_a_transformation_drops_a_unit_factor_and_zeros(v, name, text):
    assert symbolic._term_text(v, name) == text


def test_an_equation_starts_without_a_plus_and_an_empty_one_is_zero():
    assert symbolic._equation('θ1', [1, -1], ['φ1', 'φ2']) == 'θ1 = φ1 - φ2'
    assert symbolic._equation('θ2', [-0.5, 0.5], ['φ1', 'φ2']) == 'θ2 = - 0.5 φ1 + 0.5 φ2'
    assert symbolic._equation('θ3', [0, 0], ['φ1', 'φ2']) == 'θ3 = 0'


def test_an_expression_sympy_cannot_typeset_keeps_its_text(monkeypatch):
    import sympy

    def broken(e):
        raise ValueError('no latex')

    monkeypatch.setattr(sympy, 'latex', broken)
    assert symbolic._expr(sympy.Symbol('x') + 1) == {'text': 'x + 1', 'latex': ''}


def test_matrices_are_rounded_and_have_no_negative_zero():
    assert symbolic._matrix_text(np.array([[1.23456789, -0.0], [0.0, -1e-9]])) == [[1.234568, 0.0], [0.0, 0.0]]
    assert str(symbolic._matrix_text(np.array([[-0.0]]))[0][0]) == '0.0'


# --- symbolic: circuits and blocks ------------------------------------------------------------------------------------

def test_a_blocks_hamiltonian_is_its_classs_formula_with_its_parameters():
    with built(doc([comp('Q1', 'kerr_oscillator', E_osc=5, K=0.01)])) as m:
        res = symbolic.hamiltonian(m, 'Q1')
    assert res['kind'] == 'block' and res['cls'] == 'KerrOscillator'
    assert res['formula'] == 'H = E_osc a†a - K (a†)² a²' and res['params']['E_osc'] == 5.0 and res['params']['K'] == 0.01


def test_a_circuit_whose_expressions_fail_names_itself(monkeypatch):
    parts, wires = transmon_circuit(truncated_dim='4')
    with built(doc(parts, wires)) as m:
        c = m.subs[0].obj

        def broken(**kw):
            raise RuntimeError('sympy gave up')

        monkeypatch.setattr(c, 'sym_hamiltonian', broken)
        with pytest.raises(SchematicError, match=r'CIR1: the symbolic expressions could not be built \(sympy gave up\)'):
            symbolic.hamiltonian(m, 'CIR1')


def test_external_fluxes_that_cannot_be_listed_are_left_out(monkeypatch):
    parts, wires = transmon_circuit(truncated_dim='4')
    with built(doc(parts, wires)) as m:
        def broken():
            raise RuntimeError('no loops')

        monkeypatch.setattr(m.subs[0].obj, 'sym_external_fluxes', broken)
        res = symbolic.hamiltonian(m, None)
    assert res['kind'] == 'circuit' and res['external_fluxes'] == [] and 'hamiltonian' in res


def lc_pair(**settings):
    parts = [comp('C1', 'capacitor', ec='0.5'), comp('L1', 'inductor', el='0.3'), comp('C2', 'capacitor', ec='0.8'),
             comp('L2', 'inductor', el='0.2'), comp('Cc', 'capacitor', ec='2'), comp('G', 'ground'),
             comp('CIR1', 'circuit', part='C1', **settings)]
    wires = [wire('C1.1', 'G.g'), wire('L1.1', 'G.g'), wire('C1.2', 'L1.2'), wire('C2.1', 'G.g'), wire('L2.1', 'G.g'),
             wire('C2.2', 'L2.2'), wire('Cc.1', 'C1.2'), wire('Cc.2', 'C2.2')]
    return parts, wires


def test_a_hierarchical_circuit_shows_each_subsystems_hamiltonian():
    parts, wires = lc_pair(cutoffs='cutoff_ext_1=8, cutoff_ext_2=8', truncated_dim=4, hierarchy='[[1],[2]]', subsystem_dims='[4, 4]')
    with built(doc(parts, wires)) as m:
        res = symbolic.hamiltonian(m, 'CIR1')
    assert res['system_hierarchy'] == [[1], [2]]
    assert [(s['index'], s['variables'], s['dim']) for s in res['subsystems']] == [(0, [1], 4), (1, [2], 4)]
    assert all(s['hamiltonian']['text'] for s in res['subsystems'])
    assert res['harmonic'] is True and res['grounded'] is True
    assert len(res['transformation']['new_in_node']) == 2 and res['transformation']['node_in_new'][0].startswith('φ1 = ')


def test_a_subsystem_whose_hamiltonian_fails_is_listed_without_it(monkeypatch):
    parts, wires = lc_pair(cutoffs='cutoff_ext_1=8, cutoff_ext_2=8', truncated_dim=4, hierarchy='[[1],[2]]', subsystem_dims='[4, 4]')
    with built(doc(parts, wires)) as m:
        c = m.subs[0].obj
        real = c.sym_hamiltonian

        def partly(subsystem_index=None, **kw):
            if subsystem_index is not None:
                raise RuntimeError('no')
            return real(**kw)

        monkeypatch.setattr(c, 'sym_hamiltonian', partly)
        res = symbolic.hamiltonian(m, 'CIR1')
    assert [set(s) for s in res['subsystems']] == [{'index', 'variables', 'dim'}] * 2


# --- blocks -----------------------------------------------------------------------------------------------------------

def test_a_phi_grid_must_run_upwards():
    bad = {'id': 'Z1', 'type': 'zeropi', 'params': {'grid_min': '2', 'grid_max': '-2'}}
    with pytest.raises(SchematicError, match='Z1: the φ grid maximum must be above its minimum'):
        blocks.make_block(bad, 'default')


def test_any_form_of_operator_becomes_a_sparse_matrix():
    import qutip as qt
    m = np.array([[0, 1], [1, 0]])
    for op in (m, sps.csr_matrix(m), qt.Qobj(m), lambda: m, lambda: qt.Qobj(m)):
        got = blocks.to_sparse(op)
        assert sps.issparse(got) and np.array_equal(got.toarray(), m)


def test_an_operator_in_the_bare_eigenbasis_is_sandwiched_between_the_eigenvectors():
    op = blocks.eigenbasis_callable(lambda: np.diag([1.0, 2.0]))
    assert np.array_equal(op(), np.diag([1.0, 2.0]))
    evecs = np.array([[0.0, 1.0], [1.0, 0.0]])  # the two states swapped
    assert np.allclose(np.asarray(op(energy_esys=(None, evecs))), np.diag([2.0, 1.0]))


def test_check_operator_names_the_operators_of_the_block():
    blocks.check_operator('oscillator', 'a_plus_adag', 'R1')
    with pytest.raises(SchematicError, match=r'R1: sx_operator is not an operator of this block \(choose from creation_operator'):
        blocks.check_operator('oscillator', 'sx_operator', 'R1')
    with pytest.raises(SchematicError, match='R1: an operator is not an operator'):
        blocks.check_operator('oscillator', '', 'R1')
