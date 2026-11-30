"""Starting a Component Builder definition from a library component, end to end (services/sketch/from_library.py
from_library), on a stand-in for the Design tab's engines (layout manager.library / manager.build).

What from_library(tool, component, params) does:

1. Builds the component at the origin with `params` - and, in the same document side by side, once more for each numeric
   size parameter nudged by d and by 2d (d = 5 % of its value, at least 1). Integers, booleans, text that is not a
   length and Metal placement options (pos_x, chip...) are not tried; at most 24 parameters are.
2. The base build becomes the definition (definition()): one polygon per piece, its ports as pins.
3. Each nudged parameter whose builds move every corner and pin in proportion (the 2d move twice the d move) is
   *inherited*: an exposed parameter of the definition, and every coordinate a formula in it ('length', 'width/2',
   '5 + cross_width/2 + claw_length'). Up to 0.1 um off proportion it is still inherited but noted as *approximate*.
   Otherwise it is left out with the reason: it changes which corners the drawing has, it does not move the drawing in
   proportion, it does not change the drawing, or the component cannot be built with it changed.
4. With more than one inherited, one more build nudges them all together: if the moves do not add up, a note says
   the parameters act on each other.
5. A Metal qubit's connection pads (pad_defaults with connector_location: a cross; loc_W / loc_H: a pocket) become an
   attachment 'connection_pads' with option pad_sides: the first pad is drawn once; built without pads and with the pad
   at each other place, each place where the pad is the drawn one turned about the center becomes a side. The pad's
   sizes are each side's own values. Notes explain what could not be done.

The stand-in engine knows three components: 'bar' (gdswell, a rectangle of length x width with a port at its end),
'odd' (gdswell, one parameter of each kind of behavior) and 'Cross' (Qiskit Metal, a square body with claws).
"""
import math

import numpy as np
import pytest
from shapely.geometry import Polygon
from shapely.ops import unary_union

from backend.services.layout import manager
from backend.services.sketch import from_library as fl
from backend.services.sketch import model


def rect(x0, y0, x1, y1):
    return [[x0, y0], [x1, y0], [x1, y1], [x0, y1], [x0, y0]]


def turned(pts, deg):
    c, s = round(math.cos(math.radians(deg))), round(math.sin(math.radians(deg)))
    return [[c * x - s * y, s * x + c * y] for x, y in pts]


def um(v):
    return float(str(v).replace('um', ''))


PAD_DEFAULTS = {'connector_location': '0', 'claw_length': '30um', 'claw_width': '10um'}
LIBRARY = {
    'gdswell': [
        {'name': 'bar', 'params': [{'name': 'length', 'type': 'number', 'default': 100.0},
                                   {'name': 'width', 'type': 'number', 'default': 10.0},
                                   {'name': 'angle', 'type': 'number', 'default': 0.0},
                                   {'name': 'n', 'type': 'integer', 'default': 3}]},
        {'name': 'odd', 'params': [{'name': 'sides', 'type': 'number', 'default': 6.0},
                                   {'name': 's', 'type': 'number', 'default': 10.0},
                                   {'name': 'q', 'type': 'number', 'default': 10.0},
                                   {'name': 'a', 'type': 'number', 'default': 10.0},
                                   {'name': 'b', 'type': 'number', 'default': 10.0},
                                   {'name': 'fragile', 'type': 'number', 'default': 5.0}]},
        {'name': 'many', 'params': [{'name': f'p{i}', 'type': 'number', 'default': 10.0} for i in range(30)]},
    ],
    'metal': [
        {'name': 'Cross', 'params': [{'name': 'cross_width', 'type': 'string', 'default': '20um'},
                                     {'name': 'pos_x', 'type': 'string', 'default': '0um'},
                                     {'name': 'quirk', 'type': 'string', 'default': 'none'},
                                     {'name': 'connection_pads', 'type': 'json', 'default': {'a': {'connector_location': '180'}},
                                      'pad_defaults': PAD_DEFAULTS}]},
    ]}
# connector_location -> the direction the claw points (the cross's convention: 0 is west)
DIRECTION = {'0': 180, '90': 90, '180': 0, '270': 270}


