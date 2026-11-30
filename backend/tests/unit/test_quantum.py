"""Quantization of finished simulations (services/quantum): the results found in a folder, the capacitance of a Palace
electrostatic run with its junction hints, and energy-participation (EPR) quantization of an eigenmode solve.

EPR is checked against the LOM on lumped circuits, where both are exact: a circuit's normal modes give each junction's
share p of every mode's inductive energy and the sign of its zero-point phase, and EPR built from (f, p, s) alone must
give the LOM's dressed frequencies, anharmonicities and cross-Kerr shifts - two transmons coupled by a capacitor (the ZZ
needs the signs right), and a transmon on a resonator (χ).
"""
import json
import math
from pathlib import Path
from types import SimpleNamespace

import numpy as np
import pytest

from backend.services import lom
from backend.services.quantum import epr, epr_aedt, sources

FOCK = {'nonlinear': 10, 'linear': 5}


def _as_epr(spec: dict) -> dict:
    """The LOM's normal modes of a circuit as an eigenmode solve would give them: f, p_mj, s_mj."""
    circ = lom.build_circuit(spec)
    nm = lom.normal_modes(circ)
    f = nm['omega'] / (2 * math.pi) / 1e9
    juncs = circ['junctions']
    zpf = np.array([[j['v'] @ nm['phi_nodes'][:, m] / lom.PHI0_RED for m in range(len(f))] for j in juncs])
    ej = np.array([j['ej_ghz'] for j in juncs])
    p = (zpf ** 2 * 2 * ej[:, None] / f[None, :]).T  # φ² = p f / (2 E_J)
    return {'modes': [{'f_ghz': float(x), 'q': None} for x in f],
            'junctions': [{'name': j['name'], 'lj_h': j['lj'], 'cj_f': 0.0} for j in juncs],
            'p': p.tolist(), 's': np.sign(zpf.T).tolist(), 'energy': None, 'warnings': []}


TWO_QUBITS = {'nets': ['A', 'B'], 'matrix': [[90, -4], [-4, 85]], 'unit': 'fF',
              'junctions': [{'name': 'JA', 'a': 'A', 'b': 'ground', 'lj': 11}, {'name': 'JB', 'a': 'B', 'b': 'ground', 'lj': 12}]}
QUBIT_RESONATOR = {'nets': ['Q', 'R'], 'matrix': [[80, -6], [-6, 400]], 'unit': 'fF',
                   'junctions': [{'name': 'J', 'a': 'Q', 'b': 'ground', 'lj': 12}],
                   'resonators': [{'name': 'RO', 'net': 'R', 'freq_ghz': 7.5, 'z0': 50, 'kind': 'lumped'}]}


@pytest.mark.parametrize('spec', [TWO_QUBITS, QUBIT_RESONATOR], ids=['zz', 'chi'])
def test_epr_from_the_normal_modes_is_the_lom(spec):
    ref = lom.analyze({**spec, 'fock': FOCK})
    data = _as_epr(spec)
    out = epr.analyze(data, fock=FOCK)
    assert out['warnings'] == [] or all('qubit' not in w for w in out['warnings'])
    for got, want in zip(out['modes'], ref['modes']):
        assert got['f_ghz'] == pytest.approx(want['f_linear_ghz'], rel=1e-12)
        assert got['f_dressed_ghz'] == pytest.approx(want['f_ghz'], abs=1e-9)
        assert got['alpha_mhz'] == pytest.approx(want['alpha_mhz'], abs=1e-6)
    assert np.allclose(np.array(out['chi_mhz'], float), np.array(ref['chi_mhz'], float), atol=1e-6)
    chi = out['chi_mhz'][0][1]
    assert abs(chi) > 0.01  # a real ZZ / dispersive shift, not a rounding error


def test_the_signs_matter_with_two_junctions():
    data = _as_epr(TWO_QUBITS)
    right = epr.analyze(data, fock=FOCK)['chi_mhz'][0][1]
    data['s'] = np.abs(np.array(data['s'])).tolist()  # every s_mj = +1
    wrong = epr.analyze(data, fock=FOCK)['chi_mhz'][0][1]
    assert abs(wrong - right) > 0.05 * abs(right)


