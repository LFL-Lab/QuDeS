"""Schematic tab, scqubits engine: from the sheet to scqubits objects (services/schematic/scq/sheet.py, circuits.py, model.py).

Rules: parts that share a node other than ground are one Circuit (two circuits that only share the ground are two subsystems);
blocks are subsystems of their own whose link terminal only takes couplings; a coupling joins two different subsystems, to a block's
link or to any node or part terminal of a circuit, with operators that the subsystem really has; every part value becomes a named
scqubits parameter that can be swept (``J1.ej`` -> ``EJ_J1``); the options of a circuit (basis, cutoffs, flux allocation, hierarchy,
exogenous values) are applied or refused with a message; mistakes name the part to highlight.
"""
# pylint: disable=redefined-outer-name,unused-argument
import json

import numpy as np
import pytest

from backend.services.schematic.common import SchematicError
from backend.services.schematic.scq import model, runtime, sheet
from scq_support import built, comp, doc, fluxonium_circuit, transmon_circuit, wire, zeropi_circuit


def two_transmon_circuits():
    a, wa = transmon_circuit()
    b = [comp('J2', 'jj', ej='12', ecj='1e6'), comp('C2', 'capacitor', ec='0.25')]
    wb = [wire('J2.1', 'G.g'), wire('J2.2', 'C2.1'), wire('C2.2', 'G.g')]
    return a + b, wa + wb


def error_of(d, **kw):
    try:
        with built(d, **kw):
            pass
    except SchematicError as exc:
        return exc
    raise AssertionError('no SchematicError')


# ------------------------------------------------------------------ islands

def test_parts_joined_by_a_node_are_one_circuit_and_a_shared_ground_does_not_join_circuits():
    parts, wires = two_transmon_circuits()
    layout = sheet.analyze(doc(parts, wires))
    assert [[p['id'] for p in i.parts] for i in layout.islands] == [['J1', 'C1'], ['J2', 'C2']]
    assert all(i.ground for i in layout.islands)
    # a coupling capacitor between the two islands makes them one circuit with two nodes
    both = parts + [comp('Cc', 'capacitor', ec='5')]
    layout = sheet.analyze(doc(both, wires + [wire('Cc.1', 'J1.2'), wire('Cc.2', 'J2.2')]))
    assert len(layout.islands) == 1 and len(layout.islands[0].nodes) == 2


def test_a_circuit_without_a_ground_symbol_is_floating():
    parts, wires = zeropi_circuit()
    layout = sheet.analyze(doc(parts, wires))
    assert len(layout.islands) == 1 and not layout.islands[0].ground and len(layout.islands[0].nodes) == 4


def test_circuit_settings_name_the_circuit():
    parts, wires = transmon_circuit(truncated_dim=3)
    with built(doc(parts, wires)) as m:
        assert [s.id for s in m.subs] == ['CIR1'] and m.subs[0].dim == 3
    parts, wires = transmon_circuit()
    with built(doc(parts, wires)) as m:
        assert m.subs[0].id == 'circuit_J1'


def test_branch_description_uses_the_node_numbers_and_named_energies():
    parts, wires = transmon_circuit(ej='15', ec='80fF')
    with built(doc(parts, wires)) as m:
        yaml = m.subs[0].info['yaml']
    assert yaml.splitlines() == ['branches:', '- [JJ, 0, 1, EJ_J1=15, ECJ_J1=1e6]', '- [C, 1, 0, EC_C1=80fF]']


