"""The Component Builder's definition and its evaluation (services/sketch/model.py).

Rules: names are identifiers that do not clash with the language, Python builtins or the generated code; ids are s<n> /
p<n> / k<n> and unique; a constraint *replaces* the formula of the coordinate it drives, and a coordinate can be driven
once; formulas may use parameters and other points (p3x, p3y), must not depend on themselves, and a problem in one
formula is reported for that item while everything independent of it is still evaluated.
"""
import copy
import json
import math
import os
from pathlib import Path

import pytest

from backend.services.sketch import model
from backend.services.sketch.model import SketchError
from backend.tests import sketch_cases as cases

GOLDEN = Path(__file__).resolve().parents[1] / 'fixtures' / 'sketch_golden.json'


def norm(d):
    return model.normalize(copy.deepcopy(d))


def ev(d, overrides=None):
    return model.evaluate(norm(d), overrides)


# --- structure ----------------------------------------------------------------------------------------------

def test_normalize_fills_defaults_and_keeps_formulas_as_text():
    d = norm(cases.base('Tiny', params=[{'name': 'w', 'value': 5, 'exposed': True}],
                        shapes=[{'id': 's1', 'kind': 'polygon', 'points': [cases.pt('p1', 0, 0), cases.pt('p2', 'w', 0), cases.pt('p3', 0, 7.5)]}]))
    assert d['settings'] == {'arc_resolution': 8, 'circle_segments': 64}
    assert d['params'][0] == {'name': 'w', 'value': 5, 'unit': 'um', 'exposed': True, 'label': '', 'metal_default': None}
    assert d['shapes'][0]['name'] == 's1' and d['shapes'][0]['layer'] == 'metal'
    assert [p['x'] for p in d['shapes'][0]['points']] == ['0', 'w', '0'] and d['shapes'][0]['points'][2]['y'] == '7.5'


@pytest.mark.parametrize('name', ['', '1abc', 'has space', 'a-b', '_hidden', 'def', 'p1x', 'sqrt', 'pi', 'print', 'len', 'U', 'math', 'zip'])
def test_bad_or_clashing_parameter_names(name):
    with pytest.raises(SketchError):
        norm(cases.base(params=[{'name': name, 'value': 1}]))


@pytest.mark.parametrize('name', ['', '2x', 'a b', 'QComponent', 'p', 'U', 'dict'])
def test_bad_component_names(name):
    with pytest.raises(SketchError):
        norm(cases.base(name=name))


def test_exposed_parameters_must_be_plain_numbers_but_derived_ones_may_be_formulas():
    with pytest.raises(SketchError, match='plain number'):
        norm(cases.base(params=[{'name': 'a', 'value': 'b*2', 'exposed': True}]))
    assert norm(cases.base(params=[{'name': 'a', 'value': 'b*2', 'exposed': False}, {'name': 'b', 'value': 1}]))


def test_unit_must_be_um_or_unitless():
    with pytest.raises(SketchError, match='unit'):
        norm(cases.base(params=[{'name': 'a', 'value': 1, 'unit': 'mm'}]))


@pytest.mark.parametrize('mutate, message', [
    (lambda d: d['params'].append(dict(d['params'][0])), 'Duplicate parameter'),
    (lambda d: d['shapes'].append(copy.deepcopy(d['shapes'][0])), 'must be s<number> and unique'),
    (lambda d: d['shapes'][0].update(kind='blob'), 'kind'),
    (lambda d: d['shapes'][0].update(layer='copper'), 'layer'),
    (lambda d: d['shapes'][0].update(points=d['shapes'][0]['points'][:2]), 'at least 3'),
    (lambda d: d['shapes'][0]['points'][1].update(id='p1'), 'unique across'),
    (lambda d: d['shapes'][0]['points'][1].update(id='q9'), 'p<number>'),
])
def test_structural_errors(mutate, message):
    d = cases.rounded_rect()
    mutate(d)
    with pytest.raises(SketchError, match=message):
        norm(d)


