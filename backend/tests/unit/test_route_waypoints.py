"""The route through waypoints (services/layout/route_waypoints.py and the Metal engine's handling of its options).

Corners are rounded here, each with its own radius: a waypoint is [x, y] (the route's fillet) or [x, y, radius]. A radius that
does not fit between the neighboring corners is cut back instead of being skipped, so a corner is never left sharp for want of room.
"""
import math

import numpy as np
import pytest

from backend.services.layout import engine_metal, route_waypoints
from backend.services.layout.route_waypoints import round_polyline


def center_distance(points, center):
    return [math.hypot(p[0] - center[0], p[1] - center[1]) for p in points]


def test_a_right_angle_becomes_a_quarter_circle_of_the_radius():
    out = round_polyline([[0, 0], [10, 0], [10, 10]], [0, 1, 0])
    assert out[0].tolist() == [0, 0] and out[-1].tolist() == [10, 10]  # the ends stay
    arc = out[1:-1]
    assert len(arc) > 4
    assert all(d == pytest.approx(1.0, abs=1e-9) for d in center_distance(arc, (9, 1)))
    assert arc[0].tolist() == pytest.approx([9, 0]) and arc[-1].tolist() == pytest.approx([10, 1])  # tangent points, 1 back from the corner


def test_radius_zero_leaves_the_corner_sharp():
    out = round_polyline([[0, 0], [10, 0], [10, 10]], [0, 0, 0])
    assert out.tolist() == [[0, 0], [10, 0], [10, 10]]


def test_each_corner_has_its_own_radius():
    out = round_polyline([[0, 0], [10, 0], [10, 10], [0, 10]], [0, 1, 3, 0])
    first = [p for p in out if p[0] > 8 and p[1] < 4]  # near the first corner
    second = [p for p in out if p[0] > 6 and p[1] > 6]  # near the second
    assert all(d == pytest.approx(1.0, abs=1e-9) for d in center_distance(first[:3], (9, 1)))
    assert all(d == pytest.approx(3.0, abs=1e-9) for d in center_distance(second[1:4], (7, 7)))


def test_a_radius_that_does_not_fit_is_cut_back_not_dropped():
    out = round_polyline([[0, 0], [10, 0], [10, 2]], [0, 5, 0])  # the second leg is only 2 long
    arc = out[1:-1]
    assert len(arc) > 2
    assert arc[-1].tolist() == pytest.approx([10, 2])  # the arc takes the whole short end leg
    assert all(d == pytest.approx(2.0, abs=1e-9) for d in center_distance(arc, (8, 2)))


def test_two_neighboring_corners_share_a_leg():
    out = round_polyline([[0, 0], [10, 0], [10, 4], [20, 4]], [0, 5, 5, 0])  # the middle leg is 4: each corner may use 2 of it
    assert out[:, 1].max() <= 4 + 1e-9 and out[:, 0].max() <= 20 + 1e-9
    corners = [p for p in out if 9 < p[0] < 11]
    assert any(abs(p[0] - 10) < 1e-9 and abs(p[1] - 2) < 1e-9 for p in corners)  # the two arcs meet in the middle of the leg
    assert [p[1] for p in corners] == sorted(p[1] for p in corners)  # the first arc stops at 2, the second starts there


def test_straight_runs_and_short_lists_are_unchanged():
    assert round_polyline([[0, 0], [5, 0], [10, 0]], [0, 3, 0]).tolist() == [[0, 0], [5, 0], [10, 0]]
    assert round_polyline([[0, 0], [1, 1]], [0, 0]).tolist() == [[0, 0], [1, 1]]


