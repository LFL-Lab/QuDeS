"""Schematic tab, scqubits engine: the spectrum and matrix-element panels (services/schematic/scq/spectrum.py) - the
choices and error paths the physics tests do not reach.

- The *target* of an analysis is one subsystem (by id) or the whole composite system ('__system__' or nothing); with only
  one subsystem, nothing means that subsystem.
- The number of levels must be a whole number from 1 to runtime.MAX_EVALS; it is clamped to what the Hilbert space has.
- One subsystem (single): eigenvalues, energies relative to the ground state, transitions, E01, anharmonicity and the
  leading basis components of each eigenvector, each labeled in the block's own basis (a transmon's charge n, a flux
  qubit's (n1, n2), a 0-pi's phi grid point and n_theta, a generic qubit's |g>/|e>; a circuit's states by index).
- The whole system (system): scqubits' ParameterSweep at a single point with the chosen labeling scheme ('DE', 'LX',
  'BE'): dressed levels with bare labels and composition, a bare -> dressed table (at most MAX_LABELS rows) and the
  dispersive coefficients (Lamb shifts, ac-Stark shifts of qubit-oscillator pairs, Kerr). A state scqubits cannot label is
  kept without a label; coefficients scqubits cannot give are None.
- Matrix elements: <i|A|j> of an operator of one subsystem between its eigenstates; for the whole system the operator
  is named 'Q1:n_operator' and expressed in the dressed eigenbasis. Unknown operators and failures are SchematicErrors.
"""
# pylint: disable=redefined-outer-name
import types

import numpy as np
import pytest

from backend.services.schematic.common import SchematicError
from backend.services.schematic.scq import runtime, spectrum
from scq_support import built, comp, doc, transmon_circuit


def qubit_and_resonator():
    return doc([comp('Q1', 'generic_qubit', E=5), comp('R1', 'oscillator', E_osc=6, truncated_dim=4)])


# --- target and level count -------------------------------------------------------------------------------------------

def test_with_one_subsystem_no_target_means_that_subsystem():
    with built(doc([comp('Q1', 'transmon', EJ=15, EC=0.3)])) as m:
        assert spectrum.target_of(m, None).id == 'Q1' and spectrum.target_of(m, '__system__').id == 'Q1'


def test_with_several_subsystems_no_target_means_the_whole_system():
    with built(qubit_and_resonator()) as m:
        assert spectrum.target_of(m, '') is None and spectrum.target_of(m, '__system__') is None
        assert spectrum.target_of(m, 'R1').id == 'R1'
        assert spectrum.analyze(m, None, 4)['kind'] == 'system'


@pytest.mark.parametrize('requested, message', [('many', 'whole number'), (None, 'whole number'), (0, 'at least one level'),
                                                (runtime.MAX_EVALS + 1, f'At most {runtime.MAX_EVALS} levels')])
def test_level_counts_that_cannot_be_used_are_refused(requested, message):
    with pytest.raises(SchematicError, match=message):
        spectrum.evals_count(requested, 100)


def test_the_level_count_is_clamped_to_the_space():
    assert spectrum.evals_count('5', 100) == 5
    assert spectrum.evals_count(10, 4) == 3  # dimension 4 -> at most 3 (sparse solvers need one fewer)
    assert spectrum.evals_count(10, 1) == 1


# --- labels of basis states -------------------------------------------------------------------------------------------

def sub(type_, **params):
    return types.SimpleNamespace(type=type_, params=params)


@pytest.mark.parametrize('s, k, label', [
    (sub('transmon', ncut=3), 0, 'n = -3'),
    (sub('tunable_transmon', ncut=3), 5, 'n = 2'),
    (sub('fluxonium'), 4, '|4>'),
    (sub('kerr_oscillator'), 2, '|2>'),
    (sub('flux_qubit', ncut=3), 8, '(n1, n2) = (-2, -2)'),  # 7 charge states per island: index 8 = (1, 1) from the corner
    (sub('zeropi', ncut=4), 50, 'φ#5, nθ = 1'),  # 9 n_theta values per phi grid point
    (sub('generic_qubit'), 0, '|g>'),
    (sub('generic_qubit'), 1, '|e>'),
    (sub('cos2phi_qubit'), 7, '#7'),
])
def test_each_block_labels_states_of_its_own_basis(s, k, label):
    assert spectrum.basis_label(s, k) == label


