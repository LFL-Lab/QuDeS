"""Schematic tab, scqubits engine: parameter sweeps (services/schematic/scq/sweep.py) - the request checks, derived
quantities and failure paths beyond test_schematic_scq_analysis.py.

- A sweep axis is {id, start, stop, points}: the parameter id ('Q1.EJ'), two different finite ends, 2 .. a limit points.
- avoided_crossings: for each pair of neighboring levels, the smallest gap over the sweep and where it is; smallest
  gaps first, at most `limit`; a pair with no numbers at all is skipped.
- The dispersive series of the composite system against the parameter: the Lamb shift of every subsystem's level 1;
  for a qubit-oscillator pair the ac-Stark shift (one photon); for two oscillators the cross-Kerr; an oscillator's
  self-Kerr; a qubit's self-Kerr of levels 1, 2; two qubits' cross-Kerr of levels (1, 1). When scqubits has no
  coefficient for a pair, the series found so far are kept.
- map_sweep: exactly two different parameters, a quantity that is a level ('level', E_i - E0), a transition ('transition',
  E_j - E_i) or the anharmonicity, which needs enough levels.
- dispersion_sweep: one subsystem, a dispersion it has (ng / flux), two different levels below its dimension, 5..200
  scan points, and a parameter of that subsystem itself.
- transitions_sweep: at least two subsystems; initial / final states are one level per subsystem (or a dressed index);
  the photon number is a whole number from 1. scqubits failures are reported as SchematicErrors.
"""
import types

import numpy as np
import pytest

from backend.services.schematic.common import SchematicError
from backend.services.schematic.scq import runtime, sweep
from scq_support import built, comp, doc, wire


def ax(pid, start, stop, points):
    return {'id': pid, 'start': start, 'stop': stop, 'points': points}


def qubit_and_resonator():
    parts = [comp('Q1', 'transmon', EJ=15, EC=0.3, ncut=15, truncated_dim=3), comp('R1', 'oscillator', E_osc=6.0, truncated_dim=3),
             comp('g1', 'coupling', g=0.05, op1='n_operator', op2='a_plus_adag')]
    return doc(parts, [wire('g1.1', 'Q1.l'), wire('g1.2', 'R1.l')])


# --- axes and avoided crossings ---------------------------------------------------------------------------------------

def test_an_axis_must_be_chosen():
    with built(doc([comp('Q1', 'transmon')])) as m:
        with pytest.raises(SchematicError, match='Choose the parameter to sweep'):
            sweep.axis(m, None, 10)
        param, values = sweep.axis(m, ax('Q1.EJ', 10, 20, 3), 10)
    assert param.id == 'Q1.EJ' and values.tolist() == [10.0, 15.0, 20.0]


def test_avoided_crossings_are_the_smallest_gaps_smallest_first():
    x = np.array([0.0, 1.0, 2.0])
    evals = np.array([[0.0, 2.0, 2.5, np.nan],
                      [0.0, 1.0, 3.0, np.nan],
                      [0.0, 1.5, 1.6, np.nan]])
    rows = sweep.avoided_crossings(x, evals)
    assert rows == [{'levels': [1, 2], 'gap': pytest.approx(0.1), 'at': 2.0},
                    {'levels': [0, 1], 'gap': 1.0, 'at': 1.0}]  # levels 2-3 have no numbers: skipped
    assert len(sweep.avoided_crossings(x, evals, limit=1)) == 1


def test_a_series_can_be_relative_to_the_ground_level():
    evals = np.array([[1.0, 3.0], [2.0, 5.0]])
    assert sweep.series(evals, True) == [{'level': 0, 'y': [0.0, 0.0]}, {'level': 1, 'y': [2.0, 3.0]}]
    assert sweep.series(evals, False)[1] == {'level': 1, 'y': [3.0, 5.0]}


# --- the dispersive series --------------------------------------------------------------------------------------------

class _Sweep(dict):
    pass


