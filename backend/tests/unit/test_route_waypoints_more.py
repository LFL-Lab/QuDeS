"""The Design tab's default Metal route, ``RouteWaypoints`` (services/layout/route_waypoints.py), built in a real Qiskit
Metal design - the geometry helpers alone are specified in test_route_waypoints.py.

How a route is made (``make``):

1. pins and leads as for every Metal route: the route leaves each pin straight for ``lead.start_straight`` /
   ``lead.end_straight`` (the "lead tips");
2. between the lead tips: with no waypoints the route runs at right angles (``squared_up``: a corner is put into a
   slanted piece), unless ``slanted`` asks for the straight line - which a route that must reach a length cannot be;
   with waypoints it passes through each one; a waypoint ``[x, y, radius, angle, length]`` may round its own corner,
   force the direction the route crosses it (a short straight on both sides), or fix the length of the piece ending at
   it (a meander goes into that piece). ``last_piece_length`` does the same for the last piece;
3. ``total_length`` (minus ``extra_length``, trace drawn elsewhere) puts a meander into the longest piece without a
   length of its own so the whole route (leads included) has that length; ``meander.free`` instead draws ``count`` runs
   ``height`` from side to side and takes whatever length that makes;
4. the corners are rounded (each with its own radius), ``guide_points`` keeps the route corner to corner between the
   lead tips (what the Design tab edits), and the trace (plus its cut-out for a CPW) is added with no further fillet;
5. ``socket`` puts a round disc (with its gap) on the pin of the end it names and trims the trace back to its reach.
"""
from __future__ import annotations

import math

import numpy as np
import pytest

from backend.services.layout import route_waypoints as rw


@pytest.fixture(scope='module')
def metal():
    from qiskit_metal import designs
    from qiskit_metal.qlibrary.terminations.launchpad_wb import LaunchpadWirebond

    return designs, LaunchpadWirebond


def make_route(metal, end_y=0.0, **options):
    """Two wirebond pads 2 mm apart (pins at x = -0.975 and +0.975 mm, facing each other) and a route between them."""
    designs, pad = metal
    design = designs.DesignPlanar()
    design.overwrite_enabled = True
    pad(design, 'A', options={'pos_x': '-1mm'})
    pad(design, 'B', options={'pos_x': '1mm', 'pos_y': f'{end_y}mm', 'orientation': '180'})
    opts = {'pin_inputs': {'start_pin': {'component': 'A', 'pin': 'tie'}, 'end_pin': {'component': 'B', 'pin': 'tie'}},
            'fillet': '40um', 'lead': {'start_straight': '40um', 'end_straight': '40um'}}
    opts.update(options)
    route = rw.RouteWaypoints(design, 'r', options=opts)
    return design, route


def actual_length(route) -> float:
    value, unit = route.options._actual_length.split()
    assert unit == 'mm'
    return float(value)


def is_manhattan(points) -> bool:
    return all(abs(a[0] - b[0]) < 1e-9 or abs(a[1] - b[1]) < 1e-9 for a, b in zip(points, points[1:]))


TIP_A, TIP_B = -0.935, 0.935  # 40 um leads out of the pins at -0.975 / +0.975


def test_pins_in_line_give_the_straight_line_between_the_lead_tips(metal):
    _design, route = make_route(metal)
    assert np.asarray(route.guide_points) == pytest.approx(np.asarray([[TIP_A, 0.0], [TIP_B, 0.0]]))
    assert actual_length(route) == pytest.approx(1.95)  # pin to pin


def test_pins_out_of_line_are_joined_at_right_angles(metal):
    _design, route = make_route(metal, end_y=0.4)
    assert np.asarray(route.guide_points) == pytest.approx(np.asarray([[TIP_A, 0.0], [TIP_B, 0.0], [TIP_B, 0.4]]))
    assert is_manhattan(route.guide_points)
    straight = 0.04 + (TIP_B - TIP_A) + 0.4 + 0.04
    assert actual_length(route) < straight  # the rounded corner is a little shorter than the two legs


def test_a_slanted_route_is_the_straight_line_between_the_lead_tips(metal):
    _design, route = make_route(metal, end_y=0.4, slanted=True)
    assert np.asarray(route.guide_points) == pytest.approx(np.asarray([[TIP_A, 0.0], [TIP_B, 0.4]]))


def test_a_route_that_must_reach_a_length_cannot_be_slanted(metal):
    _design, route = make_route(metal, end_y=0.4, slanted=True, total_length='4mm')
    assert is_manhattan(route.guide_points)
    assert actual_length(route) == pytest.approx(4.0, abs=1e-5)


def test_total_length_meanders_the_route_to_that_length_leads_included(metal):
    _design, route = make_route(metal, total_length='4mm')
    assert actual_length(route) == pytest.approx(4.0, abs=1e-5)
    assert len(route.guide_points) > 4 and is_manhattan(route.guide_points)
    assert route.guide_points[0] == pytest.approx([TIP_A, 0.0]) and route.guide_points[-1] == pytest.approx([TIP_B, 0.0])


