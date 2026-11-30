"""A SQuADDS design as Design-tab components (services/squadds/to_design.py).

The rules:
- SQuADDS designs are Qiskit Metal options: they go into a document of the Qiskit Metal tool, and another tool's
  document is refused with what to do instead;
- "Add" places what SQuADDS simulated: a TransmonCross (cross sizes and its 'readout' claw) and a CoupledLineTee, both
  at rotation 270, side by side (1.5 mm apart, 1 mm for a resonator under 2.5 mm), and a meandered route from the
  coupler's second_end to the qubit's readout claw with the database's CPW width, gap, fillet, spacing and 50 um leads;
  a claw whose CPW SQuADDS sets to 0 um wide gets the resonator's width (Metal cannot make a pin 0 wide);
- the route's total length is SQuADDS's meander plus the coupler's secondary trace (the Design tab counts that trace,
  a Metal RouteMeander does not), so the resonator is the one SQuADDS simulated;
- new ids never clash with the document's; a group added to a design with components goes below them; the result is
  a valid document; lengths are rounded to the nanometer;
- a qubit-only design places the TransmonCross alone; a resonator-only one carries its claw on a TransmonCross;
- the notes say which junction inductance the design needs (Metal's TransmonCross has no option for it);
- "Apply" sets the sizes on a component already there: a TransmonCross gets the cross and the claw (in its readout pad,
  or its first pad, keeping the pad's name and where it sits), a CoupledLineTee the coupler options and the length of
  the meandered route leaving its second_end; any other component is refused.
"""
from __future__ import annotations

import math

import pytest

from backend.services.layout import document as docmod
from backend.services.squadds import to_design
from backend.services.squadds.to_design import ToDesignError

CLAW = {'connector_type': '0', 'claw_length': '190.5um', 'ground_spacing': '10um', 'claw_width': '15um',
        'claw_gap': '5.1um', 'claw_cpw_length': '0um', 'claw_cpw_width': '0um', 'connector_location': '90'}
DESIGN = {
    'qubit': {'cross_width': '30um', 'cross_length': '210.5um', 'cross_gap': '30um', 'claw': CLAW},
    'claw': None,
    'coupler': {'type': 'CLT', 'component': 'CoupledLineTee',
                'options': {'prime_width': '11.7um', 'prime_gap': '5.1um', 'second_width': '11.7um', 'second_gap': '5.1um',
                            'coupling_space': '7.9um', 'coupling_length': '231um', 'down_length': '50um', 'open_termination': False}},
    'resonator': {'total_length': '3922um', 'trace_width': '11.7um', 'trace_gap': '5.1um', 'fillet': '49.9um',
                  'meander_spacing': '100um', 'lead': '50um'},
    'Lj_nH': 13.3,
}


def metal(**kw):
    return {'tool': 'metal', 'name': 'chip', 'instances': [], 'connections': [], **kw}


def test_a_long_length_keeps_its_nanometers():
    assert to_design._length('12345.6784um') == '12345.678um'
    assert to_design._length('210.5294um') == '210.529um'
    assert to_design._length('100um') == '100um' and to_design._length('0.0001um') == '0um'


def test_a_resonator_without_a_spacing_is_routed_with_the_meander_default():
    resonator = {k: v for k, v in DESIGN['resonator'].items() if k != 'meander_spacing'}
    assert to_design._route_params({**DESIGN, 'resonator': resonator})['meander_spacing'] == '200um'
    assert to_design._route_params({**DESIGN, 'resonator': {**resonator, 'meander_spacing': '80um'}})['meander_spacing'] == '80um'


def test_the_library_and_the_conversion_share_the_meander_default():
    from backend.services.squadds import library

    assert to_design._DEFAULT_MEANDER_SPACING == library._DEFAULT_MEANDER_SPACING == '200um'


def test_lengths_parse_in_any_unit():
    assert to_design.um('220um') == 220 and to_design.um('0.22mm') == 220 and to_design.um(220) == 220
    assert to_design.um('500nm') == 0.5
    with pytest.raises(ToDesignError):
        to_design.um('long')


def test_the_coupler_secondary_trace_counts_into_the_route_length():
    sec = to_design.secondary_um(DESIGN['coupler']['options'])
    assert sec == pytest.approx(231 + 50 - (2 - math.pi / 2) * 25)
    assert to_design.route_length_mm(DESIGN) == pytest.approx((3922 + sec) / 1000)


def test_add_places_qubit_coupler_and_resonator_as_squadds_simulated_them():
    r = to_design.add(metal(), DESIGN, system='qubit_cavity')
    doc = r['doc']
    assert r['added'] == ['Q1', 'CLT1'] and r['connection'] == 'c1'
    q, c = doc['instances']
    assert (q['component'], c['component']) == ('TransmonCross', 'CoupledLineTee')
    assert q['rotation'] == c['rotation'] == 270
    assert c['x'] - q['x'] == pytest.approx(1.5) and q['y'] == c['y'] == 0
    assert q['params']['cross_length'] == '210.5um'
    # SQuADDS's 0 um claw CPW cannot make a Metal pin: it gets the resonator's width
    assert q['params']['connection_pads'] == {'readout': {**CLAW, 'claw_length': '190.5um', 'claw_cpw_width': '11.7um'}}
    assert c['params']['coupling_length'] == '231um' and c['params']['open_termination'] is False
    (conn,) = doc['connections']
    assert conn['kind'] == 'route'
    assert conn['a'] == {'instance': 'CLT1', 'port': 'second_end'} and conn['b'] == {'instance': 'Q1', 'port': 'readout'}
    p = conn['params']
    assert p['style'] == 'meander' and p['meander_mode'] == 'length'
    assert float(p['total_length'][:-2]) == pytest.approx(to_design.route_length_mm(DESIGN), abs=1e-6)
    assert (p['trace_width'], p['trace_gap'], p['fillet'], p['meander_spacing'], p['start_lead'], p['end_lead']) == \
        ('11.7um', '5.1um', '49.9um', '100um', '50um', '50um')
    assert any('13.300 nH' in n for n in r['notes']) and any('secondary trace' in n for n in r['notes'])
    docmod.normalize(doc)


