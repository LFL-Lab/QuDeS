"""Rounded ground corners (services/layout/ground_fillets.py) on hand-made builds - no layout engine:
- two cut-outs meeting at right angles: the corner of ground between them is cut back, the cut-outs' own corners filled out,
  each a wedge of (1 - pi/4) r²
- a slot narrower than twice the radius (a CPW's gap) is left as it is, and so is the metal round a junction's landing
- only inside the region asked for, in the stack's shared frame (a flipped chip's x the other way)
- the document keeps valid entries and refuses bad ones
"""
import math

import pytest

from backend.services.layout import document as docmod
from backend.services.layout import ground_fillets as gf

CHIP = {'id': 'chip1', 'flipped': False, 'dx': 0.0, 'dy': 0.0}
FLIP = {'id': 'chip2', 'flipped': True, 'dx': 0.0, 'dy': 0.0}
WEDGE = 1 - math.pi / 4


def _box(x0, y0, x1, y1):
    """A rectangle as a shape's polygons, mm."""
    return [[[x0, y0], [x1, y0], [x1, y1], [x0, y1]]]


def _design(*boxes, junction=None):
    shapes = [{'component': f'R{n}', 'element': 'cut', 'layer': 1, 'subtract': True, 'polygons': [b]} for n, b in enumerate(boxes)]
    comps = [{'name': f'R{n}', 'class_name': 'Rectangle'} for n in range(len(boxes))]
    if junction:
        shapes.append({'component': 'JC1', 'element': 'cutout', 'layer': 1, 'subtract': True, 'cuts_metal': True, 'polygons': [junction]})
        comps.append({'name': 'JC1', 'class_name': 'MyCutout'})
    return {'units': 'mm', 'shapes': shapes, 'components': comps}


def _new_um2(rings, design):
    """The area (um2) a cut takes that was not open already (it reaches a hair into the cut-outs: ground_fillets.HAIR_UM)."""
    from shapely.geometry import Polygon
    from shapely.ops import unary_union
    return unary_union([Polygon(r[0]) for r in rings]).difference(gf._holes(design, [])).area


def _filled_um2(rings, design):
    """The area (um2) a fill makes metal that was open (it reaches a hair into the ground too)."""
    from shapely.geometry import Polygon
    from shapely.ops import unary_union
    return unary_union([Polygon(r[0]) for r in rings]).intersection(gf._holes(design, [])).area


def _entry(r_mm=0.005, region=(-1, -1, 1, 1), chip='chip1'):
    x0, y0, x1, y1 = region
    return {'id': 'GF1', 'chip': chip, 'radius': r_mm, 'within': [[[x0, y0], [x1, y0], [x1, y1], [x0, y1]]]}


def test_an_l_of_two_cut_outs_gets_its_corners_rounded():
    # a 100 x 20 um bar and a 20 x 100 um bar making an L: one ground corner juts in where they meet (cut back), and the
    # L's outer corners are corners of the cut-out (filled out)
    design = _design(_box(0, 0, 0.1, 0.02), _box(0, 0, 0.02, 0.1))
    cuts, fills, _ = gf.wedges(design, [], _entry(), CHIP)
    r = 5.0
    assert len(cuts) == 1 and _new_um2(cuts, design) == pytest.approx(WEDGE * r * r, rel=0.02)
    assert len(fills) == 5 and _filled_um2(fills, design) == pytest.approx(5 * WEDGE * r * r, rel=0.02)
    (ring,) = cuts[0]
    cx = sum(x for x, _ in ring) / len(ring)
    cy = sum(y for _, y in ring) / len(ring)
    assert 20 < cx < 25 and 20 < cy < 25  # in the inner corner of the L, at (20, 20) um


def test_a_narrow_slot_and_a_junction_landing_are_left_alone():
    # a 4 um slot (narrower than 2 r): no wedge of it
    cuts, fills, _ = gf.wedges(_design(_box(0, 0, 0.2, 0.004)), [], _entry(), CHIP)
    assert cuts == [] and fills == []
    # a 60 x 60 um pocket with a junction cut-out on its right edge: the corners near the landing are not touched
    pocket = _box(0, 0, 0.06, 0.06)
    notch = _box(0.06, 0.028, 0.064, 0.032)
    cuts, fills, _ = gf.wedges(_design(pocket, junction=notch), [], _entry(), CHIP)
    assert len(fills) == 4 and cuts == []  # the pocket's own four corners only
    for (ring,) in fills:
        assert min(math.hypot(x - 62, y - 30) for x, y in ring) > gf.KEEP_UM


