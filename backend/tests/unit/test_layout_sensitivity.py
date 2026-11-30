"""Drag handles for the parameters of library components (services/layout/sensitivity.py).

The method: build the component, build it again with one numeric parameter nudged by 5 %, and see which outline points moved. A
run of neighboring points that moved together the same way is a handle; the displacement divided by the nudge is how far the
edge moves per unit of the parameter. A parameter gets no handle when the nudge changes the structure of the shape, when it is
not a number, or when it moves nothing. The tests use a stand-in engine whose geometry is known exactly.
"""
import math
import types

import pytest

from backend.services.layout import sensitivity as sv

UM = 1e-3  # mm per micrometer


def ring(points):
    pts = [[x * UM, y * UM] for x, y in points]
    return pts + [pts[0]]


def shape(component, points, element='body', helper=False, subtract=False):
    return {'component': component, 'element': element, 'layer': 1, 'subtract': subtract, 'helper': helper, 'polygons': [[ring(points)]]}


def fake_engine(builder, params, name='fake'):
    calls = []

    def build(doc):
        calls.append(doc)
        return {'design': {'shapes': builder(doc['instances'][0])}}

    return types.SimpleNamespace(NAME=name, library=lambda: [{'name': 'box', 'category': 'x', 'doc': '', 'params': params}], build=build, calls=calls)


def box(inst):
    p = inst['params']
    w, h = float(p.get('w', 100)), float(p.get('h', 50))
    ox, oy = inst['x'] * 1000, inst['y'] * 1000
    extra = []
    if int(p.get('count', 3)) > 3:
        extra = [(w / 2, h + 5)]
    pts = [(ox, oy), (ox + w, oy), (ox + w, oy + h)] + extra + [(ox, oy + h)]
    return [shape(inst['id'], pts), shape('other', [(0, 0), (1, 0), (1, 1)])]


PARAMS = [
    {'name': 'w', 'type': 'number', 'default': 100.0},
    {'name': 'h', 'type': 'number', 'default': 50.0},
    {'name': 'count', 'type': 'integer', 'default': 3},
    {'name': 'label', 'type': 'string', 'default': 'hello'},
    {'name': 'flag', 'type': 'boolean', 'default': True},
]


def doc(**params):
    return {'tool': 'fake', 'name': 'd', 'chip': {'size_x': 1, 'size_y': 1},
            'instances': [{'id': 'B1', 'component': 'box', 'params': params, 'x': 0.0, 'y': 0.0, 'rotation': 0.0, 'mirror': False},
                          {'id': 'B2', 'component': 'box', 'params': {}, 'x': 5.0, 'y': 5.0, 'rotation': 0.0, 'mirror': False}],
            'connections': [{'id': 'c1', 'a': {'instance': 'B1', 'port': 'a'}, 'b': {'instance': 'B2', 'port': 'a'}, 'kind': 'snap', 'params': {}}]}


def by_name(result):
    return {(p['name'], p['index']): p for p in result['params']}


# --- parameters worth probing --------------------------------------------------------------------------------------------

def test_only_numeric_parameters_are_probed():
    names = [(p['name'], p['index']) for p in sv.probes({'params': PARAMS}, {})]
    assert names == [('w', None), ('h', None), ('count', None)]  # not the text or the flag


def test_current_values_come_from_the_instance_and_the_defaults():
    probes = {p['name']: p for p in sv.probes({'params': PARAMS}, {'w': 140.0})}
    assert (probes['w']['value'], probes['h']['value']) == (140.0, 50.0)


def test_metal_style_strings_with_units_are_probed_and_keep_their_unit():
    params = [{'name': 'pad_width', 'type': 'string', 'default': '80um'}, {'name': 'chip', 'type': 'string', 'default': 'main'},
              {'name': 'trace', 'type': 'string', 'default': 'cpw_width'}, {'name': 'gap', 'type': 'string', 'default': '0.5mm'}]
    probes = {p['name']: p for p in sv.probes({'params': params}, {})}
    assert set(probes) == {'pad_width', 'gap'}
    assert probes['pad_width']['unit'] == 'um' and probes['pad_width']['make'](84) == '84um'
    assert probes['gap']['make'](0.525) == '0.525mm'
    assert sv.number_text(1 / 3) == '0.333333333' and sv.number_text(100.0) == '100' and sv.number_text(1e-12) == '0'


