"""Fine-mesh rules (services/mesh_rules.py): normalize() branches, the
helpers, and plan() - how rules become AEDT mesh operations.

Data model: design['mesh_rules'] is a list of rules, each naming its metal
by shape key [component, element]:
- kind 'metal': length_um (+ length_edited), a ground band (band, band_um,
  band_mesh_um - auto band_um / 2 until band_mesh_edited), optional width
  subdivision (subdivide + pieces [{min_width_um, length_um}]), drawn cuts
  and per-region overrides.
- kind 'gap': the chosen cutouts minus the metal in them, meshed at
  length_um (a vacuum fill on solid layers, a sheet on 2D layers).
- kind 'port': a length mesh on a port / junction sheet (port_mesh.py). It is
  not metal: plan() ignores it (the junction's gds summary and the builder's
  ports carry it).
A drawn junction wire is a virtual metal shape ('jj', wire name): its 'metal'
rule is planned like any other; plan() has no junction-PEC parameter.

plan(design, parts, is_ground, scale, off, ground, chip) works on
the GDS bodies (um): a selection covering a whole signal body sets that
body's mesh (body_mesh); part of a body becomes an imprint region (with an
imprint 'tool'); selections on the ground body and every rule's band become
ground strips (split off the plane, meshed whole) - made disjoint by
_ground_strips with the finest mesh winning.

Test design (mm): a 100 x 100 um pad Q1.pad in a 140 um cutout Q1.cut, a
second 50 um square R1.trace in its own cutout, on a 1 x 1 mm chip.
"""
import pytest
import shapely
from shapely.geometry import Point, Polygon, box
from shapely.ops import unary_union

from backend.services import mesh_rules as mr
from backend.services.geometry_export import compute_ground, geom_from_polygons

CHIP_UM = (-500.0, -500.0, 500.0, 500.0)


def _sq(x0, y0, x1, y1):
    return [[[x0, y0], [x1, y0], [x1, y1], [x0, y1], [x0, y0]]]


def _shape(i, comp, el, poly, subtract=False, layer=1):
    return {'id': i, 'component': comp, 'element': el, 'kind': 'poly', 'layer': layer, 'chip': 'main',
            'subtract': subtract, 'helper': False, 'polygons': [poly], 'lines': []}


def _design(extra=()):
    shapes = [_shape(0, 'Q1', 'pad', _sq(-0.05, -0.05, 0.05, 0.05)),
              _shape(1, 'Q1', 'cut', _sq(-0.07, -0.07, 0.07, 0.07), True),
              _shape(2, 'R1', 'trace', _sq(0.2, 0.2, 0.25, 0.25)),
              _shape(3, 'R1', 'cut', _sq(0.18, 0.18, 0.27, 0.27), True), *extra]
    chips = [{'name': 'main', 'bounds': [-0.5, -0.5, 0.5, 0.5]}]
    return {'units': 'mm', 'bounds': chips[0]['bounds'], 'chips': chips, 'layers': [1], 'shapes': shapes,
            'ground': compute_ground(chips, shapes)}


def _um(g):
    return shapely.affinity.scale(g, 1000, 1000, origin=(0, 0))


def _bodies(d):
    """GDS-like bodies (um) of layer 1: plane, pad, trace; and the flags."""
    plane = _um(geom_from_polygons(d['ground'][0]['polygons']))
    metal = [_um(geom_from_polygons(s['polygons'])) for s in d['shapes'] if not s['subtract']]
    union = unary_union([plane, *metal])
    parts = [p for p in getattr(union, 'geoms', [union]) if p.area > 0]
    is_ground = [p.intersection(plane).area > 1e-9 * p.area for p in parts]
    return {1: parts}, {1: is_ground}, {1: plane}


def _rule(**kw):
    return {'kind': 'metal', 'name': 'mesh1', 'shapes': [['Q1', 'pad']], 'length_um': 4, 'band': False,
            'band_um': 10, 'subdivide': False, 'pieces': [], 'cuts': [], 'overrides': [], **kw}


def _plan(d, rules):
    parts, flags, ground = _bodies(d)
    out = mr.plan({**d, 'mesh_rules': rules}, parts, flags, 1000.0, (0.0, 0.0), ground, CHIP_UM)
    return parts, flags, out


def _index(parts, flags, pt):
    return next(k for k, p in enumerate(parts[1]) if p.contains(Point(pt)))


# --- plan() -------------------------------------------------------------------

def test_plan_without_rules_is_empty():
    """No rules: no body mesh, no regions, bands or gaps -
    AEDT's adaptive refinement alone."""
    d = _design()
    parts, flags, (body, regions, bands, gaps) = _plan(d, [])
    assert body == {1: [None] * len(parts[1])} and regions == {} and bands == {} and gaps == {}


def test_plan_whole_body_selection_sets_the_body_mesh_finest_wins():
    """A rule whose selection covers a whole signal body puts a length mesh on
    that body; two rules on the same body keep the finer length; other bodies
    and the ground plane stay unmeshed."""
    d = _design()
    parts, flags, (body, regions, bands, _) = _plan(d, [_rule(), _rule(name='mesh2', length_um=2.5)])
    k_pad = _index(parts, flags, (0, 0))
    k_tr = _index(parts, flags, (225, 225))
    k_gnd = flags[1].index(True)
    assert body[1][k_pad] == 2.5 and body[1][k_tr] is None and body[1][k_gnd] is None
    assert regions == {} and bands == {}


def test_plan_band_strip_on_the_ground_follows_band_mesh():
    """With band on, the rule's pocket (the 140 um cutout) grown by band_um
    becomes a ground strip meshed at band_mesh_um (auto: band_um / 2)."""
    d = _design()
    parts, flags, (_, _, bands, _) = _plan(d, [_rule(band=True, band_um=10)])
    (strip,) = bands[1]
    assert strip['mesh_um'] == 5 and strip['rule'] == 'mesh1' and not strip.get('metal')
    assert strip['polygon'].bounds == pytest.approx((-80, -80, 80, 80), abs=0.01)
    assert strip['polygon'].area == pytest.approx(160 ** 2 - 140 ** 2, rel=1e-6)
    parts, flags, (_, _, bands, _) = _plan(d, [_rule(band=True, band_um=10, band_mesh_um=1,
                                                      band_mesh_edited=True)])
    assert bands[1][0]['mesh_um'] == 1


def test_plan_partial_selection_is_an_imprint_region_with_a_tool():
    """Selected metal that is only part of a body (a pad joined to its lead)
    becomes a region imprinted on the body: 'polygon' is the piece, 'tool'
    the piece grown by 0.05 um only where it meets the body's outline, so
    the imprint never shares the body's own edge."""
    stub = _shape(5, 'R1', 'stub', _sq(0.25, 0.22, 0.26, 0.23))  # R1 trace + stub = one signal body
    d = _design([stub])
    parts, flags, (body, regions, _, _) = _plan(d, [_rule(shapes=[['R1', 'trace']])])
    k = _index(parts, flags, (225, 225))
    assert body[1][k] is None
    (reg,) = regions[1]
    assert reg['mesh_um'] == 4 and reg['rule'] == 'mesh1 r1'
    assert reg['polygon'].area == pytest.approx(50 * 50, rel=1e-6)
    assert reg['tool'].contains(reg['polygon'].buffer(-1e-6))
    grown = reg['tool'].difference(reg['polygon'])
    assert grown.area > 0 and grown.intersection(parts[1][k]).area < 1e-6  # only outside the body


