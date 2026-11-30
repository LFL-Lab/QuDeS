"""The foundry-independent ground geometry check (services/ground_check.py) on hand-made designs (mm):
- G1 a nm ring of ground left between a cut-out and a CPW gap, and a 0.3 um strip between two cut-outs
- G2 two pieces of metal 0.3 um apart
- G3 metal narrower than twice the fillet radius inside a region; G4 a corner left sharp there, but not a CPW gap's
- G5 a spike
- nothing near a junction; a clean plane is clean
"""
import pytest

from backend.services import ground_check as gc
from backend.services import drc


def _box(x0, y0, x1, y1):
    return [[[x0, y0], [x1, y0], [x1, y1], [x0, y1]]]


def _design(ground_holes=(), metal=(), extra=(), fillets=None):
    plane = [[[-1, -1], [1, -1], [1, 1], [-1, 1]], *[h[0][::-1] for h in ground_holes]]
    shapes = [{'component': f'M{n}', 'layer': 1, 'polygons': [m]} for n, m in enumerate(metal)] + list(extra)
    return {'units': 'mm', 'shapes': shapes, 'ground': [{'layer': 1, 'polygons': [plane]}], 'components': [],
            **({'ground_fillets': fillets} if fillets else {})}


def _rules(out):
    return {r['id']: r['count'] for r in out['rules']}


def test_a_clean_plane_with_a_pocket_is_clean():
    out = gc.check_design(_design([_box(-0.1, -0.1, 0.1, 0.1)]))
    assert out['counts'] == {'error': 0, 'warning': 0}
    assert {r['id']: r['skipped'] for r in out['rules']}['G3'] == 'no ground fillet region on this chip'


def test_two_cut_outs_0p3_um_apart_leave_narrow_metal():
    out = gc.check_design(_design([_box(-0.1, -0.1, 0.0, 0.1), _box(0.0003, -0.1, 0.1, 0.1)]))
    assert _rules(out)['G1'] == 1
    (m,) = [m for m in out['markers'] if m['rule'] == 'G1']
    assert '300 nm wide' in m['message']
    assert m['bbox'][0] == pytest.approx(0.0, abs=1e-6) and m['bbox'][2] == pytest.approx(0.0003, abs=1e-6)


def test_a_nm_ring_of_ground_round_a_trace_is_found():
    # a cut-out 1 nm short of the trace's own gap: a 1 nm frame of ground stays round the gap
    gap = _box(-0.016, -0.1, 0.016, 0.1)
    ring_hole = _box(-0.016 - 0.020, -0.1, -0.016 - 0.000001, 0.1)
    out = gc.check_design(_design([gap, ring_hole], metal=[_box(-0.005, -0.1, 0.005, 0.1)]))
    assert _rules(out)['G1'] == 1 and 'nm wide' in out['markers'][0]['message']


def test_two_pieces_of_metal_all_but_touching_leave_a_narrow_gap():
    out = gc.check_design(_design([_box(-0.1, -0.1, 0.1, 0.1)], metal=[_box(-0.05, -0.05, 0.0, 0.05), _box(0.0003, -0.05, 0.05, 0.05)]))
    assert _rules(out)['G2'] == 1


def test_in_a_fillet_region_a_thin_strip_is_a_cusp_and_a_sharp_corner_is_told_but_not_a_cpw_gap():
    region = [[[-0.5, -0.5], [0.5, -0.5], [0.5, 0.5], [-0.5, 0.5]]]
    # two pockets 6 um apart (a strip of ground narrower than 2 x 5 um) and a CPW-like 6 um slot whose corners stay sharp
    holes = [_box(-0.1, -0.1, 0.0, 0.1), _box(0.006, -0.1, 0.1, 0.1), _box(0.2, -0.003, 0.4, 0.003)]
    out = gc.check_design(_design(holes, fillets=[{'radius': 0.005, 'within': region}]))
    r = _rules(out)
    assert r['G3'] == 1
    sharp = [m for m in out['markers'] if m['rule'] == 'G4']
    # the pockets' outer corners (not the strip's, not the slot's) were not rounded: 2 + 2
    assert len(sharp) == 4 and all(m['bbox'][0] < 0.11 for m in sharp)


