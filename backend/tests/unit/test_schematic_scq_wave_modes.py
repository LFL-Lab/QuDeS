"""Schematic tab, scqubits engine: every amplitude mode the wavefunction panel offers (ScqWave.jsx: abs-sqr, real, imag,
abs) reaches scqubits as itself for a circuit, and every result says the mode it was drawn in
(services/schematic/scq/wave.py)."""
import numpy as np
import pytest

from backend.services.schematic.scq import wave
from scq_support import built, comp, doc, fluxonium_circuit, zeropi_circuit

MODES = ['abs-sqr', 'real', 'imag', 'abs']


def _recording(monkeypatch, obj, fake=None):
    """Record the modes the circuit is asked for; `fake` (shape) returns zeros of that shape instead of scqubits' data."""
    seen = []
    real = obj.generate_wf_plot_data

    def record(**kw):
        seen.append(kw['mode'])
        return np.zeros(fake) if fake else real(**kw)

    monkeypatch.setattr(obj, 'generate_wf_plot_data', record)
    return seen


@pytest.mark.parametrize('mode', MODES)
def test_a_circuit_curve_is_asked_of_scqubits_in_its_own_mode(mode, monkeypatch):
    parts, wires = fluxonium_circuit(truncated_dim=3, cutoffs='cutoff_ext_1=40')
    with built(doc(parts, wires)) as m:
        seen = _recording(monkeypatch, m.subs[0].obj)
        res = wave.wavefunctions(m, 'CIR1', [0, 1], mode, grid={'points': 41})
    assert seen == [mode, mode]
    assert [s['index'] for s in res['states']] == [0, 1]


def test_the_imaginary_part_of_a_circuit_curve_is_not_its_absolute_value():
    parts, wires = fluxonium_circuit(truncated_dim=3, cutoffs='cutoff_ext_1=40')
    with built(doc(parts, wires)) as m:
        imag = wave.wavefunctions(m, 'CIR1', [0], 'imag', grid={'points': 41})
        absolute = wave.wavefunctions(m, 'CIR1', [0], 'abs', grid={'points': 41})
        real = wave.wavefunctions(m, 'CIR1', [0], 'real', grid={'points': 41})
    re, im, ab = (np.array(r['states'][0]['y']) for r in (real, imag, absolute))
    assert np.allclose(np.hypot(re, im), ab, atol=1e-9)
    assert not np.allclose(im, ab)


@pytest.mark.parametrize('mode', MODES)
def test_a_circuit_map_says_its_mode(mode, monkeypatch):
    parts, wires = zeropi_circuit(cutoffs='cutoff_n_1=4, cutoff_ext_2=8, cutoff_ext_3=8', truncated_dim=3)
    with built(doc(parts, wires)) as m:
        seen = _recording(monkeypatch, m.subs[0].obj, fake=(31, 31))
        res = wave.wavefunctions(m, 'CIR1', [0], mode, grid={'points': 31}, variables=[2, 3])
    assert seen == [mode]
    assert res['dim'] == 2 and res['mode'] == mode


@pytest.mark.parametrize('mode', MODES)
def test_a_flux_qubit_map_says_its_mode(mode):
    with built(doc([comp('Q1', 'flux_qubit', ncut=5, truncated_dim=4)])) as m:
        res = wave.wavefunctions(m, 'Q1', [0], mode, grid={'min': -3, 'max': 3, 'points': 21})
        ref = wave.wavefunctions(m, 'Q1', [0], 'real', grid={'min': -3, 'max': 3, 'points': 21})
        im = wave.wavefunctions(m, 'Q1', [0], 'imag', grid={'min': -3, 'max': 3, 'points': 21})
    assert res['dim'] == 2 and res['mode'] == mode
    amp = np.array(ref['z']) + 1j * np.array(im['z'])
    expected = {'real': amp.real, 'imag': amp.imag, 'abs': np.abs(amp), 'abs-sqr': np.abs(amp) ** 2}[mode]
    assert np.allclose(res['z'], expected, atol=1e-12)
