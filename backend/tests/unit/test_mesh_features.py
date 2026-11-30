"""Ground detection (gds_export._bodies) and feature measurement for the
fine-mesh rules (mesh_features.py, mesh_rules.py)."""
import numpy as np
import pytest
from shapely.geometry import Point, box

from backend.services import mesh_features as mf
from backend.services.gds_export import build_library
from backend.services.geometry_export import compute_ground

CHIP = (-500.0, -500.0, 500.0, 500.0)


def _plane_with_hole(hole):
    return box(*CHIP).difference(hole)


def test_tiny_details_do_not_set_the_mesh():
    # A 1 um wide, 2 um long stub on a big pad is a small share of its edge.
    pad = box(-50, -50, 50, 50).union(box(50, -0.5, 52, 0.5))
    plane = _plane_with_hole(box(-80, -80, 80, 80))
    a, b, owner, feature = mf.edge_features([plane, pad], skip_box=CHIP, widths_only=True)
    m = owner == 1
    length = np.hypot(*(b - a).T)
    assert mf.governing_feature(feature[m], length[m], 0.1) > 20
    assert mf.governing_feature(feature[m], length[m], 0.0) == pytest.approx(1, abs=0.01)


def _sq(x0, y0, s):
    return [[[x0, y0], [x0 + s, y0], [x0 + s, y0 + s], [x0, y0 + s], [x0, y0]]]


def test_ground_is_decided_by_geometry_not_size():
    # A small chip whose signal pad is larger than the ground plane left
    # around it: the largest body is the pad, but only the plane is ground.
    shapes = [
        {'id': 0, 'component': 'Q1', 'element': 'pad', 'kind': 'poly', 'layer': 1, 'chip': 'main',
         'subtract': False, 'helper': False, 'polygons': [_sq(-0.45, -0.45, 0.9)], 'lines': []},
        {'id': 1, 'component': 'Q1', 'element': 'gap', 'kind': 'poly', 'layer': 1, 'chip': 'main',
         'subtract': True, 'helper': False, 'polygons': [_sq(-0.47, -0.47, 0.94)], 'lines': []},
    ]
    chips = [{'name': 'main', 'bounds': [-0.5, -0.5, 0.5, 0.5]}]
    design = {'units': 'mm', 'bounds': [-0.5, -0.5, 0.5, 0.5], 'chips': chips, 'layers': [1], 'shapes': shapes,
              'ground': compute_ground(chips, shapes)}
    _, summary = build_library(design, {'ground_as_metal': True})
    bodies = summary['bodies'][1]
    ground = [b for b in bodies if b['is_ground']]
    signal = [b for b in bodies if not b['is_ground']]
    assert len(ground) == 1 and len(signal) == 1
    assert signal[0]['area_um2'] > ground[0]['area_um2']
    assert signal[0]['components'] == ['Q1']


def _pad_design():
    shapes = [
        {'id': 0, 'component': 'Q1', 'element': 'pad', 'kind': 'poly', 'layer': 1, 'chip': 'main',
         'subtract': False, 'helper': False, 'polygons': [_sq(-0.05, -0.05, 0.1)], 'lines': []},
        {'id': 1, 'component': 'Q1', 'element': 'cut', 'kind': 'poly', 'layer': 1, 'chip': 'main',
         'subtract': True, 'helper': False, 'polygons': [_sq(-0.07, -0.07, 0.14)], 'lines': []},
        {'id': 2, 'component': 'R1', 'element': 'trace', 'kind': 'poly', 'layer': 1, 'chip': 'main',
         'subtract': False, 'helper': False, 'polygons': [_sq(0.2, 0.2, 0.05)], 'lines': []},
    ]
    chips = [{'name': 'main', 'bounds': [-0.5, -0.5, 0.5, 0.5]}]
    return {'units': 'mm', 'bounds': [-0.5, -0.5, 0.5, 0.5], 'chips': chips, 'layers': [1], 'shapes': shapes,
            'ground': compute_ground(chips, shapes)}


