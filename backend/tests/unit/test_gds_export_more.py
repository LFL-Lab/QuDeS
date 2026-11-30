"""GDS export (services/gds_export.py): the hand-off to Ansys.

build_library(design, model) writes, per design layer, one merged positive
mask of the metal (component metal + ground plane + drawn junction wires),
the drawn junction sheets on their own layer, and returns a summary:
bodies (connected metal per layer, is_ground, components, mesh_um),
mesh_bands (ground strips), mesh_regions (imprints on part of a body),
mesh_gaps (gap rules), offset_um (design -> GDS shift, centering the chip),
junctions [{key, row_key, kind, arm, line_um, mesh_um, bodies, ...}].

These tests pin down the pieces test_gds_export.py / test_junction_wires.py
leave out: polygon conversion with holes, error paths, centering, the band
GDS, and how the fine-mesh RULES of a junction (a 'port' rule on ('jj', point
id) for its sheet, a 'metal' rule on ('jj', wire name) for its wire) show up in
the summary: a port rule gives junctions[*]['mesh_um'] (None without one), a
metal rule on a wire gives body mesh_um / mesh_regions / mesh_bands like any
metal rule (a junction has no mesh fields of its own).
"""
import gdstk
import pytest
from shapely.geometry import Polygon, box
from shapely.ops import unary_union

from backend.services import gds_export as ge
from backend.services import junctions, mesh_rules
from backend.services.geometry_export import compute_ground


def _sq(x0, y0, x1, y1):
    return [[[x0, y0], [x1, y0], [x1, y1], [x0, y1], [x0, y0]]]


def _shape(i, comp, el, polys, subtract=False, kind='poly', lines=None):
    return {'id': i, 'component': comp, 'element': el, 'kind': kind, 'layer': 1, 'chip': 'main',
            'subtract': subtract, 'helper': False, 'polygons': polys, 'lines': lines or []}


def _design(extra=()):
    # A 100 um pad (y 0..0.1 mm) in a pocket up to y = 0.2 mm, on a 1 mm chip
    # centered at (1, 1) mm - so the GDS offset is (-1000, -1000) um.
    shapes = [_shape(0, 'Q', 'pad', [_sq(0.95, 1.0, 1.05, 1.1)]),
              _shape(1, 'Q', 'pocket', [_sq(0.9, 0.9, 1.1, 1.2)], subtract=True), *extra]
    chips = [{'name': 'main', 'bounds': [0.5, 0.5, 1.5, 1.5]}]
    return {'units': 'mm', 'bounds': chips[0]['bounds'], 'chips': chips, 'layers': [1], 'shapes': shapes,
            'ground': compute_ground(chips, shapes), 'components': [{'name': 'Q'}]}


def _jj(d, points, wires):
    w, p = junctions.normalize({'wires': wires, 'points': points}, d)
    return {**d, 'jj_wires': w, 'jj_points': p}


BRIDGE = {'id': 'w1', 'width_um': 3, 'points': [[1.0, 1.09], [1.0, 1.21]]}  # pad -> ground
FLOAT = {'id': 'w2', 'width_um': 3, 'points': [[1.07, 0.95], [1.07, 1.05]]}  # in the pocket, touching nothing


def test_to_gdstk_scales_offsets_skips_degenerate_and_cuts_holes():
    """_to_gdstk converts [polygon][ring][point] (design units) to um gdstk
    polygons: rings with < 4 points are skipped, a hole is joined to its
    exterior (GDS has no holes) so the area is still exterior minus hole."""
    polys = [[[[0, 0], [1, 0], [1, 1], [0, 1], [0, 0]], [[0.25, 0.25], [0.75, 0.25], [0.75, 0.75], [0.25, 0.75],
                                                          [0.25, 0.25]]],
             [[[0, 0], [1, 1], [0, 0]]], []]
    out = ge._to_gdstk(polys, 10.0, 3, off=(5.0, 0.0))
    assert out and all(p.layer == 3 for p in out)
    assert sum(p.area() for p in out) == pytest.approx(100 - 25)
    (x0, y0), (x1, y1) = out[0].bounding_box()
    assert (x0, x1) == pytest.approx((5, 15))
    holed = Polygon([(0, 0), (4, 0), (4, 4), (0, 4)], [[(1, 1), (2, 1), (2, 2), (1, 2)]])
    assert sum(p.area() for p in ge._shapely_to_gdstk([holed, box(10, 10, 11, 11)], 7)) == pytest.approx(16)