def test_plan_selection_on_the_ground_body_is_a_metal_strip():
    """Metal shorted to the plane is part of the ground body: never a body
    mesh (that would mesh the whole plane) but a strip cut off the plane at
    the rule's metal length, flagged metal=True."""
    d = _design([_shape(4, 'Q1', 'lead', _sq(0.05, -0.005, 0.08, 0.005))])
    parts, flags, (body, regions, bands, _) = _plan(d, [_rule(length_um=3)])
    assert all(m is None for m in body[1]) and regions == {}
    (strip,) = bands[1]
    assert strip['metal'] is True and strip['mesh_um'] == 3 and strip['rule'] == 'mesh1 r1'
    assert strip['polygon'].area == pytest.approx(100 * 100, rel=1e-3)


def test_plan_has_no_junction_pec_parameter():
    """A junction has no PEC mesh of its own (its wire is ruled like metal)."""
    import inspect

    assert 'jj_pec' not in inspect.signature(mr.plan).parameters


def test_plan_port_rules_are_not_metal():
    """A 'port' rule (a sheet's length) puts nothing on the bodies: no body
    mesh, region, band or gap - even when it names the junction of a wire in
    the metal."""
    d = _design()
    rule = {'kind': 'port', 'name': 'p', 'shapes': [['jj', 'p1']], 'length_um': 0.5}
    parts, flags, (body, regions, bands, gaps) = _plan(d, [rule])
    assert body == {1: [None] * len(parts[1])} and regions == {} and bands == {} and gaps == {}


def test_plan_junction_wire_rule_is_planned_like_metal():
    """A 'metal' rule on ('jj', wire name) - the virtual wire shape - places the
    wire as for any metal: the part on a signal body (the pad) is an imprint
    region named after the rule, the part on the ground body a metal strip cut
    off the plane."""
    from backend.services import junctions, mesh_rules

    d = _design()
    # Wire from inside the pad (y 0.03 mm) to the ground (y 0.1 mm); pad edge at 0.05, cutout edge at 0.07.
    wires, points = junctions.normalize({
        'wires': [{'id': 'w1', 'name': 'wire1', 'width_um': 3, 'points': [[0.0, 0.03], [0.0, 0.1]]}],
        'points': [{'id': 'p1', 'name': 'J', 'wire': 'w1', 'pos': [0.0, 0.06], 'length_um': 2}]}, d)
    d = {**d, 'jj_wires': wires, 'jj_points': points}
    (rule,) = mesh_rules.normalize([{'name': 'w', 'shapes': [['jj', 'wire1']], 'length_um': 0.8, 'band': False}], d)
    from backend.services import gds_export

    scale = 1000.0
    geoms = gds_export.jj_mod.geometry(d, scale)['metal'][1]
    plane = _um(geom_from_polygons(d['ground'][0]['polygons']))
    pad = _um(geom_from_polygons(d['shapes'][0]['polygons']))
    union = unary_union([plane, pad, *geoms])
    parts = [q for q in getattr(union, 'geoms', [union]) if q.area > 0]
    flags = [q.intersection(plane).area > 1e-9 * q.area for q in parts]
    body, regions, bands, _ = mr.plan({**d, 'mesh_rules': [rule]}, {1: parts}, {1: flags}, scale, (0.0, 0.0),
                                      {1: plane}, CHIP_UM)
    assert all(m is None for m in body[1])
    (reg,) = regions[1]
    assert reg['rule'] == 'w r1' and reg['mesh_um'] == 0.8
    assert reg['polygon'].bounds[1] == pytest.approx(28.5, abs=1e-6)  # the wire (with its cap) inside the pad
    (strip,) = bands[1]
    assert strip['metal'] is True and strip['mesh_um'] == 0.8 and strip['rule'] == 'w r2'


def test_ground_strips_are_disjoint_finest_first():
    """_ground_strips cuts each band down to the ground plane inside it,
    finest mesh first; later (coarser) bands lose what is already taken;
    slivers below min_area and layers without ground are dropped."""
    plane = box(-100, -100, 100, 100)
    parts = {1: [plane], 2: [box(0, 0, 1, 1)]}
    flags = {1: [True], 2: [False]}
    bands = {1: [{'polygon': box(-50, -50, 50, 50), 'mesh_um': 5, 'rule': 'coarse'},
                 {'polygon': box(0, -50, 150, 50), 'mesh_um': 1, 'rule': 'fine'},
                 {'polygon': box(-50, -50, -49.99999, 50), 'mesh_um': 0.5, 'rule': 'sliver'}],
             2: [{'polygon': box(0, 0, 1, 1), 'mesh_um': 1, 'rule': 'x'}]}
    out = mr._ground_strips(bands, parts, flags)
    assert set(out) == {1}
    by = {e['rule']: e for e in out[1]}
    assert 'sliver' not in by
    assert by['fine']['polygon'].bounds == pytest.approx((0, -50, 100, 50))  # clipped to the plane
    assert by['coarse']['polygon'].area == pytest.approx(50 * 100, rel=1e-6)  # lost the shared half
    assert by['fine']['polygon'].intersection(by['coarse']['polygon']).area == pytest.approx(0, abs=1e-9)


def test_gap_plan_empty_and_minus_metal():
    """_gap_plan: no gap rules -> {}; a gap rule's region is the cutout minus
    every exported metal body on the layer (junction wires included)."""
    d = _design()
    assert mr._gap_plan(d, [], {}, 1000.0, (0, 0)) == {}
    rule = {'kind': 'gap', 'name': 'g', 'shapes': [['Q1', 'cut']], 'length_um': 3}
    parts = {1: [box(-50, -50, 50, 50), box(50, -2, 70, 2)]}  # the pad and a drawn lead
    (g,) = mr._gap_plan(d, [rule], parts, 1000.0, (0, 0))[1]
    assert g['polygon'].area == pytest.approx(140 ** 2 - 100 ** 2 - 20 * 4, rel=1e-6)
    assert (g['obj'], g['what'], g['lvl']) == ('Q1', 'gap', 0)  # Q1_gap_lvl0: no band in it


# --- normalize() ------------------------------------------------------------

def test_normalize_gap_rule_defaults_and_duplicate_names():
    """Gap rules get a 'gap: <components>' label, no band / pieces / cuts, and
    a gap_preview; rule names must be unique across metal and gap rules."""
    d = _design()
    (g,) = mr.normalize([{'kind': 'gap', 'shapes': [['Q1', 'cut']], 'length_um': 2}], d)
    assert g['label'] == 'gap: Q1' and g['name'] == 'mesh1' and g['id'] == 'm1'
    assert g['band'] is False and g['pieces'] == [] and g['cuts'] == [] and g['gap_preview']
    for rules in ([{'kind': 'gap', 'name': 'a', 'shapes': [['Q1', 'cut']], 'length_um': 2}] * 2,
                  [_rule(name='a'), _rule(name='a')]):
        with pytest.raises(mr.MeshRuleError, match='Two mesh rules are named a'):
            mr.normalize(rules, d)


@pytest.mark.parametrize('bad, msg', [
    ({'pieces': [{'min_width_um': -1, 'length_um': 2}]}, 'each subdivision'),
    ({'pieces': [{'min_width_um': 10, 'length_um': 0}]}, 'each subdivision'),
    ({'pieces': [{'min_width_um': 0, 'length_um': 2}, {'min_width_um': 0, 'length_um': 3}]}, 'same width'),
    ({'overrides': [{'at': [0, 0], 'length_um': 0}]}, 'region mesh length'),
])
def test_normalize_rejects_bad_pieces_and_overrides(bad, msg):
    """Subdivision pieces need a width >= 0 and a positive length, distinct
    widths; region overrides need a positive length."""
    with pytest.raises(mr.MeshRuleError, match=msg):
        mr.normalize([_rule(**bad)], _design())