def test_modes_q_kappa_and_the_first_order_values():
    data = {'modes': [{'f_ghz': 5.0, 'q': 1e6}, {'f_ghz': 7.0, 'q': 7e3}], 'junctions': [{'name': 'J', 'lj_h': 10e-9}],
            'p': [[0.98], [0.01]], 's': [[1], [-1]], 'energy': None}
    out = epr.analyze(data, fock=FOCK)
    q, r = out['modes']
    assert q['kind'] == 'qubit' and q['junction'] == 'J' and r['kind'] == 'resonator'
    assert r['kappa_mhz'] == pytest.approx(1.0) and r['t1_us'] == pytest.approx(1 / (2 * math.pi))
    ej = lom.PHI0_RED ** 2 / 10e-9 / lom.H_PLANCK / 1e9
    phi2 = 0.98 * 5.0 / (2 * ej)
    assert q['alpha1_mhz'] == pytest.approx(-ej * phi2 ** 2 / 2 * 1e3)
    assert q['phi_zpf'][0] == pytest.approx(math.sqrt(phi2)) and r['phi_zpf'][0] < 0
    assert out['chi1_mhz'][0][1] == pytest.approx(-ej * phi2 * 0.01 * 7.0 / (2 * ej) * 1e3)
    assert epr.analyze(data, modes=[1], fock=FOCK)['modes'][0]['mode'] == 2
    with pytest.raises(epr.EprError, match='numbered 1..2'):
        epr.analyze(data, modes=[2])
    with pytest.raises(epr.EprError, match='no junctions'):
        epr.analyze({**data, 'junctions': [], 'p': [[], []], 's': [[], []]})


def test_pyepr_renormalization():
    """pyEPR renorm_pj = 2: U = (U_E + U_H + Σp U_E) / 2, the junctions' share |U - U_H| / U, only p > 0.15 scaled."""
    p = np.array([[0.9, 0.05], [0.001, 0.0]])
    out, factors = epr.renormalized(p, [{'u_e': 1.0, 'u_h': 0.05}, {'u_e': 1.0, 'u_h': 1.0}])
    u = (1.0 + 0.05 + 0.95) / 2
    assert factors[0] == pytest.approx(abs(u - 0.05) / u / 0.95)
    assert out[0, 0] == pytest.approx(0.9 * factors[0]) and out[0, 1] == 0.05  # below 0.15: kept
    assert factors[1] is None and out[1, 0] == 0.001  # junctions hold < 1 %: kept
    data = {'modes': [{'f_ghz': 5.0}, {'f_ghz': 9.0}], 'junctions': [{'name': 'a', 'lj_h': 1e-8}, {'name': 'b', 'lj_h': 1e-8}],
            'p': p.tolist(), 's': [[1, 1], [1, 1]], 'energy': [{'u_e': 1.0, 'u_h': 0.05}, {'u_e': 1.0, 'u_h': 1.0}]}
    on, off = epr.analyze(data, fock=FOCK), epr.analyze(data, renorm=False, fock=FOCK)
    assert on['renormalized'] and not off['renormalized']
    assert on['modes'][0]['participation'][0] == pytest.approx(0.9 * factors[0])
    assert off['modes'][0]['participation'][0] == 0.9


def test_a_mode_without_its_magnetic_energy_skips_the_energy_check():
    """AEDT can leave U_H empty (None): renormalization already skips such a mode, and the convergence check must too."""
    data = {'modes': [{'f_ghz': 5.0}], 'junctions': [{'name': 'a', 'lj_h': 1e-8}], 'p': [[0.9]], 's': [[1]],
            'energy': [{'u_e': 1.0, 'u_h': None}]}
    out = epr.analyze(data, fock=FOCK)
    assert out['modes'][0]['participation'][0] == 0.9
    assert not any('magnetic' in w for w in out['warnings'])


# ------------------------------------------------------------------ files

def _palace_eigen(folder, p=(-0.99, 0.002)):
    folder.mkdir(parents=True, exist_ok=True)
    (folder / 'results.json').write_text(json.dumps({
        'kind': 'eigenmode', 'modes': [{'index': 1, 'f_ghz': 6.0, 'q': 1e6}, {'index': 2, 'f_ghz': 8.0, 'q': 2e4}],
        'junctions': [{'name': 'jj_J', 'key': 'jj/J', 'lj': '12nH'}], 'participation': {'jj_J': list(p)}}))
    (folder / 'mesh_tags.json').write_text(json.dumps({'junction_jj_J': [3, 2, {'kind': 'junction', 'name': 'jj_J', 'lj': '12nH', 'cj': '2fF'}]}))
    (folder.parent / 'manifest.json').write_text(json.dumps({'name': 'chip', 'kind': 'eigenmode'}))