def test_only_inside_the_region_and_in_the_chips_own_frame():
    design = _design(_box(0, 0, 0.1, 0.02), _box(0, 0, 0.02, 0.1))
    # the region round the inner corner only (shared frame, mm)
    cuts, fills, _ = gf.wedges(design, [], _entry(region=(0.01, 0.01, 0.03, 0.03)), CHIP)
    assert len(cuts) == 1 and fills == []
    # a flipped chip: its own x is the shared frame's mirrored, so the same corner is asked for at -x
    cuts, _, _ = gf.wedges(design, [], _entry(region=(-0.03, 0.01, -0.01, 0.03), chip='chip2'), FLIP)
    assert len(cuts) == 1
    cuts, _, _ = gf.wedges(design, [], _entry(region=(0.01, 0.01, 0.03, 0.03), chip='chip2'), FLIP)
    assert cuts == []


def test_cut_outs_from_the_facing_chip_count_too():
    # the bar's corner with a cut-out the second pass adds (um, the chip's frame)
    design = _design(_box(0, 0, 0.1, 0.02))
    extra = [[[[0, 0], [20, 0], [20, 100], [0, 100]]]]
    cuts, _, _ = gf.wedges(design, extra, _entry(), CHIP)
    assert len(cuts) == 1


def test_the_document_keeps_good_entries_and_refuses_bad_ones():
    stack = [{'id': 'chip1', 'size_x': 5, 'size_y': 5, 'thickness': 0.5},
             {'id': 'chip2', 'size_x': 4, 'size_y': 4, 'thickness': 0.5, 'flipped': True, 'gap': 0.012}]
    base = {'tool': 'metal', 'name': 't', 'chip': {'size_x': 5, 'size_y': 5}, 'instances': [], 'connections': [], 'stack': stack}
    doc = docmod.normalize({**base, 'ground_fillets': [_entry(chip='chip2')]})
    assert doc['ground_fillets'][0]['chip'] == 'chip2' and doc['ground_fillets'][0]['radius'] == 0.005
    assert 'keep_um' not in doc['ground_fillets'][0]
    doc = docmod.normalize({**base, 'ground_fillets': [{**_entry(chip='chip2'), 'keep_um': '2.5'}]})
    assert doc['ground_fillets'][0]['keep_um'] == 2.5
    # the keep-out a set of entries asks for: the largest, an entry without one counting as KEEP_UM
    assert gf.keep_um_of(None) == gf.KEEP_UM
    assert gf.keep_um_of([{'keep_um': 1.5}]) == 1.5
    assert gf.keep_um_of([{'keep_um': 1.5}, {}]) == gf.KEEP_UM
    assert gf.keep_um_of([{'keep_um': 9}, {}]) == 9
    for bad in ({'chip': 'chip9'}, {'radius': 0}, {'radius': 'big'}, {'within': [[[0, 0], [1, 1]]]},
                {'keep_um': -1}, {'keep_um': 'wide'}):
        with pytest.raises(docmod.LayoutDocError):
            docmod.normalize({**base, 'ground_fillets': [{**_entry(), **bad}]})
    assert 'ground_fillets' not in docmod.normalize(base)


def test_the_filled_corners_become_part_of_the_ground_plane():
    """The hidden component's metal wedges are merged into the chip's ground (drawn and read as one rounded plane) and leave
    the shapes."""
    from backend.services.layout import flux_holes

    ground = [[[0, 0], [1, 0], [1, 1], [0, 1]], [[0.2, 0.2], [0.6, 0.2], [0.6, 0.6], [0.2, 0.6]]]  # a plane with a square hole
    wedge = [[[0.2, 0.2], [0.25, 0.2], [0.2, 0.25]]]  # a corner of the hole filled out
    result = {'design': {'units': 'mm', 'ground': [{'layer': 1, 'polygons': [ground]}], 'components': [],
                         'shapes': [{'component': flux_holes.INSTANCE_ID, 'layer': 1, 'subtract': False, 'polygons': [wedge]},
                                    {'component': flux_holes.INSTANCE_ID, 'layer': 1, 'subtract': True, 'polygons': [ground[1:]]}]}}
    out = flux_holes.strip(result)['design']
    assert [s['subtract'] for s in out['shapes']] == [True]
    from shapely.geometry import Polygon
    (plane,) = out['ground'][0]['polygons']
    assert Polygon(plane[0], plane[1:]).area == pytest.approx(1 - 0.16 + 0.00125, abs=1e-9)


