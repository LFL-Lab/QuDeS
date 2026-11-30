"""LOM analysis (services/lom.py): the input parsing and circuit-building
error paths and the analysis warnings that test_lom.py does not reach.

Input: a Q3D Maxwell capacitance matrix {nets, matrix, unit} plus circuit
hints {grounded nets, junctions [{name, a, b, lj, cj}], resonators [{name,
net, freq_ghz, z0, kind}], fock cutoffs}. Output: modes (dressed f01,
anharmonicity), chi matrix, per-junction E_J/E_C, warnings.
"""
import json

import numpy as np
import pytest

from backend.services import lom

Q3D = '''Setup1:LastAdaptive
C Units:pF, G Units:mSie

Capacitance Matrix

\tq\tline
q\t0.08\t-0.005
line\t-0.005\t0.2
'''


def test_parse_units_blank_lines_and_errors():
    """parse_cap_file reads the unit and the square matrix after the
    'Capacitance Matrix' heading (blank lines before the header skipped); a
    missing block or a ragged/non-square matrix is a LomError."""
    out = lom.parse_cap_file(Q3D)
    assert out['unit'] == 'pF' and out['nets'] == ['q', 'line'] and out['solution'] == 'Setup1:LastAdaptive'
    assert out['matrix'][0] == [0.08, -0.005]
    with pytest.raises(lom.LomError, match='No "Capacitance Matrix"'):
        lom.parse_cap_file('nothing here')
    with pytest.raises(lom.LomError, match='square capacitance matrix'):
        lom.parse_cap_file('Capacitance Matrix\n\ta\tb\na\t1\t2\nb\t3\n')
    with pytest.raises(lom.LomError):
        lom.parse_cap_file('')


def test_load_cap_file_with_circuit_sidecar(tmp_path):
    """load_cap_file reads the export and, next to a *_capacitance.txt, the
    *_circuit.json hints the Q3D build wrote (ignored if unreadable)."""
    with pytest.raises(lom.LomError, match='File not found'):
        lom.load_cap_file(tmp_path / 'missing.txt')
    f = tmp_path / 'Q1_capacitance.txt'
    f.write_text(Q3D, encoding='utf-8')
    assert 'circuit' not in lom.load_cap_file(f)
    (tmp_path / 'Q1_circuit.json').write_text(json.dumps({'junctions': [{'a': 'q'}]}))
    out = lom.load_cap_file(f)
    assert out['path'] == str(f) and out['circuit'] == {'junctions': [{'a': 'q'}]}
    (tmp_path / 'Q1_circuit.json').write_text('{broken')
    assert 'circuit' not in lom.load_cap_file(f)


def test_quantity_edge_cases():
    """quantity(): None/'' are missing values; a bare number string uses the
    default prefix; an explicit unit without prefix is SI; junk is an error."""
    with pytest.raises(lom.LomError, match='Missing value'):
        lom.quantity(None, 'H', 'n')
    with pytest.raises(lom.LomError, match='Missing value'):
        lom.quantity('', 'H', 'n')
    assert lom.quantity('12', 'H', 'n') == pytest.approx(12e-9)
    assert lom.quantity('2H', 'H', 'n') == pytest.approx(2.0)
    assert lom.quantity('3 uH', 'H', 'n') == pytest.approx(3e-6)
    with pytest.raises(lom.LomError, match='Cannot read'):
        lom.quantity('ten nH', 'H', 'n')


def test_resonator_lumped_equivalents():
    """Near resonance a lambda/4 line is C = pi/(4 w Z0), lambda/2 twice that,
    'lumped' Z0 = sqrt(L/C); all resonate at the given frequency."""
    f, z0 = 7e9, 50.0
    w = 2 * np.pi * f
    for kind, c_expect in (('quarter', np.pi / (4 * w * z0)), ('half', np.pi / (2 * w * z0)),
                           ('lumped', 1 / (w * z0))):
        l, c = lom._resonator_lc(f, z0, kind)
        assert c == pytest.approx(c_expect) and 1 / np.sqrt(l * c) == pytest.approx(w)


BASE = {'nets': ['q'], 'matrix': [[80.0]], 'unit': 'fF'}
JJ = {'name': 'J', 'a': 'q', 'b': 'ground', 'lj': 10}


