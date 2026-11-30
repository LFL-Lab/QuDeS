"""Parameter handles and ruler parameters (services/layout/sensitivity.py): the connection-pad options of a transmon, the
one-handle rule for Qiskit Metal, and which parameters change a measured distance.

Background (see test_layout_sensitivity.py for the basics): a library component is a black box, so the Design tab finds
what each numeric parameter does by building the component alone, building it again with that parameter nudged by 5 %, and
comparing the outlines. These tests use stand-in engines whose geometry is known exactly (units: the outline in mm,
parameters without a unit are micrometers).

Rules specified here:
- Connection pads (a 'json' parameter with 'pad_defaults', e.g. the claws of a transmon cross): every pad's effective options
  (the defaults, overridden by what the pad lists) are probed when they are lengths - strings with a unit such as '30um'.
  Options named like a location / type / rotation / angle / orientation / index, unit-less numbers and text are not. The
  probe is named '<param>.<pad>.<option>', carries its path and a 'pad: option' label, and a nudge writes the option into
  that pad only, leaving the other pads and the original value untouched.
- Qiskit Metal ('metal') gets ONE handle per parameter: the edge through the outline vertex at the moving end of the
  parameter's dimension, moving along the dimension. Other tools keep every handle (up to four).
- Ruler parameters: for a ruler whose ends lie on the component's outline (within 0.2 um; one end may be elsewhere and then
  stays fixed), each numeric parameter gets the rate at which it changes the ruler's length (mm per unit) and how far each
  end moves per unit (d0, d1). Only the x or y part counts with axis 'x' / 'y'. Parameters that do not change the length,
  that the component rejects or that change its structure are left out. The best candidates come first: one-for-one
  (a width or a gap), then moving only one end, then the largest rate. A zero-length ruler, an unknown component, a
  component without outline, or a ruler with no end on it gives no parameters; DeviceLayout.jl is skipped with a note.
"""
import types

import pytest

from backend.services.layout import sensitivity as sv

UM = 1e-3  # mm per micrometer


def ring(points):
    pts = [[x * UM, y * UM] for x, y in points]
    return pts + [pts[0]]


def shape(component, points, element='body', subtract=False):
    return {'component': component, 'element': element, 'layer': 1, 'subtract': subtract, 'helper': False,
            'polygons': [[ring(points)]]}


def engine(builder, params, name='fake', component='box'):
    calls = []

    def build(doc):
        calls.append(doc)
        return {'design': {'shapes': builder(doc['instances'][0])}}

    return types.SimpleNamespace(NAME=name, library=lambda: [{'name': component, 'params': params}], build=build, calls=calls)


def doc(component='box', **params):
    return {'tool': 'fake', 'name': 'd', 'chip': {},
            'instances': [{'id': 'B1', 'component': component, 'params': params, 'x': 0.0, 'y': 0.0, 'rotation': 0.0, 'mirror': False}],
            'connections': []}


def corner_box(inst):
    """w x h um, lower-left corner at the origin."""
    p = inst['params']
    w, h = float(p.get('w', 100)), float(p.get('h', 50))
    return [shape(inst['id'], [(0, 0), (w, 0), (w, h), (0, h)])]


def centered_box(inst):
    """w um wide, centered on x = 0, h um tall: the width grows on both sides."""
    p = inst['params']
    w, h = float(p.get('w', 100)), float(p.get('h', 50))
    return [shape(inst['id'], [(-w / 2, 0), (w / 2, 0), (w / 2, h), (-w / 2, h)])]


WH = [{'name': 'w', 'type': 'number', 'default': 100.0}, {'name': 'h', 'type': 'number', 'default': 50.0}]


# --------------------------------------------------------------------------------------------- connection pads

PAD_DEFAULTS = {'claw_length': '30um', 'claw_width': '10um', 'claw_gap': '6um', 'loc_W': '+1', 'pad_orientation': '90um',
                'connector_type': '0', 'text': 'abc', 'count': 5, 'claw_angle': '45um'}


