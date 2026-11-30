"""A Component Builder definition started from a library component (services/sketch/from_library.py): the component's
geometry as builder polygons - no holes, on the metal / gap / helper layer - and its ports as pins."""
import pytest
from shapely.geometry import Polygon
from shapely.ops import unary_union

from backend.services.sketch import from_library as fl
from backend.services.sketch import model

INST = fl.INSTANCE


def square(x0, y0, x1, y1):
    return [[x0, y0], [x1, y0], [x1, y1], [x0, y1], [x0, y0]]


def built(shapes, ports=(), errors=None):
    return {'design': {'shapes': shapes}, 'instances': {INST: {'ports': list(ports)}}, 'errors': errors or {}}


def shape(polygons, subtract=False, helper=False, kind='poly', component=INST):
    return {'component': component, 'kind': kind, 'subtract': subtract, 'helper': helper, 'polygons': polygons}


def area(defn, layer):
    ev = model.evaluate(defn)
    return unary_union([Polygon(s['polygon']) for s in ev['shapes'] if s['layer'] == layer]).area


def test_a_ring_comes_in_as_pieces_without_holes_covering_the_same_area():
    ring = [square(-0.1, -0.1, 0.1, 0.1), square(-0.05, -0.05, 0.05, 0.05)[::-1]]  # mm: a 200 um square with a 100 um hole
    r = fl.definition('gdswell', 'ring', built([shape([ring])]))
    d = r['definition']
    assert len(d['shapes']) >= 2 and all(s['layer'] == 'metal' and s['kind'] == 'polygon' for s in d['shapes'])
    assert area(d, 'metal') == pytest.approx(200 * 200 - 100 * 100)
    assert model.evaluate(d)['ok']


def test_layers_junctions_pins_name_and_tool():
    shapes = [shape([[square(0, 0, 0.1, 0.05)]]), shape([[square(-0.05, -0.05, 0.15, 0.1)]], subtract=True),
              shape([[square(0.1, 0, 0.11, 0.01)]], kind='junction'), shape([[square(1, 1, 2, 2)]], component='other')]
    ports = [{'name': 'a', 'x': 0.1, 'y': 0.025, 'angle': 0, 'width': 0.01}, {'name': '1', 'x': 0, 'y': 0.025, 'angle': 180, 'width': 0.01},
             {'name': 'a b', 'x': 0, 'y': 0, 'angle': 270, 'width': 0}]
    r = fl.definition('metal', 'TransmonPocket', built(shapes, ports), {'pad_gap': '30um'}, 'Qiskit Metal')
    d = r['definition']
    assert (d['name'], d['target']) == ('TransmonPocketCustom', 'metal')
    assert d['description'] == 'Started from Qiskit Metal TransmonPocket (pad_gap=30um).'
    assert [(s['name'], s['layer']) for s in d['shapes']] == [('metal1', 'metal'), ('gap1', 'gap'), ('helper1', 'helper')]
    assert d['shapes'][0]['points'][0] == {'id': 'p1', 'x': '0', 'y': '0', 'fillet': '0', 'chamfer': '0'}
    assert [(p['name'], p['x'], p['y'], p['angle'], p['width']) for p in d['pins']] == [
        ('a', '100', '25', '0', '10'), ('pin_1', '0', '25', '180', '10'), ('a_b', '0', '0', '270', '0.001')]
    assert any('helper layer' in w for w in r['warnings'])
    assert area(d, 'metal') == pytest.approx(100 * 50)


def test_names_and_tools():
    assert fl.class_name('double_pad_transmon') == 'DoublePadTransmonCustom'
    assert fl.class_name('3d_thing') == 'C3dThingCustom'
    empty = built([shape([[square(0, 0, 0.01, 0.01)]])])
    assert fl.definition('gdsfactory', 'x', empty)['definition']['target'] == 'gdsfactory'
    assert fl.definition('devicelayout', 'x', empty)['definition']['target'] == 'metal'  # the builder makes no Julia


def test_nothing_drawn_or_a_failed_build_says_so():
    with pytest.raises(model.SketchError, match='draws nothing'):
        fl.definition('gdswell', 'blank', built([]))
    with pytest.raises(model.SketchError, match='could not be built: boom'):
        fl.definition('gdswell', 'bad', built([], errors={INST: 'boom'}))


def test_formulas_read_like_hand_written_ones():
    assert fl.formula(-227.5, {'pad_width': (-0.5, 455.0)}) == '-pad_width/2'
    assert fl.formula(-102.5, {'pad_gap': (-0.5, 15.0), 'pad_height': (-1.0, 95.0)}) == '-pad_gap/2 - pad_height'
    assert fl.formula(5.0, {'w': (0.0, 10.0)}) == '5'
    assert fl.formula(26.0, {'w': (1.0, 10.0)}) == '16 + w'
    assert fl.formula(13.0, {'w': (1.3, 10.0)}) == '1.3*w'
    assert fl.formula(0.0, {}) == '0'


def test_which_parameters_can_be_inherited():
    metal = [{'name': 'pad_width', 'type': 'string', 'default': '455um'}, {'name': 'pos_x', 'type': 'string', 'default': '0um'},
             {'name': 'gap', 'type': 'string', 'default': '0.03mm'}, {'name': 'chip', 'type': 'string', 'default': 'main'},
             {'name': 'cpw', 'type': 'string', 'default': 'cpw_width'}, {'name': 'connection_pads', 'type': 'json', 'default': {}}]
    got = fl.inheritable('metal', metal, {'pad_width': '500um'})
    assert [(c['name'], c['value'], c['unit']) for c in got] == [('pad_width', 500.0, 'um'), ('gap', 30.0, 'um')]
    assert got[0]['set']({'x': 1}, 12.5) == {'x': 1, 'pad_width': '12.5um'}
    cells = [{'name': 'pad_size', 'type': 'pair', 'default': [250.0, 400.0]}, {'name': 'n', 'type': 'integer', 'default': 3},
             {'name': 'angle', 'type': 'number', 'default': 90.0}, {'name': 'flag', 'type': 'boolean', 'default': True}]
    got = fl.inheritable('gdswell', cells)
    assert [(c['name'], c['value'], c['unit']) for c in got] == [('pad_size_1', 250.0, 'um'), ('pad_size_2', 400.0, 'um'), ('angle', 90.0, '')]
    both = got[1]['set'](got[0]['set']({}, 260.0), 410.0)
    assert both == {'pad_size': [260.0, 410.0]}
