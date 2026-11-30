"""The facing chip's metal cleared opposite a component (services/layout/opposite_cutouts.py): the component's footprint on its
chip, grown by the spacing, cut out of the ground of the chip across the gap - in that chip's (mirrored) frame."""
from __future__ import annotations

import pytest

from backend.services.layout import document as docmod
from backend.services.layout import flux_holes, manager, opposite_cutouts as oc


def _doc(**over):
    return docmod.normalize({
        'tool': 'gdsfactory', 'name': 'f',
        'stack': [{'id': 'c1', 'size_x': 5, 'size_y': 5, 'thickness': 0.5},
                  {'id': 'c2', 'size_x': 5, 'size_y': 5, 'thickness': 0.5, 'flipped': True, 'gap': 0.012, 'dx': 0.2}],
        'instances': [{'id': 'LP1', 'component': 'launcher', 'params': {}, 'x': 0, 'y': 0, 'chip': 'c1'},
                      {'id': 'R1', 'component': 'launcher', 'params': {}, 'x': 1, 'y': 0, 'chip': 'c1'}],
        'connections': [{'id': 'cpw', 'a': {'instance': 'LP1', 'port': 'o1'}, 'b': {'instance': 'R1', 'port': 'o1'}, 'kind': 'route'}],
        **over})


def test_the_list_is_checked_and_entries_for_what_is_gone_dropped():
    d = _doc(opposite_cutouts=[{'id': 'LP1', 'spacing': 0.003}, {'id': 'cpw', 'spacing': 0.005}, {'id': 'gone', 'spacing': 1}])
    assert d['opposite_cutouts'] == [{'id': 'LP1', 'spacing': 0.003}, {'id': 'cpw', 'spacing': 0.005}]
    with pytest.raises(docmod.LayoutDocError, match='negative'):
        _doc(opposite_cutouts=[{'id': 'LP1', 'spacing': -1}])
    assert 'opposite_cutouts' not in _doc()


def test_the_facing_chip_and_the_chip_of_a_route():
    d = _doc()
    assert (oc.facing(d, 'c1'), oc.facing(d, 'c2')) == ('c2', 'c1')
    assert oc.chip_of(d, 'cpw') == 'c1'


def test_the_footprint_grown_by_the_spacing_lands_mirrored_in_the_facing_chip():
    d = _doc(opposite_cutouts=[{'id': 'LP1', 'spacing': 0.003}, {'id': 'cpw', 'spacing': 0.005}])
    square = lambda x0, y0, x1, y1: [[[x0, y0], [x1, y0], [x1, y1], [x0, y1]]]
    designs = {'c1': {'units': 'mm', 'shapes': [
        {'component': 'LP1', 'polygons': [square(0, 0, 0.1, 0.2)]},
        {'component': 'LP1', 'subtract': True, 'polygons': [square(0.1, 0, 0.12, 0.2)]},  # its gap: part of the footprint
        {'component': 'cpw_route', 'polygons': [square(0.2, 0.09, 1.0, 0.11)]},
        {'component': 'R1', 'polygons': [square(1, 0, 1.1, 0.2)]}]}, 'c2': {'shapes': []}}
    cuts = oc.polygons(d, designs)
    assert set(cuts) == {'c2'}
    (lp, cpw) = cuts['c2']
    xs, ys = [p[0] for p in lp[0]], [p[1] for p in lp[0]]
    # LP1 is 0 .. 0.12 mm wide (metal + gap), grown 3 um; in c2's frame x_chip = dx - x_shared = 0.2 - x
    assert (min(xs), max(xs)) == (pytest.approx(80 - 3), pytest.approx(200 + 3))
    assert (min(ys), max(ys)) == (pytest.approx(-3), pytest.approx(203))
    assert len(lp[0]) == 4  # sharp corners kept
    cy = [p[1] for p in cpw[0]]
    assert (min(cy), max(cy)) == (pytest.approx(85), pytest.approx(115))  # 20 um wide trace, 5 um each side