def test_every_length_option_of_every_pad_is_probed():
    pads = {'a': {'claw_length': '40um'}, 'b': None}
    out = sv.pad_probes('connection_pads', pads, PAD_DEFAULTS)
    assert [p['name'] for p in out] == [
        'connection_pads.a.claw_length', 'connection_pads.a.claw_width', 'connection_pads.a.claw_gap',
        'connection_pads.b.claw_length', 'connection_pads.b.claw_width', 'connection_pads.b.claw_gap']
    first = out[0]
    assert first['value'] == 40.0 and first['unit'] == 'um' and first['step'] == pytest.approx(2.0)  # the pad's own value
    assert first['path'] == ['connection_pads', 'a', 'claw_length'] and first['label'] == 'a: claw_length'
    assert out[3]['value'] == 30.0  # pad b lists nothing: the default


def test_a_nudged_pad_option_is_written_into_that_pad_only():
    pads = {'a': {'claw_length': '40um'}, 'b': None}
    gap_b = sv.pad_probes('connection_pads', pads, PAD_DEFAULTS)[5]
    new = gap_b['make'](7.5)
    assert new == {'a': {'claw_length': '40um'}, 'b': {'claw_gap': '7.5um'}}
    assert pads == {'a': {'claw_length': '40um'}, 'b': None}  # the original is not changed


def test_pads_are_probed_only_for_a_json_parameter_with_pad_defaults():
    params = [{'name': 'connection_pads', 'type': 'json', 'default': {}, 'pad_defaults': {'claw_length': '30um'}},
              {'name': 'other', 'type': 'json', 'default': {'x': '1um'}}]
    out = sv.probes({'params': params}, {'connection_pads': {'readout': {}}})
    assert [p['name'] for p in out] == ['connection_pads.readout.claw_length']


def claw(inst):
    """A box whose width is pad a's claw_length (default 30um); pad b changes nothing."""
    pads = inst['params'].get('connection_pads', {})
    length = float((pads.get('a') or {}).get('claw_length', '30um')[:-2])
    return [shape(inst['id'], [(0, 0), (length, 0), (length, 10), (0, 10)])]


def test_compute_reports_pad_options_with_their_path_and_label():
    params = [{'name': 'connection_pads', 'type': 'json', 'default': {}, 'pad_defaults': {'claw_length': '30um'}}]
    eng = engine(claw, params)
    out = sv.compute(eng, doc(connection_pads={'a': {}, 'b': {}}), 'B1')
    a, b = out['params']
    assert a['name'] == 'connection_pads.a.claw_length' and a['label'] == 'a: claw_length'
    assert a['path'] == ['connection_pads', 'a', 'claw_length'] and a['unit'] == 'um'
    assert a['handles'][0]['vx'] == pytest.approx(UM) and a['reason'] is None
    assert b['handles'] == [] and b['reason'] == 'does not move the outline'
    # the nudged build wrote the option into the pad the probe names
    assert eng.calls[1]['instances'][0]['params']['connection_pads'] == {'a': {'claw_length': '31.5um'}, 'b': {}}


# ------------------------------------------------------------------------------------------- one handle (Metal)

def test_other_tools_keep_a_handle_on_each_edge_a_parameter_moves():
    r = sv.compute(engine(centered_box, WH), doc(), 'B1')['params'][0]
    assert sorted(h['vx'] for h in r['handles']) == pytest.approx([-0.5 * UM, 0.5 * UM])


def test_metal_keeps_one_handle_on_the_edge_at_the_moving_end_of_the_dimension():
    r = sv.compute(engine(centered_box, WH, name='metal'), doc(), 'B1')['params'][0]
    assert r['dimension']['a'] == pytest.approx([-0.05, 0.0]) and r['dimension']['b'] == pytest.approx([0.05, 0.0])
    (h,) = r['handles']
    assert (h['x'], h['y']) == pytest.approx((0.05, 0.025))  # half way up the right side
    assert (h['vx'], h['vy']) == pytest.approx((0.5 * UM, 0.0)) and h['kind'] == 'edge' and h['points'] == 2
    assert 'end' not in r['dimension'] and 'cutpair' not in r['dimension']  # internal: not sent to the page


