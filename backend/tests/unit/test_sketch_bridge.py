"""Tangent connections between two circles of the Component Builder (the 'bridge' shape)."""
import math

import pytest
from shapely.geometry import Point, Polygon

from backend.services.sketch import codegen_metal, model
from backend.services.sketch.corners import bridge_points

A, B = (0.0, 0.0, 10.0), (50.0, 0.0, 20.0)


def on(circle, p, tol=1e-6):
    return abs(math.hypot(p[0] - circle[0], p[1] - circle[1]) - circle[2]) < tol


def tangent_at(circle, p, q, tol=0.02):
    """The segment p -> q leaves the circle at p at right angles to its radius."""
    rx, ry = p[0] - circle[0], p[1] - circle[1]
    sx, sy = q[0] - p[0], q[1] - p[1]
    return abs(rx * sx + ry * sy) / (math.hypot(rx, ry) * math.hypot(sx, sy)) < tol


@pytest.mark.parametrize('style,kw', [('straight', {}), ('arc', {'radius': 30}), ('arc', {'radius': 80, 'convex': True}),
                                      ('spline', {'angle_a': 60, 'angle_b': 70})])
def test_each_curve_starts_and_ends_on_the_circles_and_is_tangent_to_them(style, kw):
    poly = bridge_points(A, B, style, res=64, **kw)
    n = len(poly) // 2  # the first half is one side, the second half the other, back again
    side = poly[:n]
    assert on(A, side[0]) and on(B, side[-1])
    assert tangent_at(A, side[0], side[1]) and tangent_at(B, side[-1], side[-2])
    assert on(A, poly[-1]) and on(B, poly[n])  # the other side too
    mirror = [(x, -y) for x, y in poly[n:][::-1]]
    assert all(abs(p[0] - q[0]) < 1e-9 and abs(p[1] - q[1]) < 1e-9 for p, q in zip(side, mirror))  # symmetric about the axis


def test_the_circles_and_the_straight_bridge_make_the_convex_hull():
    poly = Polygon(bridge_points(A, B, 'straight'))
    union = poly.union(Point(A[0], A[1]).buffer(A[2], 256)).union(Point(B[0], B[1]).buffer(B[2], 256))
    assert union.convex_hull.difference(union).area < 1.0  # nothing left to fill between them
    assert poly.is_valid


def test_a_concave_arc_is_narrower_in_the_middle_than_the_straight_bridge_and_a_convex_one_wider():
    width = lambda **kw: Polygon(bridge_points((0, 0, 20), (100, 0, 20), res=64, **kw)).intersection(  # noqa: E731
        Polygon([(49, -99), (51, -99), (51, 99), (49, 99)])).bounds[3] * 2  # height of the waist at x = 50
    straight, concave, convex = width(style='straight'), width(style='arc', radius=60), width(style='arc', radius=150, convex=True)
    assert concave < straight - 1 and convex > straight + 1


def test_a_spline_angle_of_90_degrees_is_the_straight_bridge_between_equal_circles():
    spline = Polygon(bridge_points((0, 0, 10), (80, 0, 10), 'spline', angle_a=90, angle_b=90, res=64))
    straight = Polygon(bridge_points((0, 0, 10), (80, 0, 10), 'straight'))
    assert spline.symmetric_difference(straight).area < 0.5


@pytest.mark.parametrize('call,message', [
    (lambda: bridge_points(A, (0, 0, 5)), 'same center'),
    (lambda: bridge_points((0, 0, 30), (5, 0, 10)), 'inside the other'),
    (lambda: bridge_points(A, B, 'arc', radius=2), 'too small'),
    (lambda: bridge_points((0, 0, 20), (100, 0, 20), 'arc', radius=40), 'would cross'),
    (lambda: bridge_points(A, B, 'arc', radius=15, convex=True), 'larger than both'),
    (lambda: bridge_points(A, B, 'arc', radius=-3), 'positive'),
    (lambda: bridge_points(A, B, 'spline', angle_a=0), 'between 0 and 180'),
    (lambda: bridge_points(A, B, 'spline', tension=0), 'tension'),
    (lambda: bridge_points(A, B, 'zigzag'), 'style'),
])
def test_circles_that_cannot_be_joined_say_why(call, message):
    with pytest.raises(ValueError, match=message):
        call()


def definition(**bridge):
    return {'name': 'Ears', 'params': [{'name': 'neck', 'value': 30, 'unit': 'um', 'exposed': True}], 'shapes': [
        {'id': 's1', 'name': 'left', 'kind': 'circle', 'cx': '-100', 'cy': '60', 'r': '40'},
        {'id': 's2', 'name': 'mid', 'kind': 'circle', 'cx': '0', 'cy': '0', 'r': '60'},
        {'id': 's3', 'name': 'web', 'kind': 'bridge', 'a': 's1', 'b': 's2', **bridge}]}


def test_a_bridge_evaluates_to_a_polygon_and_follows_its_formulas():
    ev = model.evaluate(model.normalize(definition(style='arc', radius='neck')))
    assert ev['ok'] and [s['kind'] for s in ev['shapes']] == ['circle', 'circle', 'bridge']
    small = model.evaluate(model.normalize(definition(style='arc', radius='neck')), {'neck': 5})  # too small to reach both
    assert not small['ok'] and small['errors'][0]['id'] == 's3' and 'too small' in small['errors'][0]['message']
    assert [s['kind'] for s in small['shapes']] == ['circle', 'circle']  # the circles are still drawn


def test_a_bridge_must_join_two_different_circles_of_the_component():
    with pytest.raises(model.SketchError, match='not a circle'):
        model.normalize(definition(a='s9'))
    with pytest.raises(model.SketchError, match='two different'):
        model.normalize(definition(a='s1', b='s1'))
    with pytest.raises(model.SketchError, match='style'):
        model.normalize(definition(style='zigzag'))
    d = model.normalize(definition())
    assert d['shapes'][2]['style'] == 'straight' and d['shapes'][2]['curve'] == 'concave'


def test_the_generated_class_draws_the_same_bridge(tmp_path, monkeypatch):
    import importlib
    import sys

    from qiskit_metal import designs

    defn = definition(style='spline', angle='55', angle_b='65', tension='1.2')
    src = codegen_metal.generate(defn)
    assert '_bridge_points(' in src
    monkeypatch.syspath_prepend(str(tmp_path))
    (tmp_path / 'ears.py').write_text(src, encoding='utf-8')
    sys.modules.pop('ears', None)
    cls = importlib.import_module('ears').Ears
    design = designs.DesignPlanar()
    design.overwrite_enabled = True
    cls(design, 'X', options={})
    rows = {r['name']: r['geometry'] for _, r in design.qgeometry.tables['poly'].iterrows()}
    expected = [s for s in model.evaluate(model.normalize(defn))['shapes'] if s['kind'] == 'bridge'][0]['polygon']
    got = Polygon(rows['web'])
    assert got.symmetric_difference(Polygon([(x * 1e-3, y * 1e-3) for x, y in expected])).area < 1e-9
