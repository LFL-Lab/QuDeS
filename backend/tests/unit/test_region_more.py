"""Simulation region spec validation and clipping (services/region.py).

A region is a non-destructive view over the edited design: method 'objects'
keeps some components (bounding box + ground around them), method 'cut'
keeps a rectangle between cut lines; `extend` adds extra ground (um) on each
side. apply_region returns the design as simulated: shapes clipped, chip
outline = the extended rectangle, ground recomputed, junction wires clipped,
pins filtered, plus region.inner/outer for the UI.
"""
import pytest
from shapely.geometry import box

from backend.services import region
from backend.services.geometry_export import compute_ground, geom_from_polygons


def _sq(x0, y0, x1, y1):
    return [[[x0, y0], [x1, y0], [x1, y1], [x0, y1], [x0, y0]]]


def _shape(i, comp, el, polys, *, subtract=False, lines=None, ground=False):
    s = {'id': i, 'component': comp, 'element': el, 'kind': 'poly', 'layer': 1, 'chip': 'main',
         'subtract': subtract, 'helper': False, 'polygons': polys, 'lines': lines or []}
    if ground:
        s['ground'] = True
    return s


def _design():
    shapes = [
        _shape(0, 'A', 'pad', [_sq(-0.6, -0.1, -0.4, 0.1)]),
        _shape(1, 'A', 'gap', [_sq(-0.7, -0.2, -0.3, 0.2)], subtract=True),
        _shape(2, 'B', 'pad', [_sq(0.4, -0.1, 0.6, 0.1)]),
        _shape(3, 'W', 'wire', [], lines=[[[-0.9, 0.8], [0.9, 0.8]]]),
        _shape(4, 'L', 'line_only', [], lines=[[[0.0, -0.9], [0.0, 0.9]]]),
    ]
    chips = [{'name': 'main', 'bounds': [-1.0, -1.0, 1.0, 1.0], 'material': 'silicon'}]
    comps = [{'name': 'A', 'pins': [{'name': 'a', 'middle': [-0.4, 0.0]}, {'name': 'bad', 'middle': None}]},
             {'name': 'B', 'pins': [{'name': 'b', 'middle': [0.6, 0.0]}]},
             {'name': 'W'}, {'name': 'L'}, {'name': 'Unused'}]
    return {'units': 'mm', 'bounds': [-1, -1, 1, 1], 'chips': chips, 'layers': [1], 'shapes': shapes,
            'ground': compute_ground(chips, shapes), 'components': comps}


@pytest.mark.parametrize('spec', [None, {}, {'method': None}, {'method': ''}, {'method': 'full'}])
def test_normalize_full_chip_is_none(spec):
    """No region / 'full' means the whole chip: normalize returns None and
    apply_region(design, None) returns the design untouched."""
    assert region.normalize(spec) is None
    d = _design()
    assert region.apply_region(d, None) is d


@pytest.mark.parametrize('spec, msg', [
    ({'method': 'blob'}, 'Unknown region method'),
    ({'method': 'objects', 'components': ['A'], 'extend': {'left': 'x'}}, 'must be a number'),
    ({'method': 'objects', 'components': ['A'], 'extend': {'top': -1}}, 'cannot be negative'),
    ({'method': 'objects', 'components': []}, 'at least one object'),
    ({'method': 'cut', 'rect': None}, 'Pick the piece'),
    ({'method': 'cut', 'rect': [0, 0, 'a', 1]}, 'Pick the piece'),
    ({'method': 'cut', 'rect': [0, 0, 0, 1]}, 'no area'),
])
def test_normalize_rejects_bad_specs(spec, msg):
    """Every client-side mistake in a region spec is a RegionError with a
    readable message (shown in the Region panel)."""
    with pytest.raises(region.RegionError, match=msg):
        region.normalize(spec)