def test_normalize_inserts_the_narrowest_piece_and_drops_short_cuts():
    """Pieces are sorted; if none starts at width 0 the rule's own length is
    added as the narrowest piece (marked edited); drawn cuts with fewer than
    two points are dropped; band_mesh '' means auto."""
    d = _design()
    (r,) = mr.normalize([_rule(subdivide=True, pieces=[{'min_width_um': 80, 'length_um': 30},
                                                      {'min_width_um': 40, 'length_um': 20}],
                               cuts=[[[0, 0]], [[0, -0.05], [0, 0.05]]], band=True, band_mesh_um='',
                               ground_body=1)], d)
    assert [p['min_width_um'] for p in r['pieces']] == [0.0, 40, 80]
    assert r['pieces'][0] == {'min_width_um': 0.0, 'length_um': 4, 'length_edited': True}
    assert r['cuts'] == [[[0.0, -0.05], [0.0, 0.05]]]
    assert r['band_mesh_um'] == 5 and not r['band_mesh_edited'] and r['ground_body'] is True
    assert r['subdivide'] and r['pieces_preview']


def test_normalize_subdivide_without_pieces_uses_the_proposal():
    """A rule with subdivide on and no pieces gets the proposed
    pieces (propose_pieces via _auto_pieces); if its shapes are gone there is
    nothing to subdivide and subdivide turns off."""
    d = _design()
    (r,) = mr.normalize([_rule(subdivide=True)], d)
    assert r['subdivide'] and r['pieces'][0]['min_width_um'] == 0 and r['pieces'][0]['length_um'] == 50
    (gone,) = mr.normalize([_rule(shapes=[['Nope', 'x']], subdivide=True)], d)
    assert gone['subdivide'] is False and gone['pieces'] == []
    assert gone['band_preview'] == [] and gone['pieces_preview'] == []


def test_band_off_allows_zero_width():
    """band_um is only validated when the band is on."""
    (r,) = mr.normalize([_rule(band=False, band_um=0)], _design())
    assert r['band'] is False and r['band_preview'] == []


# --- helpers ------------------------------------------------------------------

def test_band_mesh_helpers_and_metal_lengths():
    """auto_band_mesh_um is band / 2 (min 0.5 um); band_mesh_um uses an edited
    value only when set; metal_lengths lists every metal length a rule uses
    (pieces when subdividing, plus overrides)."""
    assert mr.auto_band_mesh_um(0.4) == mr.MIN_LEN_UM and mr.auto_band_mesh_um(12) == 6
    assert mr.band_mesh_um({'band_mesh_edited': True, 'band_mesh_um': None, 'band_um': 8}) == 4
    assert mr.band_mesh_um({}) == 5
    assert mr.metal_lengths({'length_um': 3, 'overrides': [{'length_um': 1}]}) == [3, 1]
    assert mr.metal_lengths({'length_um': 3, 'subdivide': True,
                             'pieces': [{'min_width_um': 9, 'length_um': 7}, {'min_width_um': 0, 'length_um': 2}]}) \
        == [2, 7]


def test_gap_width_um_measures_across_or_falls_back():
    """gap_width_um: the width across a gap (a 20 um ring -> 20); None for no
    area; for gaps too wide to measure (beyond r_max) 2 x area / perimeter."""
    ring = box(-70, -70, 70, 70).difference(box(-50, -50, 50, 50))
    assert mr.gap_width_um(ring) == pytest.approx(20, abs=0.01)
    assert mr.gap_width_um(Polygon()) is None
    assert mr.gap_width_um(box(0, 0, 450, 450)) == pytest.approx(225)


def test_propose_errors():
    """propose() needs metal (not only junctions / ground / unknown ids);
    selected gaps completely filled with metal have nothing to mesh."""
    d = _design([_shape(4, 'F', 'cut', _sq(0.3, -0.3, 0.35, -0.25), True),
                 _shape(5, 'F', 'fill', _sq(0.3, -0.3, 0.35, -0.25))])
    with pytest.raises(mr.MeshRuleError, match='Select metal shapes'):
        mr._propose_metal(d, [99])
    with pytest.raises(mr.MeshRuleError, match='completely filled'):
        mr.propose(d, [4])


def test_previews_are_empty_when_not_applicable():
    """pieces_preview is only for subdivided / cut rules with present shapes;
    band_preview only for banded rules with present shapes; without any
    ground the band is the selection grown by band_um."""
    d = _design()
    assert mr.pieces_preview(d, _rule()) == []
    assert mr.pieces_preview(d, _rule(shapes=[['X', 'y']], subdivide=True)) == []
    assert mr.band_preview(d, _rule(band=False)) == []
    assert mr.band_preview(d, _rule(band=True, shapes=[['X', 'y']])) == []
    bare = {**d, 'ground': []}
    g = geom_from_polygons(mr.band_preview(bare, _rule(band=True, band_um=10)))
    assert g.bounds == pytest.approx((-0.06, -0.06, 0.06, 0.06), abs=1e-6)


def test_split_by_falls_back_to_the_whole_polygon(monkeypatch):
    """_split_by extends the drawn line past the outline and splits; if
    shapely cannot split, the polygon stays whole instead of failing the build."""
    from shapely.geometry import LineString

    sq = box(0, 0, 10, 10)
    halves = mr._split_by(sq, LineString([(5, 0), (5, 10)]))  # snapped exactly onto the outline
    assert sorted(round(h.area) for h in halves) == [50, 50]

    def boom(*a, **k):
        raise ValueError('nope')

    monkeypatch.setattr('shapely.ops.split', boom)
    assert mr._split_by(sq, LineString([(5, 0), (5, 10)])) == [sq]


def test_opening_subdivide_and_propose_pieces_edge_cases():
    """_opening of metal narrower than the disk is empty; subdivide with no
    thresholds is one class (the whole selection); propose_pieces needs a
    narrowest width."""
    sq = box(0, 0, 10, 10)
    assert mr._opening(sq, 20, 1e-6).is_empty
    (only,) = mr.subdivide(sq, [])
    assert only.area == pytest.approx(100)
    assert mr.propose_pieces(sq, None) == [] and mr.propose_pieces(Polygon(), 5) == []


# --- gradient bands (band_steps) -------------------------------------------------

def _steps(*widths, meshes=None):
    return [{'width_um': w, **({'mesh_um': meshes[k], 'mesh_edited': True} if meshes else {})} for k, w in enumerate(widths)]


def test_a_rule_with_one_band_is_one_step_and_keeps_its_band_um_fields():
    """A rule given as band_um / band_mesh_um (no band_steps) is read as a single strip; the totals stay."""
    (r,) = mr.normalize([_rule(band=True, band_um=10)], _design())
    assert r['band_steps'] == [{'width_um': 10.0, 'mesh_um': 5.0, 'mesh_edited': False, 'from_um': 0.0, 'to_um': 10.0}]
    assert (r['band_um'], r['band_mesh_um'], r['band_mesh_edited']) == (10.0, 5.0, False)
    (r,) = mr.normalize([_rule(band=True, band_um=10, band_mesh_um=1, band_mesh_edited=True)], _design())
    assert r['band_steps'][0]['mesh_um'] == 1 and r['band_steps'][0]['mesh_edited'] is True


def test_divisions_get_a_coarser_mesh_the_further_out_they_are_unless_edited():
    """Auto mesh of a division = half the distance from the gap to its far edge: 10 -> 5, then 30 -> 15, then 70 -> 35.
    An edited length stays; the totals are the sum of the widths and the first (finest) division."""
    (r,) = mr.normalize([_rule(band=True, band_steps=_steps(10, 20, 40))], _design())
    assert [(st['from_um'], st['to_um'], st['mesh_um'], st['mesh_edited']) for st in r['band_steps']] == [
        (0, 10, 5, False), (10, 30, 15, False), (30, 70, 35, False)]
    assert (r['band_um'], r['band_mesh_um']) == (70, 5)
    steps = _steps(10, 20, 40)
    steps[1].update(mesh_um=3, mesh_edited=True)
    (r,) = mr.normalize([_rule(band=True, band_steps=steps)], _design())
    assert [st['mesh_um'] for st in r['band_steps']] == [5, 3, 35]
    # changing a width moves the automatic lengths of that and the divisions after it, not an edited one
    steps[0]['width_um'] = 20
    (r,) = mr.normalize([_rule(band=True, band_steps=steps)], _design())
    assert [st['mesh_um'] for st in r['band_steps']] == [10, 3, 40]