def test_a_spike_is_an_acute_corner():
    spike = [[[0.2, 0.2], [0.3, 0.2], [0.21, 0.205]]]  # a sliver of metal coming to a point
    out = gc.check_design(_design([_box(0.15, 0.15, 0.35, 0.25)], metal=[spike]))
    assert _rules(out)['G5'] >= 1


def test_nothing_is_told_near_a_junction():
    jj = {'component': 'JJ1', 'kind': 'junction', 'layer': 1, 'helper': True, 'polygons': [_box(-0.001, -0.001, 0.001, 0.001)]}
    notch = [_box(-0.01, -0.002, 0.0, 0.002), _box(0.0003, -0.002, 0.01, 0.002)]  # a 0.3 um lead between two notches, at the junction
    assert _rules(gc.check_design(_design(notch)))['G1'] == 1
    assert _rules(gc.check_design(_design(notch, extra=[jj])))['G1'] == 0
    # the keep-out is the caller's: none at all checks the lead too
    assert _rules(gc.check_design(_design(notch, extra=[jj]), keep_um=0.0))['G1'] >= 1
    # without one, it is the keep-out the chip's fillet entries ask for, as their rounding uses
    region = {'radius': 0.001, 'within': [_box(0.5, 0.5, 0.6, 0.6)[0]]}
    assert _rules(gc.check_design(_design(notch, extra=[jj], fillets=[{**region, 'keep_um': 0.0}])))['G1'] >= 1
    assert _rules(gc.check_design(_design(notch, extra=[jj], fillets=[region])))['G1'] == 0


def test_it_is_asked_for_by_name_and_is_not_a_deck():
    from fastapi.testclient import TestClient
    from backend.main import app

    out = TestClient(app).post('/api/drc/check/design', json={'design': _design([_box(-0.1, -0.1, 0.0, 0.1), _box(0.0003, -0.1, 0.1, 0.1)]),
                                                              'ruleset': gc.GROUND_RULESET}).json()
    assert out['deck'] == gc.LABEL and out['counts']['error'] == 1
    assert all(r['id'] != gc.GROUND_RULESET for r in drc.rulesets())  # not a foundry's rules: not in the foundry box
    with pytest.raises(drc.DrcError, match='Design-tab'):
        drc.load_deck(gc.GROUND_RULESET)


def _apply(design, fix):
    """The design as if the fix were built: a cut out of the ground, a fill into it (what ground_patches does in the build)."""
    from shapely.geometry import Polygon
    from shapely.ops import unary_union

    plane = unary_union([Polygon(p[0], p[1:]) for g in design['ground'] for p in g['polygons']])
    patch = Polygon(fix['polygon'])
    plane = plane.difference(patch) if fix['kind'] == 'cut' else plane.union(patch)
    polys = [[list(g.exterior.coords)[:-1], *[list(h.coords)[:-1] for h in g.interiors]] for g in getattr(plane, 'geoms', [plane])]
    return {**design, 'ground': [{'layer': 1, 'polygons': polys}]}


def _fix(out, rule, label):
    (m,) = [m for m in out['markers'] if m['rule'] == rule]
    (f,) = [f for f in m['fixes'] if f['label'].startswith(label)]
    return f


def test_each_finding_offers_fixes_and_a_fix_clears_it():
    strip = _design([_box(-0.1, -0.1, 0.0, 0.1), _box(0.0003, -0.1, 0.1, 0.1)])
    f = _fix(gc.check_design(strip), 'G1', 'Remove sliver')
    assert f['kind'] == 'cut'
    assert _rules(gc.check_design(_apply(strip, f)))['G1'] == 0

    out = gc.check_design(_design([_box(-0.2, -0.0002, 0.2, 0.0001)]))  # a 0.3 um slot across the plane
    labels = [x['label'] for x in out['markers'][0]['fixes']]
    assert labels == ['Close gap', 'Widen gap to 1 um']
    slot = _design([_box(-0.2, -0.0002, 0.2, 0.0001)])
    for which in ('Close gap', 'Widen gap'):
        assert _rules(gc.check_design(_apply(slot, _fix(gc.check_design(slot), 'G2', which))))['G2'] == 0


