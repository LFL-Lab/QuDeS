"""Schematic tab: the scqubits Circuit options of a sheet's circuit (services/schematic/scq/circuits.py) and the
search for junction modes (services/schematic/skrf/modes.py) - checks the other tests do not reach.

Circuit options (the 'circuit' settings part of a scqubits sheet) are checked before scqubits sees them:
- the variable transformation is a square matrix of numbers, one row per node variable;
- closure branches cannot be combined with dynamic flux grouping;
- the system hierarchy is a non-empty list of lists such as [[1],[2,3]];
- cutoffs are whole numbers of at least 1;
- a discretized phi range is written 2=-18.8:18.8 and must be an extended variable with a non-empty range;
- when scqubits itself cannot quantize the circuit, the circuit is named.
json_safe turns scqubits' option values (numpy numbers, complex numbers, symbols) into plain JSON.

Junction modes: a mode is where the total susceptance across the junction rises through zero between two samples;
each is refined on a finer grid (none found there: no mode) and only crossings with a positive slope count.
"""
import numpy as np
import pytest

from backend.services.schematic.common import SchematicError
from backend.services.schematic.scq import circuits, runtime
from backend.services.schematic.skrf import modes
from scq_support import built, doc, fluxonium_circuit


def error_of(d):
    try:
        with built(d):
            pass
    except SchematicError as exc:
        return exc
    raise AssertionError('no SchematicError')


# --- circuit options --------------------------------------------------------------------------------------------------

def test_the_transformation_must_be_a_matrix_of_numbers():
    parts, wires = fluxonium_circuit(transformation='[["a"]]')
    err = error_of(doc(parts, wires))
    assert 'CIR1: the variable transformation should be a matrix of numbers' in str(err) and err.component == 'CIR1'


def test_closure_branches_do_not_go_with_dynamic_flux_grouping():
    parts, wires = fluxonium_circuit(closure='L1', dynamic_flux='yes')
    err = error_of(doc(parts, wires))
    assert str(err) == 'CIR1: closure branches cannot be chosen with dynamic flux grouping' and err.component == 'J1'


@pytest.mark.parametrize('hierarchy', ['[]', '{"a": 1}'])
def test_the_hierarchy_must_be_a_list_of_lists(hierarchy):
    parts, wires = fluxonium_circuit(hierarchy=hierarchy)
    assert 'should be a list of lists such as [[1],[2,3]]' in str(error_of(doc(parts, wires)))


@pytest.mark.parametrize('cutoff', ['2.5', '0'])
def test_a_cutoff_is_a_whole_number_of_at_least_one(cutoff):
    parts, wires = fluxonium_circuit(cutoffs=f'cutoff_ext_1={cutoff}')
    assert 'CIR1: cutoff_ext_1 must be a whole number of at least 1' in str(error_of(doc(parts, wires)))


def test_a_phi_range_must_be_written_as_variable_min_max():
    parts, wires = fluxonium_circuit(ext_basis='discretized', phi_range='1=wide')
    assert 'write a φ range as 2=-18.8:18.8' in str(error_of(doc(parts, wires)))


@pytest.mark.parametrize('phi_range', ['1=5:2', '2=-9:9'])
def test_a_phi_range_needs_an_extended_variable_and_a_non_empty_range(phi_range):
    parts, wires = fluxonium_circuit(ext_basis='discretized', cutoffs='cutoff_ext_1=40', phi_range=phi_range)
    assert 'is not an extended variable of this circuit, or its range is empty' in str(error_of(doc(parts, wires)))


def test_a_circuit_scqubits_cannot_quantize_is_named(monkeypatch):
    lib = runtime.scq()

    def refuse(*a, **kw):
        raise RuntimeError('graph is not connected')

    monkeypatch.setattr(lib, 'Circuit', refuse)
    parts, wires = fluxonium_circuit(truncated_dim=3)
    err = error_of(doc(parts, wires))
    assert str(err) == 'CIR1: scqubits could not quantize this circuit: graph is not connected' and err.component == 'J1'


def test_option_values_become_plain_json():
    class Symbol:
        def __str__(self):
            return 'Φ1'

    out = circuits.json_safe({'a': np.float64(1.5), 'b': [np.int64(2), Symbol()], 'c': 3 + 4j, 'd': None})
    assert out['a'] == 1.5 and out['b'] == [2, 'Φ1'] and out['d'] is None
    assert out['c'] == runtime.num(3 + 4j)


# --- junction modes ---------------------------------------------------------------------------------------------------

def test_a_crossing_is_a_rise_through_zero_between_finite_samples():
    b = np.array([-2.0, -1.0, 1.0, 2.0, -1.0, np.nan, 3.0, -1.0, 0.0])
    assert modes._crossings(b) == [1, 7]  # falling through zero (3 -> 4) and across a NaN (5 -> 6) do not count


def test_no_mode_is_found_where_the_refined_grid_has_no_crossing(monkeypatch):
    monkeypatch.setattr(modes, 'environment_admittance', lambda doc, comp, freq: np.full(len(freq.f), 1j))
    monkeypatch.setattr(modes.solve, 'junction_admittance', lambda comp, w: np.zeros(len(w)))
    assert modes._refine({}, {}, 1e9, 2e9) is None


def test_crossings_whose_refinement_fails_or_falls_are_not_modes(monkeypatch):
    from test_schematic_skrf_modes import grounded_transmon

    real = modes._refine
    calls = []

    def refine(doc, comp, lo, hi):
        calls.append((lo, hi))
        return None if len(calls) == 1 else (lambda r: (r[0], -abs(r[1]), r[2]))(real(doc, comp, lo, hi))

    monkeypatch.setattr(modes, '_refine', refine)
    res = modes.junction_modes(grounded_transmon(), 'J1')
    assert calls and res['modes'] == [] and res['cross_kerr_mhz'] == []