def test_extra_length_drawn_elsewhere_counts_towards_the_total(metal):
    _design, route = make_route(metal, total_length='4mm', extra_length='1mm')
    assert actual_length(route) == pytest.approx(3.0, abs=1e-5)


def test_the_route_passes_through_each_waypoint(metal):
    _design, route = make_route(metal, end_y=0.4, waypoints=[[0.0, -0.3]])
    assert np.asarray(route.guide_points) == pytest.approx(np.asarray([[TIP_A, 0.0], [0.0, -0.3], [TIP_B, 0.4]]))  # straight pieces at any angle


def test_a_waypoint_with_a_direction_is_crossed_along_it(metal):
    _design, route = make_route(metal, end_y=0.4, waypoints=[[0.0, -0.3, None, 90]])
    # a short straight (the fillet, 40 um) on both sides of the point, pointing up
    assert np.asarray(route.guide_points) == pytest.approx(np.asarray([[TIP_A, 0.0], [0.0, -0.34], [0.0, -0.3], [0.0, -0.26], [TIP_B, 0.4]]), abs=1e-9)


def test_a_waypoint_with_its_own_radius_rounds_only_that_corner_with_it(metal):
    _d1, small = make_route(metal, end_y=0.4, waypoints=[[0.0, -0.3, 0.001]])
    _d2, large = make_route(metal, end_y=0.4, waypoints=[[0.0, -0.3, 0.2]])
    assert small.guide_points == large.guide_points  # the corners are where they were
    assert actual_length(large) < actual_length(small)  # a bigger arc cuts the corner more


def test_a_waypoint_with_a_length_meanders_the_piece_that_ends_at_it(metal):
    _d0, plain = make_route(metal, end_y=0.4, waypoints=[[0.0, -0.3]])
    _d1, route = make_route(metal, end_y=0.4, waypoints=[[0.0, -0.3, None, None, 1.5]])
    guide = route.guide_points
    at = next(k for k, p in enumerate(guide) if p == pytest.approx([0.0, -0.3]))
    section = guide[:at + 1]
    rounded = rw.polyline_length(rw.round_polyline(section, [0.0] + [0.04] * (len(section) - 2) + [0.0]))
    # the piece as drawn is 1.5 mm; only half of the end corners' rounding (at the lead tip and at the waypoint) is left out here
    assert rounded == pytest.approx(1.5, abs=0.02)
    tail = rw.polyline_length(guide[at:])
    assert tail == pytest.approx(math.hypot(TIP_B, 0.7))  # the next piece is untouched
    assert actual_length(route) > actual_length(plain) + 0.4


def test_last_piece_length_sets_the_length_between_the_lead_tips(metal):
    _design, route = make_route(metal, last_piece_length='3mm')
    assert actual_length(route) == pytest.approx(3.0 + 0.08, abs=1e-5)  # plus the two 40 um leads


def test_a_free_meander_draws_the_runs_and_height_asked_for(metal):
    free = {'free': True, 'count': 3, 'height': '0.4mm', 'spacing': '200um', 'asymmetry': '0um'}
    _design, route = make_route(metal, meander=free, total_length='9mm')  # a free meander asks for no length
    ys = sorted({round(p[1], 9) for p in route.guide_points})
    assert ys == [-0.2, 0.0, 0.2]  # 0.4 mm from one side to the other
    assert is_manhattan(route.guide_points)
    # 3.0124356 mm on Windows, 3.0124321 mm on Linux: the rounded corners differ by a few nm between platforms
    assert actual_length(route) == pytest.approx(3.0124356, abs=1e-5)


def test_a_cpw_route_draws_its_trace_and_the_cut_out_around_it_with_no_further_fillet(metal):
    design, route = make_route(metal)
    table = design.qgeometry.tables['path']
    rows = table[table['component'] == route.id]
    assert sorted(rows['name']) == ['cut', 'trace']
    trace = rows[rows['name'] == 'trace'].iloc[0]
    cut = rows[rows['name'] == 'cut'].iloc[0]
    assert not trace['subtract'] and cut['subtract']
    assert trace['width'] == pytest.approx(0.01) and cut['width'] == pytest.approx(0.01 + 2 * 0.006)  # the design's cpw width / gap
    assert trace['fillet'] == 0 and cut['fillet'] == 0


def test_the_drawn_line_is_the_guide_with_its_corners_rounded(metal):
    design, route = make_route(metal, end_y=0.4)
    table = design.qgeometry.tables['path']
    line = table[(table['component'] == route.id) & (table['name'] == 'trace')].iloc[0]['geometry']
    coords = np.asarray(line.coords)
    assert coords[0] == pytest.approx([-0.975, 0.0]) and coords[-1] == pytest.approx([0.975, 0.4])
    assert len(coords) > 6  # an arc at each corner, drawn as short chords