def test_corners_and_spikes_get_rounding_fixes_that_clear_them():
    region = [[[-0.5, -0.5], [0.5, -0.5], [0.5, 0.5], [-0.5, 0.5]]]
    pocket = _design([_box(-0.1, -0.1, 0.1, 0.1)], fillets=[{'radius': 0.005, 'within': region}])
    out = gc.check_design(pocket)
    assert _rules(out)['G4'] == 4
    fixes = [m['fixes'][0] for m in out['markers'] if m['rule'] == 'G4']
    assert {f['kind'] for f in fixes} == {'fillet'} and fixes[0]['label'] == 'Round corner (r = 5 um)'
    assert all(f['radius'] == 0.005 and len(f['at']) == 2 for f in fixes)  # a ground fillet at the corner, its wedge the preview
    for f in fixes:
        pocket = _apply(pocket, f)
    assert _rules(gc.check_design(pocket))['G4'] == 0


def test_a_cut_is_not_offered_for_a_components_own_metal():
    pads = _design([_box(-0.1, -0.1, 0.1, 0.1)], metal=[_box(-0.05, -0.05, 0.0, 0.05), _box(0.0003, -0.05, 0.05, 0.05)])
    (m,) = [m for m in gc.check_design(pads)['markers'] if m['rule'] == 'G2']
    assert [f['label'] for f in m['fixes']] == ['Close gap'] and 'component' in m['note']


def test_a_speck_below_10_nm_is_marked_tiny():
    out = gc.check_design(_design([_box(-0.1, -0.1, 0.0, 0.1), _box(0.000005, -0.1, 0.1, 0.1)]))
    (m,) = [m for m in out['markers'] if m['rule'] == 'G1']
    assert m['tiny'] is True and m['fixes']


def test_any_acute_corner_is_told_with_a_rounding_fix_but_a_square_one_is_not():
    # a pocket shaped as a right triangle: its two 45 degree corners are corners of an opening sharper than 90 (notches in the
    # metal); its square corner is not told
    tri = [[[-0.1, -0.1], [0.1, -0.1], [-0.1, 0.1]]]
    out = gc.check_design(_design([tri]))
    g5 = [m for m in out['markers'] if m['rule'] == 'G5']
    assert len(g5) == 2 and all('45 deg' in m['message'] for m in g5)
    assert all(m['fixes'] and m['fixes'][0]['label'] == 'Round corner (r = 1 um)' and '(acute)' in m['message'] for m in g5)
    fixed = _design([tri])
    for m in g5:
        fixed = _apply(fixed, m['fixes'][0])
    assert _rules(gc.check_design(fixed))['G5'] == 0
    assert _rules(gc.check_design(_design([_box(-0.1, -0.1, 0.1, 0.1)])))['G5'] == 0  # square corners


def test_removing_a_sliver_between_two_launchpads_leaves_no_acute_tip():
    # two launchpad cut-outs side by side, 0.5 um apart along their pads; their tapers part at 30 deg from the strip each,
    # so a cut that simply stopped where the metal gets 1 um wide would leave a 60 deg tip of ground on the taper (G5)
    import math

    def pad(x0, x1, xc):
        return [[[x0, -0.3], [x1, -0.3], [x1, -0.1], [xc + 0.01, 0.0], [xc + 0.01, 0.2], [xc - 0.01, 0.2], [xc - 0.01, 0.0], [x0, -0.1]]]

    spread = 0.1 * math.tan(math.radians(30))
    launchpads = _design([pad(-0.3, -0.00025, -0.00025 - spread - 0.01), pad(0.00025, 0.3, 0.00025 + spread + 0.01)])
    out = gc.check_design(launchpads)
    assert _rules(out)['G1'] == 1 and _rules(out)['G5'] == 0
    fixed = _apply(launchpads, _fix(out, 'G1', 'Remove sliver'))
    after = _rules(gc.check_design(fixed))
    assert after['G1'] == 0 and after['G5'] == 0