def test_duplicate_shape_and_pin_names():
    d = cases.circle_and_path()
    d['shapes'][1]['name'] = d['shapes'][0]['name']
    with pytest.raises(SketchError, match='Duplicate shape name'):
        norm(d)
    d = cases.circle_and_path()
    d['pins'].append(dict(d['pins'][0]))
    with pytest.raises(SketchError, match='Duplicate pin'):
        norm(d)


def test_settings_are_clamped():
    d = norm(cases.base(settings={'arc_resolution': 999, 'circle_segments': 1}))
    assert d['settings'] == {'arc_resolution': 64, 'circle_segments': 8}


@pytest.mark.parametrize('constraint, message', [
    ({'id': 'k1', 'type': 'wiggly', 'a': 'p1', 'b': 'p2'}, 'type'),
    ({'id': 'k1', 'type': 'horizontal', 'a': 'p1', 'b': 'p99'}, 'unknown point'),
    ({'id': 'k1', 'type': 'horizontal', 'a': 'p1', 'b': 'p1'}, 'two different points'),
    ({'id': 'x1', 'type': 'horizontal', 'a': 'p1', 'b': 'p2'}, 'k<number>'),
    ({'id': 'k1', 'type': 'symmetric', 'a': 'p1', 'b': 'p2', 'axis': 'z'}, 'axis'),
    ({'id': 'k1', 'type': 'distance', 'a': 'p1', 'b': 'p2', 'axis': 'q'}, 'axis'),
])
def test_constraint_errors(constraint, message):
    d = cases.rounded_rect()
    d['constraints'] = [constraint]
    with pytest.raises(SketchError, match=message):
        norm(d)


def test_a_coordinate_can_be_driven_only_once():
    d = cases.rounded_rect()
    d['constraints'] = [{'id': 'k1', 'type': 'horizontal', 'a': 'p1', 'b': 'p2'}, {'id': 'k2', 'type': 'coincident', 'a': 'p3', 'b': 'p2'}]
    with pytest.raises(SketchError, match='already driven'):
        norm(d)
    d['constraints'][1] = {'id': 'k2', 'type': 'vertical', 'a': 'p3', 'b': 'p2'}  # the other axis is fine
    assert norm(d)


def test_a_distance_that_keeps_its_middle_drives_both_ends():
    d = cases.centered_stub()
    ev = model.evaluate(d)
    assert ev['points']['p2'][1] == pytest.approx(-45) and ev['points']['p3'][1] == pytest.approx(55)
    assert (ev['points']['p2'][1] + ev['points']['p3'][1]) / 2 == pytest.approx(5)  # the middle stays at y = 5
    assert model.evaluate(d, {'stub_h': 40})['points']['p3'][1] == pytest.approx(25)
    # so neither end can be driven by anything else
    d['constraints'][0] = {'id': 'k1', 'type': 'horizontal', 'a': 'p1', 'b': 'p2'}
    with pytest.raises(SketchError, match='already driven'):
        norm(d)


def test_fixed_drives_nothing():
    d = cases.rounded_rect()
    d['constraints'] = [{'id': 'k1', 'type': 'fixed', 'a': 'p1'}, {'id': 'k2', 'type': 'fixed', 'a': 'p1'}]
    assert norm(d)


# --- evaluation ---------------------------------------------------------------------------------------------

def test_formulas_use_parameters_and_overrides_replace_them():
    d = cases.rounded_rect()
    r = ev(d)
    assert r['ok'] and r['params'] == {'h': 60.0, 'w': 100.0}
    xs = [p[0] for p in r['shapes'][0]['polygon']]
    assert min(xs) == pytest.approx(-50) and max(xs) == pytest.approx(50)
    wide = ev(d, {'w': 200})
    assert max(p[0] for p in wide['shapes'][0]['polygon']) == pytest.approx(100) and wide['params']['w'] == 200


def test_derived_parameters_follow_the_ones_they_use():
    r = ev(cases.constrained())
    assert r['params']['half'] == 12.5
    assert ev(cases.constrained(), {'gap': 40})['params']['half'] == 20