def _fake(types_, missing=()):
    """A model with subsystems of these types and one finished sweep chunk of 2 points with recognizable numbers."""
    subs = [types.SimpleNamespace(id=f'S{i}', type=t) for i, t in enumerate(types_)]
    n = len(subs)
    lamb = [np.array([[0.0, 10 + i, 0.0], [0.0, 20 + i, 0.0]]) for i in range(n)]
    chi = np.empty((n, n), dtype=object)
    kerr = np.empty((n, n), dtype=object)
    for i in range(n):
        for j in range(n):
            chi[i, j] = np.array([[0.0, 100 * i + j, 0.0], [0.0, 200 * i + j, 0.0]])
            k3 = np.zeros((2, 3, 3))
            k3[:, 1, 2] = [1000 * i + j, 2000 * i + j]
            k3[:, 1, 1] = [3000 * i + j, 4000 * i + j]
            osc = {'oscillator', 'kerr_oscillator'}
            kerr[i, j] = (np.array([5000 * i + j, 6000 * i + j]) if types_[i] in osc and types_[j] in osc else k3)
    for i, j in missing:
        kerr[i, j] = None
    return types.SimpleNamespace(subs=subs), [(0, _Sweep(lamb=lamb, chi=chi, kerr=kerr))]


def test_the_dispersive_series_name_each_coefficient_by_its_pair():
    model, chunks = _fake(['transmon', 'transmon', 'oscillator', 'kerr_oscillator'])
    out = {s['name']: s['y'] for s in sweep._dispersive_series(model, chunks)}
    assert out['Lamb shift of S0 level 1'] == [10.0, 20.0] and out['Lamb shift of S3 level 1'] == [13.0, 23.0]
    assert out['self-Kerr S0 (levels 1,2)'] == [0.0, 0.0]                     # kerr[0, 0][..., 1, 2]
    assert out['cross-Kerr S0-S1 (1,1)'] == [1.0, 1.0]                        # kerr[0, 1][..., 1, 1] of two qubits
    assert out['ac-Stark χ S0-S2 (1 photon)'] == [2.0, 2.0]                   # chi[qubit, oscillator][..., 1]
    assert out['ac-Stark χ S1-S3 (1 photon)'] == [103.0, 203.0]
    assert out['self-Kerr S2'] == [10002.0, 12002.0]                          # an oscillator's own Kerr
    assert out['cross-Kerr S2-S3'] == [10003.0, 12003.0]                      # two oscillators
    assert len(out) == 4 + 4 + 2 + 4  # Lamb shifts, the four qubit-oscillator pairs, two qubit pairs and self, oscillators


def test_the_dispersive_series_keep_what_was_found_before_a_missing_coefficient():
    model, chunks = _fake(['transmon', 'transmon'], missing=[(0, 1)])
    names = [s['name'] for s in sweep._dispersive_series(model, chunks)]
    assert names == ['Lamb shift of S0 level 1', 'self-Kerr S0 (levels 1,2)']


def test_chunks_of_the_sweep_are_joined_in_order():
    model, chunks = _fake(['transmon'])
    second = _Sweep(lamb=[np.array([[0.0, 30.0, 0.0]])], chi=chunks[0][1]['chi'], kerr=chunks[0][1]['kerr'])
    out = sweep._dispersive_series(model, chunks + [(2, second)])
    assert out[0]['y'] == [10.0, 20.0, 30.0]


# --- the composite sweep ----------------------------------------------------------------------------------------------

def test_a_failed_composite_sweep_says_so_and_leaves_scqubits_dispatch_on(monkeypatch):
    lib = runtime.scq()

    def broken(self):
        lib.settings.DISPATCH_ENABLED = False
        raise RuntimeError('eigensolver diverged')

    monkeypatch.setattr(lib.ParameterSweep, 'run', broken)
    with built(qubit_and_resonator()) as m:
        with pytest.raises(SchematicError, match='The composite sweep failed: eigensolver diverged'):
            sweep.spectrum_sweep(m, None, [ax('Q1.EJ', 14, 16, 3)], 4)
    assert lib.settings.DISPATCH_ENABLED is True


def test_the_composite_sweep_can_leave_out_the_dispersive_series():
    with built(qubit_and_resonator()) as m:
        res = sweep.spectrum_sweep(m, None, [ax('Q1.EJ', 14, 16, 3)], 4, dispersive=False)
    assert 'dispersive' not in res and res['target'] == '__system__' and res['levels'] == 4


# --- maps -------------------------------------------------------------------------------------------------------------

def test_a_map_needs_two_different_parameters_and_a_known_quantity():
    with built(doc([comp('Q1', 'transmon', ncut=10)])) as m:
        with pytest.raises(SchematicError, match='needs two parameters'):
            sweep.map_sweep(m, 'Q1', [ax('Q1.EJ', 5, 25, 3)], {'type': 'level'})
        with pytest.raises(SchematicError, match='Choose two different parameters'):
            sweep.map_sweep(m, 'Q1', [ax('Q1.EJ', 5, 25, 3), ax('Q1.EJ', 1, 2, 3)], {'type': 'level'})
        with pytest.raises(SchematicError, match='a level energy, a transition energy or the anharmonicity'):
            sweep.map_sweep(m, 'Q1', [ax('Q1.EJ', 5, 25, 3), ax('Q1.EC', 0.2, 0.4, 3)], {'type': 'purity'})