def test_a_second_harmonic_junction_and_a_mutual_inductance_become_their_branches():
    parts = [comp('J1', 'jj2', ej='15', ej2='2', ecj='100'), comp('C1', 'capacitor', ec='0.3'), comp('G', 'ground')]
    wires = [wire('J1.1', 'G.g'), wire('J1.2', 'C1.1'), wire('C1.2', 'G.g')]
    with built(doc(parts, wires)) as m:
        assert m.subs[0].info['yaml'].splitlines()[1] == '- [JJ2, 0, 1, EJ1_J1=15, EJ2_J1=2, ECJ_J1=100]'
        assert 'EJ2_J1' in {p.attr for p in m.params.values()} and 'cos(2*θ1)' in str(m.subs[0].obj.hamiltonian_symbolic)
    jjn = [comp('J1', 'jjn', order='4', ej='15', ej2='2', ej3='0.5', ej4='0.1', ecj='100'), comp('C1', 'capacitor', ec='0.3'), comp('G', 'ground')]
    with built(doc(jjn, wires)) as m:
        assert m.subs[0].info['yaml'].splitlines()[1] == '- [JJ4, 0, 1, EJ1_J1=15, EJ2_J1=2, EJ3_J1=0.5, EJ4_J1=0.1, ECJ_J1=100]'
        assert {'J1.ej', 'J1.ej2', 'J1.ej3', 'J1.ej4', 'J1.ecj'} <= set(m.params) and 'J1.ej5' not in m.params
        text = str(m.subs[0].obj.hamiltonian_symbolic)
        assert 'cos(4*θ1)' in text and 'cos(5*θ1)' not in text
    exc = error_of(doc([comp('J1', 'jjn', order='9'), comp('C1', 'capacitor'), comp('G', 'ground')], wires))
    assert 'at most 6' in str(exc) and exc.component == 'J1'
    lc = [comp('C1', 'capacitor', ec='0.5'), comp('L1', 'inductor', el='0.5'), comp('C2', 'capacitor', ec='0.5'), comp('L2', 'inductor', el='0.5'),
          comp('Cc', 'capacitor', ec='2'), comp('M1', 'ml', l1='L1', l2='L2', eml='10'), comp('G', 'ground')]
    wires = [wire('C1.1', 'G.g'), wire('L1.1', 'G.g'), wire('C1.2', 'L1.2'), wire('C2.1', 'G.g'), wire('L2.1', 'G.g'), wire('C2.2', 'L2.2'),
             wire('Cc.1', 'C1.2'), wire('Cc.2', 'C2.2')]
    with built(doc(lc, wires)) as m:
        yaml = m.subs[0].info['yaml']
        assert yaml.splitlines()[-1] == '- [ML, 1, 3, EML_M1=10]'
        assert m.subs[0].obj.var_categories['extended'] == [1, 2]
        assert 'M1.eml' in m.params


# ------------------------------------------------------------------ blocks and couplings

def test_blocks_are_subsystems_named_by_their_ids_with_their_truncated_dimension():
    parts = [comp('Q1', 'transmon', truncated_dim=4), comp('R1', 'oscillator', truncated_dim=5), comp('g1', 'coupling', op1='n_operator', op2='a_plus_adag')]
    with built(doc(parts, [wire('g1.1', 'Q1.l'), wire('g1.2', 'R1.l')])) as m:
        assert [(s.id, s.dim) for s in m.subs] == [('Q1', 4), ('R1', 5)]
        assert m.dim == 20 and m.hs is not None and len(m.hs.interaction_list) == 1
        assert [l.id for l in m.links] == ['g1'] and (m.links[0].a, m.links[0].b) == (0, 1)


def test_a_coupling_can_be_wired_to_any_node_or_part_of_a_circuit():
    parts, wires = transmon_circuit(truncated_dim=3)
    parts += [comp('R1', 'oscillator', truncated_dim=4), comp('g1', 'coupling', op1='n1', op2='a_plus_adag'), comp('N1', 'node')]
    for via in (['J1.2'], ['C1.1'], ['N1.n']):
        extra = [wire('J1.2', 'N1.n')] if via == ['N1.n'] else []
        with built(doc(parts, wires + extra + [wire('g1.1', via[0]), wire('g1.2', 'R1.l')])) as m:
            assert (m.links[0].a, m.links[0].b) == (0, 1) and m.subs[0].kind == 'circuit'