def test_a_diagonal_corner_is_rounded_too():
    out = round_polyline([[0, 0], [10, 0], [15, 5]], [0, 2, 0])
    assert len(out) > 4
    center = out[len(out) // 2]
    assert 0 < center[1] < 1.5  # the arc cuts the corner


def test_the_class_source_is_self_contained():
    src = route_waypoints.source()
    assert 'class RouteWaypoints(QRoute)' in src and 'def round_polyline' in src
    assert 'backend' not in src
    compile(src, '<route>', 'exec')


# --- waypoints as the Design tab stores them: [x, y, locked, fillet in um] -------------------------------------------------------

def test_anchors_are_reduced_to_what_the_route_needs():
    out = engine_metal._anchors([[1, 2], [3, 4, 1], [5, 6, 0, 250], [7, 8, 1, 0]])
    assert out == [[1, 2], [3, 4], [5, 6, 0.25], [7, 8, 0.0]]  # the lock goes; the fillet becomes mm


def test_bad_anchors_are_refused_with_the_reason():
    with pytest.raises(ValueError, match='anchor 2'):
        engine_metal._anchors([[1, 2], [3]])
    with pytest.raises(ValueError, match='fillet'):
        engine_metal._anchors([[1, 2, 0, -5]])
    with pytest.raises(ValueError, match='list'):
        engine_metal._anchors('x')
    assert engine_metal._anchors(None) == [] and engine_metal._anchors([]) == []


def test_numpy_points_are_accepted_by_the_rounding():
    assert round_polyline(np.array([[0, 0], [4, 0], [4, 4]]), [0, 1, 0]).shape[1] == 2


# --- a meander in the longest piece ---------------------------------------------------------------------------------------

def _rounded_length(pts, radii):
    return route_waypoints.polyline_length(round_polyline(pts, radii))


@pytest.mark.parametrize('total', [3.2, 4.0, 6.0])
def test_a_meander_makes_the_route_the_total_length(total):
    pts = [[0, 0], [3, 0]]
    new, radii = route_waypoints.meander_piece(pts, [0, 0], total, 0.2, 0.0, 0.05)
    assert _rounded_length(new, radii) == pytest.approx(total, abs=1e-6)
    assert len(new) > 2 and len(new) == len(radii)


def test_the_meander_goes_in_the_longest_piece_and_keeps_the_waypoints():
    pts = [[0, 0], [0.5, 0], [0.5, 3], [1.0, 3]]
    new, radii = route_waypoints.meander_piece(pts, [0, 0.05, 0.05, 0], 5.0, 0.2, 0.0, 0.05)
    xs = [round(p[0], 6) for p in new]
    assert all(any(abs(p[0] - q[0]) < 1e-9 and abs(p[1] - q[1]) < 1e-9 for p in new) for q in pts)  # the corners are all still there
    assert min(xs) >= 0 and max(xs) <= 1.0 + 1e-9
    assert _rounded_length(new, radii) == pytest.approx(5.0, abs=1e-6)
    assert max(abs(p[1]) for p in new) <= 3.0 + 1e-9  # the teeth stay along the long (vertical) piece


def test_a_route_already_that_long_or_a_piece_too_short_is_left_alone():
    pts = [[0, 0], [1, 0]]
    same, _ = route_waypoints.meander_piece(pts, [0, 0], 0.9, 0.2, 0.0, 0.05)
    assert len(same) == 2
    short, _ = route_waypoints.meander_piece(pts, [0, 0], 3.0, 0.9, 0.0, 0.05)  # no room for two teeth that far apart
    assert len(short) == 2


def test_asymmetry_shifts_the_teeth_to_one_side():
    pts = [[0, 0], [3, 0]]
    a, ra = route_waypoints.meander_piece(pts, [0, 0], 5.0, 0.2, 0.0, 0.05)
    b, rb = route_waypoints.meander_piece(pts, [0, 0], 5.0, 0.2, 0.05, 0.05)
    assert min(p[1] for p in a) == pytest.approx(-max(p[1] for p in a), abs=1e-6)
    assert max(p[1] for p in b) > max(p[1] for p in a) - 1e-6 and min(p[1] for p in b) > min(p[1] for p in a)
    assert _rounded_length(b, rb) == pytest.approx(5.0, abs=1e-6)


def test_squared_up_puts_a_corner_into_every_slanted_piece():
    out = route_waypoints.squared_up([[0, 0], [1, 0], [3, 1], [3, 2]])  # the slanted piece keeps going the way the one before did
    assert [list(map(float, p)) for p in out] == [[0, 0], [1, 0], [3, 0], [3, 1], [3, 2]]
    flat = route_waypoints.squared_up([[0, 0], [2, 0]])
    assert len(flat) == 2


def test_a_meander_between_pins_that_are_not_in_line_has_no_slanted_piece():
    pts = route_waypoints.squared_up([[0, 0], [0.1, 0], [3.0, 1.0], [3.1, 1.0]])
    new, radii = route_waypoints.meander_piece(pts, [0.05] * len(pts), 6.0, 0.2, 0.0, 0.05)
    steps = np.abs(np.diff(np.asarray(new), axis=0))
    assert np.all(np.minimum(steps[:, 0], steps[:, 1]) < 1e-9)  # every piece is horizontal or vertical


# --- the length of one piece of the route, and waypoints with a direction or a length --------------------------------------------------

def test_the_piece_lengths_of_the_rounded_route_add_up_to_its_length():
    pts = [[0, 0], [10, 0], [10, 6], [4, 6], [4, 0]]
    radii = [0, 1, 2, 0.5, 0]
    pieces = [route_waypoints.piece_length(pts, radii, j) for j in range(len(pts) - 1)]
    assert sum(pieces) == pytest.approx(route_waypoints.polyline_length(round_polyline(pts, radii)), abs=0.02)  # the arcs are drawn as short chords


def test_a_square_corner_takes_the_same_off_its_two_pieces():
    pts, radii = [[0, 0], [10, 0], [10, 10]], [0, 1, 0]
    cut = 2 - math.pi / 2  # 2 * tangent length - arc
    assert route_waypoints.piece_length(pts, radii, 0) == pytest.approx(10 - cut / 2)
    assert route_waypoints.piece_length(pts, radii, 1) == pytest.approx(10 - cut / 2)


def test_a_meander_can_go_into_the_piece_that_is_asked_for():
    pts, radii = [[0, 0], [10, 0], [10, 2], [20, 2]], [0, 0.1, 0.1, 0]
    new, _ = route_waypoints.meander_piece(pts, radii, 40, 0.5, 0, 0.1, index=2)  # the third piece, not the longest one (also 10, but first)
    assert new[:3].tolist() == [[0, 0], [10, 0], [10, 2]]
    assert route_waypoints.polyline_length(round_polyline(new, [0.1] * len(new))) > 30


def test_anchors_with_a_direction_and_a_length_are_passed_on_and_checked():
    assert engine_metal._anchors([[1, 2, 0, None, 45, 3.5]]) == [[1.0, 2.0, None, 45.0, 3.5]]
    assert engine_metal._anchors([[1, 2, 0, 250]]) == [[1.0, 2.0, 0.25]]
    assert engine_metal._anchors([[1, 2, 0, None, None, None]]) == [[1.0, 2.0]]
    for bad in ([[1, 2, 0, None, 'x']], [[1, 2, 0, None, None, 0]], [[1, 2, 0, None, None, -1]], [[1, 2, 0, None, None, 1, 7]]):
        with pytest.raises(ValueError):
            engine_metal._anchors(bad)


# --- a meander with no length asked for ----------------------------------------------------------------------------------------------

def test_a_free_meander_has_the_runs_and_the_height_that_were_asked_for():
    pts, radii = [[0, 0], [10, 0]], [0, 0]
    new, _ = route_waypoints.meander_free(pts, radii, 0.5, 0, 0.1, 5, 2.0)
    ys = sorted({round(float(p[1]), 6) for p in new})
    assert ys == [-1.0, 0.0, 1.0]  # 2 mm from one side to the other, around the piece
    assert sum(1 for k in range(len(new) - 1) if abs(new[k][1] - new[k + 1][1]) > 1e-9) == 5 + 1  # 5 runs: 4 swings between them and a leg in and out


def test_a_free_meander_takes_fewer_runs_when_the_piece_is_short_and_none_when_it_is_too_short():
    short = route_waypoints.meander_free([[0, 0], [2, 0]], [0, 0], 0.5, 0, 0.1, 20, 1.0)[0]
    assert len(short) > 2 and len(short) < 2 + 2 * 21
    tiny = route_waypoints.meander_free([[0, 0], [0.3, 0]], [0, 0], 0.5, 0, 0.1, 4, 1.0)[0]
    assert tiny.tolist() == [[0, 0], [0.3, 0]]


def test_the_free_meander_options_are_checked_and_the_defaults_are_the_ones_asked_for():
    assert engine_metal._count(None) == 4 and engine_metal._count('6') == 6
    for bad in ('x', '1', '0'):
        with pytest.raises(ValueError):
            engine_metal._count(bad)
    params = {p['name']: p for p in engine_metal.route_params()}
    assert params['fillet']['default'] == '40um'
    assert params['total_length']['default'] == '4mm'
    assert params['start_lead']['default'] == params['end_lead']['default'] == '40um'
    assert params['meander_mode']['default'] == 'length'  # a length is asked for unless the user chooses the free one
