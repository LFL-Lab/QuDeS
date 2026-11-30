"""Schematic tab: document rules of the two engines (services/schematic/skrf/document.py, jc/document.py).

A document is components plus wires between terminals. Ids are unique names, wires must join existing terminals,
parameters stay text and missing ones take the engine's catalog default. Each engine reads only its own documents.
"""
import pytest

from backend.services.schematic.common import SchematicError
from backend.services.schematic.jc import catalog as jc_catalog
from backend.services.schematic.jc import document as jc_document
from backend.services.schematic.skrf import catalog, document


def comp(cid, type_='resistor', **params):
    return {'id': cid, 'type': type_, 'x': 0, 'y': 0, 'params': params}


def wire(a, b, wid='w1'):
    return {'id': wid, 'a': {'component': a[0], 'terminal': a[1]}, 'b': {'component': b[0], 'terminal': b[1]}}


# ------------------------------------------------------------------ scikit-rf

def test_empty_document_has_defaults():
    doc = document.normalize({})
    assert doc['engine'] == 'skrf' and doc['components'] == [] and doc['wires'] == []
    assert doc['sweep']['scale'] == 'linear' and doc['substrate']['eps_r'] == '11.45'
    assert 'hb' not in doc


def test_missing_parameters_take_the_catalog_defaults_and_stay_text():
    doc = document.normalize({'components': [comp('R1', r=75)]})
    assert doc['components'][0]['params'] == {'r': '75'}
    doc = document.normalize({'components': [comp('J1', 'jj')]})
    assert doc['components'][0]['params'] == {'ic': '30', 'cj': '2'}
    assert doc['components'][0]['rotation'] == 0 and doc['components'][0]['mirror'] is False


def test_wire_route_is_kept_and_defaults_to_hv():
    doc = document.normalize({'components': [comp('R1'), comp('R2')],
                              'wires': [dict(wire(('R1', '2'), ('R2', '1')), route='vh'), wire(('R1', '1'), ('R2', '2'), 'w2')]})
    assert [w['route'] for w in doc['wires']] == ['vh', 'hv']


def test_normalize_returns_a_copy():
    raw = {'components': [comp('R1')]}
    out = document.normalize(raw)
    out['components'][0]['params']['r'] = '1'
    assert 'r' not in raw['components'][0]['params']


@pytest.mark.parametrize('bad, message', [
    ({'components': [comp('R1'), comp('R1')]}, 'Two components are called R1'),
    ({'components': [comp('1R')]}, 'should start with a letter'),
    ({'components': [comp('GND')]}, 'should start with a letter'),
    ({'components': [comp('_x')]}, 'should start with a letter'),
    ({'components': [{'id': 'X', 'type': 'warp_drive'}]}, 'unknown type'),
    ({'components': [dict(comp('R1'), rotation=45)]}, 'rotation'),
    ({'components': [dict(comp('R1'), x='left')]}, 'must be a number'),
    ({'name': 'bad name'}, 'Name'),
    ({'sweep': {'scale': 'cubic'}}, 'scale'),
    ({'components': [comp('R1')], 'wires': [wire(('R1', '1'), ('R9', '1'))]}, 'R9'),
    ({'components': [comp('R1'), comp('R2')], 'wires': [wire(('R1', '3'), ('R2', '1'))]}, 'no terminal'),
    ({'components': [comp('R1')], 'wires': [wire(('R1', '1'), ('R1', '1'))]}, 'same terminal'),
    ({'components': [comp('R1'), comp('R2')],
      'wires': [wire(('R1', '1'), ('R2', '1')), wire(('R1', '2'), ('R2', '2'))]}, 'Two wires'),
])
def test_rejects_invalid_documents(bad, message):
    if message == 'Two wires':
        bad['wires'][1]['id'] = 'w1'
    with pytest.raises(SchematicError, match=message):
        document.normalize(bad)


def test_error_carries_the_component_to_highlight():
    with pytest.raises(SchematicError) as err:
        document.normalize({'components': [dict(comp('R1'), rotation=45)]})
    assert err.value.component == 'R1'