def test_eigenvector_components_of_a_generic_qubit_are_labeled_g_and_e():
    with built(qubit_and_resonator()) as m:
        res = spectrum.analyze(m, 'Q1', 2)
    assert res['components'] == [[{'index': 1, 'label': '|e>', 'prob': 1.0}], [{'index': 0, 'label': '|g>', 'prob': 1.0}]]


def test_a_circuits_states_are_labeled_by_index_and_its_class_named():
    parts, wires = transmon_circuit(truncated_dim='4')
    with built(doc(parts, wires)) as m:
        res = spectrum.analyze(m, None, 3)
    assert res['kind'] == 'subsystem' and res['cls'] == 'Circuit' and res['dim'] == m.subs[0].obj.hilbertdim()
    assert all(c['label'] == f'#{c["index"]}' for comps in res['components'] for c in comps)
    assert res['e01'] == pytest.approx(res['relative'][1]) and len(res['evals']) == 3


# --- operators --------------------------------------------------------------------------------------------------------

def test_an_operator_a_subsystem_does_not_have_is_refused():
    with built(qubit_and_resonator()) as m:
        with pytest.raises(SchematicError, match='nope is not an operator of R1'):
            spectrum.sub_operator(m.sub('R1'), 'nope')
        with pytest.raises(SchematicError, match='An operator is not an operator of R1'):
            spectrum.sub_operator(m.sub('R1'), '')
    parts, wires = transmon_circuit(truncated_dim='4')
    with built(doc(parts, wires)) as m:
        with pytest.raises(SchematicError, match='n_operator is not an operator of CIR1'):
            spectrum.sub_operator(m.subs[0], 'n_operator')


def test_matrix_elements_of_an_oscillator_are_those_of_a_plus_a_dagger():
    with built(qubit_and_resonator()) as m:
        res = spectrum.matrix_elements(m, 'R1', 'a_plus_adag', 3)
    assert np.allclose(res['abs'], [[0, 1, 0], [1, 0, np.sqrt(2)], [0, np.sqrt(2), 0]])
    assert res['operator'] == 'a_plus_adag' and res['target'] == 'R1'


def test_matrix_elements_of_a_circuit_operator_are_hermitian():
    parts, wires = transmon_circuit(truncated_dim='4')
    with built(doc(parts, wires)) as m:
        res = spectrum.matrix_elements(m, None, 'CIR1:n1', 3)  # the subsystem prefix is allowed and dropped
    a = np.asarray(res['abs'])
    assert a.shape == (3, 3) and np.allclose(a, a.T) and a[0, 1] > 0.1


def test_for_the_whole_system_the_operator_must_name_its_subsystem():
    with built(qubit_and_resonator()) as m:
        with pytest.raises(SchematicError, match='choose the subsystem and the operator'):
            spectrum.matrix_elements(m, '__system__', 'sx_operator', 3)
        res = spectrum.matrix_elements(m, None, 'Q1:sx_operator', 3)
        assert res['kind'] == 'system' and res['subsystem'] == 'Q1' and np.asarray(res['abs']).shape == (3, 3)
        with pytest.raises(SchematicError, match='could not be expressed in the dressed basis: nope is not an operator of Q1'):
            spectrum.matrix_elements(m, None, 'Q1:nope', 3)


def test_a_failed_diagonalization_names_the_subsystem(monkeypatch):
    with built(doc([comp('Q1', 'transmon', EJ=15, EC=0.3)])) as m:
        def broken(evals_count):
            raise RuntimeError('ARPACK did not converge')

        monkeypatch.setattr(m.subs[0].obj, 'eigensys', broken)
        with pytest.raises(SchematicError, match=r'Q1: the diagonalization failed \(ARPACK did not converge\)'):
            spectrum.analyze(m, 'Q1', 3)


# --- the composite system ---------------------------------------------------------------------------------------------

def test_the_labeling_scheme_must_be_known():
    with built(qubit_and_resonator()) as m:
        with pytest.raises(SchematicError, match="'DE' \\(dressed energy\\), 'LX' \\(lexical\\) or 'BE'"):
            spectrum.system(m, 4, 'XX')


