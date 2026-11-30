"""Junction circuits (services/jj_circuit.py): pads, wires and junctions shared by GDS 4 Fab, the Design tab and Simulate.

- No size is built in: a template's settings start empty and it is refused, listing what is still to be set; a pad,
  wire or junction missing a size is refused, naming it.
- A pad's cut-out is the user's polygon (or none), cut from the metal exactly where given; the triangle is optional.
- A junction cuts its wire and every wire through it: no metal bridges its gap; for a simulation its box is a sheet as
  wide as its wire, with the line along it, and the rest (pads, bars, loop) is metal.
- A template is placed from a click: the gap's edges, in any direction.
- What cannot be drawn is refused with a reason.
"""
import json
import math

import pytest
from shapely import affinity
from shapely.geometry import Polygon, box
from shapely.ops import unary_union

from backend.services import jj_circuit as jc
from backend.tests.unit import jj_sizes as sz


def _same(a, b, tol=0.01):  # um2: a 1 nm grid moves triangle tips by less than 1 nm
    return a.symmetric_difference(b).area < tol


def test_squid_shape():
    s = jc.template('squid', sz.squid())
    assert [p['id'] for p in s['pads']] == ['island', 'ground']
    assert {w['id']: w['width'] for w in s['wires']} == {'lead': 1.5, 'loop_island': 1.5, 'arm_a': 1.5, 'arm_b': 1.5,
                                                         'loop_ground': 1.5, 'wire': 1.5}
    sim = jc.sim(s)
    assert [j['name'] for j in sim['junctions']] == ['jj_a', 'jj_b']
    # the wiring is one piece of metal but for the two junction boxes: island side and ground side, joined only by them
    pieces = list(getattr(sim['metal'], 'geoms', [sim['metal']]))
    assert len(pieces) == 2
    for j in sim['junctions']:
        assert j['sheet'].area == pytest.approx(1.7 * 1.5)  # taper + finger + gap long, as wide as the arm
        assert all(j['sheet'].touches(p) for p in pieces)  # a sheet joins the two sides
        (x0, y0), (x1, y1) = j['line']
        assert x1 - x0 == pytest.approx(1.7) and y0 == y1  # along the arm, island to ground


# ------------------------------------------------------------------------------------------------ nothing built in
def test_the_templates_start_empty():
    assert set(jc.defaults('single').values()) == {None}
    assert set(jc.defaults('squid').values()) == {None}
    assert 'cutout' in jc.defaults('single') and 'triangle_sides' in jc.defaults('squid')


def test_a_template_with_settings_not_set_is_refused_with_the_list_of_them():
    with pytest.raises(jc.CircuitError) as err:
        jc.template('single')
    said = str(err.value)
    assert 'Set these first: ' in said
    listed = said.split('Set these first: ')[1].rstrip('.').split(', ')
    # every setting (the triangle's sizes wait for triangle_sides to say there is a triangle)
    assert listed == [k for k in jc.SINGLE if k not in jc.TRIANGLE_KEYS]
    # with some set, only the rest is asked for; a triangle on the pads asks for its sizes too
    given = {k: v for k, v in sz.single().items() if k not in ('finger_length', 'triangle_overlap')}
    with pytest.raises(jc.CircuitError, match=r'Set these first: finger_length, triangle_overlap\.$'):
        jc.template('single', given)
    # no triangle: its sizes are not needed
    given = {k: v for k, v in sz.single(triangle_sides='none').items() if not k.startswith('triangle_') or k == 'triangle_sides'}
    assert all(p['triangle'] is None for p in jc.template('single', given)['pads'])
    # fit measures the metal gap, so it does not ask for it, but for the rest
    metal = unary_union([box(-100, -50, 0, 50), box(sz.GAP, -50, 120, 50)])
    with pytest.raises(jc.CircuitError, match=r'Set these first: junction_width\.$'):
        jc.fit('single', metal, 5, 0, 0, {k: v for k, v in sz.SINGLE.items() if k != 'junction_width'})


@pytest.mark.parametrize('part, said', [
    ({'pads': [{'id': 'p', 'at': [0, 0], 'dir': 0, 'inset': 1, 'side': 3}]}, r'Pad p: set its back, shift \(um\)'),
    ({'wires': [{'id': 'w', 'points': [[0, 0], [9, 0]]}]}, r'Wire w: set its width'),
    ({'wires': [{'id': 'w', 'points': [[0, 0], [9, 0]], 'width': 1}],
      'junctions': [{'id': 'j', 'wire': 'w', 'at': [1, 0], 'width': 0.3, 'finger_length': 1.0}]}, r'Junction j: set its taper length, gap'),
    ({'pads': [{'id': 'p', 'at': [0, 0], 'dir': 0, **sz.PAD, 'triangle': {'base': 6, 'height': 4}}]}, r"Pad p's triangle: set its overlap, shift"),
])
def test_a_part_without_its_sizes_is_refused_naming_them(part, said):
    with pytest.raises(jc.CircuitError, match=said):
        jc.normalize(part)