def test_center_and_origin_offset():
    """_center is the bounding-box center of gdstk polygons; origin_offset_um
    shifts the chip (or region outer rectangle; else the design bounds)
    center to the origin."""
    assert ge._center([gdstk.rectangle((0, 0), (2, 2)), gdstk.rectangle((4, 0), (6, 1))]) == [3, 1]
    assert ge.origin_offset_um(_design(), 1000) == (-1000, -1000)
    assert ge.origin_offset_um({'bounds': [0, 0, 2, 4]}, 1) == (-1, -2)


def test_build_library_errors():
    """Unsupported units, a junction layer that collides with design geometry,
    and a design without any polygon are GdsExportErrors."""
    d = _design()
    with pytest.raises(ge.GdsExportError, match='Unsupported design units'):
        ge.build_library({**d, 'units': 'inch'}, {})
    with pytest.raises(ge.GdsExportError, match='already used'):
        ge.build_library({**d, 'layers': [1, 11]}, {})
    lines = {**d, 'shapes': [_shape(0, 'Q', 'wire', [], lines=[[[0, 0], [1, 1]]])], 'ground': []}
    with pytest.raises(ge.GdsExportError, match='Nothing to export'):
        ge.build_library(lines, {})


def test_centering_ground_option_and_metal_junctions_ignored():
    """Centered by default (offset = -chip center); center=False keeps design
    coordinates. Qiskit Metal's own junction shapes are never simulated, and
    without drawn junctions there is no junction layer in the summary."""
    d = _design([_shape(2, 'Q', 'rect_jj', [_sq(0.99, 1.1, 1.01, 1.2)], kind='junction')])
    lib, sm = ge.build_library(d, {'top_cell': 'CHIP'})
    assert sm['offset_um'] == [-1000, -1000] and sm['top_cell'] == 'CHIP'
    assert sm['junctions'] == [] and sm['junction_layer'] is None and sm['junction_source'] == 'drawn'
    assert sm['layers'] == {1: 2}  # the pad and the plane
    assert {p.layer for p in lib.cells[0].polygons} == {1}
    _, raw = ge.build_library(d, {'ground_as_metal': False}, center=False)
    assert raw['offset_um'] == [0, 0] and raw['layers'] == {1: 1}
    (b,) = raw['bodies'][1]
    assert b['bbox_um'] == [950, 1000, 1050, 1100] and not b['is_ground']


def test_drawn_squid_junction_entries():
    """Each drawn junction sheet is listed with its key, the settings row it
    uses (row_key), kind, arm, the current line in um and its own sheet mesh
    (the length of the junction's 'port' rule; both arms of a SQUID get it)."""
    d = _jj(_design(), [{'id': 'p1', 'name': 'S', 'wire': 'w1', 'pos': [1.0, 1.15], 'length_um': 2,
                         'kind': 'squid_sym', 'loop_w_um': 12, 'loop_h_um': 14}], [BRIDGE])
    rules = mesh_rules.normalize([{'kind': 'port', 'shapes': [['jj', 'p1']], 'length_um': 0.4,
                                   'length_edited': True}], d)
    _, none = ge.build_library(d, {'junction_layer': 50})
    assert [j['mesh_um'] for j in none['junctions']] == [None, None]  # no rule: the global length applies
    _, sm = ge.build_library({**d, 'mesh_rules': rules}, {'junction_layer': 50})
    assert sm['junction_layer'] == 50
    a, b = sm['junctions']
    assert (a['key'], a['row_key'], a['kind'], a['arm']) == ('jj/S_a', 'jj/S', 'squid_sym', 'a')
    assert (b['key'], b['arm']) == ('jj/S_b', 'b')
    assert a['mesh_um'] == b['mesh_um'] == 0.4 and a['polygons'] == 1 and a['component'] == 'jj' and a['element'] == 'S_a'
    assert a['center_um'] == pytest.approx([-6, 150]) and b['center_um'] == pytest.approx([6, 150])
    (x0, y0), (x1, y1) = a['line_um']
    assert abs(y1 - y0) == pytest.approx(2) and x0 == pytest.approx(x1)


