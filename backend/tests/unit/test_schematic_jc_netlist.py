"""Schematic tab, JosephsonCircuits engine: the harmonic-balance setup and the netlist built from a JC document
(services/schematic/jc/netlist.py, hb.py). No Julia needed: this is everything that happens before the solver is called.

Rules: ports become `P` + a parallel `R` of their impedance; series elements keep their two nodes; a junction is a
nonlinear `Lj` plus its `C`; a SQUID is two parallel `Lj` whose critical currents add up to the effective one at the
flux; a loss tangent makes `C` / `L` complex; a mutual inductance is a `K` row between two `L` names; what no port can see
is dropped. A pump tone's power is turned into the Norton current of peak I = sqrt(8 P / Z0), given to the
package as its two-sided phasor I / 2.
"""
import math

import numpy as np
import pytest
from scipy import constants

from backend.services.schematic.common import SchematicError
from backend.services.schematic.jc import catalog, document, hb, netlist, worker

PHI0 = constants.h / (2 * constants.e)


def comp(cid, type_, **params):
    return {'id': cid, 'type': type_, 'x': 0, 'y': 0, 'rotation': 0, 'mirror': False,
            'params': {k: str(v) for k, v in params.items()}}


def wire(a, b):
    a, b = a.split('.'), b.split('.')
    return {'id': f'{a[0]}{a[1]}_{b[0]}{b[1]}',
            'a': {'component': a[0], 'terminal': a[1]}, 'b': {'component': b[0], 'terminal': b[1]}}


def doc(components, wires, **setup):
    setup.setdefault('pumps', [])
    return document.normalize({'engine': 'jc', 'name': 't', 'components': components, 'wires': wires, 'hb': setup})


def setup_of(d):
    return netlist.parse_setup(d, len([c for c in d['components'] if c['type'] == 'port']))


def build(d):
    return netlist.translate(d, setup_of(d))


def jpa(**params):
    ic = PHI0 / (2 * math.pi * 1000e-12) * 1e9  # Lj = 1 nH
    return doc([comp('P1', 'port'), comp('Cc', 'capacitor', c=100), comp('J1', 'jj', ic=ic, cj=1000, **params), comp('G', 'ground')],
               [wire('P1.p', 'Cc.1'), wire('Cc.2', 'J1.1'), wire('J1.2', 'G.g')],
               pumps=[{'freq': '4.75001', 'port': '1', 'power': '-127'}])


# ------------------------------------------------------------------ the netlist

def test_a_junction_circuit_becomes_the_josephsoncircuits_jpa_netlist():
    tr = build(jpa())
    assert [r[:3] for r in tr.circuit] == [['P1', '1', '0'], ['R1', '1', '0'], ['C1', '1', '2'], ['Lj1', '2', '0'], ['C2', '2', '0']]
    assert tr.circuit[0][3] == 1 and tr.circuit[1][3] == 50.0
    assert tr.circuit[2][3] == pytest.approx(100e-15) and tr.circuit[3][3] == pytest.approx(1e-9, rel=1e-9) and tr.circuit[4][3] == pytest.approx(1e-12)
    assert tr.junctions == [{'name': 'Lj1', 'id': 'J1', 'a': '2', 'b': '0', 'lj': pytest.approx(1e-9, rel=1e-9)}]
    assert tr.nports == 1 and tr.ports == [{'id': 'P1', 'z0': 50.0}] and tr.warnings == []


def test_a_junction_with_no_capacitance_is_a_bare_lj():
    d = doc([comp('P1', 'port'), comp('J1', 'jj', ic=100, cj=0), comp('G', 'ground')], [wire('P1.p', 'J1.1'), wire('J1.2', 'G.g')])
    assert [r[0] for r in build(d).circuit] == ['P1', 'R1', 'Lj1']