# ------------------------------------------------------------------------------------------------ pads and cut-outs
def test_a_pad_with_the_users_polygon_cut_out_is_cut_exactly_there():
    pad = {'id': 'p', 'at': [10, 20], 'dir': 90, **sz.PAD, 'cutout': sz.RING}
    f = jc.fab({'pads': [pad]})
    # the cut-out: the ring turned with the pad (u along dir = +y) and put on its edge point
    want = affinity.translate(affinity.rotate(Polygon(sz.RING), 90, origin=(0, 0)), 10, 20)
    (cut,) = f['cut']
    assert _same(cut, want, 1e-9)
    # the pad covers it: back (3) behind its deepest point (u = -4), inset (1) past the edge, side (3) past its top and bottom
    want_pad = affinity.translate(affinity.rotate(box(-7, -5.5, 1, 5.5), 90, origin=(0, 0)), 10, 20)
    assert _same(f['metal']['pad_p'], want_pad, 1e-9)
    assert f['metal']['pad_p'].contains(cut)
    # the open side on the edge: the pad's pin is as wide as it
    assert jc.pad_mouth(jc.normalize({'pads': [pad]})['pads'][0]) == pytest.approx(0.8)
    # given as text, the same
    text = ' '.join(f'{u:g},{v:g}' for u, v in sz.RING)
    assert jc.normalize({'pads': [{**pad, 'cutout': text}]})['pads'][0]['cutout'] == sz.RING


def test_a_pad_with_no_cut_out_cuts_nothing():
    pad = {'id': 'p', 'at': [0, 0], 'dir': 0, **sz.PAD}
    for cutout in (None, 'none', ''):
        f = jc.fab({'pads': [{**pad, 'cutout': cutout}]})
        assert f['cut'] == [] and 'triangle_p' not in f['metal']
        assert _same(f['metal']['pad_p'], box(-3, -3, 1, 3), 1e-9)  # back behind the edge, inset past it, side either side
    with_tri = jc.fab({'pads': [{**pad, 'triangle': sz.TRIANGLE}]})
    tri = with_tri['metal']['triangle_p']
    assert tri.intersection(with_tri['metal']['pad_p']).area == pytest.approx(9.0)  # its overlap over the pad


@pytest.mark.parametrize('cutout, said', [
    ([[0, 0], [1, 1]], 'three points'),
    ([[0, 0], [-2, 2], [-2, 0], [0, 2]], 'not a simple polygon'),
    ('0,0 -1,0 -1', 'pairs'),
])
def test_a_bad_cut_out_is_refused(cutout, said):
    with pytest.raises(jc.CircuitError, match=said):
        jc.normalize({'pads': [{'id': 'p', 'at': [0, 0], 'dir': 0, **sz.PAD, 'cutout': cutout}]})


def test_a_template_with_the_cut_out_none_has_pads_without_one():
    s = jc.template('single', sz.single(cutout='none', triangle_sides='island'))
    assert [p['cutout'] for p in s['pads']] == [None, None]
    assert s['pads'][0]['triangle'] == {'base': 6.0, 'height': 4.0, 'overlap': 9.0, 'shift': 0.0} and s['pads'][1]['triangle'] is None
    assert jc.fab(s)['cut'] == []
    s = jc.template('single', sz.single())
    assert [len(p['cutout']) for p in s['pads']] == [8, 8] and len(jc.fab(s)['cut']) == 2


# ------------------------------------------------------------------------------------------------ junction cuts
def test_a_junction_cuts_every_wire_through_it():
    spec = {'pads': [], 'wires': [{'id': 'a', 'points': [[-10, 0], [10, 0]], 'width': 2},
                                  {'id': 'b', 'points': [[0, -0.5], [0, 0.5]], 'width': 1}],  # a stub across the junction
            'junctions': [{'id': 'j', 'wire': 'a', 'at': [0, 0], **sz.JUNCTION, 'taper_length': 0.6, 'gap': 0.3}]}
    sim = jc.sim(spec)
    assert len(list(getattr(sim['metal'], 'geoms', [sim['metal']]))) == 2  # still cut in two
    f = jc.fab(spec)
    assert 'wire_b' not in f['metal']  # the stub lay wholly in the junction's cut
    jm = f['metal']['wire_a']
    assert not jm.intersects(box(-0.94, -1.5, 0.94, 1.5))