def test_metal_without_a_dimension_keeps_the_strongest_handle():
    def shifted(inst):  # 'dx' moves the whole box: no distance on it changes
        dx = float(inst['params'].get('dx', 10))
        return [shape(inst['id'], [(dx, 0), (dx + 20, 0), (dx + 20, 5), (dx, 5)])]

    r = sv.compute(engine(shifted, [{'name': 'dx', 'type': 'number', 'default': 10.0}], name='metal'), doc(), 'B1')['params'][0]
    assert r['dimension'] is None
    assert [h['kind'] for h in r['handles']] == ['move']


def test_a_vertex_that_does_not_move_has_no_handle():
    base = corner_box({'id': 'B1', 'params': {}, 'x': 0, 'y': 0})
    nudged = corner_box({'id': 'B1', 'params': {'w': 105}, 'x': 0, 'y': 0})
    assert sv.handle_at_vertex(base, nudged, 5.0, 0, 0, 0) is None  # the origin corner stays
    h = sv.handle_at_vertex(base, nudged, 5.0, 0, 0, 1)
    assert h['kind'] == 'edge' and (h['x'], h['y']) == pytest.approx((0.1, 0.025))


def test_one_handle_without_a_choice_returns_what_there_is():
    assert sv.one_handle([], None) == []
    only = [{'x': 0, 'y': 0}]
    assert sv.one_handle(only, {'a': [0, 0], 'b': [1, 0], 'va': [0, 0], 'vb': [1, 0]}) == only


def test_the_midpoint_of_a_path_lies_on_it():
    assert sv.midpoint_on([[0, 0], [2, 0], [2, 2]]) == [2, 0]
    assert sv.midpoint_on([[0, 0], [4, 0]]) == [2, 0]


def test_a_repeated_point_does_not_move_the_midpoint():
    assert sv.midpoint_on([[0, 0], [0, 0], [4, 0]]) == [2, 0]


def test_numbers_are_written_plainly_for_metal_options():
    assert sv.number_text(80.5) == '80.5'
    assert sv.number_text(1e-12) == '0'
    assert sv.number_text(120.0) == '120'
    assert sv.number_text(0.000012345) == '0.000012345'


# --------------------------------------------------------------------------------------------------- locate

def test_a_point_on_the_outline_is_located_on_its_edge():
    base = corner_box({'id': 'B1', 'params': {}, 'x': 0, 'y': 0})
    assert sv.locate(base, (0.1, 0.025)) == (0, 0, 1, 2, pytest.approx(0.5))  # right side, half way up
    assert sv.locate(base, (0.1001, 0.025)) == (0, 0, 1, 2, pytest.approx(0.5))  # 0.1 um off: still on it
    assert sv.locate(base, (0.1003, 0.025)) is None  # 0.3 um off: not on it
    assert sv.locate(base, (0.0, 0.0))[:3] == (0, 0, 0)


# ---------------------------------------------------------------------------------------------- ruler params

def test_a_ruler_across_a_box_is_changed_one_for_one_by_its_width():
    out = sv.ruler_params(engine(corner_box, WH), doc(), 'B1', [[0.0, 0.025], [0.1, 0.025]])
    assert out['instance'] == 'B1'
    (w,) = out['params']  # the height moves both ends up together: the length does not change
    assert w['name'] == 'w' and w['index'] is None and w['value'] == 100.0 and w['unit'] == ''
    assert w['rate'] == pytest.approx(UM) and w['d0'] == [0.0, 0.0] and w['d1'] == pytest.approx([UM, 0.0])


