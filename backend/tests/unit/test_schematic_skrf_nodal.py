"""The scikit-rf engine solves a schematic by nodal admittance (solve.nodal_s): the same part networks scikit-rf's Circuit joins,
added node by node - a matrix as large as the nodes, not as all the parts' ports, so a long sweep of a large circuit is tens
of times faster. The answer is the Circuit's; a part with no admittance matrix (an ideal tee or splitter, a short) or a node
that cannot be eliminated leaves the circuit to the Circuit."""
import time

import numpy as np
import pytest

from backend.services.schematic.skrf import document, solve
from backend.tests.unit.test_schematic_skrf_components import comp, doc, wire


def _both(d):
    n = document.normalize(d)
    built = solve.build(n, solve.frequency(n, None, None, None))
    return built, solve._circuit_s(built.circuit, built.external)


def _ladder(cells=6, points='201'):
    """A filter: series L and C, shunt C and a line in each cell, between two ports, over a band."""
    parts, wires = [comp('P1', 'port', num=1), comp('P2', 'port', num=2), comp('G', 'ground')], []
    prev = 'P1.p'
    for k in range(cells):
        parts += [comp(f'L{k}', 'inductor', l=2 + k, rs=0.1), comp(f'Cs{k}', 'capacitor', c=300 + 10 * k),
                  comp(f'Cp{k}', 'capacitor', c=150), comp(f'T{k}', 'tline', z0=50 + k, length=800, eps_eff=6.2, loss=0.1)]
        wires += [wire(prev, f'L{k}.1'), wire(f'L{k}.2', f'Cs{k}.1'), wire(f'Cs{k}.2', f'T{k}.1'), wire(f'T{k}.1', f'Cp{k}.1'),
                  wire(f'Cp{k}.2', 'G.g')]
        prev = f'T{k}.2'
    wires.append(wire(prev, 'P2.p'))
    return doc(parts, wires, f_ghz='4', stop='8', points=points)


def test_a_ladder_is_solved_node_by_node_with_the_answer_of_the_circuit():
    built, ref = _both(_ladder())
    assert built.s is not None  # the nodal solve did it
    assert np.max(np.abs(built.s - ref)) < 1e-9
    assert solve.external_s(built) is built.s


def test_unequal_port_impedances_and_three_ports():
    parts = [comp('P1', 'port', num=1, z0=75), comp('P2', 'port', num=2, z0=25), comp('P3', 'port', num=3), comp('G', 'ground'),
             comp('R1', 'resistor', r=30), comp('C1', 'capacitor', c=500), comp('L1', 'inductor', l=4)]
    wires = [wire('P1.p', 'R1.1'), wire('R1.2', 'C1.1'), wire('C1.1', 'P2.p'), wire('C1.2', 'L1.1'), wire('L1.2', 'P3.p')]
    built, ref = _both(doc(parts, wires, f_ghz='1', stop='10', points='51'))
    assert built.s is not None and np.max(np.abs(built.s - ref)) < 1e-10


@pytest.mark.parametrize('part', [comp('S1', 'splitter', n=3), comp('T1', 'tee')])
def test_an_ideal_junction_has_no_admittance_so_the_circuit_solves_it(part):
    parts = [comp('P1', 'port', num=1), comp('P2', 'port', num=2), comp('P3', 'port', num=3), part]
    wires = [wire(f'P{k}.p', f'{part["id"]}.{k}') for k in (1, 2, 3)]
    built, ref = _both(doc(parts, wires))
    assert built.s is not None and np.allclose(built.s, ref)  # the Circuit's answer, kept as the circuit's S
    s = built.s[0]
    assert s == pytest.approx(np.full((3, 3), 2 / 3) - np.eye(3), abs=1e-12)


def test_a_long_sweep_of_a_large_circuit_is_quick():
    d = _ladder(cells=20, points='20001')
    t = time.perf_counter()
    res = solve.solve(d)
    assert res['ok'] and len(res['freq_ghz']) == 20001
    assert time.perf_counter() - t < 20  # the node-by-node solver keeps a long sweep fast; the bound is generous so a loaded machine passes


def test_there_is_no_upper_limit_on_the_points():
    d = _ladder(cells=2, points='100001')
    assert len(solve.solve(d)['freq_ghz']) == 100001


def test_the_sweep_says_which_solver_hybrid_by_default_and_circuit_uses_scikit_rf_alone(monkeypatch):
    d = _ladder(cells=3, points='51')
    assert document.normalize(d)['sweep']['solver'] == 'hybrid'
    hybrid = solve.solve(d)
    called = []
    real = solve.nodal_s
    monkeypatch.setattr(solve, 'nodal_s', lambda *a, **k: called.append(1) or real(*a, **k))
    d['sweep']['solver'] = 'circuit'
    circuit = solve.solve(d)
    assert called == []  # never node by node
    assert np.allclose(hybrid['s_re'], circuit['s_re'], atol=1e-9) and np.allclose(hybrid['s_im'], circuit['s_im'], atol=1e-9)
    d['sweep']['solver'] = 'hybrid'
    solve.solve(d)
    assert called == [1]