def test_junction_wire_metal_rule_gives_body_mesh_regions_and_bands():
    """A 'metal' rule on ('jj', wire name) meshes the wire like any metal: a wire that is a
    whole body (floating in the pocket, its two leads) takes the rule's length as
    body mesh_um; a wire bridging pad and ground gets an imprint region on the pad
    side and a ground-side strip cut out of the plane, both named after the rule; the
    bands are disjoint; a junction's 'port' rule gives its sheet mesh_um."""
    d = _jj(_design(), [{'id': 'p1', 'name': 'J', 'wire': 'w2', 'pos': [1.07, 1.0], 'length_um': 2},
                        {'id': 'p2', 'name': 'K', 'wire': 'w1', 'pos': [1.0, 1.15], 'length_um': 2}],
            [{**FLOAT, 'name': 'float'}, {**BRIDGE, 'name': 'bridge'}])
    rules = mesh_rules.normalize([
        {'id': 'a', 'name': 'ra', 'shapes': [['jj', 'float']], 'length_um': 5, 'length_edited': True},
        {'id': 'b', 'name': 'rb', 'shapes': [['jj', 'bridge']], 'length_um': 0.6, 'length_edited': True},
        {'id': 'c', 'name': 'rc', 'kind': 'port', 'shapes': [['jj', 'p2']], 'length_um': 0.4}], d)
    _, sm = ge.build_library({**d, 'mesh_rules': rules}, {})
    leads = [b for b in sm['bodies'][1] if b['bbox_um'][0] == pytest.approx(68.5)]
    assert len(leads) == 2 and [b['mesh_um'] for b in leads] == [5.0, 5.0]
    bands = sm['mesh_bands'][1]
    assert any(b['rule'] == 'rb r2' and b['mesh_um'] == 0.6 for b in bands)  # the ground-side lead
    assert all('rule' in b for b in bands)  # every band comes from a rule
    for i, x in enumerate(bands):
        for y in bands[i + 1:]:
            assert x['polygon'].intersection(y['polygon']).area < 1e-6
    (region,) = [r for r in sm['mesh_regions'][1] if r['rule'] == 'rb r1']  # the pad-side lead
    assert region['mesh_um'] == 0.6 and region['polygon'].bounds[1] == pytest.approx(88.5)
    assert {j['key']: j['mesh_um'] for j in sm['junctions']} == {'jj/J': None, 'jj/K': 0.4}


def test_rules_set_the_bands_and_body_meshes():
    """With user fine-mesh rules the bands are the rules' own (none for a rule
    without a band), and every body's mesh is the rule's (None where none)."""
    d = _design()
    rules = mesh_rules.normalize([{'shapes': [['Q', 'pad']], 'length_um': 8, 'band': False}], d)
    _, sm = ge.build_library({**d, 'mesh_rules': rules}, {})
    assert sm['mesh_bands'] == {}
    assert sorted(b['mesh_um'] or 0 for b in sm['bodies'][1]) == [0, 8]


def test_write_gds_and_write_band_gds(tmp_path):
    """write_gds writes the library (creating the folder) and returns the
    summary plus its path; write_band_gds writes the bands on consecutive
    layers from first_layer (one per metal layer), holes cut in."""
    d = _design()
    out = ge.write_gds(d, {}, tmp_path / 'sub' / 'chip.gds')
    assert (tmp_path / 'sub' / 'chip.gds').is_file() and out['path'].endswith('chip.gds')
    lib = gdstk.read_gds(str(tmp_path / 'sub' / 'chip.gds'))
    assert {p.layer for p in lib.cells[0].polygons} == {1}
    ring = box(0, 0, 10, 10).difference(box(2, 2, 8, 8))
    layers = ge.write_band_gds({3: [{'polygon': box(0, 0, 1, 1)}], 1: [{'polygon': ring}]},
                               tmp_path / 'b' / 'bands.gds', 200)
    assert layers == {1: 200, 3: 201}
    lib = gdstk.read_gds(str(tmp_path / 'b' / 'bands.gds'))
    areas = {}
    for p in lib.cells[0].polygons:
        areas[p.layer] = areas.get(p.layer, 0) + p.area()
    assert areas == pytest.approx({200: 64, 201: 1})