def test_constraints_drive_coordinates():
    r = ev(cases.constrained())
    p = r['points']
    assert p['p1'] == [-40, -20]
    assert p['p2'] == pytest.approx([40, -20])  # symmetric about x = 0
    assert p['p3'][1] == pytest.approx(p['p2'][1])  # horizontal: same y as p2 (its x stays its own: 0)
    assert p['p3'][0] == 0
    assert p['p4'][1] == pytest.approx(p['p3'][1] + 12.5)  # distance in y = half
    assert (p['p5'][0] - p['p4'][0], p['p5'][1] - p['p4'][1]) == pytest.approx((25 * math.cos(math.radians(30)), 25 * math.sin(math.radians(30))))


def upright_with_length(**length):
    """p2 held upright above p1 by a vertical, and a length between them that sets only what is left: p2's y."""
    return cases.base('Upright', params=[{'name': 'L', 'value': 50, 'unit': 'um', 'exposed': True}],
                      shapes=[{'id': 's1', 'kind': 'polygon', 'points': [cases.pt('p1', 20, 5), cases.pt('p2', 99, 99), cases.pt('p3', 0, 0)]}],
                      constraints=[{'id': 'k1', 'type': 'vertical', 'a': 'p1', 'b': 'p2'},
                                   {'id': 'k2', 'type': 'length', 'a': 'p1', 'b': 'p2', 'value': 'L', 'axis': 'y', **length}])


def test_a_length_with_a_vertical_sets_only_the_free_coordinate():
    p = ev(upright_with_length(dir='1'))['points']
    assert p['p2'] == pytest.approx([20, 55])  # upright above p1 and 50 from it
    assert ev(upright_with_length(dir='-1'))['points']['p2'] == pytest.approx([20, -45])
    assert ev(upright_with_length(), {'L': 80})['points']['p2'] == pytest.approx([20, 85])  # dir defaults to 1
    assert model.binding_targets(norm(upright_with_length())['constraints'][1]) == [('p2', 'y')]
    with pytest.raises(SketchError, match='length axis'):
        norm(upright_with_length(axis='z'))
    with pytest.raises(SketchError, match='length dir'):
        norm(upright_with_length(dir='2'))
    full = upright_with_length()
    del full['constraints'][1]['axis']  # a length that sets x and y as well: x is driven twice
    with pytest.raises(SketchError, match='p2.x is already driven'):
        norm(full)


def test_a_length_with_a_vertical_generates_code_that_gives_the_same_point():
    from backend.services.sketch import codegen_metal
    src = codegen_metal.generate(upright_with_length(dir='-1'))
    assert 'sqrt' in src
    compile(src, 'upright.py', 'exec')


def test_each_constraint_type_gives_its_formula():
    base = cases.base(shapes=[{'id': 's1', 'kind': 'polygon', 'points': [cases.pt('p1', 10, 20), cases.pt('p2', 99, 99), cases.pt('p3', 0, 0)]}])

    def pts(c):
        d = copy.deepcopy(base)
        d['constraints'] = [c]
        return ev(d)['points']

    assert pts({'id': 'k1', 'type': 'horizontal', 'a': 'p1', 'b': 'p2'})['p2'] == [99, 20]
    assert pts({'id': 'k1', 'type': 'vertical', 'a': 'p1', 'b': 'p2'})['p2'] == [10, 99]
    assert pts({'id': 'k1', 'type': 'coincident', 'a': 'p1', 'b': 'p2'})['p2'] == [10, 20]
    assert pts({'id': 'k1', 'type': 'symmetric', 'a': 'p1', 'b': 'p2', 'axis': 'y', 'about': '5'})['p2'] == [0, 20]
    assert pts({'id': 'k1', 'type': 'symmetric', 'a': 'p1', 'b': 'p2', 'axis': 'x', 'about': '0'})['p2'] == [10, -20]
    assert pts({'id': 'k1', 'type': 'distance', 'a': 'p1', 'b': 'p2', 'axis': 'x', 'value': '-4'})['p2'] == [6, 99]
    assert pts({'id': 'k1', 'type': 'length', 'a': 'p1', 'b': 'p2', 'value': '10', 'angle': '90'})['p2'] == pytest.approx([10, 30])


def test_a_formula_can_refer_to_another_points_coordinates():
    d = cases.base(shapes=[{'id': 's1', 'kind': 'polygon', 'points': [cases.pt('p1', 3, 4), cases.pt('p2', 'p1x * 2', 'p1y + p2x'), cases.pt('p3', 0, 0)]}])
    assert ev(d)['points']['p2'] == [6, 10]