def test_fine_mesh_rule_propose_and_plan():
    from backend.services import mesh_rules

    d = _pad_design()
    (prop,) = mesh_rules.propose(d, [0])
    assert prop['shapes'] == [('Q1', 'pad')]
    # The pad's own width (100 um) sets it - not the 20 um gap to ground - / 2.
    assert prop['feature_um'] == pytest.approx(100, abs=0.01)
    assert prop['length_um'] == pytest.approx(50, abs=0.01)
    assert prop['band'] is False and prop['band_um'] == 10  # a new rule starts without the ground band
    (gap,) = mesh_rules.propose(d, [1])  # a cutout: a gap rule
    assert gap['kind'] == 'gap'

    rules = mesh_rules.normalize([{**prop, 'band': True, 'length_um': 4, 'length_edited': True}], d)
    # Viewer preview of the band, in design units: the 140 um cutout grown by 10 um.
    from backend.services.geometry_export import geom_from_polygons as _g
    assert _g(rules[0]['band_preview']).bounds == pytest.approx((-0.08, -0.08, 0.08, 0.08), abs=1e-4)
    _, summary = build_library({**d, 'mesh_rules': rules}, {'ground_as_metal': True})
    meshes = {tuple(b['components']): b['mesh_um'] for b in summary['bodies'][1]}
    assert meshes[('Q1',)] == 4  # the selected body
    assert meshes[('R1',)] is None  # no rule: no length mesh
    assert all(b['mesh_um'] is None for b in summary['bodies'][1] if b['is_ground'])
    (band,) = summary['mesh_bands'][1]
    assert band['mesh_um'] == 5  # 10 um band / 2
    assert band['polygon'].bounds == pytest.approx((-80, -80, 80, 80), abs=0.1)  # the 140 um cutout grown by 10 um


def test_fine_mesh_rule_validation():
    from backend.services import mesh_rules

    d = _pad_design()
    for bad in ({'shapes': []}, {'shapes': [['Q1', 'pad']], 'length_um': 0},
                {'shapes': [['Q1', 'pad']], 'length_um': 2, 'band': True, 'band_um': 0}):
        with pytest.raises(mesh_rules.MeshRuleError):
            mesh_rules.normalize([bad], d)
    (r,) = mesh_rules.normalize([{'shapes': [['Q1', 'pad']], 'length_um': 2, 'band': False}], d)
    assert r['band'] is False and r['label'] == 'Q1'


def test_fine_mesh_one_rule_per_body():
    from backend.services import mesh_rules

    d = _pad_design()
    # A second pad in its own cutout with a narrower (5 um) gap.
    d['shapes'] += [
        {'id': 3, 'component': 'Q1', 'element': 'claw', 'kind': 'poly', 'layer': 1, 'chip': 'main',
         'subtract': False, 'helper': False, 'polygons': [_sq(-0.3, -0.3, 0.05)], 'lines': []},
        {'id': 4, 'component': 'Q1', 'element': 'claw_cut', 'kind': 'poly', 'layer': 1, 'chip': 'main',
         'subtract': True, 'helper': False, 'polygons': [_sq(-0.305, -0.305, 0.06)], 'lines': []},
    ]
    d['ground'] = compute_ground(d['chips'], d['shapes'])
    rules = mesh_rules.propose(d, [0, 3])
    by_el = {r['shapes'][0][1]: r for r in rules}
    assert set(by_el) == {'pad', 'claw'}
    assert by_el['pad']['length_um'] == pytest.approx(100 / 2, abs=0.01)  # its own 100 um width
    assert by_el['claw']['length_um'] == pytest.approx(50 / 2, abs=0.01)  # its own 50 um width


def test_widths_only_ignores_gaps():
    # A 10 um wide trace 6 um away from a big pad: widths only -> 10 um.
    trace = box(0, 0, 200, 10)
    pad = box(0, 16, 200, 216)
    a, b, owner, f = mf.edge_features([trace, pad], widths_only=True)
    assert np.nanmin(np.where(owner == 0, f, np.inf)) == pytest.approx(10, abs=0.01)
    a, b, owner, f = mf.edge_features([trace, pad])
    assert np.nanmin(np.where(owner == 0, f, np.inf)) == pytest.approx(6, abs=0.01)  # gaps count otherwise