@pytest.mark.parametrize('steps,msg', [
    ([{'width_um': 0}], 'division 1 needs a positive width'),
    ([{'width_um': 5}, {'width_um': -1}], 'division 2 needs a positive width'),
    ([{'width_um': 5, 'mesh_um': -2, 'mesh_edited': True}], 'division 1 needs a positive mesh length'),
    ([{'width_um': 1}] * 21, 'a band has 1 to 20 divisions'),
])
def test_bad_divisions_are_refused_with_their_number(steps, msg):
    with pytest.raises(mr.MeshRuleError, match=msg):
        mr.normalize([_rule(band=True, band_steps=steps)], _design())


def test_plan_gradient_strips_are_concentric_disjoint_and_each_has_its_own_mesh():
    """The pocket (the 140 um cutout) grown by 10, then 20, then 40 um: three strips on the ground (2 / 8 / 16 um), each at
    its division's mesh length, together exactly what one band of 70 um would cover."""
    d = _design()
    rule = {**_rule(band=True), 'band_steps': _steps(10, 20, 40, meshes=[2, 8, 16])}
    parts, flags, (_, _, bands, _) = _plan(d, [rule])
    strips = sorted(bands[1], key=lambda e: e['mesh_um'])
    assert [e['mesh_um'] for e in strips] == [2, 8, 16] and [e['step'] for e in strips] == [0, 1, 2]
    # what AEDT names them: Q1_ground_lvl1, 2, 3
    assert {(e['obj'], e['what'], e['lvl']) for e in strips} == {('Q1', 'ground', 1), ('Q1', 'ground', 2), ('Q1', 'ground', 3)}
    for e, (inner, outer) in zip(strips, [(140, 160), (160, 200), (200, 280)]):
        assert e['polygon'].area == pytest.approx(outer ** 2 - inner ** 2, rel=1e-6)
        assert e['polygon'].bounds == pytest.approx((-outer / 2, -outer / 2, outer / 2, outer / 2), abs=0.01)
    assert sum(e['polygon'].area for e in strips) == pytest.approx(280 ** 2 - 140 ** 2, rel=1e-6)
    assert not strips[0]['polygon'].intersects(strips[1]['polygon'].buffer(-0.01))


def test_plan_gradient_with_a_single_division_is_a_single_strip():
    d = _design()
    _, _, (_, _, single, _) = _plan(d, [_rule(band=True, band_um=10)])
    _, _, (_, _, steps, _) = _plan(d, [{**_rule(band=True), 'band_steps': _steps(10)}])
    assert len(single[1]) == len(steps[1]) == 1
    assert single[1][0]['polygon'].equals(steps[1][0]['polygon']) and single[1][0]['mesh_um'] == steps[1][0]['mesh_um'] == 5


def test_plan_gradient_is_clipped_to_the_chip():
    """Divisions that run past the chip edge stop at it (the chip here is +-500 um)."""
    d = _design()
    rule = {**_rule(band=True), 'band_steps': _steps(100, 300, 300, meshes=[5, 10, 20])}
    _, _, (_, _, bands, _) = _plan(d, [rule])
    for e in bands[1]:
        x0, y0, x1, y1 = e['polygon'].bounds
        assert min(x0, y0) >= -500 - 1e-6 and max(x1, y1) <= 500 + 1e-6


def test_gradient_previews_for_the_viewer():
    """band_steps_preview: one entry per division with its mesh length and distance range; band_preview is all of them
    together."""
    d = _design()
    (r,) = mr.normalize([_rule(band=True, band_steps=_steps(10, 20))], d)
    assert [(s['from_um'], s['to_um'], s['mesh_um']) for s in r['band_steps_preview']] == [(0, 10, 5), (10, 30, 15)]
    assert all(s['polygons'] for s in r['band_steps_preview']) and r['band_preview']
    (off,) = mr.normalize([_rule(band=False, band_steps=_steps(10, 20))], d)
    assert off['band_steps_preview'] == [] and off['band_preview'] == []


def test_gap_and_port_rules_have_no_band_steps():
    d = _design()
    (g,) = mr.normalize([{'kind': 'gap', 'name': 'g', 'shapes': [['Q1', 'cut']], 'length_um': 2}], d)
    assert g['band_steps'] == [] and g['band_steps_preview'] == []


# --- the band stops where the metal joins another component (band_extend_um) -----------------------

def _joined_traces():
    """Two CPW sections end to end, x in [-5, 5] um: A above y = 0 (y up to 100 um), B below it (down to -100 um), with
    one 5 um gap cutout along both. The rule is on A; B is another component."""
    shapes = [_shape(0, 'A', 'trace', _sq(-0.005, 0.0, 0.005, 0.1)),
              _shape(1, 'B', 'trace', _sq(-0.005, -0.1, 0.005, 0.0)),
              _shape(2, 'A', 'cut', _sq(-0.010, -0.1, 0.010, 0.1), True)]
    chips = [{'name': 'main', 'bounds': [-0.5, -0.5, 0.5, 0.5]}]
    return {'units': 'mm', 'bounds': chips[0]['bounds'], 'chips': chips, 'layers': [1], 'shapes': shapes,
            'ground': compute_ground(chips, shapes)}


def _band_y_range(rules, d=None):
    d = d or _joined_traces()
    parts, flags, (_, _, bands, _) = _plan(d, rules)
    ys = [y for e in bands[1] for _, y in e['polygon'].exterior.coords]
    return min(ys), max(ys)


def _joined_rule(**kw):
    return _rule(shapes=[['A', 'trace']], band=True, band_um=10, **kw)


def test_the_band_stops_at_the_join_with_the_next_component_by_default():
    """Section A ends where B begins (y = 0): its band does not run on along B's gap. The cap above A's other end,
    which is no join, is still there."""
    low, high = _band_y_range([_joined_rule()])
    assert low == pytest.approx(0, abs=0.05)
    assert high > 100  # the end of the gap: ground beyond it is still refined


def test_band_extension_carries_it_past_the_join_by_that_much():
    low, _ = _band_y_range([_joined_rule(band_extend_um=15)])
    assert low == pytest.approx(-15, abs=0.05)
    low, _ = _band_y_range([_joined_rule(band_extend_um=40)])
    assert low == pytest.approx(-40, abs=0.05)


def test_the_band_next_to_the_joined_section_is_whole_up_to_the_join():
    """Both sides of A (ground from 10 to 20 um out from the center) are in the band along A's whole length, right up to
    the join, and not one step beyond it."""
    d = _joined_traces()
    _, _, (_, _, bands, _) = _plan(d, [_joined_rule()])
    band = unary_union([e['polygon'] for e in bands[1]])
    for x in (15, -15):
        assert band.contains(Point(x, 1)) and band.contains(Point(x, 50)) and band.contains(Point(x, 99))
        assert not band.contains(Point(x, -1)) and not band.contains(Point(x, -50))
    _, _, (_, _, bands, _) = _plan(d, [_joined_rule(band_extend_um=30)])
    band = unary_union([e['polygon'] for e in bands[1]])
    assert band.contains(Point(15, -20)) and not band.contains(Point(15, -35))