def test_pairs_are_probed_one_element_at_a_time():
    probes = sv.probes({'params': [{'name': 'size', 'type': 'pair', 'default': [250.0, 400.0]}]}, {})
    assert [(p['name'], p['index'], p['value']) for p in probes] == [('size', 0, 250.0), ('size', 1, 400.0)]
    assert probes[0]['make'](260) == [260, 400.0] and probes[1]['make'](410) == [250.0, 410]


def test_nudge_is_five_percent_of_the_value_one_for_zero_and_one_for_integers():
    assert sv.nudge_size(200.0, False) == 10.0 and sv.nudge_size(-40.0, False) == 2.0 and sv.nudge_size(0.0, False) == 1.0
    assert sv.nudge_size(20.0, True) == 1.0
    assert sv.split_value(True, 'number') is None and sv.split_value('abc', 'string') is None and sv.split_value('3e-3um', 'string') == (0.003, 'um')


# --- handles ---------------------------------------------------------------------------------------------------------------

def test_a_width_parameter_gets_a_handle_on_the_side_it_moves():
    r = sv.compute(fake_engine(box, PARAMS), doc(), 'B1')
    w = by_name(r)[('w', None)]
    assert w['reason'] is None and len(w['handles']) == 1
    h = w['handles'][0]
    assert h['kind'] == 'edge' and h['points'] == 2 and h['shape'] == 'body'
    assert (h['x'], h['y']) == pytest.approx((100 * UM, 25 * UM))  # the middle of the right side
    assert (h['vx'], h['vy']) == pytest.approx((UM, 0))  # one micrometer of w moves it one micrometer (in mm)


def test_a_height_parameter_moves_the_top():
    h = by_name(sv.compute(fake_engine(box, PARAMS), doc(), 'B1'))[('h', None)]['handles'][0]
    assert (h['x'], h['y']) == pytest.approx((50 * UM, 50 * UM)) and (h['vx'], h['vy']) == pytest.approx((0, UM))


def test_a_parameter_that_changes_the_structure_gets_no_handle():
    r = by_name(sv.compute(fake_engine(box, PARAMS), doc(), 'B1'))[('count', None)]
    assert r['handles'] == [] and r['reason'] == 'changes the shape of the component'


def test_a_parameter_that_moves_nothing_says_so():
    params = [{'name': 'unused', 'type': 'number', 'default': 5.0}]
    r = sv.compute(fake_engine(box, params), doc(), 'B1')['params'][0]
    assert r['handles'] == [] and r['reason'] == 'does not move the outline'


def test_a_parameter_that_moves_the_whole_shape_is_a_move_handle():
    def shifted(inst):
        s = float(inst['params'].get('shift', 10))
        return [shape(inst['id'], [(s, 0), (s + 20, 0), (s + 20, 10), (s, 10)])]

    r = sv.compute(fake_engine(shifted, [{'name': 'shift', 'type': 'number', 'default': 10.0}]), doc(), 'B1')['params'][0]
    h = r['handles'][0]
    assert h['kind'] == 'move' and h['points'] == 4 and (h['vx'], h['vy']) == pytest.approx((UM, 0))


def test_a_parameter_that_moves_one_corner_is_a_vertex_handle():
    def kink(inst):
        k = float(inst['params'].get('k', 10))
        return [shape(inst['id'], [(0, 0), (40, 0), (40 + k, 30), (0, 30)])]

    h = sv.compute(fake_engine(kink, [{'name': 'k', 'type': 'number', 'default': 10.0}]), doc(), 'B1')['params'][0]['handles'][0]
    assert h['kind'] == 'vertex' and h['points'] == 1 and (h['x'], h['y']) == pytest.approx((50 * UM, 30 * UM))