def test_ports_keep_their_number_and_impedance():
    d = doc([comp('A', 'port', num=2, z0=75), comp('B', 'port', num=1, z0=50), comp('R1', 'resistor', r=10),
             comp('R2', 'resistor', r=20), comp('G', 'ground')],
            [wire('A.p', 'R1.1'), wire('R1.2', 'B.p'), wire('B.p', 'R2.1'), wire('R2.2', 'G.g')])
    tr = build(d)
    assert [p['id'] for p in tr.ports] == ['B', 'A']
    rows = {r[0]: r for r in tr.circuit}
    assert rows['P1'][3] == 1 and rows['P2'][3] == 2
    assert [r[3] for r in tr.circuit if r[0].startswith('R')][:2] == [50.0, 75.0]


def test_lumped_elements_keep_their_nodes_and_values():
    d = doc([comp('P1', 'port'), comp('L1', 'inductor', l=5), comp('R1', 'resistor', r=100), comp('C1', 'capacitor', c=40), comp('G', 'ground')],
            [wire('P1.p', 'L1.1'), wire('L1.2', 'R1.1'), wire('R1.2', 'G.g'), wire('L1.2', 'C1.1'), wire('C1.2', 'G.g')])
    rows = {r[0]: r for r in build(d).circuit}
    assert rows['L1'][3] == pytest.approx(5e-9) and rows['R2'][3] == 100.0 and rows['C1'][3] == pytest.approx(40e-15)
    assert rows['L1'][1:3] == ['1', '2'] and rows['R2'][1:3] == ['2', '0'] and rows['C1'][1:3] == ['2', '0']


def test_a_loss_tangent_makes_the_value_complex_the_way_the_package_takes_it():
    d = doc([comp('P1', 'port'), comp('C1', 'capacitor', c=100, tand=0.01), comp('L1', 'inductor', l=2, tand=0.02), comp('G', 'ground')],
            [wire('P1.p', 'C1.1'), wire('C1.2', 'L1.1'), wire('L1.2', 'G.g')])
    rows = {r[0]: r for r in build(d).circuit}
    assert rows['C1'][3] == pytest.approx(100e-15 / (1 + 0.01j)) and isinstance(rows['C1'][3], complex)
    assert rows['L1'][3] == pytest.approx(2e-9 / (1 + 0.02j))
    # the loss is a positive conductance / resistance: Re(i w C) = w C tan / (1 + tan^2), the same for L / (1 + i tan)
    assert (1j * rows['C1'][3]).real == pytest.approx(100e-15 * 0.01 / (1 + 0.01 ** 2), rel=1e-9)
    assert (1j * rows['L1'][3]).real == pytest.approx(2e-9 * 0.02 / (1 + 0.02 ** 2), rel=1e-9)
    clean = doc([comp('P1', 'port'), comp('C1', 'capacitor', c=100), comp('G', 'ground')], [wire('P1.p', 'C1.1'), wire('C1.2', 'G.g')])
    assert not isinstance({r[0]: r for r in build(clean).circuit}['C1'][3], complex)


def test_a_complex_value_is_sent_as_real_and_imaginary_parts():
    d = doc([comp('P1', 'port'), comp('C1', 'capacitor', c=100, tand=0.01), comp('G', 'ground')], [wire('P1.p', 'C1.1'), wire('C1.2', 'G.g')])
    setup = setup_of(d)
    req = hb.payload(netlist.translate(d, setup), setup, setup.signal_hz, [])
    value = {r[0]: r[3] for r in req['circuit']}['C1']
    assert set(value) == {'re', 'im'} and complex(value['re'], value['im']) == pytest.approx(100e-15 / (1 + 0.01j))