def test_reversing_the_ruler_does_not_change_the_rate():
    out = sv.ruler_params(engine(corner_box, WH), doc(), 'B1', [[0.1, 0.025], [0.0, 0.025]])
    assert out['params'][0]['rate'] == pytest.approx(UM)  # the left end moves away: the ruler still grows


def test_a_slanted_ruler_ranks_the_parameter_that_changes_it_most_first():
    out = sv.ruler_params(engine(corner_box, WH), doc(), 'B1', [[0.0, 0.0], [0.1, 0.05]])
    assert [p['name'] for p in out['params']] == ['w', 'h']
    w, h = out['params']
    assert w['rate'] == pytest.approx(UM * 100 / (100 ** 2 + 50 ** 2) ** 0.5)
    assert h['rate'] == pytest.approx(UM * 50 / (100 ** 2 + 50 ** 2) ** 0.5)


def test_with_axis_only_that_part_of_the_ruler_counts():
    out = sv.ruler_params(engine(corner_box, WH), doc(), 'B1', [[0.0, 0.0], [0.1, 0.05]], axis='y')
    assert [(p['name'], p['rate']) for p in out['params']] == [('h', pytest.approx(UM))]
    flipped = sv.ruler_params(engine(corner_box, WH), doc(), 'B1', [[0.1, 0.05], [0.0, 0.0]], axis='x')
    assert [(p['name'], p['rate']) for p in flipped['params']] == [('w', pytest.approx(UM))]
    flat = sv.ruler_params(engine(corner_box, WH), doc(), 'B1', [[0.0, 0.025], [0.1, 0.025]], axis='y')
    assert flat == {'instance': 'B1', 'params': []}  # no y part to measure


def test_one_for_one_and_one_moving_end_rank_before_a_bigger_rate():
    def two(inst):
        """A box whose 'w' moves the right side by 1 um per um and whose 's' (scale) moves both sides by 3 um per um."""
        p = inst['params']
        w, s = float(p.get('w', 100)), float(p.get('s', 10))
        left, right = -3 * s, w + 3 * s
        return [shape(inst['id'], [(left, 0), (right, 0), (right, 10), (left, 10)])]

    params = [{'name': 's', 'type': 'number', 'default': 10.0}, {'name': 'w', 'type': 'number', 'default': 100.0}]
    out = sv.ruler_params(engine(two, params), doc(), 'B1', [[-0.03, 0.005], [0.13, 0.005]])
    assert [p['name'] for p in out['params']] == ['w', 's']
    assert out['params'][1]['rate'] == pytest.approx(6 * UM)


def test_a_ruler_to_a_point_off_the_component_moves_only_the_end_on_it():
    out = sv.ruler_params(engine(corner_box, WH), doc(), 'B1', [[0.1, 0.025], [0.5, 0.025]])
    (w,) = out['params']
    assert w['d0'] == pytest.approx([UM, 0.0]) and w['d1'] == [0.0, 0.0]
    assert w['rate'] == pytest.approx(-UM)  # widening the box shortens the ruler to the fixed point


def test_parameters_that_are_rejected_or_change_the_structure_are_left_out():
    def picky(inst):
        p = inst['params']
        if float(p.get('w', 100)) > 100:
            raise ValueError('too wide')
        pts = [(0, 0), (100, 0), (100, 50), (0, 50)]
        if int(p.get('n', 3)) > 3:
            pts.insert(2, (100, 25))
        return [shape(inst['id'], pts)]

    params = [{'name': 'w', 'type': 'number', 'default': 100.0}, {'name': 'n', 'type': 'integer', 'default': 3}]
    assert sv.ruler_params(engine(picky, params), doc(), 'B1', [[0.0, 0.025], [0.1, 0.025]])['params'] == []