def test_touchstone_and_splitter_terminals_follow_their_port_count():
    assert catalog.terminals_of('touchstone', {'nports': '4'}) == ['1', '2', '3', '4']
    assert catalog.terminals_of('splitter', {'n': '5'}) == ['1', '2', '3', '4', '5']
    assert catalog.terminals_of('splitter', {'n': '1'}) == ['1', '2', '3']   # a splitter has at least three
    doc = document.normalize({'components': [comp('X1', 'touchstone', nports=3), comp('R1')],
                              'wires': [wire(('X1', '3'), ('R1', '1'))]})
    assert doc['wires'][0]['a']['terminal'] == '3'
    with pytest.raises(SchematicError, match='no terminal'):
        document.normalize({'components': [comp('X1', 'touchstone', nports=2), comp('R1')],
                            'wires': [wire(('X1', '3'), ('R1', '1'))]})


def test_a_document_without_an_engine_field_opens_here_and_loses_its_hb_section():
    no_engine = {'name': 'old', 'hb': {'pumps': [{'freq': '5'}], 'mixing': 'both'}, 'components': [comp('R1')]}
    doc = document.normalize(no_engine)
    assert doc['engine'] == 'skrf' and doc['name'] == 'old' and 'hb' not in doc and doc['components'][0]['id'] == 'R1'


def test_a_josephsoncircuits_document_is_refused_not_translated():
    with pytest.raises(SchematicError, match='JosephsonCircuits schematic; open it in the JosephsonCircuits engine'):
        document.normalize(jc_document.empty())
    with pytest.raises(SchematicError, match='does not say'):
        document.normalize({'engine': 'other'})


def test_every_catalog_entry_has_what_the_frontend_needs():
    pub = catalog.public()
    assert {c['category'] for c in pub['components']} <= set(pub['categories'])
    for c in pub['components']:
        assert c['terminals'] and c['label'] and c['prefix']
        assert all({'key', 'label', 'unit', 'default'} <= set(p) for p in c['params'])


# ------------------------------------------------------------------ JosephsonCircuits

def test_jc_empty_document_has_the_harmonic_balance_setup_and_no_sweep_or_substrate():
    doc = jc_document.empty()
    assert doc['engine'] == 'jc' and doc['hb'] == jc_catalog.HB_DEFAULT
    assert jc_document.normalize(doc) == doc
    assert 'sweep' not in doc and 'substrate' not in doc and 'sections' not in doc['hb']


def test_jc_catalog_has_exactly_what_the_package_can_express():
    types = {c['type'] for c in jc_catalog.public()['components']}
    assert types == {'port', 'ground', 'node', 'resistor', 'capacitor', 'inductor', 'jj', 'squid', 'mutual'}
    pub = jc_catalog.public()
    assert {c['category'] for c in pub['components']} <= set(pub['categories'])
    assert not types & {'tline', 'cpw', 'mline', 'touchstone', 'open'}   # the package has no lines or blocks


def test_jc_missing_parameters_take_its_own_defaults():
    doc = jc_document.normalize({'engine': 'jc', 'components': [comp('C1', 'capacitor'), comp('K1', 'mutual')]})
    assert doc['components'][0]['params'] == {'c': '100', 'tand': '0'}
    assert doc['components'][1]['params'] == {'l1': '', 'l2': '', 'k': '0.1'}


@pytest.mark.parametrize('doc, message', [
    ({}, 'does not say'),
    ({'engine': 'skrf'}, 'scikit-rf schematic; open it in the scikit-rf engine'),
    ({'engine': 'jc', 'components': [comp('T1', 'tline')]}, 'unknown type'),
    ({'engine': 'jc', 'components': [comp('X1', 'touchstone')]}, 'unknown type'),
    ({'engine': 'jc', 'components': [comp('K1', 'mutual'), comp('R1')], 'wires': [wire(('K1', '1'), ('R1', '1'))]}, 'no terminal'),
    ({'engine': 'jc', 'hb': 3}, 'hb must be an object'),
    ({'engine': 'jc', 'hb': {'mixing': 'five'}}, 'mixing'),
    ({'engine': 'jc', 'hb': {'pumps': [{}, {}, {}]}}, 'up to 2 pump tones'),
    ({'engine': 'jc', 'name': 'bad name'}, 'Name'),
])
def test_jc_rejects_what_is_not_its_document(doc, message):
    with pytest.raises(SchematicError, match=message):
        jc_document.normalize(doc)


def test_jc_hb_section_is_normalized():
    base = {'engine': 'jc'}
    assert jc_document.normalize({**base, 'hb': {'pumps': []}})['hb']['pumps'] == []
    assert jc_document.normalize({**base, 'hb': {'pumps': [{'freq': 5}]}})['hb']['pumps'] == [{'freq': '5', 'port': '1', 'power': '-100'}]