def test_a_squid_is_two_parallel_junctions_that_add_up_to_the_effective_critical_current():
    base = [comp('P1', 'port'), comp('G', 'ground')]
    w = [wire('P1.p', 'S1.1'), wire('S1.2', 'G.g')]
    tr = build(doc(base + [comp('S1', 'squid', ic=60, asym=0, flux=0, cj=4)], w))
    ljs = [r for r in tr.circuit if r[0].startswith('Lj')]
    assert [r[0] for r in ljs] == ['Lj1', 'Lj2'] and ljs[0][1:3] == ['1', '0']
    # the package takes one junction per node pair: the second closes the loop through the loop inductance (1 pH by default)
    loop = next(r for r in tr.circuit if r[0] == 'L1')
    assert ljs[1][1] == '1' and ljs[1][2] == loop[1] and loop[1] not in ('0', '1') and loop[2:] == ['0', pytest.approx(1e-12)]
    assert ljs[0][3] == pytest.approx(PHI0 / (2 * math.pi * 30e-9)) and ljs[1][3] == pytest.approx(PHI0 / (2 * math.pi * 30e-9))
    assert [j['id'] for j in tr.junctions] == ['S1', 'S1']
    # a quarter flux quantum: the two critical currents sum to Ic_sum cos(pi/4); the parallel inductance is Lj(Phi)
    tr = build(doc(base + [comp('S1', 'squid', ic=60, asym=0, flux=0.25, cj=4)], w))
    parallel = 1 / sum(1 / r[3] for r in tr.circuit if r[0].startswith('Lj'))
    assert parallel == pytest.approx(PHI0 / (2 * math.pi * 60e-9 * math.cos(math.pi / 4)), rel=1e-12)
    # asymmetry d: the junctions carry (1 -/+ d) / 2 of the sum, and the floor at half a flux quantum is d Ic_sum
    tr = build(doc(base + [comp('S1', 'squid', ic=60, asym=0.3, flux=0, cj=4)], w))
    ics = [PHI0 / (2 * math.pi * r[3]) for r in tr.circuit if r[0].startswith('Lj')]
    assert ics == pytest.approx([60e-9 * 0.35, 60e-9 * 0.65])
    tr = build(doc(base + [comp('S1', 'squid', ic=60, asym=0.3, flux=0.5, cj=4)], w))
    assert sum(PHI0 / (2 * math.pi * r[3]) for r in tr.circuit if r[0].startswith('Lj')) == pytest.approx(60e-9 * 0.3, rel=1e-9)
    assert sum(r[3] for r in tr.circuit if r[0] == 'C1') == pytest.approx(4e-15)   # its capacitance is one C across both


def test_a_fully_suppressed_squid_is_only_its_capacitor():
    base = [comp('P1', 'port'), comp('G', 'ground')]
    tr = build(doc(base + [comp('S1', 'squid', ic=60, asym=0, flux=0.5, cj=4)], [wire('P1.p', 'S1.1'), wire('S1.2', 'G.g')]))
    assert [r[0] for r in tr.circuit] == ['P1', 'R1', 'C1'] and tr.junctions == []
    with pytest.raises(SchematicError, match='asymmetry') as err:
        build(doc(base + [comp('S1', 'squid', asym=2)], [wire('P1.p', 'S1.1'), wire('S1.2', 'G.g')]))
    assert err.value.component == 'S1'


def test_two_junctions_in_parallel_are_refused_by_name_because_the_package_cannot_combine_them():
    d = doc([comp('P1', 'port'), comp('J1', 'jj'), comp('J2', 'jj'), comp('G', 'ground')],
            [wire('P1.p', 'J1.1'), wire('J1.2', 'G.g'), wire('P1.p', 'J2.1'), wire('J2.2', 'G.g')])
    with pytest.raises(SchematicError, match='J1 and J2 are junctions in parallel') as err:
        build(d)
    assert err.value.component == 'J2'
    d['components'][2]['params']['ic'] = '10'
    d['components'].append(comp('L9', 'inductor', l=0.001))      # a small inductor in series with one of them is the way out
    d['wires'] = [wire('P1.p', 'J1.1'), wire('J1.2', 'G.g'), wire('P1.p', 'L9.1'), wire('L9.2', 'J2.1'), wire('J2.2', 'G.g')]
    assert [r[0] for r in build(document.normalize(d)).circuit if r[0].startswith('Lj')] == ['Lj1', 'Lj2']