def draw(component, p):
    """([(rings in um, subtract)], [port in um]) of a component at the origin, or an error text."""
    if component == 'bar':
        length, width = p.get('length', 100.0), p.get('width', 10.0)
        return [([rect(0, 0, length, width)], False)], [{'name': 'out', 'x': length, 'y': width / 2, 'angle': 0, 'width': width}]
    if component == 'many':
        return [([rect(0, 0, p.get('p0', 10.0), 10)], False)], []
    if component == 'odd':
        if p.get('fragile', 5.0) != 5.0:
            return 'fragile cannot change'
        n = int(p.get('sides', 6.0))  # the number of corners follows 'sides'
        hexagon = [[100 + 5 * math.cos(2 * math.pi * k / n), 5 * math.sin(2 * math.pi * k / n)] for k in range(n)]
        s, q = p.get('s', 10.0), p.get('q', 10.0)
        ab = p.get('a', 10.0) * p.get('b', 10.0) / 10  # a and b act on each other
        return [([hexagon + hexagon[:1]], False),
                ([rect(-50, 0, -50 + s * s, 10)], False),          # s: far from proportional
                ([rect(-50, 50, -50 + 0.01 * q * q, 60)], False),  # q: nearly proportional
                ([rect(-50, 100, -50 + ab, 110)], True)], []
    if component == 'Cross':
        quirk = p.get('quirk', 'none')
        cw = um(p.get('cross_width', '20um'))
        shapes, ports = [([rect(-cw / 2, -cw / 2, cw / 2, cw / 2)], False)], []
        pads = p.get('connection_pads', {})
        if not pads and quirk == 'needs_a_pad':
            return 'a cross needs a pad'
        for name, own in pads.items():
            m = {**PAD_DEFAULTS, **own}
            length, width = um(m['claw_length']), um(m['claw_width'])
            where = str(m['connector_location'])
            if quirk == 'long_south' and where == '270':
                length += 7  # the library draws the south claw differently
            start = 0 if quirk == 'touching' else cw / 2 + 5
            direction = DIRECTION[where]
            shapes.append(([turned(rect(start, -width / 2, cw / 2 + 5 + length, width / 2), direction)], False))
            tip = turned([[cw / 2 + 5 + length, 0]], direction)[0]
            ports.append({'name': name, 'x': tip[0], 'y': tip[1], 'angle': direction, 'width': width})
        return shapes, ports
    raise AssertionError(component)


class FakeManager:
    def __init__(self):
        self.docs = []

    def library(self, tool):
        return LIBRARY[tool]

    def build(self, doc):
        self.docs.append(doc)
        out = {'design': {'shapes': []}, 'instances': {}, 'errors': {}}
        for inst in doc['instances']:
            got = draw(inst['component'], inst['params'])
            if isinstance(got, str):
                out['errors'][inst['id']] = got
                continue
            shapes, ports = got
            dx = inst['x']  # mm
            for rings, subtract in shapes:
                out['design']['shapes'].append({'component': inst['id'], 'subtract': subtract, 'helper': False, 'polygons': [
                    [[[x / 1000 + dx, y / 1000] for x, y in ring] for ring in rings]]})
            out['instances'][inst['id']] = {'ports': [{**q, 'x': q['x'] / 1000 + dx, 'y': q['y'] / 1000, 'width': q['width'] / 1000}
                                                      for q in ports]}
        return out


@pytest.fixture
def engine(monkeypatch):
    fake = FakeManager()
    monkeypatch.setattr(manager, 'library', fake.library)
    monkeypatch.setattr(manager, 'build', fake.build)
    return fake


def metal_area(defn, params=None):
    ev = model.evaluate(defn, params)
    return unary_union([Polygon(s['polygon']) for s in ev['shapes'] if s['layer'] == 'metal' and 'polygon' in s]).area


# --- inheriting sizes -------------------------------------------------------------------------------------------------

