"""Fillets, chamfers and circles of the Component Builder (services/sketch/corners.py).

A fillet of radius r is a true arc tangent to both edges (sampled `res` points per quarter turn); a chamfer cuts the
corner at distance d along each edge. Two corners share the edge between them, so when their cuts do not fit on it both
are reduced equally; collinear corners are left alone; the ends of a polyline are never rounded.
"""
import math

import pytest
from shapely.geometry import Polygon

from backend.services.sketch.corners import circle_points, round_corners

SQUARE = [(0, 0), (100, 0), (100, 100), (0, 100)]


def area(pts):
    return Polygon(pts).area


def test_a_zero_radius_changes_nothing():
    assert round_corners(SQUARE, [0] * 4, [0] * 4) == [(float(x), float(y)) for x, y in SQUARE]


def test_a_fillet_removes_exactly_the_corner_it_rounds():
    r = 10
    out = round_corners(SQUARE, [r, 0, 0, 0], [0] * 4, True, 64)
    assert area(out) == pytest.approx(10000 - (r * r - math.pi * r * r / 4), rel=1e-4)


def test_fillet_points_lie_on_the_arc_and_touch_both_edges_tangentially():
    out = round_corners(SQUARE, [10, 0, 0, 0], [0] * 4, True, 16)
    arc = [p for p in out if p[0] < 10.0000001 and p[1] < 10.0000001 and p != (0.0, 100.0)]
    assert arc[0] == pytest.approx((0, 10)) and arc[-1] == pytest.approx((10, 0))  # tangent points, t = r for a right angle
    for x, y in arc:
        assert math.hypot(x - 10, y - 10) == pytest.approx(10)  # center (10, 10)
    assert len(arc) == 17  # 16 per quarter turn


def test_resolution_sets_the_number_of_arc_points():
    few = round_corners(SQUARE, [10, 0, 0, 0], [0] * 4, True, 2)
    many = round_corners(SQUARE, [10, 0, 0, 0], [0] * 4, True, 20)
    assert len(many) - len(few) == 18


def test_a_chamfer_cuts_the_corner_straight():
    out = round_corners(SQUARE, [0] * 4, [0, 15, 0, 0], True)
    assert (100.0, 15.0) in [(round(x, 9), round(y, 9)) for x, y in out] and (85.0, 0.0) in [(round(x, 9), round(y, 9)) for x, y in out]
    assert area(out) == pytest.approx(10000 - 15 * 15 / 2)


def test_a_fillet_wins_when_a_corner_has_both():
    both = round_corners(SQUARE, [10, 0, 0, 0], [30, 0, 0, 0], True, 8)
    only = round_corners(SQUARE, [10, 0, 0, 0], [0] * 4, True, 8)
    assert both == only


def test_neighboring_fillets_that_do_not_fit_are_reduced_equally():
    # 100 wide: two corners asking for r = 80 would need 160
    out = round_corners(SQUARE, [80, 80, 0, 0], [0] * 4, True, 16)
    poly = Polygon(out)
    assert poly.is_valid and poly.area < 10000
    assert (50.0, 0.0) in [(round(x, 9), round(y, 9)) for x, y in out]  # both tangent points meet mid-edge: r = 50 each


def test_an_oversized_fillet_on_a_rectangle_is_clamped_not_broken():
    rect = [(0, 0), (100, 0), (100, 60), (0, 60)]
    out = round_corners(rect, [500, 500, 500, 500], [0] * 4, True, 16)
    poly = Polygon(out)
    assert poly.is_valid and 0 < poly.area < 6000
    assert max(p[0] for p in out) == pytest.approx(100) and max(p[1] for p in out) == pytest.approx(60)


def test_collinear_and_degenerate_corners_are_left_alone():
    pts = [(0, 0), (50, 0), (100, 0), (100, 100), (0, 100)]
    out = round_corners(pts, [10] * 5, [0] * 5, True, 4)
    assert (50.0, 0.0) in out  # the middle of a straight edge
    dup = [(0, 0), (0, 0), (100, 0), (100, 100)]
    assert Polygon(round_corners(dup, [5] * 4, [0] * 4)).is_valid


def test_the_ends_of_a_polyline_are_never_rounded():
    line = [(0, 0), (100, 0), (100, 100)]
    out = round_corners(line, [30, 30, 30], [0] * 3, False, 8)
    assert out[0] == (0.0, 0.0) and out[-1] == (100.0, 100.0)
    assert (70.0, 0.0) in [(round(x, 9), round(y, 9)) for x, y in out]  # only the middle vertex is rounded
    assert len(out) > 3


def test_a_polyline_fillet_larger_than_its_segments_is_clamped():
    out = round_corners([(0, 0), (10, 0), (10, 10)], [0, 500, 0], [0] * 3, False, 8)
    xs = [p[0] for p in out]
    assert min(xs) >= -1e-9 and max(xs) <= 10 + 1e-9 and out[0] == (0.0, 0.0)


def test_acute_corners_round_too():
    tri = [(0, 0), (100, 0), (50, 20)]
    out = round_corners(tri, [5, 0, 0], [0] * 3, True, 16)
    poly = Polygon(out)
    assert poly.is_valid and poly.area < Polygon(tri).area


def test_input_lists_are_not_modified():
    pts, fil = [(0, 0), (100, 0), (100, 100), (0, 100)], [10, 0, 0, 0]
    round_corners(pts, fil, [0] * 4)
    assert pts == [(0, 0), (100, 0), (100, 100), (0, 100)] and fil == [10, 0, 0, 0]


def test_circle_points():
    pts = circle_points(5, -3, 12.5, 64)
    assert len(pts) == 64 and pts[0] == pytest.approx((17.5, -3))
    assert all(math.hypot(x - 5, y + 3) == pytest.approx(12.5) for x, y in pts)
    assert area(pts) == pytest.approx(math.pi * 12.5 ** 2, rel=0.01)