def test_only_the_probed_components_outline_counts():
    r = sv.compute(fake_engine(box, PARAMS), doc(), 'B1')
    assert all(h['shape'] == 'body' for p in r['params'] for h in p['handles'])  # not the 'other' shape


def test_helper_shapes_are_ignored():
    def with_helper(inst):
        w = float(inst['params'].get('w', 100))
        return [shape(inst['id'], [(0, 0), (w, 0), (w, 10), (0, 10)]), shape(inst['id'], [(0, 0), (w * 3, 0), (w * 3, 1)], element='helper', helper=True)]

    r = sv.compute(fake_engine(with_helper, [{'name': 'w', 'type': 'number', 'default': 100.0}]), doc(), 'B1')
    assert len(r['params'][0]['handles']) == 1 and r['params'][0]['handles'][0]['shape'] == 'body'


def test_the_probe_builds_the_component_alone_at_the_pose_it_really_has():
    engine = fake_engine(box, PARAMS)
    sv.compute(engine, doc(w=120.0), 'B2', pose={'x': 7.0, 'y': -2.0, 'rotation': 90.0, 'mirror': True})
    for d in engine.calls:
        assert [i['id'] for i in d['instances']] == ['B2'] and d['connections'] == []
        assert (d['instances'][0]['x'], d['instances'][0]['y'], d['instances'][0]['rotation'], d['instances'][0]['mirror']) == (7.0, -2.0, 90.0, True)
    assert len(engine.calls) == 1 + 3  # the base and one nudge per numeric parameter


def test_only_the_nudged_parameter_differs_between_builds():
    engine = fake_engine(box, PARAMS)
    sv.compute(engine, doc(w=120.0), 'B1')
    base, *nudged = engine.calls
    assert base['instances'][0]['params'] == {'w': 120.0}
    assert [n['instances'][0]['params'] for n in nudged] == [{'w': 126.0}, {'w': 120.0, 'h': 52.5}, {'w': 120.0, 'count': 4}]


def test_the_original_document_is_not_modified():
    d = doc(w=120.0)
    before = repr(d)
    sv.compute(fake_engine(box, PARAMS), d, 'B1')
    assert repr(d) == before


def test_tiny_moves_below_a_tenth_of_a_nanometer_are_ignored():
    def twitch(inst):
        t = float(inst['params'].get('t', 1))
        return [shape(inst['id'], [(0, 0), (40, 0), (40 + t * 1e-8, 30), (0, 30)])]

    r = sv.compute(fake_engine(twitch, [{'name': 't', 'type': 'number', 'default': 1.0}]), doc(), 'B1')['params'][0]
    assert r['handles'] == []


def test_a_nudge_the_component_rejects_is_reported_not_raised():
    def picky(inst):
        if float(inst['params'].get('w', 100)) > 100:
            raise ValueError('width too large')
        return [shape(inst['id'], [(0, 0), (100, 0), (100, 10), (0, 10)])]

    r = sv.compute(fake_engine(picky, [{'name': 'w', 'type': 'number', 'default': 100.0}]), doc(), 'B1')['params'][0]
    assert r['handles'] == [] and 'width too large' in r['reason']


def test_unknown_components_and_slow_tools_give_a_note_not_an_error():
    d = doc()
    d['instances'][0]['component'] = 'mystery'
    assert 'Unknown component' in sv.compute(fake_engine(box, PARAMS), d, 'B1')['note']
    r = sv.compute(fake_engine(box, PARAMS, name='devicelayout'), doc(), 'B1')
    assert r['params'] == [] and 'DeviceLayout' in r['note']


def test_the_time_budget_returns_what_was_measured_so_far():
    r = sv.compute(fake_engine(box, PARAMS), doc(), 'B1', budget_s=-1)
    assert r['partial'] is True and r['params'] == []


# --- grouping points into handles -----------------------------------------------------------------------------------------