def test_fine_mesh_on_the_selected_shape_not_the_whole_body():
    from backend.services import mesh_rules

    # A 200 um launch pad joined to a 10 um trace: one metal body.
    shapes = [
        {'id': 0, 'component': 'LP', 'element': 'launch_pad', 'kind': 'poly', 'layer': 1, 'chip': 'main',
         'subtract': False, 'helper': False, 'polygons': [_sq(-0.3, -0.1, 0.2)], 'lines': []},
        {'id': 1, 'component': 'LP', 'element': 'cut', 'kind': 'poly', 'layer': 1, 'chip': 'main',
         'subtract': True, 'helper': False, 'polygons': [_sq(-0.35, -0.15, 0.3)], 'lines': []},
        {'id': 2, 'component': 'cpw', 'element': 'trace', 'kind': 'poly', 'layer': 1, 'chip': 'main',
         'subtract': False, 'helper': False,
         'polygons': [[[[-0.1, -0.005], [0.4, -0.005], [0.4, 0.005], [-0.1, 0.005], [-0.1, -0.005]]]], 'lines': []},
        {'id': 3, 'component': 'cpw', 'element': 'cut', 'kind': 'poly', 'layer': 1, 'chip': 'main',
         'subtract': True, 'helper': False,
         'polygons': [[[[-0.1, -0.011], [0.45, -0.011], [0.45, 0.011], [-0.1, 0.011], [-0.1, -0.011]]]], 'lines': []},
    ]
    chips = [{'name': 'main', 'bounds': [-0.5, -0.5, 0.5, 0.5]}]
    d = {'units': 'mm', 'bounds': [-0.5, -0.5, 0.5, 0.5], 'chips': chips, 'layers': [1], 'shapes': shapes,
         'ground': compute_ground(chips, shapes)}
    (prop,) = mesh_rules.propose(d, [0])
    assert prop['shapes'] == [('LP', 'launch_pad')]
    assert prop['feature_um'] == pytest.approx(200, abs=0.5)  # the pad's width, not the 10 um trace
    rules = mesh_rules.normalize([{**prop, 'band': True, 'length_um': 20}], d)
    _, summary = build_library({**d, 'mesh_rules': rules}, {'ground_as_metal': True})
    assert all(b['mesh_um'] is None for b in summary['bodies'][1])  # no whole-body mesh ...
    (region,) = summary['mesh_regions'][1]  # ... just the pad's region on it
    assert region['mesh_um'] == 20
    assert region['polygon'].bounds == pytest.approx((-300, -100, -100, 100), abs=0.01)
    (band,) = summary['mesh_bands'][1]
    assert band['polygon'].bounds[2] < 50  # around the pad, not along the whole CPW (to x = 400)


def test_band_is_an_even_strip_along_the_gap_edge():
    # A pad off-center in its cutout (gaps 10 um left, 60 um right): the band
    # is the cutout grown by the band width - not the pad grown by its
    # largest gap, which would give 10 um of ground on one side, 60 on the other.
    from backend.services import mesh_rules

    pad = box(-50, -50, 50, 50)
    cut = box(-60, -60, 110, 60)
    plane = box(*CHIP).difference(cut)
    band = mesh_rules._band(pad, 30, plane, CHIP)
    assert band.bounds == pytest.approx((-90, -90, 140, 90), abs=0.01)
    strip = band.intersection(plane)
    # Sharp corners: the strip is the cutout's rectangle grown by 30 um, minus the cutout.
    assert strip.area == pytest.approx(box(-90, -90, 140, 90).area - cut.area, rel=1e-6)
    # Another cutout's gap next door is not part of this one's pocket.
    other = box(-60, 70, 110, 80)
    plane2 = plane.difference(other)
    assert mesh_rules._pocket(pad, plane2, CHIP).area == pytest.approx(cut.area, rel=1e-6)


