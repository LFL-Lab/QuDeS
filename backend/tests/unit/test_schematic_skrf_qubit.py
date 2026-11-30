"""A scikit-rf circuit as a transmon coupled to oscillators (skrf/qubit.py): the series Foster form of what the junction
sees, the scqubits document of it, and the qubit scqubits finds - against scqubits' own exact quantization of the same
lumped circuit (a transmon coupled through Cg to an LC resonator, which a port reads through Cc)."""
import math

import pytest
from scipy import constants

from backend.services.schematic.common import SchematicError
from backend.services.schematic.scq import runtime
from backend.services.schematic.skrf import qubit
from backend.tests.unit.test_schematic_skrf_modes import comp, doc, wire

E, H, HBAR = constants.e, constants.h, constants.hbar
CS, CJ, CG, CR, LR, CC, IC = 80, 2, 5, 400, 1.25, 1, 30  # fF, fF, fF, fF, nH, fF, nA


def transmon_and_resonator(stop='9'):
    parts = [comp('P1', 'port'), comp('Cc', 'capacitor', c=CC), comp('Cg', 'capacitor', c=CG), comp('Cs', 'capacitor', c=CS),
             comp('J1', 'jj', ic=IC, cj=CJ), comp('Cr', 'capacitor', c=CR), comp('Lr', 'inductor', l=LR), comp('G', 'ground'),
             comp('NQ', 'node'), comp('NR', 'node')]
    wires = [wire('P1.p', 'Cc.1'), wire('Cc.2', 'NR.n'), wire('NR.n', 'Cr.1'), wire('Cr.2', 'G.g'), wire('NR.n', 'Lr.1'), wire('Lr.2', 'G.g'),
             wire('NR.n', 'Cg.1'), wire('Cg.2', 'NQ.n'), wire('NQ.n', 'Cs.1'), wire('Cs.2', 'G.g'), wire('NQ.n', 'J1.1'), wire('J1.2', 'G.g')]
    return doc(parts, wires, start='4', stop=stop)


def exact_levels():
    """scqubits' Circuit of the lumped circuit (the port left out: it only loads the resonator through 1 fF)."""
    def ec(c_ff):
        return E ** 2 / (2 * c_ff * 1e-15) / H / 1e9
    el = (HBAR / (2 * E)) ** 2 / (LR * 1e-9) / H / 1e9
    ej = (HBAR / (2 * E)) ** 2 / (H / (2 * E) / (2 * math.pi * IC * 1e-9)) / H / 1e9
    yaml = (f'branches:\n- [JJ, 0, 1, EJ={ej}, ECJ={ec(CJ)}]\n- [C, 0, 1, {ec(CS)}]\n- [C, 1, 2, {ec(CG)}]\n'
            f'- [C, 0, 2, {ec(CR + CC)}]\n- [L, 0, 2, {el}]\n')
    with runtime.locked():
        circ = runtime.scq().Circuit(yaml, from_file=False, ext_basis='harmonic')
        circ.cutoff_n_1, circ.cutoff_ext_2 = 30, 40
        ev = circ.eigenvals(6)
    return ev - ev[0]  # 0, |1,0>, |0,1>, |2,0>, |1,1>, ...


def test_the_transmon_and_its_resonator_match_the_exact_circuit():
    m = qubit.foster(transmon_and_resonator(), 'J1')
    (r,) = m['oscillators']
    # the junction sees Cs + Cj in parallel with Cg in series with the resonator: C_sigma a little under Cs + Cj + Cg
    assert m['c0_ff'] == pytest.approx(CS + CJ + CG, rel=1e-6) and CS + CJ < m['c_sigma_ff'] < CS + CJ + CG
    assert m['ec_ghz'] == pytest.approx(E ** 2 / (2 * m['c_sigma_ff'] * 1e-15) / H / 1e9, rel=1e-9)
    assert abs(m['l_rest_nh']) < 1e-3 and r['q'] > 1e4 and r['kappa_khz'] == pytest.approx(r['f_ghz'] * 1e6 / r['q'])
    s = qubit.summary(m, qubit.scq_document(m, 't'))
    ex = exact_levels()
    assert s['f01_ghz'] == pytest.approx(ex[1], abs=20e-6)
    (o,) = s['oscillators']
    assert o['f0_ghz'] == pytest.approx(ex[2], abs=20e-6)
    assert o['f1_ghz'] + s['f01_ghz'] == pytest.approx(ex[4], abs=20e-6)  # |1,1>: chi
    assert o['chi_mhz'] == pytest.approx(-0.83, abs=0.02)
    assert s['alpha_mhz'] == pytest.approx((ex[3] - 2 * ex[1]) * 1e3, abs=0.1)


def test_the_scqubits_document_is_a_transmon_coupled_to_each_oscillator():
    m = qubit.foster(transmon_and_resonator(), 'J1')
    d = qubit.scq_document(m, 'qubit')
    types = {c['id']: c['type'] for c in d['components']}
    assert types == {'Q1': 'transmon', 'R1': 'oscillator', 'g1': 'coupling'}
    g = next(c for c in d['components'] if c['id'] == 'g1')['params']
    assert (g['op1'], g['op2']) == ('n_operator', 'a_plus_adag') and float(g['g']) == pytest.approx(m['oscillators'][0]['g_mhz'] / 1e3, rel=1e-5)


def test_a_range_below_the_resonator_leaves_the_transmon_alone():
    m = qubit.foster(transmon_and_resonator(stop='6'), 'J1')
    assert m['oscillators'] == []
    s = qubit.summary(m, qubit.scq_document(m, 't'))
    assert 4.8 < s['f01_ghz'] < 5.1 and s['alpha_mhz'] < 0


def test_an_inductive_shunt_is_not_a_transmon():
    d = doc([comp('J1', 'jj', ic=30, cj=2), comp('Cs', 'capacitor', c=80), comp('Ls', 'inductor', l=20), comp('G', 'ground'), comp('N', 'node')],
            [wire('N.n', 'J1.1'), wire('J1.2', 'G.g'), wire('N.n', 'Cs.1'), wire('Cs.2', 'G.g'), wire('N.n', 'Ls.1'), wire('Ls.2', 'G.g')])
    with pytest.raises(SchematicError, match='DC path'):
        qubit.foster(d, 'J1')
    with pytest.raises(SchematicError, match='not a Josephson junction'):
        qubit.foster(d, 'Cs')


def test_the_qubit_endpoint():
    from fastapi.testclient import TestClient

    from backend.main import app
    r = TestClient(app).post('/api/schematic/skrf/qubit', json={'doc': transmon_and_resonator(), 'component': 'J1'}).json()
    assert r['ok'] and r['scq_doc']['engine'] == 'scq' and r['scq_doc']['name'] == 't_J1_qubit'
    assert len(r['summary']['oscillators']) == 1 and 4.8 < r['summary']['f01_ghz'] < 5.1