def test_normalize_fills_defaults_and_sorts():
    """Missing extend sides are 0 um; components are de-duplicated and sorted;
    cut specs keep float cut positions for the viewer."""
    obj = region.normalize({'method': 'objects', 'components': ['B', 'A', 'B']})
    assert obj == {'method': 'objects', 'extend': dict.fromkeys(region.SIDES, 0.0), 'components': ['A', 'B']}
    cut = region.normalize({'method': 'cut', 'rect': ['0', 0, 1, 1], 'cuts': {'x': ['0.5']}})
    assert cut['rect'] == [0.0, 0.0, 1.0, 1.0] and cut['cuts'] == {'x': [0.5], 'y': []}


def test_objects_region_errors_for_missing_or_empty_objects():
    """An 'objects' region naming a component no longer in the design (e.g.
    after an edit) or one with no geometry cannot be applied."""
    d = _design()
    with pytest.raises(region.RegionError, match='missing from the design'):
        region.apply_region(d, region.normalize({'method': 'objects', 'components': ['Z']}))
    with pytest.raises(region.RegionError, match='no geometry'):
        region.apply_region(d, region.normalize({'method': 'objects', 'components': ['Unused']}))


def test_objects_region_bbox_extend_and_pins():
    """The region is the kept objects' bounding box, grown by `extend` um
    (converted to design units); only components with shapes inside stay,
    and only pins inside the inner rectangle are kept (bad pin data dropped)."""
    d = _design()
    spec = region.normalize({'method': 'objects', 'components': ['A'],
                             'extend': {'left': 100, 'right': 50, 'top': 0, 'bottom': 0}})
    out = region.apply_region(d, spec)
    assert out['region']['inner'] == pytest.approx([-0.7, -0.2, -0.3, 0.2])
    assert out['region']['outer'] == pytest.approx([-0.8, -0.2, -0.25, 0.2])
    assert out['chips'][0]['bounds'] == out['bounds'] == out['region']['outer']
    assert out['chips'][0]['material'] == 'silicon'  # the chip's other data is kept
    (comp,) = out['components']
    assert comp['name'] == 'A' and comp['shape_count'] == 2 and [p['name'] for p in comp['pins']] == ['a']
    # Ground fills the extra strip on the left.
    plane = geom_from_polygons(out['ground'][0]['polygons'])
    assert plane.contains(box(-0.79, -0.19, -0.71, 0.19))


def test_cut_region_clips_polygons_and_lines_and_drops_outside_shapes():
    """A 'cut' keeps what lies in the rectangle: shapes entirely inside are
    untouched, straddling ones are clipped exactly (polygons and lines),
    those outside go away."""
    d = _design()
    spec = region.normalize({'method': 'cut', 'rect': [-0.5, -1.0, 1.0, 1.0]})
    out = region.apply_region(d, spec)
    by = {(s['component'], s['element']): s for s in out['shapes']}
    assert by[('B', 'pad')] is d['shapes'][2]  # entirely inside: the same object
    assert geom_from_polygons(by[('A', 'pad')]['polygons']).bounds == pytest.approx((-0.5, -0.1, -0.4, 0.1))
    assert by[('W', 'wire')]['lines'] == [[[-0.5, 0.8], [0.9, 0.8]]]
    with pytest.raises(region.RegionError, match='Nothing of the design'):
        region.apply_region(d, region.normalize({'method': 'cut', 'rect': [2, 2, 3, 3]}))


def test_clip_shape_edge_cases():
    """_clip_shape returns None for shapes without geometry, entirely outside,
    or whose clipped part is empty; lines touching the clip only at a point vanish."""
    clip = box(0, 0, 1, 1)
    assert region._clip_shape(_shape(0, 'X', 'e', []), clip) is None
    assert region._clip_shape(_shape(0, 'X', 'e', [_sq(2, 2, 3, 3)]), clip) is None
    # Its bounding box overlaps the clip, but the triangle only touches its corner.
    tri = _shape(0, 'X', 'e', [[[[2, 0], [2, 2], [0, 2], [2, 0]]]])
    assert region._clip_shape(tri, clip) is None
    # A line crossing the clip keeps only its inside part; one that stays
    # outside (bbox overlap only) is dropped.
    lines = _shape(0, 'X', 'e', [], lines=[[[-1, 0.5], [2, 0.5]], [[1.5, -1], [1.5, 2]]])
    out = region._clip_shape(lines, clip)
    assert out['lines'] == [[[0.0, 0.5], [1.0, 0.5]]]


