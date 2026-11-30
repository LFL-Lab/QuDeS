"""Schematic tab, scqubits engine: the wavefunction and potential panels' requests (services/schematic/scq/wave.py) -
the checks and options test_schematic_scq_analysis.py does not reach.

wavefunctions(model, target, which, mode, basis=, grid=, variables=):
- ``which``: one state or a list of them, whole numbers from 0, at most MAX_STATES (8), below the subsystem's levels.
- ``mode``: how the amplitude is drawn - real, imag, abs or abs-sqr.
- ``grid``: {min, max, points}; empty means the block's own default grid, a partly given one takes the rest from it;
  it needs max > min and 5 .. MAX_GRID (600) points (MAX_GRID_2D, 220, for maps).
- a block draws in phi (1D with its potential, or a 2D map for the flux qubit / 0-pi, one state at a time); the
  transmons also in the charge basis, no other block.
- a circuit shows one or two of its periodic / extended variables (the first two by default): 1D with the potential
  along that variable (left out when scqubits cannot evaluate it) or a 2D map of one state. Periodic variables use a
  -pi..pi grid of 5 .. 600 points, extended ones -6pi..6pi (or the circuit's discretized grid) of at most 880 points.
potential(model, target, grid): the 1D potential of a transmon, tunable transmon or fluxonium block only.
Each curve is drawn at its level (offset = energy + scale * amplitude), the scale fitting it between neighboring levels.
"""
import math

import numpy as np
import pytest

from backend.services.schematic.common import SchematicError
from backend.services.schematic.scq import wave
from scq_support import built, comp, doc, fluxonium_circuit, zeropi_circuit


def transmon():
    return doc([comp('Q1', 'transmon', EJ=15, EC=0.3, ng=0.25, ncut=20, truncated_dim=6)])


# --- the request ------------------------------------------------------------------------------------------------------

def test_a_single_state_may_be_given_as_a_number():
    with built(transmon()) as m:
        res = wave.wavefunctions(m, 'Q1', 2)
    assert [s['index'] for s in res['states']] == [2]


def test_states_must_be_whole_numbers():
    with built(transmon()) as m:
        with pytest.raises(SchematicError, match='The states to plot are whole numbers'):
            wave.wavefunctions(m, 'Q1', ['ground'])
        with pytest.raises(SchematicError, match='from 0'):
            wave.wavefunctions(m, 'Q1', [])


@pytest.mark.parametrize('mode', ['real', 'imag', 'abs', 'abs-sqr'])
def test_each_amplitude_mode_is_that_function_of_the_amplitude(mode):
    with built(transmon()) as m:
        res = wave.wavefunctions(m, 'Q1', [1], mode, grid={'min': -3, 'max': 3, 'points': 61})
        ref = wave.wavefunctions(m, 'Q1', [1], 'real', grid={'min': -3, 'max': 3, 'points': 61})
        imag = wave.wavefunctions(m, 'Q1', [1], 'imag', grid={'min': -3, 'max': 3, 'points': 61})
    amp = np.array(ref['states'][0]['y']) + 1j * np.array(imag['states'][0]['y'])
    expected = {'real': amp.real, 'imag': amp.imag, 'abs': np.abs(amp), 'abs-sqr': np.abs(amp) ** 2}[mode]
    assert np.allclose(res['states'][0]['y'], expected, atol=1e-12)


def test_a_partly_given_grid_takes_the_rest_from_the_default():
    with built(transmon()) as m:
        default = m.subs[0].obj._default_grid
        res = wave.wavefunctions(m, 'Q1', [0], grid={'points': 11})
    assert len(res['x']) == 11 and res['x'][0] == pytest.approx(default.min_val) and res['x'][-1] == pytest.approx(default.max_val)


@pytest.mark.parametrize('grid, message', [
    ({'min': 'a', 'max': 1, 'points': 10}, 'a minimum, a maximum and a number of points'),
    ({'min': 1, 'max': 1, 'points': 10}, 'maximum > minimum and between 5 and 600 points'),
    ({'min': -1, 'max': 1, 'points': 4}, 'between 5 and 600 points'),
    ({'min': -1, 'max': 1, 'points': 601}, 'between 5 and 600 points'),
])
def test_grids_that_cannot_be_drawn_are_refused(grid, message):
    with built(transmon()) as m:
        with pytest.raises(SchematicError, match=message):
            wave.wavefunctions(m, 'Q1', [0], grid=grid)


def test_only_transmons_have_a_charge_basis_wavefunction():
    with built(doc([comp('Q1', 'fluxonium')])) as m:
        with pytest.raises(SchematicError, match='charge-basis wavefunction is available for the transmon and tunable transmon'):
            wave.wavefunctions(m, 'Q1', [0], basis='charge')


def test_a_two_dimensional_map_is_one_state():
    with built(doc([comp('Q1', 'flux_qubit', ncut=5, truncated_dim=4)])) as m:
        with pytest.raises(SchematicError, match='one state at a time'):
            wave.wavefunctions(m, 'Q1', [0, 1])
        with pytest.raises(SchematicError, match='between 5 and 220 points'):
            wave.wavefunctions(m, 'Q1', [0], grid={'min': -3, 'max': 3, 'points': 221})


def test_curves_are_drawn_at_their_levels_scaled_to_fit_between_them():
    evals = np.array([0.0, 1.0, 3.0])
    curves = np.array([[0.5, -2.0], [1.0, 0.0]])
    assert wave._scale(evals, curves) == pytest.approx(0.45 * 1.0 / 2.0)  # the smallest gap over the largest amplitude
    assert wave._scale(np.array([5.0]), curves) == pytest.approx(0.45 / 2.0)  # one level: a gap of 1
    assert wave._scale(np.array([1.0, 1.0]), curves) == pytest.approx(1 / 2.0)  # degenerate levels: just normalized
    assert wave._scale(np.array([0.0, 1.0]), np.zeros((2, 2))) == pytest.approx(0.45)


