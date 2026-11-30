"""Etch bias (services/etch_bias.py): every edge of the metal is taken back, perpendicular to itself, by the bias.

Rules: metal shrinks and the cut-outs of the ground plane grow, so the ground plane's edges retract too (the chip outline does not);
a straight edge moves in by the bias, a curved one along its normal (a circle loses the bias off its radius); corners stay sharp;
a trace narrower than twice the bias is gone; helpers and junctions are left as drawn; no bias changes nothing.
"""
import math

import pytest
from shapely.geometry import Point, Polygon

from backend.services import etch_bias as eb
from backend.services.geometry_export import _encode_polygons, compute_ground, geom_from_polygons


def shape(geom, **kw):
    return {'id': 0, 'component': 'C', 'element': 'e', 'kind': 'poly', 'layer': 1, 'chip': 'main', 'subtract': False, 'helper': False,
            'polygons': _encode_polygons(geom), 'lines': [], **kw}


def geom(s):
    return geom_from_polygons(s['polygons'])


def rect(x0, y0, x1, y1):
    return Polygon([(x0, y0), (x1, y0), (x1, y1), (x0, y1)])


def test_the_bias_is_taken_from_micrometers():
    assert eb.bias_mm(0.3) == pytest.approx(0.0003)
    assert eb.bias_mm('0.3') == pytest.approx(0.0003)
    for bad in (None, '', 'x', -1, 0, float('nan')):
        assert eb.bias_mm(bad) == 0.0


def test_a_straight_edge_moves_in_by_the_bias_on_every_side():
    s = shape(rect(0, 0, 10, 4))
    eb.apply([s], 0.3)
    assert geom(s).bounds == pytest.approx((0.3, 0.3, 9.7, 3.7))
    assert geom(s).area == pytest.approx(9.4 * 3.4)


def test_a_curved_edge_is_pulled_in_along_its_normal():
    s = shape(Point(0, 0).buffer(5, quad_segs=64))
    before = geom(s).area
    eb.apply([s], 0.3)
    r = math.sqrt(geom(s).area / math.pi)
    assert r == pytest.approx(4.7, abs=0.01)      # a radius of 5 loses the bias
    assert geom(s).area < before
    # every point of the new outline is the bias inside the old one, not just the bounding box
    outline = geom(s).exterior if geom(s).geom_type == 'Polygon' else geom(s).geoms[0].exterior
    assert max(abs(math.hypot(x, y) - 4.7) for x, y in outline.coords) < 0.01


def test_corners_stay_sharp_also_the_inner_corner_of_an_l():
    l_shape = Polygon([(0, 0), (10, 0), (10, 4), (4, 4), (4, 10), (0, 10)])
    s = shape(l_shape)
    eb.apply([s], 0.5)
    pts = geom(s).exterior.coords
    # an L with its edges 0.5 in: 6 corners, all at right angles, none rounded off
    assert len(pts) - 1 == 6
    assert all(abs(a[0] - b[0]) < 1e-9 or abs(a[1] - b[1]) < 1e-9 for a, b in zip(pts, pts[1:]))
    assert (3.5, 3.5) in {(round(x, 6), round(y, 6)) for x, y in pts}   # the inner corner: both its edges moved in, to a sharp corner


def test_a_hole_of_the_metal_gets_bigger():
    ring = Polygon([(0, 0), (10, 0), (10, 10), (0, 10)], [[(4, 4), (6, 4), (6, 6), (4, 6)]])
    s = shape(ring)
    eb.apply([s], 0.25)
    assert geom(s).area == pytest.approx(9.5 * 9.5 - 2.5 * 2.5)


def test_a_cut_out_grows_and_a_trace_narrower_than_twice_the_bias_is_gone():
    cut = shape(rect(2, 2, 4, 4), subtract=True)
    thin = shape(rect(0, 0, 10, 0.4))
    eb.apply([cut, thin], 0.25)
    assert geom(cut).bounds == pytest.approx((1.75, 1.75, 4.25, 4.25))
    assert thin['polygons'] == []                              # 0.4 < 2 x 0.25


def test_helpers_and_junctions_are_left_as_drawn_and_no_bias_changes_nothing():
    helper = shape(rect(0, 0, 4, 4), helper=True)
    junction = shape(rect(0, 0, 4, 4), kind='junction')
    plain = shape(rect(0, 0, 4, 4))
    before = [dict(helper), dict(junction), dict(plain)]
    eb.apply([helper, junction], 0.3)
    assert [helper, junction] == before[:2]
    eb.apply([plain], 0)
    assert plain == before[2]


def test_the_ground_plane_retracts_from_the_cut_outs_but_not_from_the_chip_outline():
    chip = {'name': 'main', 'bounds': [-5.0, -5.0, 5.0, 5.0]}
    cut = shape(rect(-1, -1, 1, 1), subtract=True)
    plain = compute_ground([chip], [dict(cut)])[0]
    eb.apply([cut], 0.1)
    biased = compute_ground([chip], [cut])[0]
    area = lambda g: geom_from_polygons(g['polygons']).area  # noqa: E731
    assert area(plain) == pytest.approx(100 - 4)
    assert area(biased) == pytest.approx(100 - 2.2 * 2.2)
    assert geom_from_polygons(biased['polygons']).bounds == pytest.approx((-5, -5, 5, 5))   # the chip edge is where it was