def test_a_palace_eigenmode_run(tmp_path):
    _palace_eigen(tmp_path / 'run' / 'results')
    data = epr.load(str(tmp_path / 'run'))  # the bundle folder: its results/
    assert data['engine'] == 'palace' and data['label'] == 'chip (run) (Palace eigenmode)'
    assert data['p'] == [[0.99], [0.002]] and data['s'] == [[-1.0], [1.0]]
    assert data['junctions'] == [{'name': 'jj_J', 'key': 'jj/J', 'lj_h': pytest.approx(12e-9), 'cj_f': pytest.approx(2e-15)}]
    assert epr.analyze(data)['modes'][0]['kind'] == 'qubit'
    (tmp_path / 'drv').mkdir()
    (tmp_path / 'drv' / 'results.json').write_text(json.dumps({'kind': 'driven'}))
    with pytest.raises(epr.EprError, match='not an eigenmode'):
        epr.load(str(tmp_path / 'drv'))
    with pytest.raises(epr.EprError, match='No eigenmode result'):
        epr.load(str(tmp_path / 'nothing'))


def test_scan_finds_each_kind(tmp_path):
    res = tmp_path / 'chip_results'
    res.mkdir()
    (res / 'Q3D_capacitance.txt').write_text('x')
    (res / 'HFSS_Eigen_Setup1_epr.json').write_text(json.dumps({'format': 'qudes-epr', 'design': 'HFSS_Eigen', 'setup': 'Setup1',
                                                                'project': 'chip.aedt', 'modes': [{}], 'junctions': [{}]}))
    (res / 'stray_epr.json').write_text('{}')  # not ours: left out
    (res / 'HFSS_Driven_Sweep.s2p').write_text('')
    (tmp_path / 'chip.aedt').write_text('')
    _palace_eigen(tmp_path / 'eig' / 'results')
    (tmp_path / 'es').mkdir()
    (tmp_path / 'es' / 'results.json').write_text(json.dumps({'nets': ['Q'], 'matrix_F': [[1e-13]]}))
    (tmp_path / 'drv').mkdir()
    (tmp_path / 'drv' / 'results.json').write_text(json.dumps({'kind': 'driven', 'touchstone': 'chip.s2p',
                                                               'ports': [{'name': 'P1', 'kind': 'lumped'}, {'name': 'jj', 'kind': 'junction', 'lj': '10nH'}]}))
    (tmp_path / 'drv' / 'chip.s2p').write_text('')
    (tmp_path / 'node_modules').mkdir()
    (tmp_path / 'node_modules' / 'x_capacitance.txt').write_text('')

    def found(kind):
        return sorted((it['kind'], it['engine'], it['label']) for it in sources.scan(str(tmp_path), kind)['items'])

    assert found('capacitance') == [('capacitance', 'ansys', 'Q3D (Q3D, chip_results)'), ('capacitance', 'palace', 'es')]
    assert found('eigenmode') == [('aedt', 'ansys', 'chip (AEDT project: read the participations)'),
                                  ('eigenmode', 'ansys', 'HFSS_Eigen / Setup1 (HFSS EPR, chip)'),
                                  ('eigenmode', 'palace', 'chip (eig)')]
    drv = sources.scan(str(tmp_path), 'driven')['items']
    assert sorted((it['engine'], it['label']) for it in drv) == [('palace', 'drv'), ('touchstone', 'HFSS_Driven_Sweep.s2p (chip_results)')]
    palace = next(it for it in drv if it['engine'] == 'palace')
    assert palace['path'].endswith('chip.s2p') and [q['name'] for q in palace['ports']] == ['P1', 'jj']
    with pytest.raises(sources.SourceError):
        sources.scan(str(tmp_path), 'other')
    with pytest.raises(sources.SourceError, match='Not a folder'):
        sources.scan(str(tmp_path / 'missing'), 'driven')


def test_scan_keeps_the_newest_results_when_there_are_too_many(tmp_path, monkeypatch):
    """The cut to MAX_ITEMS keeps the newest files, not the first ones the walk meets."""
    import os
    monkeypatch.setattr(sources, 'MAX_ITEMS', 2)
    for i, name in enumerate(['a.s2p', 'b.s2p', 'c.s2p']):
        path = tmp_path / name
        path.write_text('')
        os.utime(path, (1000 + i, 1000 + i))  # c is the newest, a the oldest
    items = sources.scan(str(tmp_path), 'driven')['items']
    assert [Path(it['path']).name for it in items] == ['c.s2p', 'b.s2p']