def test_band_mesh_length_is_half_the_width_unless_edited():
    from backend.services import mesh_rules

    d = _pad_design()
    (prop,) = mesh_rules.propose(d, [0])
    assert prop['band_mesh_um'] == 5 and not prop['band_mesh_edited']  # 10 um band / 2
    # Not edited: it follows the band width.
    (auto,) = mesh_rules.normalize([{**prop, 'band': True, 'band_um': 6}], d)
    assert auto['band_mesh_um'] == 3 and not auto['band_mesh_edited']
    rules = mesh_rules.normalize([{**prop, 'band': True, 'length_um': 4, 'band_mesh_um': 9, 'band_mesh_edited': True}], d)
    assert rules[0]['band_mesh_um'] == 9 and rules[0]['band_mesh_edited']
    _, summary = build_library({**d, 'mesh_rules': rules}, {'ground_as_metal': True})
    (band,) = summary['mesh_bands'][1]
    assert band['mesh_um'] == 9  # the band's own length; the metal keeps 4
    assert mesh_rules.band_mesh_um({**rules[0], 'band_mesh_edited': False}) == 5
    # A length without the band_mesh_edited flag is the user's.
    unflagged = {k: v for k, v in prop.items() if k != 'band_mesh_edited'}
    assert mesh_rules.normalize([{**unflagged, 'band_mesh_um': 2}], d)[0]['band_mesh_um'] == 2
    with pytest.raises(mesh_rules.MeshRuleError):
        mesh_rules.normalize([{**prop, 'band': True, 'band_mesh_um': -1}], d)


def _launch_pad():
    # 150 x 200 um pad, a taper down to 10 um, then a 10 um wide, 20 um long stub.
    from shapely.geometry import Polygon

    return Polygon([(-75, 0), (75, 0), (75, -200), (5, -300), (5, -320), (-5, -320), (-5, -300), (-75, -200)])


def test_subdivide_splits_a_launch_pad_by_width():
    from backend.services import mesh_rules

    pad = _launch_pad()
    narrow, taper, wide = mesh_rules.subdivide(pad, [40, 120])
    # Together exactly the pad, no overlaps.
    assert narrow.area + taper.area + wide.area == pytest.approx(pad.area, rel=1e-6)
    assert narrow.intersection(taper).area < 1e-6 and taper.intersection(wide).area < 1e-6
    assert narrow.contains(Point(0, -315))  # the stub
    assert taper.contains(Point(0, -270))  # the taper, ~40-120 um wide
    assert wide.contains(Point(0, -100))  # the pad
    # Rectangle corners stay with the pad (a disk misses them).
    assert wide.contains(Point(74, -1)) and wide.contains(Point(-74, -1))
    # Straight cuts across the taper (not a disk's arc): each boundary between
    # classes is one horizontal line here.
    for lo, hi in ((narrow, taper), (taper, wide)):
        shared = lo.buffer(1e-3).intersection(hi.buffer(1e-3))
        x0, y0, x1, y1 = shared.bounds
        assert y1 - y0 < 0.01 and x1 - x0 > 5
    pieces = mesh_rules.propose_pieces(pad, 10)
    assert [p['min_width_um'] for p in pieces] == [0, 40, 120]
    assert [p['length_um'] for p in pieces] == [5, 20, 60]


def test_subdivided_rule_meshes_each_width_class():
    from backend.services import mesh_rules

    pad = _launch_pad()
    polys = [[[[x / 1000, y / 1000] for x, y in pad.exterior.coords]]]
    cut = [[[[-0.1, 0.03], [0.1, 0.03], [0.1, -0.35], [-0.1, -0.35], [-0.1, 0.03]]]]
    shapes = [{'id': 0, 'component': 'LP', 'element': 'launch_pad', 'kind': 'poly', 'layer': 1, 'chip': 'main',
               'subtract': False, 'helper': False, 'polygons': polys, 'lines': []},
              {'id': 1, 'component': 'LP', 'element': 'cut', 'kind': 'poly', 'layer': 1, 'chip': 'main',
               'subtract': True, 'helper': False, 'polygons': cut, 'lines': []}]
    chips = [{'name': 'main', 'bounds': [-0.5, -0.5, 0.5, 0.5]}]
    d = {'units': 'mm', 'bounds': [-0.5, -0.5, 0.5, 0.5], 'chips': chips, 'layers': [1], 'shapes': shapes,
         'ground': compute_ground(chips, shapes)}
    (prop,) = mesh_rules.propose(d, [0])
    assert [p['length_um'] for p in prop['pieces']] == [5, 20, 60]
    (rule,) = mesh_rules.normalize([{**prop, 'band': True, 'subdivide': True}], d)
    assert [p['mesh_um'] for p in rule['pieces_preview']] == [5, 20, 60]
    _, summary = build_library({**d, 'mesh_rules': [rule]}, {'ground_as_metal': True})
    regions = summary['mesh_regions'][1]
    assert sorted(r['mesh_um'] for r in regions) == [5, 20, 60]
    # Imprint tools: neighboring pieces meet on one exact edge (no overlap).
    by = {r['mesh_um']: r for r in regions}
    assert by[5]['tool'].intersection(by[20]['tool']).area < 1e-6
    (band,) = summary['mesh_bands'][1]
    assert band['mesh_um'] == 5  # a blank band mesh length: the finest on the metal