def test_sizes_that_move_the_drawing_in_proportion_become_parameters_and_formulas(engine):
    res = fl.from_library('gdswell', 'bar')
    d = res['definition']
    assert [(p['name'], p['value'], p['unit'], p['exposed'], p['label']) for p in d['params']] == [
        ('length', 100.0, 'um', True, 'bar length'), ('width', 10.0, 'um', True, 'bar width')]
    assert [(q['x'], q['y']) for q in d['shapes'][0]['points']] == [('0', '0'), ('length', '0'), ('length', 'width'), ('0', 'width')]
    assert d['pins'] == [{'name': 'out', 'x': 'length', 'y': 'width/2', 'angle': '0', 'width': 'width'}]
    assert res['warnings'] == ['Inherited 2 parameters of bar: length, width.',
                               'Not inherited: angle (does not change the drawing).']


def test_the_inherited_parameters_redraw_the_component_as_the_library_would(engine):
    d = fl.from_library('gdswell', 'bar')['definition']
    ev = model.evaluate(d, {'length': 250, 'width': 4})
    assert Polygon(ev['shapes'][0]['polygon']).bounds == pytest.approx((0, 0, 250, 4))
    assert (ev['pins'][0]['x'], ev['pins'][0]['y']) == pytest.approx((250, 2))


def test_the_variants_are_built_side_by_side_in_one_document(engine):
    fl.from_library('gdswell', 'bar')
    doc = engine.docs[0]
    # the base and, for length, width and angle, a build nudged by d and by 2d (the integer n is not tried)
    assert [i['id'] for i in doc['instances']] == [fl.INSTANCE] + [f'{fl.INSTANCE}_{i}' for i in range(1, 7)]
    assert [i['x'] for i in doc['instances']] == [i * fl.SPACING_MM for i in range(7)]
    assert [i['params'] for i in doc['instances'][1:3]] == [{'length': 105.0}, {'length': 110.0}]  # d = 5 %
    assert doc['instances'][5]['params'] == {'angle': 1.0}  # d is at least 1
    # two inherited: one more build with both nudged together checks they add up
    assert engine.docs[1]['instances'][0]['params'] == {'length': 105.0, 'width': 11.0}


def test_each_reason_a_parameter_is_left_out(engine):
    res = fl.from_library('gdswell', 'odd')
    assert [p['name'] for p in res['definition']['params']] == ['q', 'a', 'b']
    notes = res['warnings']
    assert notes[0] == 'Inherited 3 parameters of odd: q, a, b.'
    assert notes[-1] == ('Not inherited: sides (changes which corners the drawing has); s (does not move the drawing in '
                         'proportion (off by 1 um)); fragile (the component cannot be built with it changed).')


def test_a_nearly_proportional_parameter_is_inherited_and_said_to_be_approximate(engine):
    res = fl.from_library('gdswell', 'odd')
    assert any(n.startswith('Approximate: q (a corner where curves meet is up to 0.01 um off for a 1 um change')
               for n in res['warnings'])
    xs = {q['x'] for s in res['definition']['shapes'] for q in s['points']}
    assert '-51.1 + 0.21*q' in xs  # the slope at q = 10, with its constant: -50 + 1 at the value


def test_parameters_that_act_on_each_other_are_noted(engine):
    notes = fl.from_library('gdswell', 'odd')['warnings']
    assert any(n.startswith('The inherited parameters act on each other a little (up to 0.1 um when all change)') for n in notes)


def test_only_the_first_24_size_parameters_are_tried(engine):
    res = fl.from_library('gdswell', 'many')
    assert 'Only the first 24 of its 30 size parameters were tried.' in res['warnings']
    assert len(engine.docs[0]['instances']) == 1 + 2 * 24


def test_a_component_not_in_the_library_is_refused(engine):
    with pytest.raises(model.SketchError, match='ghost could not be built: it is not in the gdswell library'):
        fl.from_library('gdswell', 'ghost')


# --- connection pads ---------------------------------------------------------------------------------------------------

def test_a_cross_claw_becomes_an_attachment_with_a_side_per_arm(engine):
    res = fl.from_library('metal', 'Cross')
    d = res['definition']
    attach = next(s for s in d['shapes'] if s['kind'] == 'attach')
    assert (attach['name'], attach['option'], attach['pins'], attach['own']) == (
        'connection_pads', 'pad_sides', ['a'], ['claw_length', 'claw_width'])
    # the pad was on the east arm (connector_location 180): east first, as drawn; the others turned about the center
    assert [(s['name'], s['angle'], s['on']) for s in attach['sites']] == [
        ('east', '0', True), ('west', '180', False), ('north', '90', False), ('south', '270', False)]
    assert all(s['values'] == {'claw_length': 30.0, 'claw_width': 10.0} for s in attach['sites'][1:])
    assert res['warnings'][0] == ('The connection pad is an attachment: placed copies can have it on east, west, north, south '
                                  '(pad_sides; on by default: east), each with sizes of its own (claw_length, claw_width).')
    assert 'Inherited 3 parameters of Cross: cross_width, claw_length, claw_width.' in res['warnings']


