"""Non-uniform sweeps of the scikit-rf engine (skrf/refine.py): refinement windows merged into the sweep, the resonances of a
result (f0 and linewidth kappa from where S changes fastest), and auto-refine - windows of +-10 kappa round each resonance,
only their new frequencies solved, up to four passes (the sweep, then up to three window passes) when the coarse sweep does not resolve a line."""
import math

import numpy as np
import pytest

from backend.services.schematic.common import SchematicError
from backend.services.schematic.skrf import document, refine, solve
from backend.tests.unit.test_schematic_skrf_components import comp, doc, wire

# a resonator (L || C to ground) coupled through Cc to the line between the two ports: a narrow notch near
# 1/(2 pi sqrt(L (C + Cc))), its linewidth of order 100 kHz
L_NH, C_FF, CC_FF = 1.25, 400.0, 2.0
F0 = 1 / (2 * math.pi * math.sqrt(L_NH * 1e-9 * (C_FF + CC_FF) * 1e-15))


def notch(points='401', **sweep):
    parts = [comp('P1', 'port', num=1), comp('P2', 'port', num=2), comp('N1', 'node'), comp('N2', 'node'), comp('G', 'ground'),
             comp('Cc', 'capacitor', c=CC_FF), comp('L1', 'inductor', l=L_NH), comp('C1', 'capacitor', c=C_FF)]
    wires = [wire('P1.p', 'N1.n'), wire('N1.n', 'P2.p'), wire('N1.n', 'Cc.1'), wire('Cc.2', 'N2.n'), wire('N2.n', 'L1.1'),
             wire('L1.2', 'G.g'), wire('N2.n', 'C1.1'), wire('C1.2', 'G.g')]
    d = doc(parts, wires, f_ghz='6', stop='8', points=points)
    d['sweep'].update(sweep)
    return d


def test_windows_are_merged_into_the_sweep_sorted_and_once():
    d = notch(points='3', windows=[{'center': '7', 'span': '10', 'points': '11'}, {'center': '7.004', 'span': '2', 'points': '3'}])
    f = solve.frequency(document.normalize(d)).f
    assert np.all(np.diff(f) > 0)
    # the grid 6, 7, 8 GHz; the first window 6.995 .. 7.005 GHz 1 MHz apart (7 GHz is in both); the second's 7.003, 7.004
    # and 7.005 GHz are in the first
    assert len(f) == 13 and f.min() == pytest.approx(6e9) and f.max() == pytest.approx(8e9)


@pytest.mark.parametrize('win, message', [
    ({'center': '7', 'span': '0', 'points': '11'}, 'span above 0'),
    ({'center': '7', 'span': '10', 'points': '1'}, 'at least 2 points'),
    ({'center': '0.001', 'span': '10', 'points': '5'}, 'below 0 Hz'),
    ({'center': 'x', 'span': '1', 'points': '5'}, 'window 1 center'),
])
def test_a_bad_window_says_which_and_why(win, message):
    with pytest.raises(SchematicError, match=message):
        solve.solve(notch(points='3', windows=[win]))


def test_the_resonance_of_a_lorentzian_and_its_linewidth():
    f = np.linspace(6.9e9, 7.1e9, 20001)
    f0, kappa = 7.0123e9, 0.4e6
    s21 = 1 - 1 / (1 + 2j * (f - f0) / kappa)  # a notch
    s = s21[:, None, None]
    (r,) = refine.resonances(f, s)
    assert r['resolved'] and r['f0'] == pytest.approx(f0, abs=2e3) and r['kappa'] == pytest.approx(kappa, rel=0.02)


def test_an_unresolved_line_has_an_upper_bound_for_its_kappa():
    f = np.linspace(6.9e9, 7.1e9, 201)  # 1 MHz apart, kappa 0.1 MHz
    s = (1 - 1 / (1 + 2j * (f - 7.0005e9) / 0.1e6))[:, None, None]
    (r,) = refine.resonances(f, s)
    assert not r['resolved'] and r['kappa'] >= 1e6 and abs(r['f0'] - 7.0005e9) < 1e6


def test_a_flat_response_has_no_resonance():
    f = np.linspace(1e9, 2e9, 101)
    assert refine.resonances(f, np.exp(-1j * f / 1e9)[:, None, None]) == []