def test_point_helper_and_cut_pieces():
    """_point maps bad pin data to a point at infinity (never inside); cut_pieces
    splits the chip into rectangles like the frontend's piecesFromCuts,
    ignoring cuts outside the chip."""
    assert region._point([1, 2]).x == 1
    assert region._point(None).x == float('inf')
    assert region._point(['a', 1]).x == float('inf')
    pieces = region.cut_pieces([0, 0, 2, 2], {'x': [1, 5], 'y': []})
    assert pieces == [[0, 0, 1, 2], [1, 0, 2, 2]]
    assert region.cut_pieces([0, 0, 1, 1], {}) == [[0, 0, 1, 1]]


def test_a_cut_inside_an_objects_region_keeps_only_that_regions_objects_and_its_extra_ground():
    """Pick objects, add ground around them, then cut that region (`within`): the pieces are of the region, so the
    kept piece has only the picked objects - not the rest of the chip under it - and the region's extra ground."""
    within = {'method': 'objects', 'components': ['A'], 'extend': {'top': 500, 'bottom': 500}}
    spec = region.normalize({'method': 'cut', 'rect': [-0.5, -5, 5, 5], 'cuts': {'x': [-0.5]}, 'within': within})
    assert spec['within']['components'] == ['A']
    base = region.base_of(_design(), spec)
    assert base['bounds'] == [-0.7, -0.7, -0.3, 0.7]  # A's box, 500 um above and below
    d = region.apply_region(_design(), spec)
    # clamped to the region: x from the cut to A's right side, y the region's (its extra ground)
    assert d['region']['inner'] == [-0.5, -0.7, -0.3, 0.7]
    assert {s['component'] for s in d['shapes']} == {'A'}  # L's line at x=0 is outside; W's wire was never in it
    assert [c['name'] for c in d['components']] == ['A']
    assert region.base_of(_design(), {'method': 'cut', 'rect': [0, 0, 1, 1]})['bounds'] == [-1, -1, 1, 1]


def test_a_cut_is_made_only_inside_an_objects_region_and_must_overlap_it():
    with pytest.raises(region.RegionError, match='only be made inside a region of selected objects'):
        region.normalize({'method': 'cut', 'rect': [0, 0, 1, 1], 'within': {'method': 'cut', 'rect': [0, 0, 1, 1]}})
    spec = region.normalize({'method': 'cut', 'rect': [0.5, 0, 1, 1], 'within': {'method': 'objects', 'components': ['A']}})
    with pytest.raises(region.RegionError, match='outside the region'):
        region.apply_region(_design(), spec)


def test_a_gap_fine_mesh_preview_shows_only_the_part_of_the_gap_in_the_region():
    """A gap rule made on the whole chip; a cut keeps only part of the gap: the preview of what is simulated
    (mesh_rules.in_region) is that part, as the build meshes it, not the whole gap."""
    from shapely.geometry import box as sbox

    from backend.services import mesh_rules

    d = _design()
    (rule,) = mesh_rules.normalize([{'kind': 'gap', 'name': 'g1', 'shapes': [['A', 'gap']], 'length_um': 5}], d)
    full = geom_from_polygons(rule['gap_preview'])
    assert full.bounds == pytest.approx((-0.7, -0.2, -0.3, 0.2))
    cut = region.apply_region({**d, 'mesh_rules': [rule]}, region.normalize({'method': 'cut', 'rect': [-0.5, -1, 1, 1]}))
    (shown,) = mesh_rules.in_region(cut['mesh_rules'], cut)
    part = geom_from_polygons(shown['gap_preview'])
    assert part.bounds == pytest.approx((-0.5, -0.2, -0.3, 0.2))  # cut at x = -0.5
    assert part.area == pytest.approx(full.intersection(sbox(-0.5, -1, 1, 1)).area)