def test_the_parameters_of_every_part_can_be_swept_by_part_and_key():
    parts, wires = transmon_circuit(truncated_dim=3)
    parts += [comp('Q2', 'tunable_transmon'), comp('R1', 'oscillator'), comp('g1', 'coupling', op1='n_operator', op2='a_plus_adag'),
              comp('g2', 'coupling', mode='expression', expr='g*a*(b+b.dag())', ops1='a=n1', ops2='b=annihilation_operator')]
    wires += [wire('g1.1', 'Q2.l'), wire('g1.2', 'R1.l'), wire('g2.1', 'J1.2'), wire('g2.2', 'R1.l')]
    with built(doc(parts, wires)) as m:
        assert {'J1.ej', 'J1.ecj', 'C1.ec', 'Q2.EJmax', 'Q2.flux', 'Q2.ng', 'R1.E_osc', 'g1.g', 'g2.g', 'CIR1.ng1'} <= set(m.params)
        m.apply({'J1.ej': 21.0, 'Q2.flux': 0.25, 'g1.g': 0.07, 'g2.g': 0.02, 'CIR1.ng1': 0.3})
        assert float(m.subs[0].obj.EJ_J1) == 21.0 and m.sub('Q2').obj.flux == 0.25
        assert m.links[0].term.g_strength == 0.07 and m.links[1].term.const['g'] == 0.02 and float(m.subs[0].obj.ng1) == 0.3
        assert m.params['J1.ej'].label == 'J1 Josephson energy EJ' and m.params['Q2.flux'].unit == 'Φ0'


@pytest.mark.parametrize('parts,wires,match,component', [
    ([comp('J1', 'jj'), comp('G', 'ground')], [wire('J1.1', 'G.g')], 'terminal 2 is not connected', 'J1'),
    ([comp('C1', 'capacitor'), comp('G', 'ground')], [wire('C1.1', 'G.g'), wire('C1.2', 'G.g')], 'same node', 'C1'),
    ([comp('Q1', 'transmon'), comp('G', 'ground')], [wire('Q1.l', 'G.g')], 'cannot be connected to ground', 'Q1'),
    ([comp('Q1', 'transmon'), comp('C1', 'capacitor'), comp('G', 'ground')], [wire('Q1.l', 'C1.1'), wire('C1.2', 'G.g')], 'only for couplings', 'Q1'),
    ([comp('Q1', 'transmon'), comp('Q2', 'transmon'), comp('g1', 'coupling', op1='n_operator', op2='n_operator')], [wire('g1.1', 'Q1.l'), wire('g1.2', 'Q1.l')], 'to itself', 'g1'),
    ([comp('Q1', 'transmon'), comp('Q2', 'transmon'), comp('g1', 'coupling', op1='n_operator', op2='n_operator')], [wire('g1.1', 'Q1.l')], 'terminal 2 is not wired', 'g1'),
    ([comp('Q1', 'transmon'), comp('Q2', 'transmon'), comp('g1', 'coupling', op1='n_operator')], [wire('g1.1', 'Q1.l'), wire('g1.2', 'Q2.l')], 'choose the operator', 'g1'),
    ([comp('Q1', 'transmon'), comp('Q2', 'transmon'), comp('g1', 'coupling', op1='n_operator', op2='sx_operator')], [wire('g1.1', 'Q1.l'), wire('g1.2', 'Q2.l')], 'not an operator of Q2', 'g1'),
    ([comp('Q1', 'transmon', EJ='-3')], [], 'must be positive', 'Q1'),
    ([comp('Q1', 'transmon', ncut='2.5')], [], 'whole number', 'Q1'),
    ([comp('Q1', 'zeropi', grid_min='3', grid_max='1')], [], 'grid maximum', 'Q1'),
    ([comp('CIR1', 'circuit', part='')], [], 'choose a part', 'CIR1'),
    ([comp('C1', 'capacitor')], [], 'terminal 1 is not connected', 'C1'),
])
def test_mistakes_in_the_sheet_name_the_part(parts, wires, match, component):
    exc = error_of(doc(parts, wires))
    assert match in str(exc) and exc.component == component


def test_a_coupling_without_its_operators_is_reported_when_the_sheet_is_described_and_refused_when_it_is_analyzed():
    parts = [comp('Q1', 'transmon'), comp('R1', 'oscillator'), comp('g1', 'coupling')]
    d = doc(parts, [wire('g1.1', 'Q1.l'), wire('g1.2', 'R1.l')])
    exc = error_of(d)
    assert 'choose the operator on Q1' in str(exc) and exc.component == 'g1'
    with built(d, lenient=True) as m:
        info = model.describe(m)
    assert [w['component'] for w in info['warnings']] == ['g1'] and 'choose the operator on Q1' in info['warnings'][0]['message']
    assert info['couplings'] == [{'id': 'g1', 'a': 'Q1', 'b': 'R1', 'mode': 'product', 'text': info['couplings'][0]['text']}]
    assert info['couplings'][0]['text'].startswith('not complete') and 'g1.g' not in {p['id'] for p in info['parameters']}
    assert {s['id'] for s in info['subsystems']} == {'Q1', 'R1'}      # the page can still offer the operators to choose from