def test_a_formula_that_depends_on_itself_is_reported_and_the_rest_still_evaluates():
    d = cases.base(params=[{'name': 'a', 'value': 'b + 1'}, {'name': 'b', 'value': 'a + 1'}, {'name': 'ok', 'value': 7}],
                   shapes=[{'id': 's1', 'name': 'good', 'kind': 'circle', 'cx': '0', 'cy': '0', 'r': 'ok'},
                           {'id': 's2', 'name': 'bad', 'kind': 'circle', 'cx': 'a', 'cy': '0', 'r': '1'}])
    r = ev(d)
    assert not r['ok'] and r['params']['ok'] == 7 and r['params']['a'] is None
    assert [s['name'] for s in r['shapes']] == ['good']
    assert any('depends on itself' in e['message'] for e in r['errors'])


def test_a_formula_with_two_unknown_names_reports_the_last_alphabetically():
    r = ev(cases.unknown_names())
    assert not r['ok'] and [e['message'] for e in r['errors']] == ['Unknown name "foo"']


@pytest.mark.parametrize('formula, message', [('1 +', 'Cannot read'), ('nope * 2', 'Unknown name "nope"'), ('1 / 0', 'Division by zero'),
                                              ('open("x")', 'not a function')])
def test_formula_errors_name_the_item(formula, message):
    d = cases.circle_and_path()
    d['shapes'][0]['cx'] = formula
    r = ev(d)
    assert not r['ok']
    assert any(e['kind'] == 'shape' and e['id'] == 's1' and message in e['message'] for e in r['errors'])
    assert [s['name'] for s in r['shapes']] == ['line']  # the other shape is unaffected


def test_a_point_that_cannot_be_evaluated_drops_only_its_shape():
    d = cases.rounded_rect()
    d['shapes'][0]['points'][0]['x'] = 'ghost'
    r = ev(d)
    assert r['shapes'] == [] and any(e['id'] == 'p1' for e in r['errors'])


def test_circles_paths_and_pins_evaluate():
    r = ev(cases.circle_and_path())
    circle, line = r['shapes']
    assert circle['kind'] == 'circle' and (circle['cx'], circle['cy'], circle['r']) == (5, -3, 12.5) and len(circle['polygon']) == 64
    assert line['kind'] == 'path' and line['width'] == 10 and len(line['outline']) > 4  # the two corners were rounded
    assert 'polygon' not in line
    assert r['pins'] == [{'name': 'out', 'x': 200, 'y': 80, 'angle': 0, 'width': 10}]


def test_non_positive_sizes_are_errors():
    d = cases.circle_and_path()
    d['params'][0]['value'] = 0
    assert any('positive radius' in e['message'] for e in ev(d)['errors'])
    d = cases.circle_and_path()
    d['params'][1]['value'] = -2
    assert any('positive width' in e['message'] for e in ev(d)['errors'])


def test_evaluation_never_raises_on_non_finite_results():
    d = cases.base(params=[{'name': 'big', 'value': '10 ** 1000'}])
    assert any('too large' in e['message'] for e in ev(d)['errors'])


def test_evaluation_order_puts_dependencies_first_and_rejects_bad_formulas():
    order = model.evaluation_order(norm(cases.constrained()))
    assert order.index('param:gap') < order.index('param:half') < order.index('pt:p4:y') < order.index('pt:p5:y')
    with pytest.raises(SketchError):
        d = cases.circle_and_path()
        d['shapes'][0]['cx'] = '1 +'
        model.evaluation_order(norm(d))


# --- shared with the JavaScript implementation ---------------------------------------------------------------

def _golden():
    out = {}
    for name, defn in cases.all_cases().items():
        n = model.normalize(defn)
        out[name] = {'definition': n, 'evaluated': model.evaluate(n), 'overridden': None}
    # one case also with replaced parameters
    n = model.normalize(cases.rounded_rect())
    out['rounded_rect']['overridden'] = {'params': {'w': 160, 'h': 40}, 'evaluated': model.evaluate(n, {'w': 160, 'h': 40})}
    return out


