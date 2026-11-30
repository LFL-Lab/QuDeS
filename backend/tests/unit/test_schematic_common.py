"""What the Schematic tab's engines share (services/schematic/common.py): the sheet, nodes and parameter reading.

- A *sheet* is components {id, type, x, y, rotation, mirror, params} and wires {id, a, b, route} between terminals
  {component, terminal}. normalize_sheet checks it against one engine's catalog: known types, ids that start with a
  letter (not 'GND'), unique ids, params an object (each parameter kept as text, the catalog's default when missing),
  finite coordinates, rotations of quarter turns; wires with unique ids (w1, w2... when missing), both ends on existing
  terminals, never one terminal to itself, routed 'hv' unless 'vh'.
- quantity() reads a parameter in its display unit (SI result), refusing empty, unreadable, non-positive or negative
  values as asked; choice() reads one of the listed options (case-insensitive).
- port_numbers() orders ports: given numbers first (whole, from 1, unique), the others get the lowest free numbers.
- net_map() gives each terminal its node; every ground symbol is the one GND node. visible_from() is what a signal from
  some nodes reaches without passing through ground.
- A SchematicError carries the component to highlight. Documents say which engine they are for; another engine's are
  refused by name.
"""
import pytest

from backend.services.schematic import common
from backend.services.schematic.common import GND, SchematicError

DEFS = {
    'res': {'params': [{'key': 'r', 'label': 'Resistance', 'unit': 'ohm', 'default': '50'},
                       {'key': 'kind', 'label': 'Kind', 'unit': '', 'default': 'thin', 'options': ['thin', {'value': 'thick'}]}]},
    'port': {'params': [{'key': 'num', 'label': 'Number', 'unit': '', 'default': ''}]},
    'ground': {'params': []},
}


def terminals(type_, params):
    return ['g'] if type_ == 'ground' else ['1'] if type_ == 'port' else ['1', '2']


def sheet(components, wires=()):
    return common.normalize_sheet({'components': list(components), 'wires': list(wires)}, DEFS, terminals)


def c(cid, type_='res', **kw):
    return {'id': cid, 'type': type_, **kw}


def w(a, b, **kw):
    (ca, ta), (cb, tb) = a.split('.'), b.split('.')
    return {'a': {'component': ca, 'terminal': ta}, 'b': {'component': cb, 'terminal': tb}, **kw}


# --- small readers ----------------------------------------------------------------------------------------------------

@pytest.mark.parametrize('value, out', [(True, 'true'), (False, 'false'), (3.0, '3'), (2.5, '2.5'), (None, ''),
                                        ('  10nH ', '10nH'), (7, '7')])
def test_parameter_values_are_kept_as_text(value, out):
    assert common.text(value) == out


def test_coordinates_must_be_finite_numbers():
    assert common.coord('2.5', 'x') == 2.5
    with pytest.raises(SchematicError, match="R1 x must be a number, got 'left'"):
        common.coord('left', 'R1 x')
    with pytest.raises(SchematicError, match='R1 y must be finite'):
        common.coord(float('nan'), 'R1 y')


def test_names_use_letters_digits_underscore_and_dash():
    assert common.check_name({}, 'untitled') == 'untitled'
    assert common.check_name({'name': 'my-filter_2'}, 'x') == 'my-filter_2'
    with pytest.raises(SchematicError, match='should be letters, digits'):
        common.check_name({'name': 'a b'}, 'x')
    with pytest.raises(SchematicError):
        common.check_name({'name': 3}, 'x')


def test_documents_of_another_engine_are_refused_by_name():
    common.check_engine({'engine': 'skrf'}, 'skrf')
    common.check_engine({}, 'skrf', engine_optional=True)  # a document without an engine field is a scikit-rf one
    with pytest.raises(SchematicError, match='This is a scqubits schematic; open it in the scqubits engine, not in JosephsonCircuits'):
        common.check_engine({'engine': 'scq'}, 'jc')
    with pytest.raises(SchematicError, match="does not say it belongs to the scikit-rf engine \\(engine: None\\)"):
        common.check_engine({}, 'skrf')
    with pytest.raises(SchematicError, match="engine: 'spice'"):
        common.check_engine({'engine': 'spice'}, 'scq')


def test_an_error_names_the_component_to_highlight():
    err = SchematicError('bad', 'R1')
    assert str(err) == 'bad' and err.component == 'R1' and SchematicError('x').component is None


# --- the sheet --------------------------------------------------------------------------------------------------------

def test_a_sheet_is_defaulted_and_its_values_kept_as_text():
    comps, wires = sheet([c('R1', params={'r': 75.0}, x='10', rotation=450, mirror=1), c('G', 'ground')],
                         [w('R1.2', 'G.g', route='vh'), w('R1.1', 'G.g', id='feed')])
    assert comps[0] == {'id': 'R1', 'type': 'res', 'x': 10.0, 'y': 0.0, 'rotation': 90, 'mirror': True,
                        'params': {'r': '75', 'kind': 'thin'}}
    assert [(x['id'], x['route']) for x in wires] == [('w1', 'vh'), ('feed', 'hv')]