def test_an_unknown_solver_is_refused():
    d = _ladder(cells=1, points='3')
    d['sweep']['solver'] = 'fastest'
    with pytest.raises(solve.SchematicError, match='hybrid'):
        solve.solve(d)


def test_a_sweep_set_by_its_spacing_has_as_many_points_as_fit_from_the_start():
    d = _ladder(cells=1, points='3')
    d['sweep'].update(start='6.2', stop='7.6', by='step', step='0.1')  # MHz
    f = solve.frequency(document.normalize(d))
    assert len(f) == 14001 and f.f[0] == pytest.approx(6.2e9) and f.f[-1] == pytest.approx(7.6e9)
    assert np.allclose(np.diff(f.f), 1e5)
    d['sweep']['step'] = '0.3'  # 1400 MHz is not a whole number of 0.3 MHz: the last point stops short of 7.6 GHz
    f = solve.frequency(document.normalize(d))
    assert len(f) == 4667 and f.f[-1] == pytest.approx(6.2e9 + 4666 * 3e5) and f.f[-1] <= 7.6e9
    assert len(solve.solve(d)['freq_ghz']) == 4667


@pytest.mark.parametrize('sweep, message', [
    ({'by': 'step', 'step': '0'}, 'spacing must be above 0'),
    ({'by': 'step', 'step': '1', 'scale': 'log'}, 'linear'),
    ({'by': 'step', 'step': 'wide'}, 'Sweep spacing'),
    ({'by': 'both'}, 'set by'),
])
def test_a_bad_sweep_by_spacing_says_why(sweep, message):
    d = _ladder(cells=1, points='3')
    d['sweep'].update(sweep)
    with pytest.raises(solve.SchematicError, match=message):
        solve.solve(d)


def test_the_substrate_defaults_and_a_loss_tangent_in_e_notation():
    from backend.services.schematic.skrf import catalog
    assert {p['key']: p['default'] for p in catalog.SUBSTRATE_PARAMS} == {'h': '500', 'eps_r': '11.45', 't': '200', 'tand': '1e-7'}
    assert document.normalize({'name': 'x', 'components': [], 'wires': []})['substrate']['tand'] == '1e-7'
    d = _ladder(cells=1, points='3')
    d['substrate'] = {'h': '430', 'eps_r': '11.45', 't': '150', 'tand': '1e-7'}
    assert solve._line_substrate(document.normalize(d))['tand'] == pytest.approx(1e-7)
    assert solve.solve(d)['ok']


def test_a_large_circuit_is_solved_sparse_with_the_dense_answer(monkeypatch):
    """From SPARSE_FROM nodes the terminated matrix is factored sparse, port columns only: the same S as the dense
    inverse, and the same frequencies left to the Circuit."""
    d = document.normalize(_ladder(cells=8, points='301'))
    freq = solve.frequency(d, None, None, None)
    dense = solve.build(d, freq).s
    monkeypatch.setattr(solve, 'SPARSE_FROM', 4)
    called = []
    real = solve._sparse_port_z
    monkeypatch.setattr(solve, '_sparse_port_z', lambda *a, **k: called.append(1) or real(*a, **k))
    sparse = solve.build(d, freq).s
    assert called and np.max(np.abs(sparse - dense)) < 1e-10


def test_the_sparse_condition_estimate_is_near_the_exact_one():
    from scipy.sparse import csc_matrix
    from scipy.sparse.linalg import splu
    rng = np.random.default_rng(3)
    for n in (5, 40):
        a = rng.normal(size=(n, n)) + 1j * rng.normal(size=(n, n)) + np.diag(rng.uniform(0.01, 5, n))
        exact = np.abs(np.linalg.inv(a)).sum(axis=0).max()
        est = solve._inv_norm1(splu(csc_matrix(a)), n)
        assert exact / 3 <= est <= exact * (1 + 1e-9)


def test_a_touchstone_block_is_parsed_once_per_version(tmp_path, monkeypatch):
    import skrf as rf
    f = rf.Frequency(1, 10, 10, unit='ghz')
    path = tmp_path / 'b.s2p'
    rf.Network(frequency=f, s=np.tile([[0.1, 0.9], [0.9, 0.1]], (10, 1, 1)), z0=50).write_touchstone(str(tmp_path / 'b'))
    reads = []
    real = rf.Network
    monkeypatch.setattr(solve.rf, 'Network', lambda *a, **k: reads.append(a) or real(*a, **k))
    c = {'id': 'B1', 'type': 'touchstone', 'params': {'path': str(path), 'nports': '2'}}
    solve.touchstone_network(c, f)
    solve.touchstone_network(c, f)
    assert len(reads) == 1
    real(frequency=f, s=np.tile([[0.2, 0.8], [0.8, 0.2]], (10, 1, 1)), z0=50).write_touchstone(str(tmp_path / 'b'))
    import os
    os.utime(path, ns=(path.stat().st_atime_ns, path.stat().st_mtime_ns + 10**9))
    out = solve.touchstone_network(c, f)
    assert len(reads) == 2 and out.s[0, 0, 0] == pytest.approx(0.2)