def test_golden_file_matches_the_python_implementation():
    """frontend/src/sketch/*.test.js reads the same file, so JS and Python are held to the same numbers.
    Regenerate after an intended change:  UPDATE_GOLDEN=1 uv run pytest backend/tests/unit/test_sketch_model.py -k golden"""
    expected = json.loads(json.dumps(_golden()))
    if os.environ.get('UPDATE_GOLDEN'):
        GOLDEN.write_text(json.dumps(expected, indent=1), encoding='utf-8')
    on_disk = json.loads(GOLDEN.read_text(encoding='utf-8'))
    # The arcs come from sin and cos, whose last digit differs between the C libraries of Windows, Linux and macOS.
    assert _same(on_disk, expected), 'the golden file differs from the Python implementation'


def _same(a, b) -> bool:
    """Whether two JSON values are equal, numbers to within 1e-9 (relative or absolute)."""
    if isinstance(a, bool) or isinstance(b, bool):
        return a is b
    if isinstance(a, (int, float)) and isinstance(b, (int, float)):
        return math.isclose(a, b, rel_tol=1e-9, abs_tol=1e-9)
    if isinstance(a, dict) and isinstance(b, dict):
        return a.keys() == b.keys() and all(_same(a[k], b[k]) for k in a)
    if isinstance(a, list) and isinstance(b, list):
        return len(a) == len(b) and all(_same(x, y) for x, y in zip(a, b))
    return a == b


# --- attachments ------------------------------------------------------------------------------------------------

def test_an_attachments_sides_place_copies_of_what_it_is_made_of():
    defn = model.normalize(cases.claw_cross())
    a = next(s for s in defn['shapes'] if s['kind'] == 'attach')
    assert a['sites'][0] == {'name': 'east', 'on': True, 'angle': '0', 'cx': '0', 'cy': '0', 'dx': '0', 'dy': '0', 'mirror': 'none'}
    assert a['layer'] == 'metal'
    ev = model.evaluate(defn)
    assert ev['ok'], ev['errors']
    entry = next(s for s in ev['shapes'] if s['kind'] == 'attach')
    assert [(x['name'], x['on']) for x in entry['sites']] == [('east', True), ('north', True), ('west', False), ('south', False), ('far', False)]
    assert next(s for s in ev['shapes'] if s['name'] == 'claw')['template'] == 's4'
    assert [p.get('template') for p in ev['pins']] == ['s4', None]
    m = {x['name']: x['matrix'] for x in entry['sites']}
    assert model.site_point(m['north'], 255, 0) == (0.0, 255.0)
    assert model.site_point(m['west'], 255, 10) == (-255.0, -10.0)
    assert model.site_point(m['far'], 200, 0) == pytest.approx((300, -20))  # the flip and the turn keep (cx, cy), then the move
    assert model.site_point(m['far'], 200, 10) == pytest.approx((300 + 10 * 0.5, -20 - 10 * math.cos(math.radians(30))))
    assert model.attach_pin_names(a) == ['east', 'north', 'west', 'south', 'far']


def test_pin_angles_and_the_option_values_of_sides():
    assert model.site_angle(0, 90) == 90 and model.site_angle(0, 0, 'y') == 180 and model.site_angle(90, 0, 'x') == 270
    sides = ['east', 'north', 'west']
    assert model.chosen_sides('east, north', sides, 'o') == {'east', 'north'}
    assert model.chosen_sides('all', sides, 'o') == set(sides) and model.chosen_sides('', sides, 'o') == set()
    assert model.chosen_sides(['west'], sides, 'o') == {'west'} and model.chosen_sides('none', sides, 'o') == set()
    with pytest.raises(ValueError, match="no side named 'up'"):
        model.chosen_sides('east,up', sides, 'o')