def test_a_run_of_moved_points_can_wrap_around_the_start_of_the_ring():
    runs = sv._runs([True, False, False, True, True], [(1, 0)] * 5)
    assert runs == [[3, 4, 0]]


def test_a_ring_that_moved_everywhere_is_one_run():
    assert sv._runs([True] * 4, [(1, 0)] * 4) == [[0, 1, 2, 3]]
    assert sv._runs([False] * 4, [(0, 0)] * 4) == []


def test_points_moving_opposite_ways_or_very_different_amounts_are_separate_handles():
    assert sv._runs([True] * 4, [(1, 0), (1, 0), (-1, 0), (-1, 0)]) == [[0, 1], [2, 3]]
    assert sv._runs([True] * 4, [(1, 0), (1, 0), (5, 0), (5, 0)]) == [[0, 1], [2, 3]]


def test_when_every_point_moves_a_side_that_straddles_the_start_of_the_ring_is_still_one_run():
    # a rectangle widened about its middle: the right side moves +, the left side (points 3 and 0) moves -
    runs = sv._runs([True] * 4, [(-1, 0), (1, 0), (1, 0), (-1, 0)])
    assert sorted(map(sorted, runs)) == [[0, 3], [1, 2]]
    base = [shape('B1', [(0, 0), (100, 0), (100, 50), (0, 50)])]
    wider = [shape('B1', [(-5, 0), (105, 0), (105, 50), (-5, 50)])]
    handles = sv.handles_between(base, wider, 10)
    assert sorted((h['kind'], round(h['x'] / UM)) for h in handles) == [('edge', 0), ('edge', 100)]
    assert {h['points'] for h in handles} == {2}


def test_a_secondary_small_movement_is_not_worth_a_handle():
    base = [shape('B1', [(0, 0), (100, 0), (100, 100), (0, 100)])]
    nudged = [shape('B1', [(0, 0), (110, 0), (110, 100), (0, 100.5)])]
    handles = sv.handles_between(base, nudged, 10)
    assert len(handles) == 1 and math.hypot(handles[0]['vx'], handles[0]['vy']) == pytest.approx(UM)


def test_at_most_four_handles_per_parameter_the_biggest_first():
    base = [shape('B1', [(0, 0), (100, 0), (100, 100), (0, 100), (50, 150), (-20, 50)])]
    nudged = [shape('B1', [(-4, -4), (100, 0), (106, 100), (0, 100), (50, 160), (-30, 50)])]
    handles = sv.handles_between(base, nudged, 1)
    sizes = [math.hypot(h['vx'], h['vy']) for h in handles]
    assert len(handles) == 4 and sizes == sorted(sizes, reverse=True)
    five = [shape('B1', [(-4, -4), (110, 0), (106, 100), (0, 100), (50, 160), (-30, 50)])]
    assert len(sv.handles_between(base, five, 1)) == 4  # a fifth moved point is left out


def test_structure_checks():
    a = [shape('B1', [(0, 0), (1, 0), (1, 1)])]
    assert sv.same_structure(a, [shape('B1', [(0, 0), (2, 0), (2, 2)])])
    assert not sv.same_structure(a, [shape('B1', [(0, 0), (1, 0), (1, 1), (0, 1)])])
    assert not sv.same_structure(a, [])
    assert not sv.same_structure(a, [shape('B1', [(0, 0), (1, 0), (1, 1)], element='other')])


# --- the dimension a parameter stands for ---------------------------------------------------------------------------------------

def dims(base_pts, nudged_pts, step, value, unit='', **kw):
    return sv.dimension_between([shape('x', base_pts, **kw)], [shape('x', nudged_pts, **kw)], step, value, unit)


def length_um(d):
    return math.hypot(d['b'][0] - d['a'][0], d['b'][1] - d['a'][1]) / UM