@pytest.mark.parametrize('labeling', ['DE', 'BE'])
def test_the_system_has_levels_a_bare_table_and_dispersive_coefficients(labeling):
    with built(qubit_and_resonator()) as m:
        res = spectrum.system(m, 4, labeling)
    assert res['labeling'] == labeling and res['subsystems'] == ['Q1', 'R1'] and res['dims'] == [2, 4] and res['dim'] == 8
    assert [lv['index'] for lv in res['levels']] == [0, 1, 2, 3] and res['levels'][0]['bare'] == [0, 0]
    assert [r['dressed'] for r in res['by_bare']] == sorted(r['dressed'] for r in res['by_bare'])
    d = res['dispersive']
    assert sorted(d['lamb']) == ['Q1', 'R1'] and d['ac_stark'][0]['qubit'] == 'Q1' and d['ac_stark'][0]['oscillator'] == 'R1'
    assert {(k['a'], k['b'], k['osc']) for k in d['kerr']} == {('Q1', 'Q1', False), ('R1', 'R1', True)}


def test_the_lexical_labeling_scheme_labels_the_system():
    with built(qubit_and_resonator()) as m:
        res = spectrum.system(m, 50, 'LX')
    assert res['labeling'] == 'LX' and res['levels'][0]['bare'] == [0, 0]


@pytest.mark.parametrize('diag', ['dense', 'sparse'])
def test_the_system_can_be_diagonalized_by_the_scipy_routines(diag):
    # scqubits 4.3's diag routines convert a sparse qutip 5 Qobj with a method qutip 5 does not have (as_data)
    with built(doc([comp('Q1', 'generic_qubit', E=5), comp('R1', 'oscillator', E_osc=6, truncated_dim=4)], diag=diag)) as m:
        res = spectrum.system(m, 4)
    with built(qubit_and_resonator()) as m:
        ref = spectrum.system(m, 4)
    assert res['evals'] == pytest.approx(ref['evals']) and res['levels'][0]['bare'] == [0, 0]


def test_lexical_labeling_needs_a_routine_that_gives_every_eigenstate(monkeypatch):
    d = qubit_and_resonator()
    with built(doc(d['components'], diag='sparse')) as m, pytest.raises(SchematicError, match='sparse routine cannot give'):
        spectrum.system(m, 4, 'LX')
    monkeypatch.setattr(runtime, 'MAX_EVALS', 7)
    with built(d) as m, pytest.raises(SchematicError, match='Lexical labeling needs all 8 eigenstates'):
        spectrum.system(m, 4, 'LX')


def test_the_bare_table_is_cut_at_its_limit(monkeypatch):
    monkeypatch.setattr(spectrum, 'MAX_LABELS', 3)
    with built(qubit_and_resonator()) as m:
        assert len(spectrum.system(m, 4)['by_bare']) == 3


class _Unhelpful:
    """A finished sweep whose labeling and dispersive answers fail, as scqubits' can for odd spectra."""

    def __init__(self, sweep):
        self._sweep = sweep

    def __getitem__(self, key):
        if key in ('lamb', 'chi', 'kerr'):
            raise KeyError(key)
        return self._sweep[key]

    def bare_index(self, *a, **kw):
        raise ValueError('no label')

    def dressed_state_components(self, *a, **kw):
        raise ValueError('no components')

    def dressed_index(self, *a, **kw):
        return None


def test_states_scqubits_cannot_label_are_kept_without_a_label(monkeypatch):
    real = spectrum._sweep
    monkeypatch.setattr(spectrum, '_sweep', lambda model, n, labeling='DE': _Unhelpful(real(model, n, labeling)))
    with built(qubit_and_resonator()) as m:
        res = spectrum.system(m, 3)
    assert [(lv['bare'], lv['components']) for lv in res['levels']] == [(None, [])] * 3
    assert res['by_bare'] == [] and res['dispersive'] is None


def test_a_system_that_cannot_be_diagonalized_says_so(monkeypatch):
    def boom(model, n, labeling='DE'):
        raise np.linalg.LinAlgError('singular')

    monkeypatch.setattr(spectrum, '_sweep', boom)
    with built(qubit_and_resonator()) as m:
        with pytest.raises(SchematicError, match='The composite system could not be diagonalized: singular'):
            spectrum.system(m, 3)


def test_a_schematic_error_from_the_sweep_is_passed_on_as_it_is(monkeypatch):
    def refuse(model, n, labeling='DE'):
        raise SchematicError('time is up')

    monkeypatch.setattr(spectrum, '_sweep', refuse)
    with built(qubit_and_resonator()) as m:
        with pytest.raises(SchematicError, match='^time is up$'):
            spectrum.system(m, 3)