def test_an_empty_sheet_asks_for_parts():
    assert 'no circuit parts' in str(error_of(doc([comp('G', 'ground')])))


def test_values_of_a_circuit_part_are_checked_for_units_and_sign():
    for ec, match in (('5nH', 'unit'), ('-1', 'positive'), ('', 'cannot read')):
        parts, wires = transmon_circuit(ec=ec)
        exc = error_of(doc(parts, wires))
        assert match in str(exc) and exc.component == 'C1'


def test_mutual_inductances_must_couple_two_inductors_of_one_circuit():
    def lc_pair(**ml):
        parts = [comp('C1', 'capacitor'), comp('L1', 'inductor'), comp('C2', 'capacitor'), comp('L2', 'inductor'), comp('Cc', 'capacitor'),
                 comp('M1', 'ml', **ml), comp('G', 'ground')]
        wires = [wire('C1.1', 'G.g'), wire('L1.1', 'G.g'), wire('C1.2', 'L1.2'), wire('C2.1', 'G.g'), wire('L2.1', 'G.g'), wire('C2.2', 'L2.2'),
                 wire('Cc.1', 'C1.2'), wire('Cc.2', 'C2.2')]
        return doc(parts, wires)
    with built(lc_pair(l1='L1', l2='L2')) as m:
        assert 'M1.eml' in m.params
    for ml, match in (({'l1': 'L1', 'l2': 'C1'}, 'choose the two inductors'), ({'l1': 'L1', 'l2': 'L1'}, 'to itself'), ({'l1': '', 'l2': 'L2'}, 'choose the two inductors')):
        exc = error_of(lc_pair(**ml))
        assert match in str(exc) and exc.component == 'M1'
    parts = [comp('C1', 'capacitor'), comp('L1', 'inductor'), comp('C2', 'capacitor'), comp('L2', 'inductor'), comp('M1', 'ml', l1='L1', l2='L2'), comp('G', 'ground')]
    wires = [wire('C1.1', 'G.g'), wire('L1.1', 'G.g'), wire('C1.2', 'L1.2'), wire('C2.1', 'G.g'), wire('L2.1', 'G.g'), wire('C2.2', 'L2.2')]
    assert 'different circuits' in str(error_of(doc(parts, wires)))


# ------------------------------------------------------------------ circuit options

def test_cutoffs_and_dimensions_are_applied_and_checked():
    parts, wires = zeropi_circuit(cutoffs='cutoff_n_1=6, cutoff_ext_2=12, cutoff_ext_3=10', truncated_dim=5)
    with built(doc(parts, wires)) as m:
        c = m.subs[0].obj
        assert (c.cutoff_n_1, c.cutoff_ext_2, c.cutoff_ext_3) == (6, 12, 10) and c.truncated_dim == 5
        assert c.var_categories == {'periodic': [1], 'extended': [2, 3], 'free': [], 'frozen': [], 'sigma': [4]}
    parts, wires = zeropi_circuit(cutoffs='cutoff_n_9=3')
    assert 'not a cutoff' in str(error_of(doc(parts, wires)))
    # scqubits' default cutoffs make 9900 states; with three extended variables this is far more
    parts, wires = zeropi_circuit(cutoffs='cutoff_n_1=40, cutoff_ext_2=60, cutoff_ext_3=60')
    assert 'limit' in str(error_of(doc(parts, wires)))


def test_the_basis_flux_allocation_and_exogenous_values_are_set():
    parts, wires = fluxonium_circuit(ext_basis='discretized', cutoffs='cutoff_ext_1=60', phi_range='1=-9:9', values='Φ1=0.25')
    with built(doc(parts, wires)) as m:
        c = m.subs[0].obj
        assert c.ext_basis == 'discretized' and c.discretized_phi_range[1] == (-9.0, 9.0) and float(c.Φ1) == 0.25
    parts, wires = fluxonium_circuit(values='ng7=0.1')
    assert 'not an external flux' in str(error_of(doc(parts, wires)))
    parts, wires = fluxonium_circuit(ext_basis='harmonic', phi_range='1=-9:9')
    assert 'discretized basis' in str(error_of(doc(parts, wires)))