@pytest.mark.parametrize('spec, msg', [
    ({**BASE, 'matrix': [[1, 2]], 'junctions': [JJ]}, 'does not match the net list'),
    ({**BASE, 'grounded': ['q'], 'junctions': [JJ]}, 'Every net is grounded'),
    ({**BASE, 'junctions': [{**JJ, 'a': 'nope'}]}, "Unknown net 'nope'"),
    ({**BASE, 'junctions': [{**JJ, 'a': 'ground'}]}, 'not connected to any ungrounded net'),
    ({**BASE, 'junctions': [{**JJ, 'lj': -1}]}, 'Lj must be positive'),
    ({**BASE, 'junctions': []}, 'at least one junction'),
    ({**BASE, 'junctions': [JJ], 'resonators': [{'net': 'ground', 'freq_ghz': 7}]}, 'grounded or unknown net'),
    ({**BASE, 'junctions': [JJ], 'resonators': [{'net': 'q', 'freq_ghz': 0}]}, 'must be positive'),
])
def test_build_circuit_errors(spec, msg):
    """build_circuit rejects inconsistent circuits with readable messages."""
    with pytest.raises(lom.LomError, match=msg):
        lom.build_circuit(spec)


def test_non_positive_capacitance_and_huge_hilbert_space():
    """A capacitance matrix that is not positive definite on the nodes, or a
    circuit whose Fock space cannot be cut below the limit, is refused."""
    with pytest.raises(lom.LomError, match='not positive definite'):
        lom.analyze({**BASE, 'matrix': [[-80.0]], 'junctions': [JJ]})
    n = 13  # 2**13 states even at 2 levels per mode
    spec = {'nets': [f'n{i}' for i in range(n)], 'matrix': np.diag([80.0 + i for i in range(n)]).tolist(),
            'unit': 'fF', 'junctions': [{'name': f'J{i}', 'a': f'n{i}', 'b': 'ground', 'lj': 10 + i}
                                       for i in range(n)]}
    with pytest.raises(lom.LomError, match='Hilbert space too large'):
        lom.analyze(spec)


def test_default_cutoffs_shrink_to_the_limit():
    """_default_cutoffs gives junction-dominated modes the nonlinear cutoff and
    lowers the largest cutoffs until the product fits MAX_DIM (never below 2)."""
    assert lom._default_cutoffs(np.array([0.9, 0.01]), 10, 5) == [10, 5]
    cut = lom._default_cutoffs(np.array([0.9] * 4), 10, 5)
    assert np.prod(cut) <= lom.MAX_DIM and min(cut) >= 2


def test_analysis_warnings():
    """analyze() warns about: E_J/E_C < 20 (charge dispersion not modeled),
    very low Fock cutoffs, a floating island (free coordinate) and a
    resonator no mode is dominated by."""
    weak = lom.analyze({**BASE, 'matrix': [[5.0]], 'junctions': [{**JJ, 'lj': 60}],
                        'fock': {'nonlinear': 3, 'linear': 2}})
    text = ' '.join(weak['warnings'])
    assert 'E_J/E_C < 20' in text and 'Fock cutoffs are very low' in text
    floating = lom.analyze({'nets': ['a', 'b', 'island'], 'unit': 'fF',
                            'matrix': [[60, -10, 0], [-10, 50, 0], [0, 0, 30]],
                            'junctions': [{'a': 'a', 'b': 'b', 'lj': 10}]})
    assert floating['free_coordinates'] >= 1 and any('free (zero-frequency)' in w for w in floating['warnings'])
    # A resonator on the junction's own node is in parallel with it (one mode).
    # A high-impedance one has a much larger inductance than the junction, so
    # the junction owns that mode's energy and no mode is labeled R.
    hyb = lom.analyze({'nets': ['q'], 'matrix': [[80.0]], 'unit': 'fF', 'junctions': [JJ],
                       'resonators': [{'name': 'R', 'net': 'q', 'freq_ghz': 5.6, 'z0': 5000, 'kind': 'lumped'}]})
    assert [m['label'] for m in hyb['modes']] == ['J']
    assert any('No mode is dominated by resonator R' in w for w in hyb['warnings'])
    # A 50 ohm one is the smaller inductance: it dominates the (single) mode, no warning.
    ok = lom.analyze({'nets': ['q'], 'matrix': [[80.0]], 'unit': 'fF', 'junctions': [JJ],
                      'resonators': [{'name': 'R', 'net': 'q', 'freq_ghz': 5.6, 'z0': 50, 'kind': 'lumped'}]})
    assert [m['label'] for m in ok['modes']] == ['R']
    assert not any('No mode is dominated' in w for w in ok['warnings'])