def test_level_and_anharmonicity_maps_are_those_of_the_eigenvalues(monkeypatch):
    with built(doc([comp('Q1', 'transmon', ncut=15)])) as m:
        axes = [ax('Q1.EJ', 10, 20, 3), ax('Q1.EC', 0.2, 0.3, 2)]
        level = sweep.map_sweep(m, 'Q1', axes, {'type': 'level', 'i': 2})
        anh = sweep.map_sweep(m, 'Q1', axes, {'type': 'anharmonicity'})
        trans = sweep.map_sweep(m, 'Q1', axes, {'type': 'transition', 'i': 1, 'j': 2})
        obj = m.subs[0].obj
        obj.EJ, obj.EC = 20.0, 0.3
        ev = obj.eigenvals(3)
    assert level['quantity'] == 'E2 - E0' and anh['quantity'] == 'anharmonicity E2 - 2E1 + E0' and trans['quantity'] == 'E2 - E1'
    assert np.shape(level['z']) == (2, 3)  # z[y = EC][x = EJ]
    assert level['z'][1][2] == pytest.approx(ev[2] - ev[0])
    assert anh['z'][1][2] == pytest.approx(ev[2] - 2 * ev[1] + ev[0])
    assert trans['z'][1][2] == pytest.approx(ev[2] - ev[1])
    assert anh['xparam']['id'] == 'Q1.EJ' and anh['yparam']['id'] == 'Q1.EC'


def test_a_quantity_that_needs_more_levels_than_the_subsystem_has_says_how_many_it_has():
    with built(doc([comp('R1', 'oscillator', E_osc=5, truncated_dim=2)])) as m:
        with pytest.raises(SchematicError, match='needs 3 levels but the system has only 2'):
            sweep.map_sweep(m, 'R1', [ax('R1.E_osc', 4, 6, 3), ax('R1.l_osc', 1, 2, 3)], {'type': 'anharmonicity'})


def test_a_quantity_that_needs_more_levels_than_there_are_is_refused():
    with built(doc([comp('Q1', 'generic_qubit', E=5), comp('Q2', 'generic_qubit', E=6)])) as m:
        with pytest.raises(SchematicError, match='needs 3 levels'):
            sweep.map_sweep(m, 'Q1', [ax('Q1.E', 4, 6, 3), ax('Q2.E', 5, 7, 3)], {'type': 'anharmonicity'})


# --- dispersion -------------------------------------------------------------------------------------------------------

def test_dispersion_requests_are_checked():
    with built(doc([comp('Q1', 'tunable_transmon', EJmax=20, EC=0.3, d=0.1, ncut=15), comp('Q2', 'transmon', ncut=10)])) as m:
        flux = [ax('Q1.EJmax', 10, 30, 3)]
        with pytest.raises(SchematicError, match='Dispersion belongs to one subsystem'):
            sweep.dispersion_sweep(m, None, flux, 'flux')
        with pytest.raises(SchematicError, match=r'Q1 has no dispersion against that parameter \(choose from'):
            sweep.dispersion_sweep(m, 'Q1', flux, '')
        with pytest.raises(SchematicError, match='The transition is two level numbers'):
            sweep.dispersion_sweep(m, 'Q1', flux, 'flux', transition=('a', 1))
        with pytest.raises(SchematicError, match='The transition is two level numbers'):
            sweep.dispersion_sweep(m, 'Q1', flux, 'flux', transition=(0,))
        for transition, points in (((1, 1), 40), ((0, 99), 40), ((-1, 1), 40), ((0, 1), 4), ((0, 1), 201)):
            with pytest.raises(SchematicError, match='Choose two different levels of the subsystem, and between 5 and 200 points'):
                sweep.dispersion_sweep(m, 'Q1', flux, 'flux', transition=transition, point_count=points)
        with pytest.raises(SchematicError, match='Choose a parameter of the subsystem itself'):
            sweep.dispersion_sweep(m, 'Q1', [ax('Q2.EJ', 10, 30, 3)], 'flux')