def test_a_components_own_ground_fill_becomes_part_of_the_ground_plane():
    """A component's metal element named ground_fill (a filled-out corner of its gap, say) is ground, not a trace:
    merged into the plane and gone from the shapes. Its other metal stays."""
    from backend.services.layout import flux_holes
    from shapely.geometry import Polygon

    ground = [[[0, 0], [1, 0], [1, 1], [0, 1]], [[0.2, 0.2], [0.6, 0.2], [0.6, 0.6], [0.2, 0.6]]]
    wedge = [[[0.2, 0.2], [0.25, 0.2], [0.2, 0.25]]]
    trace = [[[0.3, 0.3], [0.4, 0.3], [0.4, 0.4], [0.3, 0.4]]]
    result = {'design': {'units': 'mm', 'ground': [{'layer': 1, 'polygons': [ground]}], 'components': [],
                         'shapes': [{'component': 'T1', 'element': 'ground_fill', 'layer': 1, 'subtract': False, 'polygons': [wedge]},
                                    {'component': 'T1', 'element': 'second_cpw', 'layer': 1, 'subtract': False, 'polygons': [trace]}]}}
    out = flux_holes.strip(result)['design']
    assert [s['element'] for s in out['shapes']] == ['second_cpw']
    (plane,) = out['ground'][0]['polygons']
    assert Polygon(plane[0], plane[1:]).area == pytest.approx(1 - 0.16 + 0.00125, abs=1e-9)


def test_the_second_pass_reports_the_wedges_of_each_chip_for_the_canvas():
    from backend.services.layout import manager

    doc = {'stack': [CHIP], 'ground_fillets': [_entry()]}
    parts = {'chip1': {'design': _design(_box(0, 0, 0.1, 0.02), _box(0, 0, 0.02, 0.1))}}
    added = {}
    extra = manager.second_pass(doc, parts, added)
    assert set(added) == {'chip1'} and len(added['chip1']['cut']) == 1 and len(added['chip1']['fill']) == 5
    assert extra['chip1']['fills_um'] == added['chip1']['fill']


def _corner(at, r_mm=0.005, chip='chip1', fid='GF1'):
    return {'id': fid, 'chip': chip, 'radius': r_mm, 'at': list(at)}


def test_a_corner_entry_rounds_that_corner_only():
    # the L of two bars: its inner (jutting ground) corner at (20, 20) um, its outer corners filled out
    design = _design(_box(0, 0, 0.1, 0.02), _box(0, 0, 0.02, 0.1))
    cuts, fills, corners = gf.wedges(design, [], _corner((0.02, 0.02)), CHIP)
    assert len(cuts) == 1 and fills == [] and _new_um2(cuts, design) == pytest.approx(WEDGE * 25, rel=0.02)
    assert corners == [((20.0, 20.0), 'cut')]
    cuts, fills, corners = gf.wedges(design, [], _corner((0.1, 0.0)), CHIP)  # the bar's far corner: filled
    assert cuts == [] and len(fills) == 1 and corners == [((100.0, 0.0), 'fill')]
    assert gf.wedges(design, [], _corner((0.05, 0.05)), CHIP) == ([], [], [])  # no corner there


def test_a_corner_on_a_flipped_chip_is_given_in_the_shared_frame():
    design = _design(_box(0, 0, 0.1, 0.02), _box(0, 0, 0.02, 0.1))
    cuts, _, _ = gf.wedges(design, [], _corner((-0.02, 0.02), chip='chip2'), FLIP)  # x_shared = dx - x
    assert len(cuts) == 1


def test_the_build_reports_each_corner_a_region_rounds_for_converting_it():
    doc = {'stack': [CHIP], 'ground_fillets': [_entry()]}
    out = gf.polygons(doc, {'chip1': _design(_box(0, 0, 0.1, 0.02), _box(0, 0, 0.02, 0.1))}, {})
    corners = out['chip1']['corners']
    assert len(corners) == 6 and {c['entry'] for c in corners} == {'GF1'}
    assert {'kind': 'cut', 'entry': 'GF1', 'at': [0.02, 0.02]} in corners
    # converted: one entry per corner, same radius - the same wedges
    each = {'stack': [CHIP], 'ground_fillets': [_corner(c['at'], fid=f'GF{n}') for n, c in enumerate(corners)]}
    again = gf.polygons(each, {'chip1': _design(_box(0, 0, 0.1, 0.02), _box(0, 0, 0.02, 0.1))}, {})
    assert gf.area_um2(again['chip1']['cut']) == pytest.approx(gf.area_um2(out['chip1']['cut']), rel=1e-6)
    assert gf.area_um2(again['chip1']['fill']) == pytest.approx(gf.area_um2(out['chip1']['fill']), rel=1e-6)