def test_the_width_of_a_box_is_measured_along_one_of_its_sides():
    d = dims([(0, 0), (100, 0), (100, 50), (0, 50)], [(0, 0), (105, 0), (105, 50), (0, 50)], 5, 100)
    assert length_um(d) == pytest.approx(100)
    assert d['a'][1] == pytest.approx(d['b'][1])  # along a side, so horizontal
    assert abs(d['vb'][0] - d['va'][0]) == pytest.approx(UM)  # the far end moves 1 um per unit


def test_a_side_that_is_longer_than_the_parameter_is_not_its_dimension():
    # the box is the parameter plus a 30 um tab: the side from the tab is 130 long, the parameter 100
    base = [(0, 0), (130, 0), (130, 50), (0, 50)]
    nudged = [(0, 0), (135, 0), (135, 50), (0, 50)]
    assert dims(base, nudged, 5, 100) is None


def test_a_symmetric_arm_is_measured_from_its_middle():
    # the two tips of a plus-shaped arm each move 1 um per unit of its length
    base = [(-10, -200), (10, -200), (10, 200), (-10, 200)]
    nudged = [(-10, -210), (10, -210), (10, 210), (-10, 210)]
    d = dims(base, nudged, 10, 200)
    assert length_um(d) == pytest.approx(200)  # half the span, from the middle to a tip
    assert d['a'][1] == pytest.approx(0)


def test_nothing_is_drawn_for_a_value_of_zero_or_an_unknown_unit_or_a_diagonal_change():
    base = [(0, 0), (100, 0), (100, 50), (0, 50)]
    assert dims(base, [(0, 0), (105, 0), (105, 50), (0, 50)], 5, 0) is None
    assert dims(base, [(0, 0), (105, 0), (105, 50), (0, 50)], 5, 100, unit='parsec') is None
    assert dims(base, [(0, 0), (100, 0), (105, 55), (0, 50)], 5, 100) is None  # a lone corner moving diagonally


def test_compute_reports_the_dimension_with_the_handles():
    engine = fake_engine(box, PARAMS)
    out = sv.compute(engine, {'tool': 'gdsfactory', 'name': 'd', 'instances': [{'id': 'X1', 'component': 'box', 'params': {}, 'x': 0, 'y': 0}], 'connections': []}, 'X1')
    w = next(p for p in out['params'] if p['name'] == 'w')
    assert w['dimension'] and length_um(w['dimension']) == pytest.approx(100)


def test_a_handle_on_a_run_that_turns_a_corner_sits_on_the_outline():
    # the run (0,0) -> (10,0) -> (10,10): its end points' midpoint (5,5) is in the air; half way along the path is the corner side
    assert sv.midpoint_on([[0, 0], [10, 0], [10, 10]]) == [10.0, 0.0]
    assert sv.midpoint_on([[0, 0], [10, 0]]) == [5.0, 0.0]
    assert sv.midpoint_on([[0, 0], [4, 0], [4, 8]]) == pytest.approx([4.0, 2.0])
    assert sv.midpoint_on([[3, 3]]) == [3, 3]


def test_equal_handles_keep_the_metal_before_the_gap_cut():
    metal = shape('x', [(0, 0), (10, 0), (10, 10), (0, 10)])
    cut = shape('x', [(-1, -1), (11, -1), (11, 11), (-1, 11)], element='cut', subtract=True)
    moved_metal = shape('x', [(0, 0), (11, 0), (11, 10), (0, 10)])
    moved_cut = shape('x', [(-1, -1), (12, -1), (12, 11), (-1, 11)], element='cut', subtract=True)
    found = sv.handles_between([cut, metal], [moved_cut, moved_metal], 1)
    assert [h['subtract'] for h in found][:2] == [False, True]


def test_one_handle_is_the_one_at_the_moving_end_of_the_dimension():
    handles = [{'x': 0.0, 'y': 0.0, 'vx': 0, 'vy': 0}, {'x': 1.0, 'y': 0.0, 'vx': 1, 'vy': 0}]
    moving_b = {'a': [0, 0], 'va': [0, 0], 'b': [1, 0], 'vb': [1, 0]}
    moving_a = {'a': [0, 0], 'va': [-1, 0], 'b': [1, 0], 'vb': [0, 0]}
    assert sv.one_handle(handles, moving_b) == [handles[1]]
    assert sv.one_handle(handles, moving_a) == [handles[0]]
    assert sv.one_handle(handles, None) == [handles[0]]  # no dimension: the strongest (they come sorted)
    assert sv.one_handle([handles[0]], None) == [handles[0]]
    assert sv.one_handle([], None) == []