def test_a_gradient_band_stops_at_the_join_in_every_division():
    rule = {**_joined_rule(), 'band_steps': _steps(10, 20)}
    low, _ = _band_y_range([rule])
    assert low == pytest.approx(0, abs=0.05)
    rule['band_extend_um'] = 25
    low, _ = _band_y_range([rule])
    assert low == pytest.approx(-25, abs=0.05)


def test_metal_that_touches_nothing_keeps_the_whole_pocket():
    """The usual qubit: no other metal touches it, so extension changes nothing (but the reach) and no join cuts it."""
    d = _design()
    _, _, (_, _, a, _) = _plan(d, [_rule(band=True, band_um=10)])
    _, _, (_, _, b, _) = _plan(d, [_rule(band=True, band_um=10, band_extend_um=0)])
    assert a[1][0]['polygon'].equals(b[1][0]['polygon'])
    assert a[1][0]['polygon'].area == pytest.approx(160 ** 2 - 140 ** 2, rel=1e-6)


def test_the_extension_is_normalized_and_validated():
    (r,) = mr.normalize([_rule(band=True)], _design())
    assert r['band_extend_um'] == 0.0
    (r,) = mr.normalize([_rule(band=True, band_extend_um='12.5')], _design())
    assert r['band_extend_um'] == 12.5
    (r,) = mr.normalize([_rule(band=True, band_extend_um='')], _design())
    assert r['band_extend_um'] == 0.0
    with pytest.raises(mr.MeshRuleError, match='extension cannot be negative'):
        mr.normalize([_rule(band=True, band_extend_um=-1)], _design())
    (g,) = mr.normalize([{'kind': 'gap', 'name': 'g', 'shapes': [['Q1', 'cut']], 'length_um': 2}], _design())
    assert g['band_extend_um'] == 0.0


def test_the_band_preview_follows_the_join_too():
    d = _joined_traces()
    (r,) = mr.normalize([_joined_rule()], d)
    ys = [pt[1] for poly in r['band_preview'] for ring in poly for pt in ring]
    assert min(ys) == pytest.approx(0, abs=1e-4)  # mm
    (r,) = mr.normalize([_joined_rule(band_extend_um=20)], d)
    ys = [pt[1] for poly in r['band_preview'] for ring in poly for pt in ring]
    assert min(ys) == pytest.approx(-0.02, abs=1e-4)


# --- one extension per join ------------------------------------------------------------------------------------

def _three_traces():
    """B (below), A (the selected one) and C (above), joined end to end along one 5 um gap cutout (x in [-10, 10] um);
    A runs from y = 0 to 100 um, so it has two joins: its lower end (y = 0, with B) and its upper end (y = 100, with C)."""
    shapes = [_shape(0, 'A', 'trace', _sq(-0.005, 0.0, 0.005, 0.1)),
              _shape(1, 'B', 'trace', _sq(-0.005, -0.15, 0.005, 0.0)),
              _shape(2, 'C', 'trace', _sq(-0.005, 0.1, 0.005, 0.25)),
              _shape(3, 'A', 'cut', _sq(-0.010, -0.15, 0.010, 0.25), True)]
    chips = [{'name': 'main', 'bounds': [-0.5, -0.5, 0.5, 0.5]}]
    return {'units': 'mm', 'bounds': chips[0]['bounds'], 'chips': chips, 'layers': [1], 'shapes': shapes,
            'ground': compute_ground(chips, shapes)}


def _contains(rule, point, d=None):
    _, _, (_, _, bands, _) = _plan(d or _three_traces(), [rule])
    return unary_union([e['polygon'] for e in bands[1]]).contains(Point(point))


def test_each_join_has_its_own_extension():
    """Extend only the lower end: the band reaches 30 um past it and stops exactly at the upper join; and the other way."""
    low = {'at': [0.0, 0.0], 'extend_um': 30}
    high = {'at': [0.0, 0.1], 'extend_um': 30}
    rule = _joined_rule(band_extends=[low])
    assert _contains(rule, (15, -20)) and not _contains(rule, (15, -40))
    assert not _contains(rule, (15, 110))  # the upper end was not extended: it stops at the join (y = 100)
    assert _contains(rule, (15, 99))
    rule = _joined_rule(band_extends=[high])
    assert _contains(rule, (15, 125)) and not _contains(rule, (15, 135))
    assert not _contains(rule, (15, -10)) and _contains(rule, (15, 1))
    rule = _joined_rule(band_extends=[{**low, 'extend_um': 10}, {**high, 'extend_um': 50}])
    assert _contains(rule, (15, -5)) and not _contains(rule, (15, -15))
    assert _contains(rule, (15, 145)) and not _contains(rule, (15, 155))


def test_a_join_without_its_own_value_takes_the_default():
    rule = _joined_rule(band_extend_um=20, band_extends=[{'at': [0.0, 0.1], 'extend_um': 0}])
    assert _contains(rule, (15, -10))  # the lower join has no entry: the default 20 um
    assert not _contains(rule, (15, 105))  # the upper one is set to 0: stops at the join, whatever the default


def test_an_entry_belongs_to_the_join_nearest_it():
    near_low = _joined_rule(band_extends=[{'at': [0.001, 0.002], 'extend_um': 30}])  # a little off the lower join
    assert _contains(near_low, (15, -20)) and not _contains(near_low, (15, 110))
    far_away = _joined_rule(band_extends=[{'at': [0.4, 0.4], 'extend_um': 30}])  # near neither: both joins at the default
    assert not _contains(far_away, (15, -10)) and not _contains(far_away, (15, 110))


def test_normalize_lists_the_joins_and_keeps_the_values_that_belong_to_one():
    d = _three_traces()
    (r,) = mr.normalize([_joined_rule(band_extends=[{'at': [0.0, 0.0], 'extend_um': 12}, {'at': [0.4, 0.4], 'extend_um': 99}])], d)
    assert [(j['at'], j['extend_um'], j['own']) for j in r['band_joins']] == [([0.0, 0.0], 12.0, True), ([0.0, 0.1], 0.0, False)]
    ends = sorted(map(tuple, r['band_joins'][0]['line']))  # the line across the contact: as wide as the trace
    assert [v for pt in ends for v in pt] == pytest.approx([-0.005, 0.0, 0.005, 0.0], abs=2e-5)
    assert r['band_extends'] == [{'at': [0.0, 0.0], 'extend_um': 12.0, 'merge': False}]  # the stray one is dropped, the kept one sits on its join
    (r,) = mr.normalize([_joined_rule(band_extend_um=7)], d)
    assert [j['extend_um'] for j in r['band_joins']] == [7.0, 7.0]


def test_no_joins_without_a_band_or_for_metal_that_touches_nothing():
    d = _three_traces()
    (off,) = mr.normalize([{**_joined_rule(), 'band': False}], d)
    assert off['band_joins'] == []
    (alone,) = mr.normalize([_rule(band=True, band_um=10)], _design())
    assert alone['band_joins'] == [] and alone['band_extends'] == []


def test_the_extension_values_are_checked():
    with pytest.raises(mr.MeshRuleError, match='extension cannot be negative'):
        mr.normalize([_joined_rule(band_extends=[{'at': [0, 0], 'extend_um': -1}])], _three_traces())


def test_the_preview_band_follows_each_join_separately():
    d = _three_traces()
    (r,) = mr.normalize([_joined_rule(band_extends=[{'at': [0.0, 0.0], 'extend_um': 20}])], d)
    ys = [pt[1] for poly in r['band_preview'] for ring in poly for pt in ring]
    assert min(ys) == pytest.approx(-0.02, abs=1e-4) and max(ys) == pytest.approx(0.1, abs=1e-4)


# --- gap rules take cut lines ---------------------------------------------------------------------