def test_the_pad_builds_and_size_formulas_use_the_pads_sizes(engine):
    fl.from_library('metal', 'Cross')
    params = [i['params'] for i in engine.docs[0]['instances']]
    assert {'cross_width': '21um', 'connection_pads': {'a': {'connector_location': '180'}}} in params
    assert {'connection_pads': {'a': {'connector_location': '180', 'claw_length': '31.5um'}}} in params
    assert {'connection_pads': {}} in params  # built without pads, to tell the pad from the rest
    assert {'connection_pads': {'a': {'connector_location': '90'}}} in params  # and with the pad at each other place


def test_the_pad_is_on_every_arm_its_option_names(engine):
    d = fl.from_library('metal', 'Cross')['definition']
    body = 20 * 20
    claw = 30 * 10
    assert metal_area(d) == pytest.approx(body + claw)
    ev = model.evaluate(d)
    attach = next(s for s in ev['shapes'] if s['kind'] == 'attach')
    assert [s['name'] for s in attach['sites']] == ['east', 'west', 'north', 'south']


def test_a_place_the_library_draws_differently_is_left_out(engine):
    res = fl.from_library('metal', 'Cross', {'quirk': 'long_south'})
    attach = next(s for s in res['definition']['shapes'] if s['kind'] == 'attach')
    assert [s['name'] for s in attach['sites']] == ['east', 'west', 'north']
    assert 'It could not be put on south: the library draws it differently there.' in res['warnings']


def test_pads_that_cannot_be_left_out_stay_as_drawn(engine):
    res = fl.from_library('metal', 'Cross', {'quirk': 'needs_a_pad'})
    assert not any(s['kind'] == 'attach' for s in res['definition']['shapes'])
    assert 'The connection pads stay as drawn: the component could not be built without them.' in res['warnings']


def test_a_pad_joined_to_the_body_stays_as_drawn(engine):
    res = fl.from_library('metal', 'Cross', {'quirk': 'touching'})
    assert not any(s['kind'] == 'attach' for s in res['definition']['shapes'])
    assert 'The connection pads stay as drawn: the pad cannot be told apart from the rest of the drawing.' in res['warnings']


def test_a_cross_asked_without_pads_is_built_without_and_says_how_to_have_them(engine):
    res = fl.from_library('metal', 'Cross', {'connection_pads': {}})
    assert not any(s['kind'] == 'attach' for s in res['definition']['shapes'])
    assert res['warnings'][0] == 'It has no connection pads: add one in From library to have them as sides of the component.'
    assert metal_area(res['definition']) == pytest.approx(400)


def test_the_first_pad_without_a_location_is_at_the_classs_first_place(engine):
    res = fl.from_library('metal', 'Cross', {'connection_pads': {'c': {}}})  # the default location, '0': west
    attach = next(s for s in res['definition']['shapes'] if s['kind'] == 'attach')
    assert (attach['sites'][0]['name'], attach['sites'][0]['angle'], attach['sites'][0]['on']) == ('west', '0', True)
    assert [s['name'] for s in attach['sites']] == ['west', 'north', 'east', 'south']


# --- the pieces of definition() and fit() -----------------------------------------------------------------------------

def test_a_drawing_with_very_many_corners_warns_that_the_builder_may_be_slow():
    n = fl.MAX_POINTS + 100
    # a star: corners alternately 100 and 90 um from the middle, so simplifying keeps every one
    ring = [[(0.1 if k % 2 else 0.09) * math.cos(2 * math.pi * k / n), (0.1 if k % 2 else 0.09) * math.sin(2 * math.pi * k / n)]
            for k in range(n)]
    built = {'design': {'shapes': [{'component': fl.INSTANCE, 'polygons': [[ring + ring[:1]]]}]},
             'instances': {fl.INSTANCE: {'ports': []}}, 'errors': {}}
    warnings = fl.definition('gdswell', 'disc', built)['warnings']
    assert any('the builder may be slow with it' in w for w in warnings)