@pytest.mark.parametrize('change, message', [
    (lambda d: d['shapes'][3].update(of=['s9']), 'is not a shape drawn before it'),
    (lambda d: d['shapes'][3].update(pins=['nope']), 'there is no pin "nope"'),
    (lambda d: d['shapes'][3].update(option='arm'), 'has the name of a parameter'),
    (lambda d: d['shapes'][3]['sites'].append({'name': 'east'}), 'two sides are named "east"'),
    (lambda d: d['shapes'][3].update(sites=[]), 'at least one side'),
    (lambda d: d['shapes'][3]['sites'][1].update(mirror='z'), 'mirror must be'),
    (lambda d: d['pins'].append({'name': 'north', 'x': '0', 'y': '0'}), 'its pin north has the name of another pin'),
    (lambda d: d['shapes'].append({'id': 's5', 'name': 'more', 'kind': 'repeat', 'of': 's3'}), 'is built on a shape of the attachment'),
    (lambda d: d['shapes'].append({'id': 's5', 'name': 'again', 'kind': 'attach', 'of': ['s3'], 'sites': [{'name': 'x'}]}), 'share a shape'),
])
def test_an_attachment_that_does_not_make_sense_is_refused(change, message):
    d = cases.claw_cross()
    change(d)
    with pytest.raises(model.SketchError, match=message):
        model.normalize(d)


def test_the_first_side_is_always_as_drawn():
    d = cases.claw_cross()
    d['shapes'][3]['sites'][0].update(angle='45', dx='10', mirror='x')
    first = next(s for s in model.normalize(d)['shapes'] if s['kind'] == 'attach')['sites'][0]
    assert (first['angle'], first['dx'], first['mirror']) == ('0', '0', 'none')


# --- booleans -------------------------------------------------------------------------------------------------------

def test_a_boolean_is_drawn_instead_of_the_shapes_it_combines():
    defn = model.normalize(cases.booleans())
    by_name = {s['name']: s for s in defn['shapes']}
    assert by_name['pocket']['layer'] == 'gap' and by_name['comb']['layer'] == 'metal'  # the layer of its first A shape
    ev = model.evaluate(defn)
    assert ev['ok'], ev['errors']
    shapes = {s['name']: s for s in ev['shapes']}
    assert shapes['pocket'] == {'id': 's3', 'name': 'pocket', 'kind': 'boolean', 'layer': 'gap', 'op': 'subtract', 'a': ['s1'], 'b': ['s2'],
                                'rounds': [{'at': 'p1', 'x': -70.0, 'y': -50.0, 'r': 5.0}, {'at': 'p5', 'x': -50.0, 'y': -30.0, 'r': 10.0}]}
    assert {n: s.get('operand') for n, s in shapes.items() if s.get('operand')} == {
        'etch': 's3', 'pad': 's3', 'trace': 's6', 'knob': 's6', 'lead': 's9', 'tooth': 's9', 'teeth': 's9', 'bar': 's12', 'disc': 's12',
        'left': 's15', 'right': 's15'}
    assert model.boolean_operands(defn)['s6'] == 's9'  # a boolean of a boolean


def test_a_boolean_with_a_broken_shape_is_left_out():
    d = cases.booleans()
    d['shapes'][1]['points'][0]['x'] = 'nope'
    ev = model.evaluate(model.normalize(d))
    assert 'pocket' not in {s['name'] for s in ev['shapes']} and 'comb' in {s['name'] for s in ev['shapes']}


def _shape(d, name):
    return next(s for s in d['shapes'] if s['name'] == name)


@pytest.mark.parametrize('change, message', [
    (lambda d: _shape(d, 'pocket').update(op='minus'), 'op must be one of'),
    (lambda d: _shape(d, 'pocket').update(a=[]), 'at least one shape in A'),
    (lambda d: _shape(d, 'pocket').update(b=['s1']), 'in both A and B'),
    (lambda d: _shape(d, 'pocket').update(b=['s4']), 'not a shape drawn before it'),
    (lambda d: _shape(d, 'lens').update(b=['s11', 's2']), 'share a shape'),
    (lambda d: _shape(d, 'comb').update(b=['s8']), 'needs the shape it repeats'),
    (lambda d: _shape(d, 'comb').update(b=['s7']), 'put the repeat in that boolean'),
    (lambda d: _shape(d, 'pocket').update(rounds=[{'at': 'p9', 'r': '5'}]), 'p9 is not a corner of a shape it combines'),
    (lambda d: _shape(d, 'pocket').update(rounds=[{'at': 'p1', 'r': '5'}, {'at': 'p1', 'r': '6'}]), 'a different corner'),
])
def test_a_boolean_that_does_not_make_sense_is_refused(change, message):
    d = cases.booleans()
    change(d)
    with pytest.raises(model.SketchError, match=message):
        model.normalize(d)