def test_dispersion_reports_the_subsystems_own_values_for_reference():
    with built(doc([comp('Q1', 'tunable_transmon', EJmax=20, EC=0.3, d=0.1, ncut=15)])) as m:
        res = sweep.dispersion_sweep(m, 'Q1', [ax('Q1.EJmax', 10, 30, 3)], 'ng', (0, 1), 11)
    assert res['dispersion'] == 'ng' and res['reference']['Q1.EJmax'] == 20.0 and res['reference']['Q1.EC'] == 0.3
    assert len(res['dispersion_values']) == 3 and res['dispersion_values'][0] > res['dispersion_values'][2]  # less with more EJ


# --- transitions ------------------------------------------------------------------------------------------------------

def test_transitions_need_two_subsystems():
    with built(doc([comp('Q1', 'transmon')])) as m:
        with pytest.raises(SchematicError, match='need at least two subsystems'):
            sweep.transitions_sweep(m, [ax('Q1.EJ', 10, 20, 3)], 4)


@pytest.mark.parametrize('kw, message', [
    ({'initial': ['a', 0]}, r'The initial state is one level number per subsystem \(Q1, R1\)'),
    ({'initial': [0]}, r'The initial state needs one level per subsystem \(Q1, R1\), each below its truncated dimension \[3, 3\]'),
    ({'final': [0, 3]}, 'The final state needs one level per subsystem'),
    ({'final': [-1, 0]}, 'The final state needs one level per subsystem'),
    ({'photon_number': 'two'}, 'The photon number is a whole number'),
    ({'photon_number': 0}, 'The photon number is at least 1'),
])
def test_transition_requests_are_checked(kw, message):
    with built(qubit_and_resonator()) as m:
        with pytest.raises(SchematicError, match=message):
            sweep.transitions_sweep(m, [ax('Q1.EJ', 14, 16, 2)], 6, **kw)


def test_a_dressed_index_may_be_the_initial_state():
    with built(qubit_and_resonator()) as m:
        res = sweep.transitions_sweep(m, [ax('Q1.EJ', 14, 16, 2)], 6, initial=0, final=[1, 0], subsystems=['Q1'])
    assert [(t['initial'], t['final']) for t in res['transitions']] == [(0, [1, 0])]
    assert res['photon_number'] == 1 and res['subsystems'] == ['Q1', 'R1']


def test_transitions_scqubits_cannot_extract_are_reported(monkeypatch):
    lib = runtime.scq()

    def broken(self, *a, **kw):
        raise ValueError('no such state')

    with built(qubit_and_resonator()) as m:
        monkeypatch.setattr(lib.ParameterSweep, 'transitions', broken)
        with pytest.raises(SchematicError, match='Transitions could not be extracted: no such state'):
            sweep.transitions_sweep(m, [ax('Q1.EJ', 14, 16, 2)], 6, initial=[0, 0])


# --- lexical labeling ------------------------------------------------------------------------------------------------
# scqubits' lexical (LX) labeling walks every eigenstate, so the composite sweeps compute the whole spectrum for it and
# show the levels asked for; a system too large for that is refused.

def test_a_composite_spectrum_sweep_can_be_labeled_lexically():
    with built(qubit_and_resonator()) as m:
        res = sweep.spectrum_sweep(m, None, [ax('Q1.EJ', 14, 16, 3)], 4, labeling='LX')
    assert res['levels'] == 4 and len(res['series']) == 4 and len(res['series'][0]['y']) == 3


def test_a_composite_map_can_be_labeled_lexically():
    with built(qubit_and_resonator()) as m:
        res = sweep.map_sweep(m, None, [ax('Q1.EJ', 14, 16, 3), ax('Q1.EC', 0.25, 0.35, 2)], {'type': 'transition', 'i': 0, 'j': 1}, 'LX')
    assert np.asarray(res['z']).shape == (2, 3) and np.all(np.asarray(res['z']) > 0)


def test_composite_transitions_can_be_labeled_lexically():
    with built(qubit_and_resonator()) as m:
        res = sweep.transitions_sweep(m, [ax('Q1.EJ', 14, 16, 2)], 4, initial=[0, 0], labeling='LX')
    assert res['transitions'] and all(len(t['y']) == 2 for t in res['transitions'])


def test_lexical_labeling_of_a_system_too_large_to_diagonalize_fully_is_refused(monkeypatch):
    monkeypatch.setattr(runtime, 'MAX_EVALS', 8)
    with built(qubit_and_resonator()) as m:
        with pytest.raises(SchematicError, match='Lexical labeling needs all 9 eigenstates'):
            sweep.spectrum_sweep(m, None, [ax('Q1.EJ', 14, 16, 3)], 4, labeling='LX')