def test_rings_with_fewer_than_four_points_are_skipped():
    assert fl._pieces([[[(0, 0), (1, 0), (0, 0)]], [], [rect(0, 0, 0.01, 0.01)]])[0].area == pytest.approx(100)


def test_a_drawn_only_part_with_a_corner_more_or_less_moves_as_a_whole():
    sq = Polygon([(0, 0), (10, 0), (10, 10), (0, 10)])
    base = {'pieces': [('helper', sq)], 'ports': []}

    def moved(dx):  # the same part, shifted, with one corner more
        return {'pieces': [('helper', Polygon([(dx, 0), (dx + 5, 0), (dx + 10, 0), (dx + 10, 10), (dx, 10)]))], 'ports': []}

    cand = {'name': 'w', 'value': 10.0, 'unit': 'um', 'label': 'w'}  # d = 1
    slopes, left_out, _, _ = fl.fit(base, {('w', 1): moved(1.0), ('w', 2): moved(2.0)}, [cand])
    assert left_out == {}
    corner_slopes = slopes['w'][0][0]
    assert np.allclose(corner_slopes[:, 0], 1.0) and np.allclose(corner_slopes[:, 1], 0.0)


def test_a_part_that_vanishes_in_a_variant_leaves_the_parameter_out():
    sq = Polygon([(0, 0), (10, 0), (10, 10), (0, 10)])
    base = {'pieces': [('helper', sq)], 'ports': []}
    gone = {'pieces': [], 'ports': []}
    cand = {'name': 'w', 'value': 10.0, 'unit': 'um', 'label': 'w'}
    _, left_out, _, _ = fl.fit(base, {('w', 1): gone, ('w', 2): gone}, [cand])
    assert left_out == {'w': 'changes which corners the drawing has'}


def test_pins_that_change_names_leave_the_parameter_out():
    sq = Polygon([(0, 0), (10, 0), (10, 10), (0, 10)])
    port = {'name': 'a', 'x': 0.0, 'y': 0.0, 'angle': 0.0, 'width': 1.0}
    base = {'pieces': [('metal', sq)], 'ports': [port]}
    other = {'pieces': [('metal', sq)], 'ports': [{**port, 'name': 'b'}]}
    cand = {'name': 'w', 'value': 10.0, 'unit': 'um', 'label': 'w'}
    _, left_out, _, _ = fl.fit(base, {('w', 1): other, ('w', 2): other}, [cand])
    assert left_out == {'w': 'changes which corners the drawing has'}


@pytest.mark.parametrize('name, target, taken, expected', [
    ('pad-width', 'metal', set(), 'pad_width'),
    ('2nd', 'metal', set(), 'p_2nd'),
    ('layer', 'gdswell', set(), 'layer_'),  # a cell has its own layer argument
    ('layer', 'metal', set(), 'layer'),
    ('w', 'metal', {'w'}, 'w_'),
    ('pts', 'metal', set(), 'pts_'),  # a name the generated class uses itself
    ('___', 'metal', set(), 'param'),
])
def test_parameter_names_are_made_valid_and_unique(name, target, taken, expected):
    assert fl._param_name(name, target, set(taken)) == expected


def test_a_pocket_pads_places_are_its_corners():
    spec = [{'name': 'connection_pads', 'pad_defaults': {'loc_W': '+1', 'loc_H': '+1', 'pad_width': '125um'}}]
    defaults, places = fl._pad_places('metal', spec)
    assert [n for n, _ in places] == ['ne', 'nw', 'sw', 'se']
    assert fl._where({'loc_W': '-1', 'loc_H': -1}, defaults, places) == 'sw'
    assert fl._where({'loc_W': 'left'}, defaults, places) is None
    assert fl._pad_places('gdswell', spec) is None
    assert fl._pad_places('metal', [{'name': 'connection_pads', 'pad_defaults': {'other': 1}}]) is None