def two_inductors(**k):
    return doc([comp('P1', 'port'), comp('L1', 'inductor', l=5), comp('L2', 'inductor', l=7), comp('C1', 'capacitor', c=50),
                comp('R1', 'resistor', r=30), comp('G', 'ground'), comp('K1', 'mutual', l1='L1', l2='L2', **k)],
               [wire('P1.p', 'L1.1'), wire('L1.2', 'G.g'), wire('P1.p', 'C1.1'), wire('C1.2', 'L2.1'), wire('L2.2', 'R1.1'), wire('R1.2', 'G.g')])


def test_a_mutual_inductance_is_a_k_row_between_the_two_inductors_rows():
    tr = build(two_inductors(k=0.35))
    rows = {r[0]: r for r in tr.circuit}
    assert rows['L1'][3] == pytest.approx(5e-9) and rows['L2'][3] == pytest.approx(7e-9)
    assert rows['K1'] == ['K1', 'L1', 'L2', 0.35]   # a K row names two inductors instead of two nodes
    assert tr.circuit[-1][0] == 'K1'
    assert tr.warnings == []


def test_a_mutual_inductance_follows_the_row_names_even_when_inductors_are_not_in_drawing_order():
    d = doc([comp('P1', 'port'), comp('La', 'inductor', l=5), comp('Lb', 'inductor', l=7), comp('G', 'ground'), comp('K1', 'mutual', l1='Lb', l2='La', k=-0.2)],
            [wire('P1.p', 'La.1'), wire('La.2', 'G.g'), wire('P1.p', 'Lb.1'), wire('Lb.2', 'G.g')])
    rows = {r[0]: r for r in build(d).circuit}
    assert rows['K1'] == ['K1', rows['L2'][0], rows['L1'][0], -0.2]
    assert rows['L2'][3] == pytest.approx(7e-9)   # Lb is the second L row, and K1 starts from it


@pytest.mark.parametrize('params, message', [
    ({'l1': '', 'l2': 'L2'}, 'choose the first inductor'),
    ({'l1': 'L1', 'l2': ''}, 'choose the second inductor'),
    ({'l1': 'L1', 'l2': 'L1'}, 'to itself'),
    ({'l1': 'L1', 'l2': 'R1'}, 'R1 is not an inductor'),
    ({'l1': 'L1', 'l2': 'nope'}, 'nope is not an inductor'),
    ({'l1': 'L1', 'l2': 'L2', 'k': '1'}, 'between -1 and 1'),
    ({'l1': 'L1', 'l2': 'L2', 'k': 'big'}, 'coupling coefficient'),
])
def test_a_mutual_inductance_needs_two_different_inductors_and_a_coefficient_below_one(params, message):
    d = two_inductors()
    d['components'][-1]['params'].update(params)
    with pytest.raises(SchematicError, match=message) as err:
        build(d)
    assert err.value.component == 'K1'


def test_a_coupled_inductor_and_its_side_of_the_circuit_are_visible_through_the_coupling_alone():
    # the secondary L2 - R is wired to ground only: no port reaches it by wire, the K row is what connects it
    d = doc([comp('P1', 'port'), comp('L1', 'inductor', l=5), comp('L2', 'inductor', l=7), comp('R1', 'resistor', r=12), comp('G', 'ground'),
             comp('K1', 'mutual', l1='L1', l2='L2', k=0.6)],
            [wire('P1.p', 'L1.1'), wire('L1.2', 'G.g'), wire('L2.1', 'G.g'), wire('L2.2', 'R1.1'), wire('R1.2', 'G.g')])
    tr = build(d)
    assert [r[0] for r in tr.circuit] == ['P1', 'R1', 'L1', 'L2', 'R2', 'K1'] and tr.warnings == []
    without = doc([c for c in d['components'] if c['type'] != 'mutual'], d['wires'])
    assert sorted(build(without).warnings) == ['L2 is not connected to any port, so it was ignored', 'R1 is not connected to any port, so it was ignored']