def test_ruler_parameters_of_pad_options_carry_their_path_and_label():
    params = [{'name': 'connection_pads', 'type': 'json', 'default': {}, 'pad_defaults': {'claw_length': '30um'}}]
    out = sv.ruler_params(engine(claw, params), doc(connection_pads={'a': {}}), 'B1', [[0.0, 0.005], [0.03, 0.005]])
    (p,) = out['params']
    assert p['path'] == ['connection_pads', 'a', 'claw_length'] and p['label'] == 'a: claw_length' and p['unit'] == 'um'
    assert p['rate'] == pytest.approx(UM)


def test_rulers_that_cannot_be_answered_give_no_parameters():
    eng = engine(corner_box, WH)
    assert sv.ruler_params(eng, doc(), 'B1', [[0.1, 0.1], [0.1, 0.1]]) == {'instance': 'B1', 'params': []}
    far = sv.ruler_params(eng, doc(), 'B1', [[1.0, 1.0], [2.0, 1.0]])
    assert far == {'instance': 'B1', 'params': [], 'note': 'Neither end of the ruler is on this component.'}
    assert sv.ruler_params(eng, doc(component='mystery'), 'B1', [[0, 0], [0.1, 0]]) == {'instance': 'B1', 'params': []}
    empty = engine(lambda inst: [], WH)
    assert sv.ruler_params(empty, doc(), 'B1', [[0, 0], [0.1, 0]]) == {'instance': 'B1', 'params': []}
    slow = sv.ruler_params(engine(corner_box, WH, name='devicelayout'), doc(), 'B1', [[0, 0], [0.1, 0]])
    assert slow['params'] == [] and 'DeviceLayout.jl' in slow['note']


def test_the_ruler_time_budget_stops_probing():
    out = sv.ruler_params(engine(corner_box, WH), doc(), 'B1', [[0.0, 0.025], [0.1, 0.025]], budget_s=-1)
    assert out == {'instance': 'B1', 'params': []}


def test_the_ruler_probe_builds_the_component_at_the_pose_given():
    eng = engine(corner_box, WH)
    d = doc()
    sv.ruler_params(eng, d, 'B1', [[1.0, 2.025], [1.1, 2.025]], pose={'x': 1.0, 'y': 2.0, 'rotation': 90.0, 'junk': 1})
    inst = eng.calls[0]['instances'][0]
    assert (inst['x'], inst['y'], inst['rotation']) == (1.0, 2.0, 90.0) and 'junk' not in inst
    assert d['instances'][0]['x'] == 0.0  # the document itself is not changed


def merged_cross(inst):
    """A bar 'arm' um long (above y = 0) joined to a stub below it, as one merged outline - whose number of points changes with
    the arm's length (a merge that drops a point where two edges line up at the default)."""
    p = inst['params']
    arm, stub = float(p.get('arm', 200)), float(p.get('stub', 50))
    pts = [(-10, -stub), (10, -stub), (10, 0), (10, arm), (-10, arm), (-10, 0)]
    if arm == 200:  # at the default the merge leaves out the points where the stub meets the bar
        pts = [q for q in pts if q[1] != 0]
    return [shape(inst['id'], pts)]


def test_a_merged_outline_that_gains_points_still_offers_what_changes_the_ruler():
    params = [{'name': 'arm', 'type': 'number', 'default': 200.0}, {'name': 'stub', 'type': 'number', 'default': 50.0}]
    out = sv.ruler_params(engine(merged_cross, params), doc(), 'B1', [[0.0, 0.2], [0.0, -0.05]])
    rates = {p['name']: p['rate'] for p in out['params']}
    assert rates == {'arm': pytest.approx(UM, rel=1e-3), 'stub': pytest.approx(UM, rel=1e-3)}  # each lengthens it one for one


# ------------------------------------------------------------------------------------- ruler params with routes