def test_a_rounded_corner_of_a_boolean_takes_a_formula_and_a_corner_of_a_boolean_inside_it():
    d = cases.booleans()
    _shape(d, 'comb')['rounds'] = [{'at': 'p9', 'r': 'gap + 1'}]  # a corner of the trace, inside the lead
    comb = next(s for s in model.evaluate(model.normalize(d), {'gap': 4})['shapes'] if s['name'] == 'comb')
    assert comb['rounds'] == [{'at': 'p9', 'x': 150.0, 'y': 0.0, 'r': 5.0}]
    _shape(d, 'comb')['rounds'] = [{'at': 'p9', 'r': '-1'}]
    ev = model.evaluate(model.normalize(d))
    assert 'comb' not in {s['name'] for s in ev['shapes']} and 'radius of 0 or more' in ev['errors'][0]['message']


def test_an_attachment_cannot_be_combined_but_can_hold_a_boolean():
    d = cases.claw_cross()
    d['shapes'].append({'id': 's5', 'name': 'all', 'kind': 'boolean', 'op': 'union', 'a': ['s1', 's4'], 'b': []})
    with pytest.raises(model.SketchError, match='is an attachment'):
        model.normalize(d)
    d = cases.claw_cross()
    notch = {'id': 's5', 'name': 'notch', 'kind': 'circle', 'layer': 'metal', 'cx': 'arm + gap + 40', 'cy': '0', 'r': '4'}
    shaped = {'id': 's6', 'name': 'claw_shape', 'kind': 'boolean', 'op': 'subtract', 'a': ['s3'], 'b': ['s5']}
    d['shapes'][3:3] = [notch, shaped]
    d['shapes'][5]['of'] = ['s3']  # the boolean outside the attachment, its shape inside
    with pytest.raises(model.SketchError, match='built on a shape of the attachment'):
        model.normalize(d)
    d['shapes'][5]['of'] = ['s6']  # the boolean inside, its shapes not
    with pytest.raises(model.SketchError, match='needs the shapes it combines'):
        model.normalize(d)
    d['shapes'][5]['of'] = ['s3', 's5', 's6']
    ev = model.evaluate(model.normalize(d))
    assert ev['ok'] and next(s for s in ev['shapes'] if s['name'] == 'claw_shape')['template'] == 's4'


def test_a_component_spans_both_chips_when_set_so_or_drawn_on_the_facing_chip():
    assert 'flip_chip' not in norm(cases.rounded_rect())  # on one chip: nothing written
    assert norm({**cases.rounded_rect(), 'flip_chip': True})['flip_chip'] is True  # set before anything is drawn there
    assert norm(cases.flip_mark())['flip_chip'] is True  # shapes on the facing chip


def test_a_shape_may_have_a_gds_layer_of_its_own():
    d = cases.flip_mark()
    d['shapes'][0]['gds'] = '20'
    d['shapes'][2]['gds'] = ' 21 / 3 '
    n = norm(d)
    assert [s.get('gds') for s in n['shapes']] == ['20/0', None, '21/3']
    assert model.gds_layers(n) == {'own_square': [20, 0], 'bar': [21, 3]}
    for bad in ('x', '20/', '-1', '70000', '20/70000'):
        d['shapes'][0]['gds'] = bad
        with pytest.raises(SketchError, match='GDS layer'):
            norm(d)
    d['shapes'][0]['gds'] = ''
    assert 'gds' not in norm(d)['shapes'][0]


def test_a_size_by_category_uses_tiers():
    from backend.services.sketch.expr import parse, tiers
    assert [tiers(x, 30, 40, 40, 90, 60) for x in (0, 39.9, 40, 60, 90, 1e6)] == [30, 30, 40, 40, 60, 60]
    assert tiers(150, 1, 200, 3, 100, 2) == 2  # thresholds in any order: the highest one reached
    with pytest.raises(Exception, match='threshold, value pairs'):
        parse('tiers(1, 2, 3)').evaluate({})
    r = ev(cases.tiered_islands())
    assert (r['params']['inner'], r['params']['outer']) == (40, 70)
    big = ev(cases.tiered_islands(), {'stub_len': 110})
    assert (big['params']['inner'], big['params']['outer']) == (60, 90)