def test_a_cut_line_across_gap_metal_and_gap_splits_both_gaps_and_leaves_the_metal():
    """The pad's 20 um gap ring, cut by a vertical line from below the ring to above it, through the pad: the
    gap splits into its left and right halves (the line's part over the pad does nothing), each meshed at the
    rule's length unless a region override gives it its own."""
    d = _design()
    cut = [[0.0, -0.1], [0.0, 0.1]]  # gap, pad, gap
    (g,) = mr.normalize([{'kind': 'gap', 'name': 'g', 'shapes': [['Q1', 'cut']], 'length_um': 3, 'cuts': [cut],
                          'overrides': [{'at': [0.06, 0.0], 'length_um': 1}]}], d)
    assert g['cuts'] == [cut]
    left, right = sorted(g['pieces_preview'], key=lambda p: p['at'][0])
    assert (left['mesh_um'], right['mesh_um']) == (3, 1) and right['overridden']
    ring_area = 140 ** 2 - 100 ** 2
    assert left['area_um2'] + right['area_um2'] == pytest.approx(ring_area, rel=1e-6)
    assert left['area_um2'] == pytest.approx(ring_area / 2, rel=1e-6)
    # the build: the two halves at their own lengths
    parts = {1: [box(-50, -50, 50, 50)]}
    plan = sorted(mr._gap_plan(d, [g], parts, 1000.0, (0, 0))[1], key=lambda e: e['polygon'].centroid.x)
    assert [e['mesh_um'] for e in plan] == [3, 1] and [e['rule'] for e in plan] == ['g r1', 'g r2']
    assert sum(e['polygon'].area for e in plan) == pytest.approx(ring_area, rel=1e-6)
    assert all(e['polygon'].intersection(box(-50, -50, 50, 50)).area < 1e-6 for e in plan)  # none on the pad


# --- automatic band: a linear or quadratic gradient from min to max over equal divisions -------------------------

@pytest.mark.parametrize('profile, meshes', [
    ('linear', [1.0, 2.0, 3.0, 4.0]),                    # min + (max - min) * k / 3
    ('quadratic', [1.0, 4 / 3, 7 / 3, 4.0]),             # min + (max - min) * (k / 3)^2
])
def test_an_automatic_band_is_strips_meshed_from_min_to_max_each_two_elements_wide(profile, meshes):
    auto = {'profile': profile, 'min_um': 1, 'max_um': 4, 'divisions': 4, 'elements': 2}
    (r,) = mr.normalize([_rule(band=True, band_auto=auto, band_steps=[{'width_um': 3, 'mesh_um': 9}])], _design())
    steps = r['band_steps']  # made from the gradient: the hand-set steps are not used
    assert [s['mesh_um'] for s in steps] == pytest.approx(meshes)
    assert [s['width_um'] for s in steps] == pytest.approx([2 * m for m in meshes])  # two elements across each
    ends = [sum(2 * m for m in meshes[:k + 1]) for k in range(4)]
    assert [s['to_um'] for s in steps] == pytest.approx(ends) and steps[0]['from_um'] == 0
    assert r['band_um'] == pytest.approx(ends[-1]) and r['band_auto'] == auto
    if profile == 'linear':  # the example: 1, 2, 3, 4 um -> strips 2, 4, 6, 8 um, 20 um in all
        assert [s['width_um'] for s in steps] == [2, 4, 6, 8] and r['band_um'] == 20
    # the build meshes those strips: one band region per division, at its own length
    assert [st['mesh_um'] for st in mr.band_steps_of(r)] == pytest.approx(meshes)


def test_one_automatic_division_is_the_min_size_and_bad_gradients_are_refused():
    (r,) = mr.normalize([_rule(band=True, band_auto={'profile': 'linear', 'min_um': 2, 'max_um': 6,
                                                     'divisions': 1})], _design())
    assert [(s['width_um'], s['mesh_um']) for s in r['band_steps']] == [(4, 2)]  # 2 elements across by default
    assert r['band_auto']['elements'] == 2
    for bad, msg in [({'profile': 'cubic'}, 'linear or quadratic'), ({'min_um': 0}, '0 < min <= max'),
                     ({'min_um': 7}, '0 < min <= max'), ({'divisions': 0}, '1 to 20 divisions'),
                     ({'divisions': 21}, '1 to 20 divisions'), ({'elements': 0}, '1 to 10 elements across'),
                     ({'max_um': None}, 'needs a min and max mesh size')]:
        auto = {'profile': 'linear', 'min_um': 2, 'max_um': 6, 'divisions': 3, **bad}
        with pytest.raises(mr.MeshRuleError, match=msg):
            mr.normalize([_rule(band=True, band_auto=auto)], _design())
    (manual,) = mr.normalize([_rule(band=True)], _design())
    assert manual['band_auto'] is None  # set by hand


# --- a band inside the metal (strips along its edge, inward) -----------------------------------------------------------

def test_a_metal_band_meshes_strips_inside_the_metal_edge_and_the_core_at_the_rule_length():
    """The 100 um pad, a hand-set band of two strips (5 um at 1 um, 10 um at 3 um) inside its edge: three regions -
    the outer ring, the next ring, the core (the rule's 4 um) - together exactly the pad."""
    d = _design()
    rule = _rule(metal_band=True, metal_band_steps=[{'width_um': 5, 'mesh_um': 1}, {'width_um': 10, 'mesh_um': 3}])
    (r,) = mr.normalize([rule], d)
    assert [(s['from_um'], s['to_um'], s['mesh_um']) for s in r['metal_band_steps']] == [(0, 5, 1), (5, 15, 3)]
    parts, flags, (body, regions, bands, gaps) = _plan(d, [r])
    got = sorted((e['mesh_um'], round(e['polygon'].area, 3)) for e in regions[1])
    assert got == [(1.0, 100 ** 2 - 90 ** 2), (3.0, 90 ** 2 - 70 ** 2), (4.0, 70 ** 2)]
    edge = next(e for e in regions[1] if e['mesh_um'] == 1.0)['polygon']
    assert edge.contains(Point(-48, 0)) and not edge.contains(Point(-40, 0))  # along the edge, not further in
    # the viewer's strips, in design units
    prev = r['metal_band_preview']
    assert [round(geom_from_polygons(p['polygons']).area * 1e6, 3) for p in prev] == [100 ** 2 - 90 ** 2, 90 ** 2 - 70 ** 2]


def test_an_automatic_metal_band_and_the_default_one_strip():
    d = _design()
    auto = {'profile': 'linear', 'min_um': 1, 'max_um': 3, 'divisions': 3, 'elements': 2}
    (r,) = mr.normalize([_rule(metal_band=True, metal_band_auto=auto)], d)
    assert [(s['width_um'], s['mesh_um']) for s in r['metal_band_steps']] == [(2, 1), (4, 2), (6, 3)]
    parts, flags, (body, regions, bands, gaps) = _plan(d, [r])
    assert sorted(e['mesh_um'] for e in regions[1]) == [1.0, 2.0, 3.0, 4.0]  # three strips and the core
    # turned on with nothing set: one strip, a quarter of the metal (feature) wide, meshed half its far side
    (one,) = mr.normalize([_rule(metal_band=True, feature_um=100)], d)
    assert [(s['width_um'], s['mesh_um']) for s in one['metal_band_steps']] == [(25, 12.5)]
    # off: one length for the whole metal
    (off,) = mr.normalize([_rule()], d)
    assert off['metal_band'] is False and off['metal_band_preview'] == []
    parts, flags, (body, regions, bands, gaps) = _plan(d, [off])
    assert regions == {} and 4 in body[1]


# --- warnings: bands that clash -------------------------------------------------------------------------------------