def test_drawn_cuts_split_regions_and_take_overrides():
    from backend.services import mesh_rules

    pad = _launch_pad()
    rule = {'name': 'mesh1', 'length_um': 5, 'subdivide': True,
            'pieces': [{'min_width_um': 0, 'length_um': 5}, {'min_width_um': 40, 'length_um': 20},
                       {'min_width_um': 120, 'length_um': 60}],
            # Across the pad's rectangle, drawn edge to edge (snapped onto the outline).
            'cuts': [[[-75, -100], [75, -100]]]}
    regs = mesh_rules.mesh_regions(rule, pad)
    assert sorted(r['mesh_um'] for r in regs) == [5, 20, 60, 60]  # the pad in two
    assert sum(r['geom'].area for r in regs) == pytest.approx(pad.area, rel=1e-6)
    lower = next(r for r in regs if r['k'] == 2 and r['at'][1] < -100)
    rule['overrides'] = [{'at': list(lower['at']), 'length_um': 30}]
    regs = mesh_rules.mesh_regions(rule, pad)
    assert sorted(r['mesh_um'] for r in regs) == [5, 20, 30, 60]
    assert [r['overridden'] for r in regs].count(True) == 1
    # Cuts without subdividing: every region at the rule's length unless overridden.
    plain = {'name': 'm', 'length_um': 7, 'cuts': rule['cuts']}
    assert [r['mesh_um'] for r in mesh_rules.mesh_regions(plain, pad)] == [7, 7]
    assert 30 in mesh_rules.metal_lengths(rule)


def test_selected_metal_shorted_to_ground_is_split_off_and_meshed():
    # A pad in a cutout, tied to the plane by a strip (a lambda/4 resonator's
    # shorted end): its metal is part of the ground body, yet the rule meshes it.
    from backend.services import mesh_rules

    def sq(x0, y0, x1, y1):
        return [[[x0, y0], [x1, y0], [x1, y1], [x0, y1], [x0, y0]]]

    def shape(i, el, poly, subtract=False):
        return {'id': i, 'component': 'Q1', 'element': el, 'kind': 'poly', 'layer': 1, 'chip': 'main',
                'subtract': subtract, 'helper': False, 'polygons': [poly], 'lines': []}

    shapes = [shape(0, 'pad', sq(-0.05, -0.05, 0.05, 0.05)), shape(1, 'cut', sq(-0.07, -0.07, 0.07, 0.07), True),
              shape(2, 'short', sq(0.05, -0.005, 0.08, 0.005))]
    chips = [{'name': 'main', 'bounds': [-0.5, -0.5, 0.5, 0.5]}]
    d = {'units': 'mm', 'bounds': chips[0]['bounds'], 'chips': chips, 'layers': [1], 'shapes': shapes,
         'ground': compute_ground(chips, shapes)}
    (prop,) = mesh_rules.propose(d, [0])
    assert prop['ground_body']
    rules = mesh_rules.normalize([{**prop, 'band': True, 'length_um': 7, 'band_mesh_um': 3, 'band_mesh_edited': True}], d)
    _, summary = build_library({**d, 'mesh_rules': rules}, {'ground_as_metal': True})
    metal = [b for b in summary['mesh_bands'][1] if b.get('metal')]
    assert len(metal) == 1 and metal[0]['mesh_um'] == 7
    assert metal[0]['polygon'].area == pytest.approx(100 * 100, rel=1e-3)  # the pad
    # The band keeps off the pad: its own length only on the plane around it.
    band = [b for b in summary['mesh_bands'][1] if not b.get('metal')]
    assert band and all(b['mesh_um'] == 3 and b['polygon'].intersection(metal[0]['polygon']).area < 1e-6 for b in band)