@pytest.mark.parametrize('components, wires, message, component', [
    (['not an object'], [], 'Each component must be an object', None),
    ([c('R1', 'capacitor')], [], "R1 has an unknown type 'capacitor'", None),
    ([{'type': 'cap'}], [], "A component has an unknown type 'cap'", None),
    ([c('1R')], [], "Component name '1R' should start with a letter", None),
    ([c('GND', 'ground')], [], "Component name 'GND'", None),
    ([c('R1'), c('R1')], [], 'Two components are called R1', 'R1'),
    ([c('R1', params=['r', 1])], [], 'R1: params must be an object', 'R1'),
    ([c('R1', rotation=45)], [], 'R1: rotation must be 0, 90, 180 or 270', 'R1'),
    ([c('R1')], ['wire'], 'Each wire must be an object', None),
    ([c('R1')], [w('R1.1', 'R1.2', id='a'), w('R1.2', 'R1.1', id='a')], 'Two wires are called a', None),
    ([c('R1')], [{'a': {'component': 'R1'}, 'b': {'component': 'R1', 'terminal': '1'}}], 'Wire w1 needs a component and a terminal at each end', None),
    ([c('R1')], [w('R1.1', 'R9.1')], 'Wire w1 goes to R9, which is not in the schematic', None),
    ([c('R1')], [w('R1.1', 'R1.3')], "Wire w1: R1 has no terminal '3'", 'R1'),
    ([c('R1')], [w('R1.1', 'R1.1')], 'Wire w1 starts and ends on the same terminal', 'R1'),
])
def test_sheet_mistakes_are_explained(components, wires, message, component):
    with pytest.raises(SchematicError, match=message) as err:
        sheet(components, wires)
    assert err.value.component == component


def test_a_settings_object_has_exactly_the_specs_keys_as_text():
    assert common.normalize_dict({'f': 5.0, 'extra': 1}, {'f': '1', 'n': 3}, 'Settings') == {'f': '5', 'n': '3'}
    assert common.normalize_dict(None, {'f': '1'}, 'Settings') == {'f': '1'}
    with pytest.raises(SchematicError, match='Settings must be an object'):
        common.normalize_dict([1], {'f': '1'}, 'Settings')


# --- numbers and choices ----------------------------------------------------------------------------------------------

def comp_with(**params):
    return {'id': 'R1', 'type': 'res', 'params': {'r': '50', 'kind': 'thin', **params}}


def test_a_quantity_is_read_in_its_display_unit():
    assert common.quantity(comp_with(r='2k'), DEFS, 'r') == 2000.0
    assert common.quantity(comp_with(r='75'), DEFS, 'r', positive=True) == 75.0


@pytest.mark.parametrize('raw, kw, message', [
    ('', {}, 'R1 resistance is empty'),
    ('  ', {}, 'R1 resistance is empty'),
    ('ten', {}, "R1 resistance: cannot read 'ten'"),
    ('5 nH', {}, "unknown unit 'nH'"),
    ('0', {'positive': True}, 'R1 resistance must be positive'),
    ('-1', {'nonneg': True}, 'R1 resistance cannot be negative'),
])
def test_quantities_that_cannot_be_used_name_the_component(raw, kw, message):
    with pytest.raises(SchematicError, match=message) as err:
        common.quantity(comp_with(r=raw), DEFS, 'r', **kw)
    assert err.value.component == 'R1'


def test_zero_is_allowed_when_only_negatives_are_refused():
    assert common.quantity(comp_with(r='0'), DEFS, 'r', nonneg=True) == 0.0


def test_a_choice_is_one_of_the_listed_options():
    assert common.choice(comp_with(kind=' THICK '), DEFS, 'kind') == 'thick'
    with pytest.raises(SchematicError, match='R1 kind is one of thin, thick'):
        common.choice(comp_with(kind='medium'), DEFS, 'kind')


# --- ports and nodes --------------------------------------------------------------------------------------------------

def port(cid, num=''):
    return {'id': cid, 'type': 'port', 'params': {'num': num}}


def test_ports_without_a_number_take_the_lowest_free_ones_in_drawing_order():
    ordered = common.port_numbers([port('P_a'), port('P_b', '2'), port('P_c'), port('P_d', '4.0')])
    assert [p['id'] for p in ordered] == ['P_a', 'P_b', 'P_c', 'P_d']  # 1, 2, 3, 4
    ordered = common.port_numbers([port('X'), port('Y', '1')])
    assert [p['id'] for p in ordered] == ['Y', 'X']


@pytest.mark.parametrize('ports, message', [
    ([port('P1', 'one')], 'P1 port number must be a whole number'),
    ([port('P1', '0')], 'P1 port number must be 1 or more'),
    ([port('P1', '2'), port('P2', '2')], 'P2 and P1 are both port 2'),
])
def test_port_numbers_must_be_whole_unique_and_from_one(ports, message):
    with pytest.raises(SchematicError, match=message):
        common.port_numbers(ports)


def test_every_ground_symbol_is_the_one_ground_node():
    doc = {'components': [c('R1', params={}), c('G1', 'ground', params={}), c('G2', 'ground', params={}), c('R2', params={})],
           'wires': [w('R1.2', 'G1.g'), w('R2.1', 'G2.g'), w('R1.1', 'R2.2')]}
    nets = common.net_map(doc, terminals)
    assert nets[('R1', '2')] == nets[('R2', '1')] == nets[GND] == nets[('G1', 'g')]
    assert nets[('R1', '1')] == nets[('R2', '2')] != nets[GND]


def test_what_a_port_sees_stops_at_ground():
    n1, n2, n3, gnd = ('a',), ('b',), ('c',), GND
    elements = [('R1', [n1, n2]), ('R2', [n2, gnd]), ('R3', [gnd, n3]), ('R4', [n3, n3])]
    assert common.visible_from({n1}, elements, gnd) == {'R1', 'R2'}  # R3 and R4 hang off ground only
    assert common.visible_from({gnd}, elements, gnd) == set()
