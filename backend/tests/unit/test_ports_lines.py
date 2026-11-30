"""Lumped ports' integration lines (services/ports.py).

Rules under test:
- The integration line of a lumped port (`line`, as built in HFSS) points from
  the BODY (signal metal, not the ground plane) TOWARD the ground plane.
  Method 'edge': starts on the metal edge, runs to ground. Method 'line': the
  drawn a -> b is turned round when b is the body end; kept as drawn when it
  cannot be told (neither end on metal / ground).
- `line_user` ([[x, y], [x, y]] or None) replaces the default line;
  `line_flip` (default False) reverses whichever line results.
- A drawn line must lie on the port sheet (both ends inside the polygon, small
  tolerance): otherwise validate() sets `error` (no exception). A zero-length
  or malformed drawn line is a PortError from normalize().
- Ports without these fields: no flip, auto line.

Test design: a 100 um pad (x, y in +-0.05 mm) in a cutout with 20 um to ground.
"""
import pytest

from backend.services import ports
from backend.services.geometry_export import compute_ground


def _sq(x0, y0, x1, y1):
    return [[[x0, y0], [x1, y0], [x1, y1], [x0, y1], [x0, y0]]]


def _shape(i, comp, el, poly, subtract=False):
    return {'id': i, 'component': comp, 'element': el, 'kind': 'poly', 'layer': 1, 'chip': 'main',
            'subtract': subtract, 'helper': False, 'polygons': [poly], 'lines': []}


def _design():
    shapes = [_shape(2, 'lp', 'pad', _sq(-0.05, -0.05, 0.05, 0.05)),
              _shape(3, 'lp', 'cut', _sq(-0.07, -0.07, 0.07, 0.07), subtract=True)]
    chips = [{'name': 'main', 'bounds': [-0.5, -0.5, 0.5, 0.5]}]
    return {'units': 'mm', 'bounds': [-0.5, -0.5, 0.5, 0.5], 'chips': chips, 'layers': [1], 'shapes': shapes,
            'ground': compute_ground(chips, shapes), 'components': [{'name': 'lp'}], 'variables': {}}


def _line_port(a, b, **extra):
    return {'kind': 'lumped', 'method': 'line', 'name': 'P1', 'a': a, 'b': b, 'width_um': 10, **extra}


def _one(spec, d=None):
    d = d or _design()
    (p,) = ports.normalize([spec], d)
    return p


GOOD = [[0.05, 0], [0.07, 0]]  # pad edge -> ground


def test_line_drawn_body_to_ground_is_kept():
    p = _one(_line_port(*GOOD))
    assert p['line'] == GOOD and p['line_user'] is None and p['line_flip'] is False


def test_line_drawn_ground_to_body_is_turned_round():
    p = _one(_line_port(GOOD[1], GOOD[0]))
    assert p['line'] == GOOD
    assert p['a'] == GOOD[1]  # the stored drawing is not rewritten, only the built line


def test_line_with_unknown_ends_is_kept_as_drawn():
    far = [[0.3, 0.3], [0.31, 0.3]]
    d = _design()
    d['ground'] = []  # no ground plane, and the ends are off the pad: nothing to orient against
    p = _one(_line_port(far[1], far[0]), d)
    assert p['line'] == [far[1], far[0]]


def test_line_inside_the_pad_with_one_end_on_it_points_away_from_the_ground_end():
    # a on the gap, b on the pad (only b is metal): b is the body end -> turned.
    p = _one(_line_port([0.06, 0], [0.04, 0]))
    assert p['line'] == [[0.04, 0], [0.06, 0]]


def test_edge_port_line_runs_from_the_metal_edge_to_ground():
    d = _design()
    prop = ports.propose(d, 'edge', [[0.05, -0.05], [0.05, 0.05]])
    p = _one({**prop, 'name': 'P1'}, d)
    assert p['line'] == [[0.05, 0.0], [0.07, 0.0]]


def test_flip_reverses_the_default_line_for_both_methods():
    d = _design()
    p = _one(_line_port(*GOOD, line_flip=True))
    assert p['line'] == [GOOD[1], GOOD[0]] and p['line_flip'] is True
    prop = ports.propose(d, 'edge', [[0.05, -0.05], [0.05, 0.05]])
    e = _one({**prop, 'name': 'P1', 'line_flip': True}, d)
    assert e['line'] == [[0.07, 0.0], [0.05, 0.0]]


def test_drawn_line_replaces_the_default_and_flip_reverses_it():
    d = _design()
    prop = ports.propose(d, 'edge', [[0.05, -0.05], [0.05, 0.05]])
    user = [[0.055, 0.01], [0.065, 0.01]]
    p = _one({**prop, 'name': 'P1', 'line_user': user}, d)
    assert p['line'] == user and p['line_user'] == user
    assert ports.validate([p], d)[0]['error'] is None
    f = _one({**prop, 'name': 'P1', 'line_user': user, 'line_flip': True}, d)
    assert f['line'] == user[::-1]


def test_drawn_line_on_a_line_port_is_not_reoriented():
    # Drawn ground -> body stays as drawn: the user decided.
    user = [[0.065, 0], [0.055, 0]]
    p = _one(_line_port(*GOOD, line_user=user))
    assert p['line'] == user
    assert ports.validate([p], _design())[0]['error'] is None


def test_drawn_line_outside_the_sheet_is_a_port_error_message_not_an_exception():
    d = _design()
    p = _one(_line_port(*GOOD, line_user=[[0.05, 0], [0.09, 0]]), d)  # b is past the sheet's end (0.07)
    (v,) = ports.validate([p], d)
    assert v['error'] and 'port sheet' in v['error']
    p = _one(_line_port(*GOOD, line_user=[[0.05, 0], [0.06, 0.02]]), d)  # off to the side (sheet is 10 um wide)
    assert ports.validate([p], d)[0]['error']


def test_drawn_line_on_the_sheet_edge_is_fine_within_tolerance():
    d = _design()
    p = _one(_line_port(*GOOD, line_user=[[0.05, 0.005], [0.07, 0.005]]), d)  # on the long edge
    assert ports.validate([p], d)[0]['error'] is None


def test_zero_length_or_malformed_drawn_line_is_a_port_error():
    d = _design()
    with pytest.raises(ports.PortError):
        ports.normalize([_line_port(*GOOD, line_user=[[0.06, 0], [0.06, 0]])], d)
    with pytest.raises(ports.PortError):
        ports.normalize([_line_port(*GOOD, line_user=[[0.06, 0]])], d)


def test_ports_without_the_fields_get_no_flip_and_the_auto_line():
    d = _design()
    saved = {'id': 'p1', 'name': 'P1', 'kind': 'lumped', 'method': 'line', 'layer': 1, 'impedance_ohm': 50,
             'renormalize': True, 'deembed': True, 'a': GOOD[0], 'b': GOOD[1], 'width_um': 10,
             'polygon': [[[0.05, -0.005], [0.07, -0.005], [0.07, 0.005], [0.05, 0.005]]], 'line': GOOD}
    (v,) = ports.validate([saved], d)
    assert v['error'] is None and v['line'] == GOOD  # untouched by validate
    p = ports.normalize([saved], d)[0]
    assert p['line_user'] is None and p['line_flip'] is False and p['line'] == GOOD


def test_normalize_keeps_the_fields_through_a_round_trip():
    d = _design()
    user = [[0.055, 0], [0.065, 0]]
    p = _one(_line_port(*GOOD, line_user=user, line_flip=True), d)
    again = ports.normalize([p], d)[0]
    assert again['line_user'] == user and again['line_flip'] is True and again['line'] == user[::-1]