# --- edges, junction helpers and the metal beside a cut --------------------------------------------------------------------------

def two(component, metal, cutter, metal_nudged, cutter_nudged):
    return ([shape(component, metal), shape(component, cutter, element='cut', subtract=True)],
            [shape(component, metal_nudged), shape(component, cutter_nudged, element='cut', subtract=True)])


def test_a_gap_between_the_edge_of_a_trace_and_the_edge_of_its_cut_is_drawn_across_them():
    # a 20 x 100 trace inside a cut 6 um bigger all round: the gap parameter grows only the cut
    trace = [(0, 0), (100, 0), (100, 20), (0, 20)]
    grown = lambda g: [(-g, -g), (100 + g, -g), (100 + g, 20 + g), (-g, 20 + g)]  # noqa: E731
    base, nudged = two('x', trace, grown(6), trace, grown(6.3))
    d = sv.dimension_between(base, nudged, 0.3, 6, 'um')
    assert d is not None and length_um(d) == pytest.approx(6)  # not 6 * sqrt(2): the cut's corners move diagonally but its edges move square
    assert d['end'][0] == 1  # the end that moves is on the cut (shape 1)


def test_a_junction_drawn_in_a_gap_is_not_the_dimension_when_the_main_geometry_has_one():
    pads = [(0, 0), (100, 0), (100, 30), (0, 30)], [(0, 40), (100, 40), (100, 70), (0, 70)]
    jj = [(40, 30), (60, 30), (60, 40), (40, 40)]  # sits in the 10 um gap between the pads, as long as the gap
    base = [shape('x', pads[0], element='pad_a'), shape('x', pads[1], element='pad_b'), shape('x', jj, element='rect_jj')]
    nudged = [shape('x', pads[0], element='pad_a'), shape('x', [(0, 41), (100, 41), (100, 71), (0, 71)], element='pad_b'), shape('x', [(40, 30), (60, 30), (60, 41), (40, 41)], element='rect_jj')]
    d = sv.dimension_between(base, nudged, 1, 10, 'um')
    assert d is not None and d['end'][0] == 1  # the pad that moves, not the junction (shape 2)


def test_the_handle_goes_on_the_metal_edge_that_moves_with_the_cut_for_a_length():
    # a trace and the cut around it both get longer: the handle belongs on the trace's end, not the cut's
    trace = lambda n: [(0, 0), (100 + n, 0), (100 + n, 20), (0, 20)]  # noqa: E731
    cutter = lambda n: [(-6, -6), (106 + n, -6), (106 + n, 26), (-6, 26)]  # noqa: E731
    base, nudged = two('x', trace(0), cutter(0), trace(5), cutter(5))
    h = sv.handle_at_vertex(base, nudged, 5, 1, 0, 1, twin=True)  # the cut's right edge, for a length between two edges of the cut
    assert h['subtract'] is False and h['x'] == pytest.approx(100 * UM) and h['y'] == pytest.approx(10 * UM)
    assert sv.handle_at_vertex(base, nudged, 5, 1, 0, 1)['subtract'] is True  # but never for a gap to the metal


def test_a_gap_edge_stays_on_the_cut_because_it_does_not_move_with_the_metal():
    trace = [(0, 0), (100, 0), (100, 20), (0, 20)]
    base, nudged = two('x', trace, [(-6, -6), (106, -6), (106, 26), (-6, 26)], trace, [(-7, -7), (107, -7), (107, 27), (-7, 27)])
    h = sv.handle_at_vertex(base, nudged, 1, 1, 0, 1, direction=(1, 0))
    assert h['subtract'] is True
