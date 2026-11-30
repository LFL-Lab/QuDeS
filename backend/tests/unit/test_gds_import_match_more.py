"""Recognizing a piece of a GDS as a library component (services/gds_import/match.py) - the parts test_gds_import_core.py
does not reach: which parameters the fit may change, how builds fail, ranking adjustments and the search's choices.

The matcher only needs an engine with ``library()`` and ``build(doc)``. It ranks every library component (built with
its defaults) by form against the target, then fits the best few: all lengths scaled together, counts (integer
parameters such as fingers) tried one by one, then descent on every number and the placement, then rounding.

Parameters the fit may change (``slots_of``):
- a number: free; a length unless its name says otherwise (angle, ratio, count, num, ...);
- an integer: a count, changed only by trying values (never by descent);
- a pair [a, b]: two numbers;
- text holding a length with a unit ('80um', '0.1mm'): the number, written back with the same unit.
Booleans and other text are left alone. ``params_from`` gives back only the values that differ from the defaults.

These tests use a small engine whose components are rectangles drawn from their parameters.
"""
import klayout.db as db
import pytest

from backend.services.gds_import import match as mt
from backend.services.gds_import.match import Matcher, Slot, params_from, slots_of


def um(v):
    return float(str(v).replace('um', ''))


def comb(p):
    f, n = p.get('finger', 10.0), int(p.get('fingers', 3))
    return [(i * 2 * f, 0, i * 2 * f + f, 5 * f) for i in range(n)] + [(0, -f, (2 * n - 1) * f, 0)]


COMPONENTS = {
    'comb': ([{'name': 'fingers', 'type': 'integer', 'default': 3}, {'name': 'finger', 'type': 'number', 'default': 10.0}], comb),
    'plate': ([{'name': 'size', 'type': 'pair', 'default': [40.0, 20.0]}],
              lambda p: [(0, 0, *p.get('size', [40.0, 20.0]))]),
    'strip': ([{'name': 'length', 'type': 'string', 'default': '80um'}, {'name': 'width', 'type': 'string', 'default': '6um'}],
              lambda p: [(0, 0, um(p.get('length', '80um')), um(p.get('width', '6um')))]),
}