def test_a_size_by_conditions_on_ranges_when():
    from backend.services.sketch.expr import parse
    f = parse('when(5 <= x <= 40, 30, 40 < x < 90, 40, x == 90, 50, x > 90, 60, x >= -1, 10, 20)')
    got = [f.evaluate({'x': x}) for x in (5, 40, 40.5, 89.9, 90, 90.1, 0, -1, -2)]
    assert got == [30, 30, 40, 40, 50, 60, 10, 10, 20]  # the first condition that holds, else the last value
    assert parse('3 < 4 <= 4').evaluate({}) == 1 and parse('3 < 4 < 4').evaluate({}) == 0  # a chain: every one holds
    assert parse('when(x > 1, 2, 3)').python({'x': 'p.x'}) == 'when((p.x > 1), 2, 3)'
    with pytest.raises(Exception, match='condition, value pairs'):
        parse('when(1, 2)').evaluate({})
    for bad in ('x != 1', 'x is 1', '1 < 2 and 3 < 4'):
        with pytest.raises(Exception):
            parse(bad)
    r = ev(cases.ranged_islands())
    assert (r['params']['inner'], r['params']['outer']) == (40, 70)
    for stub, inner in ((5, 30), (40, 30), (90, 50), (110, 60), (2, 20)):
        assert ev(cases.ranged_islands(), {'stub_len': stub})['params']['inner'] == inner


def test_an_option_can_be_limited_to_a_list_of_values():
    d = cases.tiered_islands()
    d['params'][0]['choices'] = [40, 60, 110.5, 60]
    p = norm(d)['params'][0]
    assert p['choices'] == [40, 60, 110.5]  # duplicates dropped, order kept
    for bad, text in (([60], 'at least two'), (['a', 60], 'list of numbers'), ([40, 90], 'must be one of its values')):
        d['params'][0]['choices'] = bad
        with pytest.raises(SketchError, match=text):
            norm(d)
    d['params'][0]['choices'] = []
    assert 'choices' not in norm(d)['params'][0]
    d['params'][1]['choices'] = [1, 2]  # inner: a formula, not an option
    with pytest.raises(SketchError, match='only an option'):
        norm(d)


class _ReversedNames(frozenset):
    """A frozenset that iterates in reverse alphabetical order, standing in for an unlucky string-hash seed."""

    def __iter__(self):
        return iter(sorted(frozenset.__iter__(self), reverse=True))


def test_order_visits_the_names_of_a_formula_in_sorted_order():
    """The evaluation order (and so the generated code) must not follow the hash order of a formula's names."""
    import dataclasses
    from backend.services.sketch.expr import parse
    defn = {'params': [{'name': 'alpha'}, {'name': 'zeta'}]}
    g = model.Graph(defn)
    top = parse('zeta + alpha')
    g.exprs['pt:p1:x'] = dataclasses.replace(top, names=_ReversedNames(top.names))
    g.exprs['param:zeta'] = parse('2')
    g.exprs['param:alpha'] = parse('1')
    seq, bad = model.order(g)
    assert bad == {}
    assert seq == ['param:alpha', 'param:zeta', 'pt:p1:x']


def test_a_setting_that_is_not_a_whole_number_is_a_sketch_error():
    with pytest.raises(SketchError, match='arc_resolution'):
        norm(cases.base(settings={'arc_resolution': 'fine'}))


def test_a_description_with_backslashes_still_generates_valid_source():
    import ast

    from backend.services.sketch import codegen_cells, codegen_metal
    text = 'Fits C:' + chr(92) + 'Users' + chr(92) + 'x and ' + chr(92) + 'N and ' + chr(34) * 3 + 'quotes' + chr(34) * 3
    defn = norm(cases.base(description=text))
    ast.parse(codegen_metal.generate(defn))
    for tool in ('gdsfactory', 'gdswell'):
        ast.parse(codegen_cells.generate(defn, tool))