def test_a_chip_with_cutouts_is_built_again_with_them_cut_from_its_ground(monkeypatch):
    built = []

    def fake_build(doc):
        built.append(doc)
        shapes = [{'component': 'LP1', 'polygons': [[[[0, 0], [0.1, 0], [0.1, 0.1], [0, 0.1]]]]}] if doc['instances'] else []
        return {'ok': True, 'design': {'units': 'mm', 'shapes': shapes, 'ground': [], 'components': [], 'chips': [{}], 'layers': [1]}}

    monkeypatch.setattr(manager, '_require', lambda tool: None)
    monkeypatch.setattr(manager, '_build_chip', fake_build)
    d = _doc(opposite_cutouts=[{'id': 'LP1', 'spacing': 0.003}], connections=[])
    manager.build(d)
    assert len(built) == 3  # both chips, then c2 again
    again = built[-1]
    assert again['instances'] == [] and len(again['cutouts_um']) == 1
    injected = flux_holes.inject(again)
    assert 'cutouts_um' not in injected
    assert injected['instances'][-1]['id'] == flux_holes.INSTANCE_ID


def test_only_some_parts_of_a_component_with_their_gaps():
    d = _doc(opposite_cutouts=[{'id': 'LP1', 'spacing': 0.0, 'parts': ['prime_cpw']}])
    assert d['opposite_cutouts'] == [{'id': 'LP1', 'spacing': 0.0, 'parts': ['prime_cpw']}]
    square = lambda x0, y0, x1, y1: [[[x0, y0], [x1, y0], [x1, y1], [x0, y1]]]
    designs = {'c1': {'units': 'mm', 'shapes': [
        {'component': 'LP1', 'element': 'prime_cpw', 'polygons': [square(0, 0, 0.01, 0.2)]},
        {'component': 'LP1', 'element': 'prime_cpw_sub', 'subtract': True, 'polygons': [square(-0.006, 0, 0.016, 0.2)]},
        {'component': 'LP1', 'element': 'second_cpw', 'polygons': [square(0.05, 0, 0.06, 0.1)]}]}, 'c2': {'shapes': []}}
    (cut,) = oc.polygons(d, designs)['c2']
    xs = [p[0] for p in cut[0]]
    # the prime line and its gap only (-6 .. 16 um), mirrored into c2's frame (x = 0.2 - x): 184 .. 206 um - not the arm at 50 um
    assert (min(xs), max(xs)) == (pytest.approx(184), pytest.approx(206))
    with pytest.raises(docmod.LayoutDocError, match='parts'):
        _doc(opposite_cutouts=[{'id': 'LP1', 'spacing': 0.0, 'parts': 'prime_cpw'}])


def test_within_clears_only_a_stretch_of_a_line():
    """'within' (mm, shared frame): the footprint cut to those polygons, then grown -
    cut-out over part of a resonator."""
    within = [[[0.5, 0.0], [0.8, 0.0], [0.8, 0.2], [0.5, 0.2]]]
    d = _doc(opposite_cutouts=[{'id': 'cpw', 'spacing': 0.002, 'within': within}])
    assert d['opposite_cutouts'][0]['within'] == within
    square = lambda x0, y0, x1, y1: [[[x0, y0], [x1, y0], [x1, y1], [x0, y1]]]
    designs = {'c1': {'units': 'mm', 'shapes': [{'component': 'cpw_route', 'polygons': [square(0.2, 0.09, 1.0, 0.11)]}]},
               'c2': {'shapes': []}}
    (cut,) = oc.polygons(d, designs)['c2']
    xs, ys = [p[0] for p in cut[0]], [p[1] for p in cut[0]]
    # shared 0.5 .. 0.8 mm grown 2 um, in c2's frame x = 0.2 - x: -602 .. -298 um; across, the trace 90 .. 110 grown 2
    assert (min(xs), max(xs)) == (pytest.approx(-602), pytest.approx(-298))
    assert (min(ys), max(ys)) == (pytest.approx(88), pytest.approx(112))
    with pytest.raises(docmod.LayoutDocError, match='within'):
        _doc(opposite_cutouts=[{'id': 'cpw', 'spacing': 0.0, 'within': [[[0, 0], [1, 1]]]}])