def test_auto_refine_finds_the_notch_from_a_coarse_sweep_and_resolves_it():
    coarse = solve.solve(notch(points='401'))  # 5 MHz apart
    assert coarse['refined'] == [] and coarse['passes'] == 1
    auto = solve.solve(notch(points='401', mode='auto'))
    assert auto['passes'] >= 2 and len(auto['refined']) == 1
    w = auto['refined'][0]
    assert float(w['center']) * 1e9 == pytest.approx(F0, rel=1e-4)
    # 20 linewidths wide, Lorentzian-spaced: the default 200 Hz apart at the line, far fewer points than 200 Hz throughout
    assert float(w['span']) == pytest.approx(20 * w['kappa_mhz'], rel=1e-6) and w['shape'] == 'lorentzian'
    pts = refine.window_freqs([w])[0]
    assert refine.spacing_at(pts, float(w['center']) * 1e9) <= 200
    assert int(w['points']) < float(w['span']) * 1e6 / 200 / 5
    (r,) = auto['resonances']
    assert r['resolved'] and r['f_ghz'] * 1e9 == pytest.approx(F0, rel=1e-4)
    # its kappa is what a very fine uniform sweep round it says
    fine = solve.solve(notch(points='3', windows=[{'center': f'{F0 / 1e9:.9f}', 'span': f'{20 * r["kappa_mhz"]:.6f}', 'points': '20001'}]))
    (rf_,) = fine['resonances']
    assert r['kappa_mhz'] == pytest.approx(rf_['kappa_mhz'], rel=0.02)
    # far fewer points than a uniform sweep at the window's spacing
    step_hz = float(w['span']) * 1e6 / (int(w['points']) - 1)
    assert len(auto['freq_ghz']) < 2e9 / step_hz / 20


def test_auto_refine_adds_nothing_where_a_window_already_resolves_the_line():
    auto = solve.solve(notch(points='401', mode='auto'))
    keep = [{k: v for k, v in w.items() if k not in ('kappa_mhz', 'resolved')} for w in auto['refined']]
    again = solve.solve(notch(points='401', mode='auto', windows=keep))
    assert again['refined'] == [] and again['passes'] == 1


def test_an_unknown_analysis_mode_is_refused():
    with pytest.raises(SchematicError, match='auto'):
        solve.solve(notch(points='3', mode='triple'))


def test_the_auto_refine_spacing_and_width_are_set_by_the_sweep():
    auto = solve.solve(notch(points='401', mode='auto', refine_step='500', refine_width='10'))
    (w,) = auto['refined']
    assert float(w['span']) == pytest.approx(10 * w['kappa_mhz'], rel=1e-6)
    assert int(w['points']) == refine.lorentzian_count(float(w['span']) * 1e6, float(w['kappa']) * 1e6, 500)
    assert refine.spacing_at(refine.window_freqs([w])[0], float(w['center']) * 1e9) <= 500
    with pytest.raises(SchematicError, match='above 0'):
        solve.solve(notch(points='401', mode='auto', refine_step='0'))


def test_lorentzian_points_are_densest_at_the_line_and_even_round_the_circle():
    f = refine.lorentzian_points(7e9, 8e6, 0.4e6, 2001)
    assert f[0] == pytest.approx(7e9 - 4e6) and f[-1] == pytest.approx(7e9 + 4e6)
    d = np.diff(f)
    assert d[1000] == pytest.approx(d.min()) and d[0] > 100 * d[1000]
    # evenly round the circle: the Lorentzian's phase steps are all the same
    phase = np.angle(1 / (1 + 2j * (f - 7e9) / 0.4e6))
    assert np.allclose(np.diff(phase), np.diff(phase)[0], rtol=1e-6)
    assert refine.spacing_at(f, 7e9) == pytest.approx(d[1000])


def test_the_dip_is_polished_round_its_deepest_point_until_its_depth_settles():
    auto = solve.solve(notch(points='401', mode='auto'))
    assert auto['dip_rounds'] >= 1
    (r,) = auto['resonances']
    assert r['dip_spacing_hz'] <= 200 / 10  # at least a tenth of the 200 Hz at the line
    f = np.array(auto['freq_ghz']) * 1e9
    s21 = np.abs(np.array(auto['s_re'][1][0]) + 1j * np.array(auto['s_im'][1][0]))
    k = int(np.argmin(s21))
    assert f[k] == pytest.approx(r['dip_ghz'] * 1e9) and 20 * np.log10(s21[k]) == pytest.approx(r['dip_db'])
    assert abs(r['dip_ghz'] * 1e9 - F0) < r['kappa_mhz'] * 1e6  # the notch, within its linewidth of the estimate


def test_a_single_pass_is_not_polished():
    r = solve.solve(notch(points='4001'))
    assert r['dip_rounds'] == 0 and r['passes'] == 1


def test_a_manual_window_can_be_lorentzian_spaced():
    d = notch(points='3', windows=[{'center': '7', 'span': '4', 'points': '101', 'shape': 'lorentzian', 'kappa': '0.2'}])
    f = solve.frequency(document.normalize(d)).f
    w = f[(f > 6.99e9) & (f < 7.01e9)]
    assert len(w) == 101 and refine.spacing_at(w, 7e9) < np.diff(w)[0] / 50
    d['sweep']['windows'][0]['kappa'] = '0'
    with pytest.raises(SchematicError, match='linewidth above 0'):
        solve.solve(d)
    d['sweep']['windows'][0]['shape'] = 'cubic'
    with pytest.raises(SchematicError, match='even'):
        solve.solve(d)