def _near_pads():
    """Two 100 um pads 40 um apart in one cutout (P1 at x -0.12..-0.02 mm, P2 at 0.02..0.12 mm)."""
    shapes = [_shape(0, 'P1', 'pad', _sq(-0.12, -0.05, -0.02, 0.05)),
              _shape(1, 'P2', 'pad', _sq(0.02, -0.05, 0.12, 0.05)),
              _shape(2, 'P1', 'cut', _sq(-0.15, -0.08, 0.15, 0.08), True)]
    chips = [{'name': 'main', 'bounds': [-0.5, -0.5, 0.5, 0.5]}]
    return {'units': 'mm', 'bounds': chips[0]['bounds'], 'chips': chips, 'layers': [1], 'shapes': shapes,
            'ground': compute_ground(chips, shapes)}


def test_no_warnings_for_bands_that_keep_to_themselves():
    (r,) = mr.normalize([_rule(band=True, band_um=10, metal_band=True,
                               metal_band_steps=[{'width_um': 5, 'mesh_um': 1}])], _design())
    assert r['warnings'] == []


def _apart_pads(gap_mm=0.3):
    """Two 100 um pads, each in its own cutout (20 um around it), their cutouts `gap_mm` apart edge to edge."""
    x = 0.07 + gap_mm / 2
    shapes = [_shape(0, 'P1', 'pad', _sq(-x - 0.05, -0.05, -x + 0.05, 0.05)),
              _shape(1, 'P1', 'cut', _sq(-x - 0.07, -0.07, -x + 0.07, 0.07), True),
              _shape(2, 'P2', 'pad', _sq(x - 0.05, -0.05, x + 0.05, 0.05)),
              _shape(3, 'P2', 'cut', _sq(x - 0.07, -0.07, x + 0.07, 0.07), True)]
    chips = [{'name': 'main', 'bounds': [-0.5, -0.5, 0.5, 0.5]}]
    return {'units': 'mm', 'bounds': chips[0]['bounds'], 'chips': chips, 'layers': [1], 'shapes': shapes,
            'ground': compute_ground(chips, shapes)}


def test_ground_bands_wrapping_a_neighbor_and_overlapping_its_band_are_warned_about():
    d = _apart_pads(0.03)  # cutouts 30 um apart
    a = _rule(name='a', shapes=[['P1', 'pad']], band=True, band_um=60)  # 60 um: across to P2's cutout and around it
    b = _rule(name='b', shapes=[['P2', 'pad']], band=True, band_um=60)
    ra, rb = mr.normalize([a, b], d)
    assert any('spills into the cutout of P2' in w for w in ra['warnings']), ra['warnings']
    assert any('overlaps the ground band of P2' in w for w in ra['warnings']), ra['warnings']
    assert any('overlaps the ground band of P1' in w for w in rb['warnings']), rb['warnings']
    # narrow bands, each keeping to its own cutout: no clash
    ra, rb = mr.normalize([{**a, 'band_um': 10}, {**b, 'band_um': 10}], d)
    assert ra['warnings'] == [] and rb['warnings'] == []


def test_pads_sharing_one_cutout_their_bands_overlap_but_spill_nowhere():
    """Two pads in one cutout: each one's band lines the whole cutout - so the two bands overlap (said), but neither
    goes past the ground into another cutout."""
    ra, rb = mr.normalize([_rule(name='a', shapes=[['P1', 'pad']], band=True, band_um=5),
                           _rule(name='b', shapes=[['P2', 'pad']], band=True, band_um=5)], _near_pads())
    assert any('overlaps the ground band of P2' in w for w in ra['warnings']), ra['warnings']
    assert not any('spills' in w for w in ra['warnings'] + rb['warnings'])


def test_a_band_inside_the_metal_deeper_than_the_metal_is_warned_about():
    d = _design()  # the 100 um pad: 50 um to its middle
    (r,) = mr.normalize([_rule(metal_band=True, metal_band_steps=[{'width_um': 30, 'mesh_um': 2},
                                                                   {'width_um': 30, 'mesh_um': 4},
                                                                   {'width_um': 30, 'mesh_um': 6}])], d)
    assert any('deeper than the metal' in w and 'division(s) 3' in w for w in r['warnings']), r['warnings']
    (r,) = mr.normalize([_rule(metal_band=True, metal_band_steps=[{'width_um': 50, 'mesh_um': 2}])], d)
    assert any('past the middle' in w for w in r['warnings']), r['warnings']


def test_two_rules_bands_inside_the_same_metal_overlap():
    d = _design()
    a = _rule(name='a', metal_band=True, metal_band_steps=[{'width_um': 5, 'mesh_um': 1}])
    b = _rule(name='b', label='pad again', metal_band=True, metal_band_steps=[{'width_um': 8, 'mesh_um': 2}])
    ra, rb = mr.normalize([a, b], d)
    assert any('overlaps the band inside the metal of pad again' in w for w in ra['warnings']), ra['warnings']


# --- the band inside the metal per cut region, and edges left out ---------------------------------------------------

def _areas(regions):
    return sorted((e['mesh_um'], round(e['polygon'].area, 2)) for e in regions)


def test_each_cut_region_follows_the_rule_has_no_band_or_its_own():
    """The 100 um pad cut in two at x = 0: left follows the rule's band (5 um at 1 um), right has its own (10 um at
    2 um). Each band runs along the metal's edges of its half - not along the cut line, unless that is picked."""
    d = _design()
    rule = _rule(metal_band=True, metal_band_steps=[{'width_um': 5, 'mesh_um': 1}], cuts=[[[0.0, -0.1], [0.0, 0.1]]],
                 region_bands=[{'at': [0.03, 0.0], 'mode': 'own', 'metal_band_steps': [{'width_um': 10, 'mesh_um': 2}]}])
    (r,) = mr.normalize([rule], d)
    assert r['region_bands'][0]['metal_band_steps'][0]['mesh_um'] == 2
    parts, flags, (body, regions, bands, gaps) = _plan(d, [r])
    got = _areas(regions[1])
    # left half (50 x 100): its band on its three outer sides, 5 um deep: 50*100 - 45*90 (none along the cut)
    assert (1.0, 50 * 100 - 45 * 90) in got
    assert (2.0, 50 * 100 - 40 * 80) in got  # right half: its own 10 um band, its three outer sides
    assert (4.0, 45 * 90) in got and (4.0, 40 * 80) in got  # the cores at the rule's length
    # the cut line picked (the drawn line, longer than the metal): both halves have a band along it too
    rule_x = {**rule, 'metal_band_include': [[[0.0, -0.1], [0.0, 0.1]]]}
    (rx,) = mr.normalize([rule_x], d)
    assert rx['metal_band_include'] == [[[0.0, -0.1], [0.0, 0.1]]]
    parts, flags, (body, regions, bands, gaps) = _plan(d, [rx])
    got = _areas(regions[1])
    assert (1.0, 50 * 100 - 40 * 90) in got and (2.0, 50 * 100 - 30 * 80) in got
    # the right one off: only the left has a band
    rule['region_bands'] = [{'at': [0.03, 0.0], 'mode': 'off'}]
    (r,) = mr.normalize([rule], d)
    parts, flags, (body, regions, bands, gaps) = _plan(d, [r])
    assert sorted(m for m, _ in _areas(regions[1])) == [1.0, 4.0, 4.0]
    prev = r['metal_band_preview']
    assert [(p['owner'], p['k']) for p in prev] == [('rule', 0)]