def test_the_candidates_are_the_corners_the_build_would_round_less_those_rounded_already():
    # the L of two bars and a 4 um slot (narrower than 2 x 5 um: not offered)
    design = _design(_box(0, 0, 0.1, 0.02), _box(0, 0, 0.02, 0.1), _box(0.3, 0, 0.5, 0.004))
    got = gf.candidates_first_pass(design, [], 0.005)
    assert len(got) == 6 and all(c['at'][0] < 0.11 for c in got)
    assert {(round(c['at'][0], 6), round(c['at'][1], 6)): c['kind'] for c in got}[(0.02, 0.02)] == 'cut'
    assert all(len(c['wedge']) > 3 for c in got)
    done = gf.polygons({'stack': [CHIP], 'ground_fillets': [_corner((0.02, 0.02))]}, {'chip1': design}, {})['chip1']
    assert len(gf.candidates_first_pass(design, [], 0.005, done)) == 5


def test_region_entries_and_corner_entries_are_both_kept():
    d = docmod.normalize({'tool': 'metal', 'name': 'f', 'instances': [], 'connections': [],
                          'stack': [{'id': 'chip1', 'size_x': 5, 'size_y': 5, 'thickness': 0.5}],
                          'ground_fillets': [_entry(), _corner((0.02, 0.02), fid='GF2')]})
    assert [('within' in f, 'at' in f) for f in d['ground_fillets']] == [(True, False), (False, True)]
    with pytest.raises(docmod.LayoutDocError, match='at must be'):
        docmod.normalize({'tool': 'metal', 'name': 'f', 'instances': [], 'connections': [], 'stack': [{'id': 'chip1', 'size_x': 5, 'size_y': 5, 'thickness': 0.5}],
                          'ground_fillets': [{'id': 'GF1', 'chip': 'chip1', 'radius': 0.005, 'at': ['x', 1]}]})


def test_the_ground_outline_loses_its_zero_width_spikes():
    # a square whose outline runs out 12 um to the right along y = 0.5 and straight back: no area, but drawn as a line
    from backend.services.layout import flux_holes
    ring = [[0, 0], [1, 0], [1, 0.5], [1.012, 0.5], [1, 0.5], [1, 1], [0, 1], [0, 0]]
    design = {'ground': [{'layer': 1, 'polygons': [[ring]]}]}
    flux_holes._drop_spikes(design)
    assert design['ground'][0]['polygons'][0][0] == [[0, 0], [1, 0], [1, 0.5], [1, 1], [0, 1], [0, 0]]  # (a point left on the edge)
    square = [[0, 0], [1, 0], [1, 1], [0, 1]]  # (an open ring, and nothing to drop: kept as it is)
    design = {'ground': [{'layer': 1, 'polygons': [[square]]}]}
    flux_holes._drop_spikes(design)
    assert design['ground'][0]['polygons'][0][0] == square


def test_a_spike_whose_turn_is_split_over_two_points_a_hair_apart_goes_too():
    # out 12 um along the diagonal to a turn made of two points 0.1 nm apart, and straight back
    from backend.services.layout import flux_holes
    ring = [[0, 0], [0.2, 0], [0.2, 0.2], [0.2085, 0.2085], [0.20850001, 0.2085], [0.2, 0.2], [0, 0.2], [0, 0]]
    design = {'ground': [{'layer': 1, 'polygons': [[ring]]}]}
    flux_holes._drop_spikes(design)
    assert design['ground'][0]['polygons'][0][0] == [[0, 0], [0.2, 0], [0.2, 0.2], [0, 0.2], [0, 0]]


def test_a_design_in_centimeters_is_read_in_centimeters():
    assert gf._um_per_unit({'units': 'cm'}) == pytest.approx(1e4)
    assert gf._um_per_unit({'units': 'mm'}) == pytest.approx(1e3)
    assert gf._um_per_unit({}) == pytest.approx(1e3)