def test_a_mutual_inductance_to_an_inductor_that_is_shorted_out_is_ignored_with_a_note():
    d = doc([comp('P1', 'port'), comp('L1', 'inductor', l=5), comp('L9', 'inductor', l=1), comp('G', 'ground'),
             comp('K1', 'mutual', l1='L1', l2='L9', k=0.2)],
            [wire('P1.p', 'L1.1'), wire('L1.2', 'G.g'), wire('L9.1', 'L9.2')])
    tr = build(d)
    assert not any(r[0].startswith('K') for r in tr.circuit)
    assert any('K1 couples L1 and L9' in w and 'ignored' in w for w in tr.warnings)


def test_the_dc_anchors_ignore_k_rows():
    d = two_inductors(k=0.3)
    d['hb']['mixing'] = 'both'
    tr = build(d)
    assert all(r[1] in {'1', '2', '3', '4', '0'} or r[0].startswith('K') for r in tr.circuit)
    assert any(r[0].startswith('K') for r in tr.circuit)


def test_what_cannot_be_expressed_is_refused_or_said():
    with pytest.raises(SchematicError, match='connected to ground') as err:
        build(doc([comp('P1', 'port'), comp('G', 'ground')], [wire('P1.p', 'G.g')]))
    assert err.value.component == 'P1'
    with pytest.raises(SchematicError, match='at least one port'):
        build(doc([comp('R1', 'resistor')], []))
    with pytest.raises(SchematicError, match='unknown type'):
        doc([comp('P1', 'port'), comp('T1', 'tline')], [])   # lines are not in this library, and nothing translates them in


def test_parts_no_port_can_see_and_shorted_parts_are_dropped_with_a_note():
    d = doc([comp('P1', 'port'), comp('R1', 'resistor', r=10), comp('R2', 'resistor', r=7), comp('R9', 'resistor', r=5),
             comp('C9', 'capacitor'), comp('G', 'ground')],
            [wire('P1.p', 'R1.1'), wire('R1.2', 'G.g'), wire('P1.p', 'R2.1'), wire('R2.1', 'R2.2'),
             wire('R9.1', 'C9.1'), wire('R9.2', 'G.g'), wire('C9.2', 'G.g')])
    tr = build(d)
    assert sorted(tr.warnings) == ['C9 is not connected to any port, so it was ignored', 'R2 has both terminals on the same node, so it has no effect',
                                   'R9 is not connected to any port, so it was ignored']
    assert [r[0] for r in tr.circuit] == ['P1', 'R1', 'L1', 'R2']  # the port, its resistor, then the 10 ohm resistor behind its femtohenry


def test_zero_valued_elements_are_refused_by_name():
    for kind, params in [('resistor', {'r': 0}), ('inductor', {'l': 0}), ('capacitor', {'c': 0}), ('jj', {'ic': 0})]:
        d = doc([comp('P1', 'port'), comp('X1', kind, **params), comp('G', 'ground')], [wire('P1.p', 'X1.1'), wire('X1.2', 'G.g')])
        with pytest.raises(SchematicError) as err:
            build(d)
        assert err.value.component == 'X1'


# ------------------------------------------------------------------ the setup

