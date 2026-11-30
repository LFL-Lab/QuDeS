"""Open ends (services/open_ends.py): validation and the per-layer cutouts.

design['open_ends'] = [{id, name, chip, layer, edge [[x, y], [x, y]],
normal (out of the metal), length_um, margin_um, polygon}] - a ground
cutout next to a metal edge, so a trace cut by a region edge is open
instead of shorted to the region's extra ground.
"""
import pytest

from backend.services import open_ends as oe
from backend.services.geometry_export import compute_ground


def _sq(x0, y0, x1, y1):
    return [[[x0, y0], [x1, y0], [x1, y1], [x0, y1], [x0, y0]]]


def _design():
    shapes = [{'id': 0, 'component': 'T', 'element': 'trace', 'kind': 'poly', 'layer': 1, 'chip': 'main',
               'subtract': False, 'helper': False, 'polygons': [_sq(-0.2, -0.005, 0.0, 0.005)], 'lines': []}]
    chips = [{'name': 'main', 'bounds': [-0.5, -0.5, 0.5, 0.5]}]
    return {'units': 'mm', 'chips': chips, 'shapes': shapes, 'ground': compute_ground(chips, shapes)}


def test_propose_rejects_a_point_and_defaults_the_margin_without_gaps():
    """A zero-length edge cannot be opened; with no gap found next to the edge
    (the ground plane covers the probe line, so no gap is found) length and margin default to 6 um; the
    normal points out of the metal."""
    d = _design()
    with pytest.raises(oe.OpenEndError, match='no length'):
        oe.propose(d, [[0, 0], [0, 0]])
    p = oe.propose(d, [[0.0, -0.005], [0.0, 0.005]])
    assert p['normal'] == pytest.approx([1, 0]) and p['layer'] == 1
    assert p['length_um'] == p['margin_um'] == oe.DEFAULT_GAP_UM
    assert oe.propose(d, [[0.0, 0.005], [0.0, -0.005]])['normal'] == pytest.approx([1, 0])


@pytest.mark.parametrize('spec, msg', [
    ({'normal': [1, 0]}, 'edge and normal are required'),
    ({'edge': [[0, 0], [0, 1]], 'normal': ['x', 0]}, 'edge and normal are required'),
    ({'edge': [[0, 0], [0, 0]], 'normal': [1, 0]}, 'degenerate'),
    ({'edge': [[0, 0], [0, 1]], 'normal': [0, 0]}, 'degenerate'),
    ({'edge': [[0, 0], [0, 1]], 'normal': [1, 0], 'length_um': -1}, 'length must be positive'),
    ({'edge': [[0, 0], [0, 1]], 'normal': [1, 0], 'length_um': 0}, 'length must be positive'),  # not the default
    ({'edge': [[0, 0], [0, 1]], 'normal': [1, 0], 'margin_um': -1}, 'margin not negative'),
])
def test_normalize_validation(spec, msg):
    """Malformed open ends from the UI are OpenEndErrors."""
    with pytest.raises(oe.OpenEndError, match=msg):
        oe.normalize([spec], _design())


def test_normalize_defaults_duplicates_and_cutouts():
    """Defaults: id o<N>, name open<N>, the first chip for an unknown one,
    layer 1, 6 um length/margin, a unit normal and the derived polygon.
    Names are unique. cutouts() returns the rectangles of one chip + layer."""
    d = _design()
    (e,) = oe.normalize([{'edge': [[0, -0.005], [0, 0.005]], 'normal': [2, 0], 'chip': 'other',
                          'margin_um': 0}], d)
    assert (e['id'], e['name'], e['chip'], e['layer']) == ('o1', 'open1', 'main', 1)
    assert e['normal'] == [1.0, 0.0] and e['length_um'] == 6 and e['margin_um'] == 0
    xs = [x for x, _ in e['polygon'][0]]
    assert (min(xs), max(xs)) == pytest.approx((0, 0.006))
    with pytest.raises(oe.OpenEndError, match='Two open ends'):
        oe.normalize([{'name': 'a', 'edge': [[0, 0], [0, 1]], 'normal': [1, 0]}] * 2, d)
    d['open_ends'] = [e, {**e, 'layer': 2}]
    (rect,) = oe.cutouts(d, 'main', 1)
    assert rect.area == pytest.approx(0.006 * 0.01)
    assert oe.cutouts(d, 'flip', 1) == [] and oe.cutouts({'units': 'mm'}, 'main', 1) == []