def test_gap_rule_meshes_the_empty_part_of_the_cutout():
    from shapely.geometry import box
    from backend.services import mesh_rules
    from backend.services.geometry_export import geom_from_polygons

    d = _pad_design()
    (prop,) = mesh_rules.propose(d, [1])
    # The 140 um cutout around the 100 um pad: a 20 um wide ring -> 10 um.
    assert prop['kind'] == 'gap' and prop['shapes'] == [['Q1', 'cut']] and prop['layer'] == 1
    assert prop['feature_um'] == pytest.approx(20, abs=0.01)
    assert prop['length_um'] == pytest.approx(10, abs=0.01)
    assert not prop['band']
    (rule,) = mesh_rules.normalize([{**prop, 'band': True, 'id': 'g1', 'name': 'gap1', 'length_um': 3, 'length_edited': True}], d)
    assert rule['kind'] == 'gap' and rule['band_preview'] == [] and rule['pieces_preview'] == []
    ring = geom_from_polygons(rule['gap_preview'])
    assert ring.area == pytest.approx(0.14 ** 2 - 0.1 ** 2, rel=1e-6)  # the pad is not in it
    _, summary = build_library({**d, 'mesh_rules': [rule]}, {'ground_as_metal': True})
    (g,) = summary['mesh_gaps'][1]
    assert g['mesh_um'] == 3 and g['rule'] == 'gap1'
    assert g['polygon'].area == pytest.approx(140 ** 2 - 100 ** 2, rel=1e-6)
    assert g['polygon'].symmetric_difference(box(-70, -70, 70, 70).difference(box(-50, -50, 50, 50))).area < 1e-6
    # A gap rule is not a metal rule: no body mesh, no band.
    assert all(b['mesh_um'] is None for b in summary['bodies'][1])
    assert not summary['mesh_bands']


def test_gap_rules_share_nothing_and_mixed_selection():
    from backend.services import mesh_rules

    d = _pad_design()
    (gap,) = mesh_rules.propose(d, [1])
    rules = mesh_rules.normalize([{**gap, 'id': 'g1', 'name': 'g1', 'length_um': 4},
                                  {**gap, 'id': 'g2', 'name': 'g2', 'length_um': 2}], d)
    _, summary = build_library({**d, 'mesh_rules': rules}, {'ground_as_metal': True})
    (g,) = summary['mesh_gaps'][1]  # the finest one keeps it
    assert g['mesh_um'] == 2
    # Metal and gap picked together: one of each.
    kinds = sorted(r.get('kind', 'metal') for r in mesh_rules.propose(d, [0, 1]))
    assert kinds == ['gap', 'metal']


# --- edge cases of the feature finder ----------------------------------------

def test_no_parts_means_no_features():
    """Nothing to measure: edge_features degrades to 'no mesh'."""
    assert mf.edge_features([]) is None


def test_edges_on_the_chip_outline_face_nothing():
    """A ground plane's outer edges lie on the chip boundary and are left out
    (only cutout edges count)."""
    plane = box(*CHIP).difference(box(-50, -50, 50, 50))  # 1 mm plane, 100 um hole
    with_outline = mf.edge_features([plane])[0]
    without = mf.edge_features([plane], skip_box=CHIP)[0]
    assert len(with_outline) == (4000 + 400) / 2  # 2 um pieces along both rings
    assert len(without) == 400 / 2  # only the hole's edges remain


def test_solid_plane_without_cutouts_has_no_features():
    assert mf.edge_features([box(*CHIP)], skip_box=CHIP) is None


def test_isolated_shape_has_no_feature():
    """A body with no facing edge within reach (r_max) has feature inf."""
    import math

    pad = box(-50, -50, 50, 50)
    _, _, _, feature = mf.edge_features([pad], skip_box=None, r_max=2.0, widths_only=False)
    assert all(math.isinf(f) for f in feature)


def test_governing_feature_without_any_finite_feature_is_infinite():
    import math

    import numpy as np

    assert math.isinf(mf.governing_feature(np.array([math.inf]), np.array([5.0]), 0.1))