def test_pump_power_becomes_the_norton_current_of_the_port():
    d = jpa()
    d['hb']['pumps'][0]['power'] = '-127.0002308701'
    setup = setup_of(d)
    src, summary = hb.sources(setup, build(d).ports)
    # the summary is the peak current; the package takes the two-sided phasor, half of it
    assert src == [{'mode': [1], 'port': 1, 'current': pytest.approx(5.65e-9 / 2, rel=1e-6)}]
    assert summary[0]['current_ua'] == pytest.approx(0.00565, rel=1e-6)
    # P = I^2 Z0 / 8 for a current source of peak I across Z0
    assert (2 * src[0]['current']) ** 2 * 50 / 8 == pytest.approx(1e-3 * 10 ** (-12.70002308701), rel=1e-6)
    src2, _ = hb.sources(setup, [{'id': 'P1', 'z0': 100.0}])
    assert src2[0]['current'] == pytest.approx(5.65e-9 / 2 / math.sqrt(2), rel=1e-6)


def test_two_tones_and_a_dc_bias_become_modes_and_sources():
    d = jpa()
    d['hb']['pumps'].append({'freq': '9', 'port': '1', 'power': '-110'})
    d['hb']['dc'] = {'port': '1', 'current': '2'}
    d['hb']['mixing'] = 'both'
    d['hb']['npump'] = '8'
    setup = setup_of(d)
    tr = build(d)
    src, summary = hb.sources(setup, tr.ports)
    assert [s['mode'] for s in src] == [[1, 0], [0, 1], [0, 0]]
    assert src[2]['current'] == pytest.approx(2e-6) and len(summary) == 2
    payload = hb.payload(tr, setup, setup.signal_hz, src)
    assert payload['pump_hz'] == [4.75001e9, 9e9] and payload['npump'] == [8, 8] and payload['nmod'] == [6, 6]
    assert payload['dc'] is True and payload['fourwave'] is True and payload['threewave'] is True


@pytest.mark.parametrize('mixing, three', [('four', False), ('both', True)])
def test_the_mixing_choice_selects_the_wave_mixing_and_dc_terms(mixing, three):
    d = jpa()
    d['hb']['mixing'] = mixing
    setup = setup_of(d)
    payload = hb.payload(build(d), setup, setup.signal_hz, hb.sources(setup, build(d).ports)[0])
    assert (payload['threewave'], payload['fourwave'], payload['dc']) == (three, True, three)
    src = payload['sources']
    assert [s['mode'] for s in src] == ([[1], [0]] if three else [[1]])  # the DC term needs its (zero) source with three-wave mixing


def test_the_signal_sweep_is_in_hz_and_a_single_point_is_allowed():
    d = jpa()
    d['hb']['signal'] = {'start': '4.5', 'stop': '5', 'points': '6'}
    assert setup_of(d).signal_hz == pytest.approx(np.linspace(4.5e9, 5e9, 6))
    d['hb']['signal'] = {'start': '4.8', 'stop': '4.8', 'points': '1'}
    assert setup_of(d).signal_hz == pytest.approx([4.8e9])


@pytest.mark.parametrize('edit, message', [
    ({'signal': {'start': '0', 'stop': '5', 'points': '10'}}, 'start above 0'),
    ({'signal': {'start': '5', 'stop': '4', 'points': '10'}}, 'start above 0'),
    ({'signal': {'start': '4', 'stop': '5', 'points': '5000'}}, 'Signal points'),
    ({'signal': {'start': 'fast', 'stop': '5', 'points': '10'}}, 'Signal start'),
    ({'pumps': [{'freq': '0', 'port': '1', 'power': '-100'}]}, 'Pump 1 frequency must be above 0'),
    ({'pumps': [{'freq': '5', 'port': '3', 'power': '-100'}]}, 'Pump 1 port'),
    ({'pumps': [{'freq': '5', 'port': '1', 'power': 'loud'}]}, 'Pump 1 power'),
    ({'pumps': [{'freq': '5', 'port': '1', 'power': '-100'}] * 2}, 'different frequencies'),
    ({'dc': {'port': '1', 'current': '1'}}, 'DC bias needs the mixing'),
    ({'pumps': [], 'dc': {'port': '1', 'current': '1'}}, 'DC bias needs at least one pump tone'),
    ({'pumps': [], 'dc': {'port': '1', 'current': 'big'}}, 'DC bias current'),
    ({'npump': '0'}, 'Pump harmonics'),
    ({'npump': '99'}, 'Pump harmonics'),
    ({'nmod': '2.5'}, 'Signal harmonics'),
])
def test_setup_problems_are_reported_in_words(edit, message):
    d = jpa()
    d['hb'].update(edit)
    with pytest.raises(SchematicError, match=message):
        setup_of(d)