def test_palace_capacitance_with_its_junction_hints(tmp_path):
    run = tmp_path / 'es'
    run.mkdir()
    (run / 'results.json').write_text(json.dumps({'nets': ['Q', 'Q_2'], 'matrix_F': [[1e-13, -2e-14], [-2e-14, 9e-14]],
                                                  'unit': 'F', 'kind': 'maxwell'}))
    (run / 'manifest.json').write_text(json.dumps({
        'name': 'chip',
        'nets': {'ground': [{'bbox_um': [-500, -500, 500, 500]}],
                 'signals': [{'name': 'Q', 'bbox_um': [-300, -100, -100, 100]},
                             {'name': 'Q_2', 'bbox_um': [100, -100, 300, 100], 'also': [{'bbox_um': [0, 0, 1, 1]}]}]},
        'junctions': [{'key': 'Q/jj', 'bodies': [[-300, -100, -100, 100], [0, 0, 1, 1]]},
                      {'key': 'G/jj', 'bodies': [[-300, -100, -100, 100.0004], [-500, -500, 500, 500]]},
                      {'key': 'X', 'bodies': []}]}))
    out = sources.load_capacitance(str(run))
    assert out['nets'] == ['Q', 'Q_2'] and out['unit'] == 'fF' and out['matrix'][0][1] == pytest.approx(-20)
    assert [(j['name'], j['a'], j['b']) for j in out['junctions']] == [('Q_jj', 'Q', 'Q_2'), ('G_jj', 'Q', 'ground'),
                                                                       ('X', None, 'ground')]
    assert out['warnings']  # X touches nothing
    with pytest.raises(sources.SourceError, match='No capacitance result'):
        sources.load_capacitance(str(tmp_path / 'none'))


# ------------------------------------------------------------------ AEDT side (no AEDT)

def test_the_junctions_of_an_hfss_design():
    """As pyaedt writes them (object names, Start / End with units) and as a saved project reads back (object ids, a
    GeometryPosition pair in model units); boundaries without an inductance or a current line are left out."""
    def bnd(name, kind, **props):
        return SimpleNamespace(name=name, type=kind, props=props)

    pos = [{'XPosition': '0', 'YPosition': '0.149', 'ZPosition': '0.0002'}, {'XPosition': '0', 'YPosition': '0.151', 'ZPosition': '0.0002'}]
    app = SimpleNamespace(modeler=SimpleNamespace(model_units='mm', objects={312: SimpleNamespace(name='JJ2_Q')}), boundaries=[
        bnd('RLC_JJ1', 'Lumped RLC', Objects=['JJ1_Q'], Inductance='Lj1', UseInduct=True,
            CurrentLine={'Start': ['0mm', '0.149mm', '0mm'], 'End': ['0mm', '151um', '0mm']}),
        bnd('RLC_JJ2', 'Lumped RLC', Objects=[312], Inductance='Lj2', UseInduct=True, CurrentLine={'GeometryPosition': pos}),
        bnd('RLC_term', 'Lumped RLC', Objects=['R1'], Inductance='1nH', UseInduct=False, CurrentLine={'Start': ['0mm'] * 3}),
        bnd('PerfE1', 'Perfect E', Objects=['ground']),
        bnd('RLC_noline', 'Lumped RLC', Objects=['JJ3'], Inductance='10nH'),
    ])
    logs = []
    got = epr_aedt._junctions(app, logs.append)
    assert [(j['name'], j['sheet'], j['lj']) for j in got] == [('RLC_JJ1', 'JJ1_Q', 'Lj1'), ('RLC_JJ2', 'JJ2_Q', 'Lj2')]
    for j in got:
        assert j['start'] == pytest.approx([0.0, 0.149, j['start'][2]]) and j['end'][1] == pytest.approx(0.151)
    assert got[1]['start'][2] == pytest.approx(0.0002)
    assert len(logs) == 2  # the termination and the junction with no current line, each left out with a word
    assert epr_aedt.out_path('D:/p/chip_results', 'HFSS Eigen', 'Setup1').name == 'HFSS_Eigen_Setup1_epr.json'