def test_a_body_with_holes_is_cut_straight_through_not_keyholed():
    """A ground plane around an island (an opened CPW end leaves the trace floating in a slot) has a hole. It is
    written as hole-free pieces cut straight through the hole - each a simple polygon of real width - not with a
    zero-width keyhole cut (AEDT imports that as a self-touching sheet); together they cover the same area."""
    ground = Polygon([(0, 0), (300, 0), (300, 100), (0, 100)], [[(100, 40), (200, 40), (200, 60), (100, 60)]])
    pieces = ge._cut_holes(ground)
    assert len(pieces) >= 2
    assert all(not p.interiors and p.is_valid for p in pieces)
    assert sum(p.area for p in pieces) == pytest.approx(ground.area)
    two_holes = Polygon([(0, 0), (300, 0), (300, 100), (0, 100)],
                        [[(20, 20), (40, 20), (40, 40), (20, 40)], [(200, 50), (260, 50), (260, 70), (200, 70)]])
    assert all(not p.interiors for p in ge._cut_holes(two_holes))
    assert sum(p.area for p in ge._cut_holes(two_holes)) == pytest.approx(two_holes.area)
    # A cut never runs along a hole's own edge (a trace's slanted end where it joins ground): it goes between the
    # vertex x positions, so it crosses edges cleanly - no wedge or sub-micron step next to the cut.
    slanted = Polygon([(0, 0), (300, 0), (300, 100), (0, 100)], [[(100, 40), (200, 40), (200.5, 60), (100, 60)]])
    xs = {round(c[0], 6) for r in (slanted.exterior, *slanted.interiors) for c in r.coords}
    assert round(ge._cut_x(slanted, slanted.interiors[0]), 6) not in xs
    pieces = ge._cut_holes(slanted)
    assert all(not p.interiors and p.is_valid for p in pieces)
    assert sum(p.area for p in pieces) == pytest.approx(slanted.area, abs=1e-3)
    assert unary_union(pieces).symmetric_difference(slanted).area < 1e-3
    # the layer merge turns the keyholed polygons _to_gdstk makes back into a body with a real hole, next to the
    # island in it
    ring = lambda pts: [list(c) for c in pts] + [list(pts[0])]
    rings = [[ring(list(ground.exterior.coords)[:-1]), ring(list(ground.interiors[0].coords)[:-1])]]
    keyholed = ge._to_gdstk(rings, 1.0, 1) + ge._to_gdstk([[ring([(150, 45), (160, 45), (160, 55), (150, 55)])]], 1.0, 1)
    merged = sorted(ge._union_um(keyholed), key=lambda g: -g.area)
    assert len(merged) == 2 and len(merged[0].interiors) == 1 and merged[0].area == pytest.approx(ground.area)


def test_hole_boolean_keeps_vertices_on_a_sub_nanometer_grid():
    """The hole cut runs at the finest grid step, so a vertex 0.0004 um off the nanometer survives on a 0.1 nm grid."""
    polys = [[[[0, 0], [1, 0], [1, 1], [0, 1], [0, 0]],
              [[0.25, 0.25], [0.75, 0.25], [0.75, 0.7504], [0.25, 0.75], [0.25, 0.25]]]]
    token = ge._GRID.set((0.0001,))
    try:
        out = ge._to_gdstk(polys, 1.0, 3)
    finally:
        ge._GRID.reset(token)
    ys = {round(float(y), 5) for p in out for _, y in p.points}
    assert 0.7504 in ys