def test_closure_branches_and_variable_transformation_are_checked():
    parts, wires = fluxonium_circuit(closure='L1')
    with built(doc(parts, wires)) as m:
        assert [str(b) for b in m.subs[0].obj.closure_branches] != []
    parts, wires = fluxonium_circuit(closure='L1, J1')
    assert 'one closure branch for each' in str(error_of(doc(parts, wires)))
    parts, wires = fluxonium_circuit(closure='X9')
    assert 'not a part of this circuit' in str(error_of(doc(parts, wires)))
    parts, wires = fluxonium_circuit(transformation='[[2.0]]')
    with built(doc(parts, wires)) as m:
        assert np.allclose(m.subs[0].obj.transformation_matrix, [[2.0]])
    parts, wires = fluxonium_circuit(transformation='[[1,0],[0,1]]')
    assert '1 x 1' in str(error_of(doc(parts, wires)))
    parts, wires = fluxonium_circuit(transformation='not json')
    assert 'not valid JSON' in str(error_of(doc(parts, wires)))


def test_hierarchical_diagonalization_is_configured_from_a_hierarchy():
    parts, wires = zeropi_circuit(hierarchy='[[1],[2,3]]', subsystem_dims='[4,6]', cutoffs='cutoff_n_1=5, cutoff_ext_2=10, cutoff_ext_3=10', truncated_dim=6)
    with built(doc(parts, wires)) as m:
        c = m.subs[0].obj
        assert c.hierarchical_diagonalization and c.system_hierarchy == [[1], [2, 3]] and c.subsystem_trunc_dims == [4, 6]
        assert len(c.subsystems) == 2 and runtime.num(c.eigenvals(2)[0]) is not None
    parts, wires = zeropi_circuit(hierarchy='[[1],[2,3]]', cutoffs='cutoff_n_1=5, cutoff_ext_2=10, cutoff_ext_3=10')   # default dims: scqubits' template
    with built(doc(parts, wires)) as m:
        assert m.subs[0].obj.subsystem_trunc_dims == [6, 6]
    parts, wires = zeropi_circuit(hierarchy='[[1],[7]]')
    assert 'rejected the circuit options' in str(error_of(doc(parts, wires)))


def test_noise_methods_are_only_generated_when_asked_for():
    parts, wires = fluxonium_circuit(cutoffs='cutoff_ext_1=40')
    with built(doc(parts, wires)) as m:
        assert not hasattr(m.subs[0].obj, '_noise_methods_generated')
    with built(doc(parts, wires), noise=True) as m:
        assert {'t1_capacitive', 't1_inductive', 'tphi_1_over_f_flux'} <= set(m.subs[0].obj.effective_noise_channels())


# ------------------------------------------------------------------ description for the page

def test_describe_lists_what_the_panels_need_and_is_plain_json():
    parts, wires = fluxonium_circuit(cutoffs='cutoff_ext_1=40')
    parts += [comp('Q1', 'transmon'), comp('g1', 'coupling', op1='n_operator', op2='Q1')]
    wires += [wire('g1.1', 'Q1.l'), wire('g1.2', 'J1.2')]
    with built(doc(parts, wires)) as m:
        d = json.loads(json.dumps(model.describe(m)))
    assert d['composite'] and d['dim'] == 10 * 10
    by_id = {s['id']: s for s in d['subsystems']}
    q, c = by_id['Q1'], by_id['CIR1']
    assert (q['kind'], q['wave']) == ('block', 'phi1d') and q['dispersion'] == ['ng']
    assert (c['kind'], c['wave']) == ('circuit', 'circuit') and c['dispersion'] == ['Φ1']
    assert c['var_categories']['extended'] == [1] and c['flux'] == ['Φ1'] and 'Q1' in [o['name'] for o in c['operators']]
    assert d['couplings'] == [{'id': 'g1', 'a': 'Q1', 'b': 'CIR1', 'mode': 'product', 'text': d['couplings'][0]['text']}]
    ids = {p['id'] for p in d['parameters']}
    assert {'Q1.EJ', 'J1.ej', 'L1.el', 'g1.g', 'CIR1.Φ1'} <= ids