def test_a_component_keeps_its_plain_cut_out_beside_a_planned_one():
    """A coupler: its feedline part cleared whole, a stretch of its resonator arm by the plan ('within') - one of each."""
    within = [[[0.5, 0.0], [0.8, 0.0], [0.8, 0.2], [0.5, 0.2]]]
    d = _doc(opposite_cutouts=[{'id': 'cpw', 'spacing': 0.005}, {'id': 'cpw', 'spacing': 0.002, 'within': within},
                               {'id': 'cpw', 'spacing': 0.001}])
    assert d['opposite_cutouts'] == [{'id': 'cpw', 'spacing': 0.005}, {'id': 'cpw', 'spacing': 0.002, 'within': within}]
    square = lambda x0, y0, x1, y1: [[[x0, y0], [x1, y0], [x1, y1], [x0, y1]]]
    designs = {'c1': {'units': 'mm', 'shapes': [{'component': 'cpw_route', 'polygons': [square(0.2, 0.09, 1.0, 0.11)]}]},
               'c2': {'shapes': []}}
    assert len(oc.polygons(d, designs)['c2']) == 2


def test_exact_clears_the_polygons_as_they_are():
    """'exact': the 'within' polygons are the cut-out themselves - a block over a meander clears the ground between its arms
    too, a strip may be narrower than the line's gaps."""
    within = [[[0.5, 0.0], [0.8, 0.0], [0.8, 0.2], [0.5, 0.2]]]
    d = _doc(opposite_cutouts=[{'id': 'cpw', 'spacing': 0.0, 'within': within, 'exact': True}])
    assert d['opposite_cutouts'] == [{'id': 'cpw', 'spacing': 0.0, 'within': within, 'exact': True}]
    square = lambda x0, y0, x1, y1: [[[x0, y0], [x1, y0], [x1, y1], [x0, y1]]]
    designs = {'c1': {'units': 'mm', 'shapes': [{'component': 'cpw_route', 'polygons': [square(0.2, 0.09, 1.0, 0.11)]}]},
               'c2': {'shapes': []}}
    (cut,) = oc.polygons(d, designs)['c2']
    xs, ys = [p[0] for p in cut[0]], [p[1] for p in cut[0]]
    assert (min(xs), max(xs)) == (pytest.approx(-600), pytest.approx(-300))  # (shared 0.5 .. 0.8 mm, mirrored)
    assert (min(ys), max(ys)) == (pytest.approx(0), pytest.approx(200))  # the whole block, not the trace's 90 .. 110
    # without polygons 'exact' means nothing
    assert 'exact' not in _doc(opposite_cutouts=[{'id': 'cpw', 'spacing': 0.001, 'exact': True}])['opposite_cutouts'][0]


def test_a_fillet_rounds_every_corner_of_the_cut_out_and_the_ends_of_a_within_clip():
    from shapely.geometry import Polygon

    square = lambda x0, y0, x1, y1: [[[x0, y0], [x1, y0], [x1, y1], [x0, y1]]]
    designs = {'c1': {'units': 'mm', 'shapes': [{'component': 'cpw_route', 'polygons': [square(0.2, 0.09, 1.0, 0.11)]}]}, 'c2': {'shapes': []}}
    within = [[[0.4, 0], [0.6, 0], [0.6, 0.2], [0.4, 0.2]]]  # a stretch of the line: its clipped ends are straight
    sharp = oc.polygons(_doc(opposite_cutouts=[{'id': 'cpw', 'spacing': 0.005, 'within': within}]), designs)['c2'][0][0]
    d = _doc(opposite_cutouts=[{'id': 'cpw', 'spacing': 0.005, 'within': within, 'fillet': 0.005}])
    assert d['opposite_cutouts'][0]['fillet'] == 0.005
    ring = oc.polygons(d, designs)['c2'][0][0]
    assert len(sharp) == 4 and len(ring) > 20  # arcs at the four corners
    lost = Polygon(sharp).area - Polygon(ring).area
    assert lost == pytest.approx(4 * (1 - 3.14159 / 4) * 25, rel=0.05)  # each corner: r² - πr²/4, r = 5 um
    with pytest.raises(docmod.LayoutDocError, match='fillet'):
        _doc(opposite_cutouts=[{'id': 'cpw', 'spacing': 0.005, 'fillet': -1}])


def test_a_fillet_wider_than_the_cut_out_leaves_it_as_it_was():
    from shapely.geometry import box
    g = box(0, 0, 0.004, 0.1)  # 4 um wide: an opening of r = 5 um would remove it
    assert oc.rounded(g, 0.005).equals(g)