def routed():
    """Box B1 (w x 10 um, its pin on the right side) and a route r1 from that pin to F1 (placed far away): the route's leg
    stands at the pin + its lead. The engine builds whatever the document holds, so it shows what was built with what."""
    calls = []

    def build(d):
        calls.append(d)
        shapes = []
        insts = {i['id']: i for i in d['instances']}
        b1 = insts.get('B1')
        w = float(b1['params'].get('w', 100)) if b1 else None
        if b1:
            shapes.append(shape('B1', [(0, 0), (w, 0), (w, 10), (0, 10)]))
        for c in d['connections']:
            lead = float(str((c.get('params') or {}).get('lead', '40um')).removesuffix('um'))
            x = w + lead
            shapes.append(shape(c['id'] + '_route', [(x, -50), (x + 10, -50), (x + 10, 50), (x, 50)]))
        return {'design': {'shapes': shapes}}

    route_params = lambda: [{'name': 'lead', 'type': 'string', 'default': '40um'}, {'name': 'style', 'type': 'choice', 'default': 'path'},  # noqa: E731
                            {'name': 'count', 'type': 'string', 'default': '4'}]
    eng = types.SimpleNamespace(NAME='fake', library=lambda: [{'name': 'box', 'params': [{'name': 'w', 'type': 'number', 'default': 100.0}]}],
                                build=build, calls=calls, route_params=route_params)
    d = doc()
    d['instances'].append({'id': 'F1', 'component': 'box', 'params': {}, 'x': 0.0, 'y': 0.0, 'rotation': 0.0, 'mirror': False})
    d['connections'].append({'id': 'r1', 'kind': 'route', 'a': {'instance': 'B1', 'port': 'pin'}, 'b': {'instance': 'F1', 'port': 'pin'},
                             'params': {'lead': '40um'}})
    return eng, d


def test_an_end_on_a_route_leaving_the_component_moves_with_the_pin():
    # left side of B1 to the route's leg (140 um): widening the box moves the pin, and the route with it
    eng, d = routed()
    out = sv.ruler_params(eng, d, 'B1', [[0.0, 0.005], [0.14, 0.005]], poses={'F1': {'x': 5.0, 'y': 0.0}})
    (w,) = out['params']
    assert w['name'] == 'w' and w['rate'] == pytest.approx(UM) and w['d0'] == [0.0, 0.0] and w['d1'] == pytest.approx([UM, 0.0])
    scene = eng.calls[-1]
    assert [i['id'] for i in scene['instances']] == ['B1', 'F1'] and [c['id'] for c in scene['connections']] == ['r1']
    assert scene['instances'][1]['x'] == 5.0  # the far end where the build put it


def test_both_ends_on_the_component_need_no_routes():
    eng, d = routed()
    sv.ruler_params(eng, d, 'B1', [[0.0, 0.005], [0.1, 0.005]])
    assert all(c['connections'] == [] for c in eng.calls)


def test_a_route_offers_its_own_lengths():
    eng, d = routed()
    out = sv.ruler_params(eng, d, 'r1_route', [[0.0, 0.005], [0.14, 0.005]])
    (lead,) = out['params']  # not the style (a choice) nor the count (no length unit)
    assert lead['name'] == 'lead' and lead['unit'] == 'um' and lead['value'] == 40.0 and lead['rate'] == pytest.approx(UM)
    assert lead['d0'] == [0.0, 0.0] and lead['d1'] == pytest.approx([UM, 0.0])
    assert d['connections'][0]['params'] == {'lead': '40um'}  # the nudge went to a copy


def test_the_handle_budget_is_20_s_unless_the_environment_says_otherwise(monkeypatch):
    from backend.services.layout import sensitivity

    monkeypatch.delenv('QUDES_HANDLE_BUDGET_S', raising=False)
    assert sensitivity.budget() == 20.0
    monkeypatch.setenv('QUDES_HANDLE_BUDGET_S', '900')
    assert sensitivity.budget() == 900.0
    monkeypatch.setenv('QUDES_HANDLE_BUDGET_S', 'lots')
    assert sensitivity.budget() == 20.0