def test_the_sign_of_a_wavefunction_is_fixed_by_its_largest_amplitude():
    a = np.array([0.1, -0.9, 0.2])
    assert np.allclose(wave._standard_sign(a), -a)
    b = np.array([0.0, 1j])
    assert np.allclose(wave._standard_sign(b), [0, 1])
    assert np.array_equal(wave._standard_sign(np.zeros(3)), np.zeros(3))


# --- circuits ---------------------------------------------------------------------------------------------------------

def test_a_circuit_shows_only_its_own_dynamic_variables():
    parts, wires = fluxonium_circuit(truncated_dim=4, cutoffs='cutoff_ext_1=40')
    with built(doc(parts, wires)) as m:
        with pytest.raises(SchematicError, match=r'Choose one or two of the circuit variables \[1\]'):
            wave.wavefunctions(m, 'CIR1', [0], variables=[2])


def test_a_circuit_map_is_one_state_and_its_grids_are_limited():
    parts, wires = zeropi_circuit(cutoffs='cutoff_n_1=4, cutoff_ext_2=8, cutoff_ext_3=8', truncated_dim=3)
    with built(doc(parts, wires)) as m:
        with pytest.raises(SchematicError, match='one state at a time'):
            wave.wavefunctions(m, 'CIR1', [0, 1], variables=[1, 2])
        with pytest.raises(SchematicError, match='between 5 and 600 points'):
            wave.wavefunctions(m, 'CIR1', [0], grid={'points': 4}, variables=[1])  # θ1 is periodic
        with pytest.raises(SchematicError, match='too fine to plot'):
            wave.wavefunctions(m, 'CIR1', [0], grid={'points': 881}, variables=[2])  # θ2 is extended


def test_a_circuits_periodic_variable_in_the_charge_basis_is_drawn_against_n():
    parts, wires = zeropi_circuit(cutoffs='cutoff_n_1=4, cutoff_ext_2=8, cutoff_ext_3=8', truncated_dim=3)
    with built(doc(parts, wires)) as m:
        res = wave.wavefunctions(m, 'CIR1', [0], basis='charge', variables=[1])
    assert res['basis'] == 'charge' and res['xlabel'] == 'n1' and res['potential'] is None
    assert res['x'][len(res['x']) // 2] == 0 and res['x'] == list(range(-(len(res['x']) // 2), len(res['x']) - len(res['x']) // 2))


def test_a_circuit_with_a_discretized_basis_draws_on_its_own_grid():
    parts, wires = fluxonium_circuit(truncated_dim=3, ext_basis='discretized', cutoffs='cutoff_ext_1=80')
    with built(doc(parts, wires)) as m:
        g = m.subs[0].obj.discretized_grids_dict_for_vars()[1]
        res = wave.wavefunctions(m, 'CIR1', [0])
    assert len(res['x']) == g.pt_count and res['x'][0] == pytest.approx(g.min_val)


def test_a_circuit_wavefunction_scqubits_cannot_make_names_the_circuit(monkeypatch):
    parts, wires = fluxonium_circuit(truncated_dim=3, cutoffs='cutoff_ext_1=40')
    with built(doc(parts, wires)) as m:
        def broken(**kw):
            raise RuntimeError('no plot data')

        monkeypatch.setattr(m.subs[0].obj, 'generate_wf_plot_data', broken)
        with pytest.raises(SchematicError, match=r'CIR1: the wavefunction could not be built \(no plot data\)'):
            wave.wavefunctions(m, 'CIR1', [0])


def test_a_potential_scqubits_cannot_evaluate_is_left_out(monkeypatch):
    parts, wires = zeropi_circuit(cutoffs='cutoff_n_1=4, cutoff_ext_2=8, cutoff_ext_3=8', truncated_dim=3)
    with built(doc(parts, wires)) as m:
        def broken(**kw):
            raise ValueError('no potential')

        monkeypatch.setattr(m.subs[0].obj, 'potential_energy', broken)
        one = wave.wavefunctions(m, 'CIR1', [0], grid={'points': 31}, variables=[2])
        two = wave.wavefunctions(m, 'CIR1', [0], grid={'points': 31}, variables=[2, 3])
    assert one['potential'] is None and one['states'][0]['y']
    assert two['potential'] is None and two['dim'] == 2


# --- the potential panel ----------------------------------------------------------------------------------------------

def test_the_potential_of_a_transmon_is_minus_ej_cos_phi():
    with built(transmon()) as m:
        res = wave.potential(m, 'Q1', {'min': -math.pi, 'max': math.pi, 'points': 21})
    x = np.array(res['x'])
    assert res['xlabel'] == 'φ' and len(x) == 21 and np.allclose(res['potential'], -15 * np.cos(x))


def test_only_one_dimensional_blocks_have_a_potential_panel():
    with built(doc([comp('Q1', 'flux_qubit', ncut=5), comp('R1', 'oscillator')])) as m:
        for target in ('Q1', 'R1', None):
            with pytest.raises(SchematicError, match='The potential is drawn for the transmon, tunable transmon and fluxonium'):
                wave.potential(m, target)
    parts, wires = fluxonium_circuit(truncated_dim=3, cutoffs='cutoff_ext_1=40')
    with built(doc(parts, wires)) as m:
        with pytest.raises(SchematicError, match='The potential is drawn for'):
            wave.potential(m, 'CIR1')