# --- squaring up: which way the corner goes ---------------------------------------------------------------------------

def test_a_first_slanted_piece_turns_the_way_the_next_piece_needs():
    # the piece after it is vertical, so the slanted one first runs horizontally into a corner above / below it
    out = rw.squared_up([[0, 0], [3, 1], [3, 5]])
    assert out.tolist() == [[0, 0], [3, 0], [3, 1], [3, 5]]
    # the piece after it is horizontal: go vertically first
    out = rw.squared_up([[0, 0], [3, 1], [8, 1]])
    assert out.tolist() == [[0, 0], [0, 1], [3, 1], [8, 1]]


def test_a_lone_slanted_piece_goes_along_its_longer_direction_first():
    assert rw.squared_up([[0, 0], [5, 1]]).tolist() == [[0, 0], [5, 0], [5, 1]]
    assert rw.squared_up([[0, 0], [1, 5]]).tolist() == [[0, 0], [0, 5], [1, 5]]


def test_squaring_up_one_point_or_none_changes_nothing():
    assert rw.squared_up([[1, 2]]).tolist() == [[1, 2]]
    assert rw.squared_up([]).tolist() == []


def test_polyline_length_of_a_single_point_is_zero():
    assert rw.polyline_length([[1, 1]]) == 0.0
    assert rw.polyline_length([[0, 0], [3, 4], [3, 0]]) == 9.0


def test_the_route_class_defaults_ask_for_no_length_and_no_waypoints():
    opts = rw.RouteWaypoints.default_options
    assert opts.waypoints == [] and opts.slanted is False
    assert opts.total_length == '0mm' and opts.extra_length == '0mm' and opts.last_piece_length == '0mm'
    assert dict(opts.meander) == {'spacing': '200um', 'asymmetry': '0um', 'free': False, 'count': 4, 'height': '1mm',
                                  'asymmetry_locked': False}


def test_a_route_that_would_run_into_itself_is_laid_out_another_way():
    # a meander put into a piece right next to another piece of the same route: its teeth would cross that piece
    tight = [[0, 0], [0, 1], [1, 1], [1, 0.05], [3, 0.05]]
    assert rw.clear_of_itself([[0, 0], [1, 0], [1, 1]], 0.02)
    assert not rw.clear_of_itself([[0, 0], [2, 0], [2, 1], [1, 1], [1, -1]], 0.02)  # crosses itself
    assert not rw.clear_of_itself([[0, 0], [2, 0], [2, 1], [1, 1], [1, 0.01]], 0.02)  # comes back too close
    assert rw.clear_of_itself([[0, 0], [0, 0.04], [0, 0.05], [0, 0.09]], 0.026)  # pieces in line, a short one between them
    assert rw.clear_of_itself([[0, 0], [1, 0], [1, 0.5], [1.0003, 0.5004]], 0.026)  # a tiny last piece
    choices = rw.RouteWaypoints.meander_choices(3)
    assert choices[0] == (0, 1, 0) and (0, -1, 0) in choices and (0, 1, 1) in choices and (2, -1, -1) in choices
    assert all(side == 0 for _r, _f, side in rw.RouteWaypoints.meander_choices(3, asymmetry_locked=True))  # its asymmetry left alone
    # the teeth all on one side of the piece: from the piece to two heights the same way
    pts, _ = rw.meander_piece([np.array(p, dtype=float) for p in tight], [0.0] * len(tight), 6.0, 0.2, 0.0, 0.0, index=3, side=1)
    ys = [p[1] for p in pts[4:-1]]
    assert min(ys) >= 0.05 - 1e-9  # nothing below the piece


def test_a_socket_is_a_disc_on_the_pin_with_the_trace_trimmed_back_to_its_reach(metal):
    design, route = make_route(metal, socket={'end': 'start', 'radius': '50um', 'fillet': '10um'})
    polys = design.qgeometry.tables['poly']
    names = set(polys[polys['component'] == route.id]['name'])
    assert {'socket_start', 'socket_start_gap'} <= names and not {'socket_end', 'socket_end_gap'} & names
    disc = polys[(polys['component'] == route.id) & (polys['name'] == 'socket_start')].iloc[0]['geometry']
    assert disc.bounds[0] == pytest.approx(-0.975 - 0.05, abs=1e-3)  # the disc reaches its radius behind the pin
    assert abs(disc.centroid.y) < 1e-3  # on the pin's line
    assert actual_length(route) == pytest.approx(1.95)  # the route's length is still pin to pin
    path = design.qgeometry.tables['path']
    trace = path[(path['component'] == route.id) & (path['name'] == 'trace')].iloc[0]['geometry']
    reach = 0.05 + 2 * 0.01 + float(route.p.trace_gap)
    assert trace.bounds[0] == pytest.approx(-0.975 + reach, abs=1e-6)  # the trace starts where the socket's shape ends