def test_two_tones_limit_the_harmonics_to_keep_the_problem_solvable():
    d = jpa()
    d['hb']['pumps'].append({'freq': '9', 'port': '1', 'power': '-110'})
    d['hb']['npump'] = '20'
    with pytest.raises(SchematicError, match='Pump harmonics'):
        setup_of(d)


def test_a_resistor_across_a_port_goes_through_a_femtohenry_so_the_port_keeps_one_resistor():
    d = doc([comp('P1', 'port'), comp('R1', 'resistor', r=35), comp('C1', 'capacitor', c=100), comp('G', 'ground')],
            [wire('P1.p', 'R1.1'), wire('R1.2', 'G.g'), wire('P1.p', 'C1.1'), wire('C1.2', 'G.g')])
    rows = {r[0]: r for r in build(d).circuit}
    assert rows['L1'][3] == netlist.SERIES_STUB_H and rows['L1'][1] == '1'
    assert rows['R2'][1] == rows['L1'][2] != '1' and rows['R2'][2] == '0' and rows['R2'][3] == 35.0
    assert rows['R1'][1:3] == ['1', '0'] and rows['R1'][3] == 50.0  # the port's own resistor is the only one on the pair


def test_with_dc_every_group_of_nodes_gets_an_inductive_path_to_ground_and_only_then():
    d = jpa()
    d['hb']['mixing'] = 'four'
    assert not any(r[3] == netlist.DC_ANCHOR_H for r in build(d).circuit)
    d['hb']['mixing'] = 'both'
    anchors = [r for r in build(d).circuit if r[3] == netlist.DC_ANCHOR_H]
    assert [(r[1], r[2]) for r in anchors] == [('1', '0')]  # the port node: only a capacitor and the port resistor reach it
    # a node that already has an inductor to ground needs none
    d = doc([comp('P1', 'port'), comp('L1', 'inductor', l=1), comp('G', 'ground')], [wire('P1.p', 'L1.1'), wire('L1.2', 'G.g')],
            pumps=[{'freq': '5', 'port': '1', 'power': '-100'}], mixing='both')
    assert not any(r[3] == netlist.DC_ANCHOR_H for r in build(d).circuit)


def test_the_pieces_are_checked_on_disk_without_starting_julia(monkeypatch, tmp_path):
    monkeypatch.setenv('QUDES_JC_PROJECT', str(tmp_path))
    monkeypatch.setattr(worker, '_julia', lambda: 'julia')   # as if Julia itself were installed
    st = worker.status()
    assert st['available'] is False and 'not installed' in st['note']
    (tmp_path / 'Manifest.toml').write_text('[[deps.Other]]\nversion = "1.0.0"\n', encoding='utf-8')
    assert 'is not in' in worker.status()['note']
    (tmp_path / 'Manifest.toml').write_text('[[deps.JosephsonCircuits]]\ndeps = ["A", "B"]\nuuid = "x"\nversion = "0.5.4"\n', encoding='utf-8')
    assert worker.status() == {'available': True, 'version': 'JosephsonCircuits 0.5.4', 'note': None}


def test_the_translation_does_not_change_the_document():
    d = jpa()
    before = repr(d)
    build(d)
    assert repr(d) == before


def test_the_default_project_is_the_one_the_launcher_installs():
    assert worker.PROJECT_DIR.parts[-3:] == ('tools', 'schematic_env', 'julia') and worker.WORKER.is_file()
    assert catalog.MAX_PUMPS == 2