# ------------------------------------------------------------------------------------------------ placing from a click
def _metal_lr():
    return unary_union([box(-100, -50, 0, 50), box(sz.GAP, -50, 120, 50)])


@pytest.mark.parametrize('angle', [0, 90, 180, 270])
def test_single_fits_the_gap_in_any_direction(angle):
    a = math.radians(angle)
    metal = affinity.rotate(_metal_lr(), angle, origin=(0, 0))
    turn = lambda x, y: (x * math.cos(a) - y * math.sin(a), x * math.sin(a) + y * math.cos(a))  # noqa: E731
    out = jc.fit('single', metal, *turn(4, 3), angle, sz.SINGLE)
    assert out['settings']['metal_gap'] == pytest.approx(sz.GAP)
    assert out['origin'] == pytest.approx(list(turn(15, 3)), abs=1e-6)
    j = out['spec']['junctions'][0]
    assert j['at'] == pytest.approx(list(turn(15, 3)), abs=1e-6) and j['angle'] == pytest.approx(angle % 360)


def test_transformed_keeps_the_shapes():
    s = jc.template('squid', sz.squid())
    moved = jc.transformed(s, (100, -50), 90)
    for key in ('metal', 'cut'):
        pick = (lambda f: list(f['metal'].values())) if key == 'metal' else (lambda f: f['cut'])  # noqa: E731
        a = unary_union(pick(jc.fab(s)))
        b = unary_union(pick(jc.fab(moved)))
        assert _same(affinity.translate(affinity.rotate(a, 90, origin=(0, 0)), 100, -50), b)


# ------------------------------------------------------------------------------------------------ refusals
J = sz.JUNCTION


@pytest.mark.parametrize('spec, said', [
    ({'wires': [{'id': 'w', 'points': [[0, 0]], 'width': 1}]}, 'two different points'),
    ({'wires': [{'id': 'w', 'points': [[0, 0], [1, 0]], 'width': 0}]}, 'above 0'),
    ({'wires': [{'id': 'w', 'points': [[0, 0], [9, 0]], 'width': 1}], 'junctions': [{'id': 'j', 'wire': 'x', 'at': [1, 0], **J}]}, 'on no wire'),
    ({'wires': [{'id': 'w', 'points': [[0, 0], [9, 0]], 'width': 1}], 'junctions': [{'id': 'j', 'wire': 'w', 'at': [1, 2], **J}]}, 'not on its wire'),
    ({'wires': [{'id': 'w', 'points': [[0, 0], [9, 0]], 'width': 0.1}], 'junctions': [{'id': 'j', 'wire': 'w', 'at': [1, 0], **J}]}, 'wider than its wire'),
    ({'wires': [{'id': 'w', 'points': [[0, 0], [9, 0]], 'width': 1}, {'id': 'w', 'points': [[0, 1], [9, 1]], 'width': 1}]}, 'both called'),
    ({}, 'empty'),
])
def test_what_cannot_be_drawn_is_refused(spec, said):
    with pytest.raises(jc.CircuitError, match=said):
        jc.normalize(spec)


def test_template_settings_are_checked():
    with pytest.raises(jc.CircuitError, match='Unknown junction setting'):
        jc.template('single', {'bogus': 1})
    with pytest.raises(jc.CircuitError, match='too narrow'):
        jc.template('single', sz.single(metal_gap=3.5))
    with pytest.raises(jc.CircuitError, match='SQUID loop'):
        jc.template('squid', sz.squid(metal_gap=12))
    with pytest.raises(jc.CircuitError, match='triangle_sides is one of'):
        jc.template('single', sz.single(triangle_sides='left'))
    with pytest.raises(jc.CircuitError, match='Unknown junction template'):
        jc.template('tetris')
    assert json.loads(json.dumps(jc.template('squid', sz.squid())))  # a spec is plain JSON


def test_resolve_a_template_or_a_hand_drawn_spec():
    assert jc.resolve('squid', sz.squid()) == jc.normalize(jc.template('squid', sz.squid()))
    hand = {'wires': [{'id': 'w', 'points': [[0, 0], [5, 0]], 'width': 1}]}
    assert jc.resolve('custom', None, hand)['wires'][0]['width'] == 1.0
    assert jc.resolve(None, None, hand) == jc.resolve('custom', None, hand)
    moved = jc.placed('single', sz.single(metal_gap=40), None, (1000, 2000), 90)
    assert moved['junctions'][0]['at'] == pytest.approx([1000, 2000]) and moved['junctions'][0]['angle'] == 90