def test_excluded_edges_have_no_band_and_it_ends_square_there():
    """The pad's left edge (x = -50 um) left out: the band (5 um) runs along the top, right and bottom only."""
    d = _design()
    rule = _rule(metal_band=True, metal_band_steps=[{'width_um': 5, 'mesh_um': 1}],
                 metal_band_exclude=[[[-0.05, -0.05], [-0.05, 0.05]]])
    (r,) = mr.normalize([rule], d)
    assert r['metal_band_exclude'] == [[[-0.05, -0.05], [-0.05, 0.05]]]
    parts, flags, (body, regions, bands, gaps) = _plan(d, [r])
    band = next(e['polygon'] for e in regions[1] if e['mesh_um'] == 1.0)
    assert band.area == pytest.approx(100 * 100 - 95 * 90, rel=1e-6)
    assert not band.contains(Point(-48, 0)) and band.contains(Point(48, 0))  # nothing along the left edge
    assert band.contains(Point(-48, 48))  # the top strip runs to the left corner, ending square


def test_a_join_says_which_component_is_on_its_other_side():
    """Two traces end to end: the join of A's rule names B, so the panel can offer to match B's band there."""
    d = _joined_traces()
    (r,) = mr.normalize([_rule(shapes=[['A', 'trace']], band=True)], d)
    assert [j['neighbors'] for j in r['band_joins']] == [['B']]


# --- connecting two bands smoothly at a join -------------------------------------------------------------------------

def _pad_and_trace():
    """A 100 um wide pad (A, y 0..100 um) joined to a 10 um trace (B, y -100..0 um) - a launch pad and its CPW."""
    shapes = [_shape(0, 'A', 'pad', _sq(-0.05, 0.0, 0.05, 0.1)),
              _shape(1, 'A', 'cut', _sq(-0.07, 0.0, 0.07, 0.12), True),
              _shape(2, 'B', 'trace', _sq(-0.005, -0.1, 0.005, 0.0)),
              _shape(3, 'B', 'cut', _sq(-0.011, -0.1, 0.011, 0.0), True)]
    chips = [{'name': 'main', 'bounds': [-0.5, -0.5, 0.5, 0.5]}]
    return {'units': 'mm', 'bounds': chips[0]['bounds'], 'chips': chips, 'layers': [1], 'shapes': shapes,
            'ground': compute_ground(chips, shapes)}


def test_bands_connected_smoothly_at_a_join_are_one_band_split_at_the_join():
    """Both rules connect smoothly at their join (same divisions): together their bands are the band one rule over
    both would have - the strips run on through the join - and they meet along the join line without overlapping.
    Stopped at the join instead, they leave a step there."""
    d = _pad_and_trace()
    at = {'at': [0.0, 0.0], 'extend_um': 0, 'merge': True}
    steps = [{'width_um': 10, 'mesh_um': 2}, {'width_um': 20, 'mesh_um': 5}]
    a, b = mr.normalize([_rule(name='a', shapes=[['A', 'pad']], band=True, band_steps=steps, band_extends=[at]),
                         _rule(name='b', shapes=[['B', 'trace']], band=True, band_steps=steps, band_extends=[at])], d)
    assert a['band_joins'][0]['merge'] is True and a['band_extends'][0]['merge'] is True
    one, = mr.normalize([_rule(name='one', shapes=[['A', 'pad'], ['B', 'trace']], band=True, band_steps=steps)], d)
    ga, gb, g1 = (geom_from_polygons(r['band_preview']) for r in (a, b, one))
    assert ga.intersection(gb).area < 1e-9  # they meet, they do not overlap
    assert ga.union(gb).symmetric_difference(g1).area < 1e-3 * g1.area  # = one band over both
    # strip by strip too: division 1 of each, together, is division 1 of the single band
    s1 = [geom_from_polygons(r['band_steps_preview'][0]['polygons']) for r in (a, b, one)]
    assert s1[0].union(s1[1]).symmetric_difference(s1[2]).area < 1e-3 * s1[2].area
    # stopped at the join (no merge): the two bands do not make that one band
    sa, sb = mr.normalize([_rule(name='a', shapes=[['A', 'pad']], band=True, band_steps=steps),
                           _rule(name='b', shapes=[['B', 'trace']], band=True, band_steps=steps)], d)
    stopped = geom_from_polygons(sa['band_preview']).union(geom_from_polygons(sb['band_preview']))
    assert stopped.symmetric_difference(g1).area > 1e-2 * g1.area


def test_a_matched_band_keeps_the_band_it_had_to_go_back_to():
    before = {'band': True, 'band_auto': None, 'band_steps': [{'width_um': 10, 'mesh_um': 5, 'mesh_edited': True}]}
    (r,) = mr.normalize([_rule(band=True, band_auto={'profile': 'linear', 'min_um': 1, 'max_um': 2, 'divisions': 2},
                               band_before=before, band_matched='CPW')], _design())
    assert r['band_before'] == before and r['band_matched'] == 'CPW'
    (plain,) = mr.normalize([_rule(band=True)], _design())
    assert plain['band_before'] is None and plain['band_matched'] is None


def test_a_band_inside_the_gap_runs_along_both_its_edges():
    """The pad's 20 um gap ring with a 5 um band inside the gap (1 um): strips along the pad's edge and along the
    cutout's edge, the middle of the gap at the rule's length (3 um). No band outside (gap rules have none)."""
    d = _design()
    (g,) = mr.normalize([{'kind': 'gap', 'name': 'g', 'shapes': [['Q1', 'cut']], 'length_um': 3, 'metal_band': True,
                          'metal_band_steps': [{'width_um': 5, 'mesh_um': 1}]}], d)
    assert g['metal_band'] and g['band'] is False and g['metal_band_preview']
    parts = {1: [box(-50, -50, 50, 50)]}
    plan = mr._gap_plan(d, [g], parts, 1000.0, (0, 0))[1]
    by = {}
    for e in plan:
        by[e['mesh_um']] = by.get(e['mesh_um'], 0) + e['polygon'].area
    assert by[1.0] == pytest.approx((110 ** 2 - 100 ** 2) + (140 ** 2 - 130 ** 2), rel=1e-6)  # both edges of the gap
    assert by[3.0] == pytest.approx(130 ** 2 - 110 ** 2, rel=1e-6)  # the middle


def test_in_a_simulation_region_the_band_inside_the_metal_runs_along_the_edge_the_region_cuts():
    """A region cutting the pad at x = 0: the band shown on the region (in_region) follows the metal as the build meshes
    it - the cut edge is an edge of that metal - not the whole chip's band clipped (which has nothing there)."""
    from backend.services import region as region_mod

    d = _design()
    (r,) = mr.normalize([_rule(metal_band=True, metal_band_steps=[{'width_um': 5, 'mesh_um': 1}])], d)
    cut = region_mod.apply_region({**d, 'mesh_rules': [r], 'components': [{'name': 'Q1'}, {'name': 'R1'}]},
                                  region_mod.normalize({'method': 'cut', 'rect': [0.0, -1, 1, 1]}))
    (shown,) = mr.in_region(cut['mesh_rules'], cut)
    band = unary_union([geom_from_polygons(p['polygons']) for p in shown['metal_band_preview']])
    assert band.area * 1e6 == pytest.approx(50 * 100 - 40 * 90, rel=1e-6)  # all four sides of the half pad
    assert band.contains(Point(0.002, 0.0))  # along the region's edge at x = 0


def test_object_id_and_single_band_level():
    """Objects are named after the rule's components (up to three), else its name; a single band is level 0."""
    assert mr.object_id({'name': 'mesh1', 'shapes': [['Q1', 'pad'], ['feed', 'trace'], ['Q1', 'x']]}) == 'Q1_feed'
    assert mr.object_id({'name': 'mesh1', 'shapes': [[c, 'x'] for c in 'ABCD']}) == 'mesh1'
    assert mr._lvl(0, 1) == 0 and mr._lvl(0, 3) == 1 and mr._lvl(2, 3) == 3 and mr._lvl(None, 3) == 0