class Engine:
    """Components: {name: (params spec, function params -> [(x0, y0, x1, y1) um] on '1/0')}; `cuts` names those that
    also draw a cut-out ('1/1') under themselves. Rotation turns about the origin, mirror flips y first."""

    def __init__(self, components, cuts=(), fail=(), errors=(), empty=()):
        self.components, self.cuts, self.fail, self.errors, self.empty = components, set(cuts), set(fail), set(errors), set(empty)
        self.builds = 0

    def library(self):
        return [{'name': n, 'category': 'x', 'doc': '', 'params': spec} for n, (spec, _) in self.components.items()]

    def build(self, doc):
        self.builds += 1
        inst = doc['instances'][0]
        name = inst['component']
        if name in self.fail:
            raise RuntimeError('engine crashed')
        if name in self.errors:
            return {'errors': {'X': 'bad options'}, 'design': {}, 'instances': {}}
        _, draw = self.components[name]
        shapes = []
        rects = [] if name in self.empty else draw(inst['params'])
        layers = [(1, False)] + ([(1, True)] if name in self.cuts else [])
        for layer, subtract in layers:
            polys = []
            for x0, y0, x1, y1 in rects:
                pts = [(x0, y0), (x1, y0), (x1, y1), (x0, y1)]
                if inst['mirror']:
                    pts = [(x, -y) for x, y in pts]
                for _ in range(int(inst['rotation']) // 90):
                    pts = [(-y, x) for x, y in pts]
                ring = [[x / 1000.0, y / 1000.0] for x, y in pts]
                polys.append([ring + ring[:1]])
            if polys:
                shapes.append({'component': 'X', 'layer': layer, 'subtract': subtract, 'helper': False, 'element': 'e',
                               'polygons': polys})
        port = {'name': 'p', 'x': 0.0, 'y': 0.0, 'angle': 0, 'width': 0.01}
        return {'errors': {}, 'instances': {'X': {'ports': [port]}}, 'design': {'units': 'mm', 'shapes': shapes, 'ground': []}}


def target(*rects, key='1/0'):
    r = db.Region()
    for x0, y0, x1, y1 in rects:
        r.insert(db.Box(int(x0 * 1000), int(y0 * 1000), int(x1 * 1000), int(y1 * 1000)))
    return {key: r.merged()}


def engine(*names, **kw):
    return Engine({n: COMPONENTS[n] for n in names}, **kw)


# --- the parameters a fit may change -----------------------------------------------------------------------------------

def test_slots_of_each_kind_of_parameter():
    entry = {'params': [
        {'name': 'pad_width', 'type': 'number', 'default': 120.0},
        {'name': 'angle', 'type': 'number', 'default': 45.0},
        {'name': 'fingers', 'type': 'integer', 'default': 4},
        {'name': 'size', 'type': 'pair', 'default': [3.0, 5.0]},
        {'name': 'gap', 'type': 'string', 'default': '0.03mm'},
        {'name': 'freq', 'type': 'string', 'default': '5GHz'},
        {'name': 'label', 'type': 'string', 'default': 'Q1'},
        {'name': 'flag', 'type': 'number', 'default': True},
        {'name': 'bad_pair', 'type': 'pair', 'default': [1.0]},
    ]}
    got = [(s.name, s.index, s.kind, s.unit, s.value, s.length) for s in slots_of(entry)]
    assert got == [('pad_width', None, 'number', '', 120.0, True),
                   ('angle', None, 'number', '', 45.0, False),
                   ('fingers', None, 'integer', '', 4.0, False),  # a count is never a length
                   ('size', 0, 'pair', '', 3.0, True), ('size', 1, 'pair', '', 5.0, True),
                   ('gap', None, 'string', 'mm', 0.03, True)]


def test_params_from_gives_only_the_changed_values_in_each_kind():
    entry = {'params': [{'name': 'w', 'type': 'number', 'default': 1.0}, {'name': 'n', 'type': 'integer', 'default': 2},
                        {'name': 'size', 'type': 'pair', 'default': [3.0, 5.0]}, {'name': 'gap', 'type': 'string', 'default': '30um'},
                        {'name': 'same', 'type': 'number', 'default': 7.0}]}
    slots = slots_of(entry)
    assert params_from(entry, slots) == {}
    w, n, s0, s1, gap, same = slots
    w.value, n.value, s1.value, gap.value = 1.23456789, 2.6, 6.5, 42.5
    assert params_from(entry, slots) == {'w': 1.234568, 'n': 3, 'size': [3.0, 6.5], 'gap': '42.5um'}


@pytest.mark.parametrize('value, text', [(80.0, '80'), (0.125, '0.125'), (1e-7, '0'), (-2.5, '-2.5')])
def test_numbers_are_written_without_trailing_zeros(value, text):
    assert mt._number_text(value) == text


def test_a_tiny_negative_number_is_written_as_zero():
    assert mt._number_text(-1e-7) == '0'


def test_a_slot_remembers_its_starting_value():
    s = Slot('w', None, 'number', '', 3.0, True)
    s.value = 4.0
    assert (s.base, s.value) == (3.0, 4.0)


# --- builds -----------------------------------------------------------------------------------------------------------

def test_a_component_that_crashes_errors_or_draws_nothing_is_no_candidate():
    e = Engine({'crash': COMPONENTS['plate'], 'err': COMPONENTS['plate'], 'blank': COMPONENTS['plate']},
               fail=['crash'], errors=['err'], empty=['blank'])
    m = Matcher(e, 'gdswell')
    assert m.render('crash', {}) is None and m.render('err', {}) is None and m.render('blank', {}) is None
    assert m.match(target((0, 0, 40, 20))) is None


def test_builds_are_cached_by_component_parameters_and_pose():
    e = engine('plate')
    m = Matcher(e, 'gdswell')
    a = m.render('plate', {'size': [10.0, 10.0]}, 90, True)
    assert m.render('plate', {'size': [10.0, 10.0]}, 90, True) is a
    assert e.builds == m.builds == 1
    m.render('plate', {'size': [10.0, 10.0]}, 0, True)
    assert e.builds == 2


def test_a_failed_build_is_cached_too():
    e = Engine({'crash': COMPONENTS['plate']}, fail=['crash'])
    m = Matcher(e, 'gdswell')
    m.render('crash', {})
    m.render('crash', {})
    assert e.builds == 1


def test_a_component_bigger_than_8_mm_by_default_is_not_ranked():
    huge = ([{'name': 'size', 'type': 'pair', 'default': [9000.0, 10.0]}], lambda p: [(0, 0, *p.get('size', [9000.0, 10.0]))])
    m = Matcher(Engine({'huge': huge, 'plate': COMPONENTS['plate']}), 'gdswell')
    assert m.default_render('huge') is None
    assert [n for _, n in m.rank(target((0, 0, 40, 20)))] == ['plate']


def test_test_chips_and_imported_polygons_are_not_in_the_library():
    comps = {n: COMPONENTS['plate'] for n in ('plate', 'test_chip', 'chip_edge_marks', 'ImportedPolygons')}
    assert list(Matcher(Engine(comps), 'gdswell').library()) == ['plate']


def test_the_tolerance_is_in_whole_nanometers_at_least_one():
    assert Matcher(engine('plate'), 'metal', tol_um=0.02).tol_nm == 20
    assert Matcher(engine('plate'), 'metal', tol_um=0.0).tol_nm == 1
    assert Matcher(engine('plate'), 'metal', mirror=True).mirror is True


# --- ranking ----------------------------------------------------------------------------------------------------------

def test_a_name_in_the_hint_ranks_higher_and_drawing_more_than_the_target_lower():
    m = Matcher(Engine({'plate': COMPONENTS['plate'], 'notched': COMPONENTS['plate']}, cuts=['notched']), 'gdswell')
    t = target((0, 0, 40, 20))
    plain = dict((n, s) for s, n in m.rank(t))
    assert plain['plate'] == pytest.approx(1.0) and plain['notched'] == pytest.approx(0.95)  # it draws a cut-out too
    hinted = dict((n, s) for s, n in m.rank(t, hint='Notched_3'))
    assert hinted['notched'] == pytest.approx(1.10)
    assert m.rank(t, hint='Notched_3')[0][1] == 'notched'


# --- the search -------------------------------------------------------------------------------------------------------

def test_an_empty_target_matches_nothing():
    m = Matcher(engine('plate'), 'gdswell')
    assert m.match({}) is None
    assert m.match({'1/0': db.Region()}) is None


def test_components_that_do_not_look_like_the_target_are_not_fitted():
    # the only component draws on another role than the target's: its form scores below 0.25
    m = Matcher(engine('plate'), 'gdswell')
    assert m.match(target((0, 0, 40, 20), key='3/0')) is None


def test_a_count_is_found_by_trying_each_and_resizing():
    m = Matcher(engine('comb'), 'gdswell')
    res = m.match(target(*comb({'fingers': 5, 'finger': 8.0})))
    assert res['exact'] and res['params'] == {'fingers': 5, 'finger': 8.0}


def test_a_pair_parameter_is_fitted_as_two_numbers_and_the_placement_found():
    m = Matcher(engine('plate'), 'gdswell')
    res = m.match(target((100, 100, 160, 130)))
    assert res['exact'] and res['params'] == {'size': [60.0, 30.0]}
    assert (res['x'], res['y']) == (0.1, 0.1)  # mm: where the component's origin goes
    assert res['ports'] == [{'name': 'p', 'x': 0.1, 'y': 0.1, 'angle': 0, 'width': 0.01}]  # ports moved with it
    assert (res['ratio'], res['max_dev_um']) == (0.0, 0.0)


def test_a_length_with_a_unit_is_written_back_with_its_unit():
    m = Matcher(engine('strip'), 'gdswell')
    res = m.match(target((0, 0, 120, 4)))
    assert res['exact'] and res['params'] == {'length': '120um', 'width': '4um'}


def test_fit_of_a_component_that_cannot_be_built_is_none():
    m = Matcher(Engine({'crash': COMPONENTS['plate']}, fail=['crash']), 'gdswell')
    assert m.fit(target((0, 0, 40, 20)), 'crash') is None


def test_of_two_components_that_make_the_same_shape_the_plainer_name_wins():
    m = Matcher(Engine({'Plate': COMPONENTS['plate'], 'Plate6': COMPONENTS['plate']}), 'gdswell')
    res = m.match(target((0, 0, 50, 25)))
    assert res['exact'] and res['component'] == 'Plate'


def test_an_approximate_fit_is_accepted_up_to_the_ratio_asked_for():
    m = Matcher(engine('plate'), 'gdswell')
    lshape = target((0, 0, 100, 20), (0, 0, 20, 100))
    rejected = m.match(lshape)
    assert rejected['rejected'] is True and not rejected['exact']
    accepted = Matcher(engine('plate'), 'gdswell').match(lshape, accept_ratio=1.0)
    assert 'rejected' not in accepted and accepted['ratio'] == rejected['ratio']