def test_a_short_resonator_sits_closer_like_in_squadds():
    short = {**DESIGN, 'resonator': {**DESIGN['resonator'], 'total_length': '2000um'}}
    q, c = to_design.add(metal(), short)['doc']['instances']
    assert c['x'] - q['x'] == pytest.approx(1.0)


def test_add_keeps_what_is_there_and_never_reuses_an_id():
    base = metal(instances=[{'id': 'Q1', 'component': 'TransmonCross', 'params': {}, 'x': 0, 'y': 0.4, 'rotation': 0, 'mirror': False},
                            {'id': 'CLT1', 'component': 'CoupledLineTee', 'params': {}, 'x': 1, 'y': -0.2, 'rotation': 0, 'mirror': False}],
                 connections=[{'id': 'c1', 'a': {'instance': 'Q1', 'port': 'a'}, 'b': {'instance': 'CLT1', 'port': 'second_end'},
                               'kind': 'route', 'params': {}}])
    r = to_design.add(base, DESIGN)
    assert r['added'] == ['Q2', 'CLT2'] and r['connection'] == 'c2'
    assert len(r['doc']['instances']) == 4 and base['instances'][0]['id'] == 'Q1' and len(base['instances']) == 2  # not mutated
    assert r['doc']['instances'][2]['y'] == pytest.approx(-1.7)  # below the lowest one


def test_a_qubit_only_design_places_the_cross_alone():
    r = to_design.add(metal(), {**DESIGN, 'coupler': None, 'resonator': None}, system='qubit')
    assert r['added'] == ['Q1'] and r['connection'] is None and r['doc']['connections'] == []
    assert r['doc']['instances'][0]['x'] == 0


def test_a_resonator_only_design_carries_its_claw_on_a_default_cross():
    r = to_design.add(metal(), {**DESIGN, 'qubit': None, 'claw': CLAW, 'Lj_nH': None}, system='cavity')
    q = r['doc']['instances'][0]
    assert 'cross_length' not in q['params'] and q['params']['connection_pads']['readout']['claw_width'] == '15um'
    assert any("Metal's default" in n for n in r['notes']) and not any('nH' in n for n in r['notes'])


def test_another_tools_design_is_refused():
    with pytest.raises(ToDesignError, match='Qiskit Metal'):
        to_design.add({'tool': 'gdsfactory', 'instances': [], 'connections': []}, DESIGN)
    with pytest.raises(ToDesignError, match='Nothing to place'):
        to_design.add(metal(), {'qubit': None, 'coupler': None})


def test_apply_sizes_a_transmon_cross_and_keeps_its_pad_name_and_place():
    base = metal(instances=[{'id': 'Xmon', 'component': 'TransmonCross', 'x': 0, 'y': 0, 'rotation': 0, 'mirror': False,
                             'params': {'cross_gap': '20um', 'connection_pads': {'a': {'connector_location': '180', 'claw_length': '30um'}}}}])
    r = to_design.apply(base, DESIGN, 'Xmon')
    p = r['doc']['instances'][0]['params']
    assert p['cross_gap'] == '30um' and p['cross_length'] == '210.5um'
    assert list(p['connection_pads']) == ['a']
    assert p['connection_pads']['a']['connector_location'] == '180' and p['connection_pads']['a']['claw_length'] == '190.5um'
    assert 'connection_pads.a' in r['changed']


def test_apply_sizes_a_coupler_and_its_resonator():
    base = metal(instances=[{'id': 'Q1', 'component': 'TransmonCross', 'params': {}, 'x': 0, 'y': 0, 'rotation': 0, 'mirror': False},
                            {'id': 'T', 'component': 'CoupledLineTee', 'params': {}, 'x': 1, 'y': 0, 'rotation': 0, 'mirror': False}],
                 connections=[{'id': 'r', 'a': {'instance': 'Q1', 'port': 'a'}, 'b': {'instance': 'T', 'port': 'second_end'},
                               'kind': 'route', 'params': {'style': 'meander', 'total_length': '4mm', 'meander_mode': 'free'}}])
    r = to_design.apply(base, DESIGN, 'T')
    assert r['doc']['instances'][1]['params']['coupling_length'] == '231um'
    route = r['doc']['connections'][0]['params']
    assert route['meander_mode'] == 'length' and float(route['total_length'][:-2]) == pytest.approx(to_design.route_length_mm(DESIGN), abs=1e-6)
    assert 'r.total_length' in r['changed']


def test_apply_refuses_other_components_and_missing_parts():
    base = metal(instances=[{'id': 'L', 'component': 'LaunchpadWirebond', 'params': {}, 'x': 0, 'y': 0, 'rotation': 0, 'mirror': False},
                            {'id': 'T', 'component': 'CoupledLineTee', 'params': {}, 'x': 1, 'y': 0, 'rotation': 0, 'mirror': False}])
    with pytest.raises(ToDesignError, match='LaunchpadWirebond'):
        to_design.apply(base, DESIGN, 'L')
    with pytest.raises(ToDesignError, match='no resonator coupler'):
        to_design.apply(base, {**DESIGN, 'coupler': None}, 'T')
    with pytest.raises(ToDesignError, match='no component'):
        to_design.apply(base, DESIGN, 'nope')
