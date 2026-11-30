"""Drawn Josephson junctions (services/junctions.py): validation, layout,
viewer previews, um geometry and region clipping.

Data model: design['jj_wires'] = [{id, name, chip, layer, width_um,
points}] - polylines in design units that become thin metal leads;
design['jj_points'] = [{id, name, wire, pos, length_um, kind ('single' |
'squid_sym' | 'squid_asym'), loop_w_um, loop_h_um, lines_user, as}] -
junctions on a wire. A junction has NO mesh fields: its sheet's fine mesh is
a 'port' rule on ('jj', point id) in design['mesh_rules'] (layout() reports it
as mesh_jj_um), the wire metal's a 'metal' rule on ('jj', wire name). Mesh
fields on a point (mesh, mesh_pec_um, ...) are silently dropped by
normalize. Each junction cuts a gap (length_um along x width across) out of its
wire; that gap is the junction sheet. A SQUID replaces the wire by a loop
with two arms, each with its own gap.

Every size is the user's: a wire needs its width, a junction its length and a
SQUID its loop (no defaults). The test design: a 100 x 100 um pad (y 0..0.1 mm)
in a pocket that reaches y = 0.2 mm; the ground plane above. A 3 um wire runs from inside the pad
(y = 0.09) into the ground (y = 0.21), so a junction at y = 0.15 bridges pad
and ground.
"""
import pytest

from backend.services import junctions as jj
from backend.services.geometry_export import compute_ground, geom_from_polygons


def _sq(x0, y0, x1, y1):
    return [[[x0, y0], [x1, y0], [x1, y1], [x0, y1], [x0, y0]]]


def _shape(i, el, poly, subtract=False, kind='poly', layer=1):
    return {'id': i, 'component': 'Q', 'element': el, 'kind': kind, 'layer': layer, 'chip': 'main',
            'subtract': subtract, 'helper': False, 'polygons': [poly], 'lines': []}


def _base():
    shapes = [_shape(0, 'pad', _sq(-0.05, 0.0, 0.05, 0.1)), _shape(1, 'pocket', _sq(-0.1, -0.1, 0.1, 0.2), True)]
    chips = [{'name': 'main', 'bounds': [-0.5, -0.5, 0.5, 0.5]}]
    return {'units': 'mm', 'bounds': chips[0]['bounds'], 'chips': chips, 'layers': [1], 'shapes': shapes,
            'ground': compute_ground(chips, shapes), 'components': []}


WIRE = {'id': 'w1', 'name': 'wire1', 'width_um': 3, 'points': [[0, 0.09], [0, 0.21]]}
LOOP = {'loop_w_um': 9, 'loop_h_um': 11}  # a SQUID's loop: arm spacing x length (um), illustrative


def _sized(p):
    """A point with the sizes the user sets: its length (2 um) and, for a SQUID, its loop - unless the test gives them."""
    return {'length_um': 2, **(LOOP if (p.get('kind') or 'single') != 'single' else {}), **p}


def _with(points, wires=None, base=None):
    d = base or _base()
    w, p = jj.normalize({'wires': wires or [WIRE], 'points': [_sized(q) for q in points]}, d)
    return {**d, 'jj_wires': w, 'jj_points': p}


# --- normalize -----------------------------------------------------------------

def test_auto_mesh_defaults_and_minimum():
    """The proposed junction-sheet mesh: min(width, gap length) / 2, never
    below MIN_MESH_UM (0.05 um). A junction has no 'pec' entry (the wire
    metal is ruled like other metal)."""
    assert jj.auto_mesh_um(3, 2) == {'jj': 1.0}
    assert jj.auto_mesh_um(5, 10) == {'jj': 2.5}
    assert jj.auto_mesh_um(0.01, 0.01) == {'jj': jj.MIN_MESH_UM}


def test_wire_defaults_and_repeated_vertices():
    """A wire without id/name/layer/chip gets w<N>/wire<N>, the design's first
    layer and its (first) chip; double-clicked repeated vertices are dropped;
    its width is the user's: none given is refused, 0 too."""
    d = _base()
    (w,), _ = jj.normalize({'wires': [{'points': [[0, 0], [0, 0], [1, 0]], 'chip': 'nope', 'width_um': 2.5}]}, d)
    assert w == {'id': 'w1', 'name': 'wire1', 'chip': 'main', 'layer': 1, 'width_um': 2.5,
                 'points': [[0.0, 0.0], [1.0, 0.0]]}
    (w,), _ = jj.normalize({'wires': [{'points': [[0, 0], [1, 0]], 'layer': 3, 'width_um': 1.5}]}, {'shapes': []})
    assert w['layer'] == 3 and w['chip'] == 'main'
    with pytest.raises(jj.JunctionError, match=r'wire1: set its width \(um\) first'):
        jj.normalize({'wires': [{'name': 'wire1', 'points': [[0, 0], [1, 0]]}]}, d)
    with pytest.raises(jj.JunctionError, match='width must be positive'):
        jj.normalize({'wires': [{'points': [[0, 0], [1, 0]], 'width_um': 0}]}, d)


@pytest.mark.parametrize('wires, msg', [
    ([{'points': [[0, 0], [0, 0]], 'width_um': 3}], 'at least two points'),
    ([{'points': [[0, 0], [1, 0]], 'width_um': -1}], 'width must be positive'),
    ([{'id': 'a', 'points': [[0, 0], [1, 0]], 'width_um': 3}, {'id': 'a', 'points': [[0, 0], [1, 0]], 'width_um': 3}], 'Duplicate wire id'),
])
def test_wire_validation(wires, msg):
    """Invalid wires are JunctionErrors: too few distinct points, a negative
    width, or two wires sharing an id (points refer to wires by id)."""
    with pytest.raises(jj.JunctionError, match=msg):
        jj.normalize({'wires': wires}, _base())


@pytest.mark.parametrize('point, msg', [
    ({'wire': 'w1', 'name': 'J', 'length_um': -2}, 'length must be positive'),
    ({'wire': 'w1', 'name': 'J', 'kind': 'triple'}, 'unknown type'),
    ({'wire': 'w1', 'name': 'J', 'lines_user': [[[0, 0.1], [0, 0.1]]]}, 'no length'),
    ({'wire': 'w1', 'name': 'J', 'as': 'banana'}, "'as' must be"),
])
def test_point_validation(point, msg):
    """Junction points must have a positive gap length, a known kind, drawn
    integration lines of non-zero length and a known 'as' mode."""
    with pytest.raises(jj.JunctionError, match=msg):
        _with([point])


def test_duplicate_junction_names_are_rejected():
    """Junction names key the settings rows (jj/<name>): they must be unique."""
    with pytest.raises(jj.JunctionError, match='Two junctions are named J'):
        _with([{'wire': 'w1', 'name': 'J'}, {'wire': 'w1', 'name': 'J', 'pos': [0, 0.12]}])


def test_point_defaults_snap_and_loop_sizes():
    """A point without pos sits on the wire's start; its length is the user's
    (none given is refused), and a SQUID's loop too (a single junction has none);
    a single junction keeps exactly one lines_user slot (None = default)."""
    d = _with([{'wire': 'w1'}])
    (p,) = d['jj_points']
    assert p['id'] == 'p1' and p['name'] == 'JJ1' and p['pos'] == [0.0, 0.09]
    assert p['length_um'] == 2 and p['kind'] == 'single'
    assert p['loop_w_um'] is None and p['loop_h_um'] is None
    (s,) = _with([{'wire': 'w1', 'kind': 'squid_sym', 'pos': [0, 0.15]}])['jj_points']
    assert (s['loop_w_um'], s['loop_h_um']) == (9, 11)
    with pytest.raises(jj.JunctionError, match=r'JJ1: set its length \(um\) first'):
        jj.normalize({'wires': [WIRE], 'points': [{'wire': 'w1', 'name': 'JJ1'}]}, _base())
    with pytest.raises(jj.JunctionError, match=r"J: set the SQUID loop's arm spacing and length \(um\) first"):
        jj.normalize({'wires': [WIRE], 'points': [{'wire': 'w1', 'name': 'J', 'length_um': 2, 'kind': 'squid_sym', 'loop_w_um': 9}]}, _base())
    assert p['lines_user'] == [None]
    assert p['as'] is None
    assert not any(k.startswith('mesh') for k in p)
    # SQUID: two slots; extra drawn lines are cut off, missing ones padded.
    line = [[0, 0.1], [0, 0.2]]
    (s,) = _with([{'wire': 'w1', 'kind': 'squid_sym', 'pos': [0, 0.15], 'lines_user': [line, line, line]}])['jj_points']
    assert len(s['lines_user']) == 2 and s['lines_user'][0] == [[0.0, 0.1], [0.0, 0.2]]
    (s,) = _with([{'wire': 'w1', 'kind': 'squid_asym', 'pos': [0, 0.15], 'lines_user': [line]}])['jj_points']
    assert s['lines_user'][1] is None


def test_mesh_keys_on_a_point_are_silently_dropped():
    """Fine mesh lives in the Fine mesh list: a point carrying per-junction
    mesh fields (mesh, mesh_pec_um, mesh_jj_um, *_edited - even invalid ones) is
    accepted and the fields do not survive normalize."""
    (p,) = _with([{'wire': 'w1', 'pos': [0, 0.15], 'length_um': 2, 'mesh': True, 'mesh_pec_um': 0,
                   'mesh_pec_edited': True, 'mesh_jj_um': '0.3', 'mesh_jj_edited': True}])['jj_points']
    assert not any(k.startswith('mesh') for k in p)
    assert p['length_um'] == 2


# --- layout / previews ---------------------------------------------------

def test_layout_single_gap_leads_and_mesh_fields():
    """layout(): the gap is a length_um x width_um rectangle at the point; the
    wire metal is the square-capped strip minus the gap; each junction's
    leads are the metal pieces touching its gap; mesh_jj_um is the length of the
    junction's 'port' rule on ('jj', point id) - None without one."""
    d = _with([{'wire': 'w1', 'pos': [0, 0.15], 'length_um': 2}])
    lay = jj.layout(d)
    (j,) = lay['junctions']
    assert j['polygon'].bounds == pytest.approx((-0.0015, 0.149, 0.0015, 0.151))
    assert j['key'] == 'jj/JJ1' and j['arm'] is None and j['wire'] == 'wire1' and j['layer'] == 1
    assert j['mesh_jj_um'] is None and 'mesh_pec_um' not in j
    metal = lay['metal']['w1']
    assert metal.bounds == pytest.approx((-0.0015, 0.0885, 0.0015, 0.2115))  # square caps
    assert len(j['leads']) == 2
    rule = {'kind': 'port', 'id': 'm1', 'name': 'm', 'shapes': [['jj', 'p1']], 'length_um': 0.7}
    on = jj.layout({**d, 'mesh_rules': [rule]})['junctions'][0]
    assert on['mesh_jj_um'] == 0.7
    other = jj.layout({**d, 'mesh_rules': [{**rule, 'shapes': [['jj', 'zzz']]}]})['junctions'][0]
    assert other['mesh_jj_um'] is None


def test_squid_arms_share_the_junctions_port_rule():
    """Both sheets of a SQUID get the length of the point's single port rule."""
    d = _with([{'wire': 'w1', 'pos': [0, 0.15], 'length_um': 2, 'kind': 'squid_sym'}])
    rule = {'kind': 'port', 'id': 'm1', 'name': 'm', 'shapes': [['jj', 'p1']], 'length_um': 0.4}
    js = jj.layout({**d, 'mesh_rules': [rule]})['junctions']
    assert [j['arm'] for j in js] == ['a', 'b'] and [j['mesh_jj_um'] for j in js] == [0.4, 0.4]


def test_layout_skips_points_of_missing_wires_and_follows_the_wire_without_ground():
    """A point whose wire is gone is skipped (never an error in a preview);
    with no ground plane, the default line follows the wire's drawn direction."""
    d = _with([{'wire': 'w1', 'pos': [0, 0.15], 'length_um': 2}])
    assert jj.layout({**d, 'jj_wires': []})['junctions'] == []
    no_ground = {**d, 'ground': []}
    (j,) = jj.layout(no_ground)['junctions']
    assert j['line'][1][1] > j['line'][0][1]
    rev = {**no_ground, 'jj_wires': [{**d['jj_wires'][0], 'points': [[0, 0.21], [0, 0.09]]}]}
    (j,) = jj.layout(rev)['junctions']
    assert j['line'][1][1] < j['line'][0][1]


def test_a_junction_has_no_pec_mesh_region_of_its_own():
    """Its wire is a virtual metal shape, ruled like other metal."""
    assert not hasattr(jj, 'pec_regions')


def test_previews_encode_wires_gaps_and_lines():
    """previews(): encoded polygons for the viewer - wire metal per wire id,
    per point a list of gaps (one per arm) with the line and whether it was
    drawn. There is no 'pec' entry."""
    d = _with([{'id': 'pA', 'wire': 'w1', 'pos': [0, 0.15], 'length_um': 2, 'kind': 'squid_asym'}])
    pv = jj.previews(d)
    assert set(pv) == {'wires', 'points', 'circuits'} and pv['circuits'] == {}
    assert list(pv['wires']) == ['w1'] and pv['wires']['w1']
    arms = pv['points']['pA']
    assert [(a['name'], a['arm'], a['drawn']) for a in arms] == [('JJ1_a', 'a', False), ('JJ1_b', 'b', False)]
    assert geom_from_polygons(arms[0]['gap']).area == pytest.approx(0.002 * 0.003)
    assert len(arms[0]['line']) == 2


def test_geometry_in_um_with_offset():
    """geometry(): layout scaled to um and shifted by the GDS offset; lines as
    line_um; no 'pec' list."""
    d = _with([{'wire': 'w1', 'pos': [0, 0.15], 'length_um': 2}])
    g = jj.geometry(d, 1000.0, (10.0, -5.0))
    (j,) = g['junctions']
    assert j['polygon'].bounds == pytest.approx((8.5, 144, 11.5, 146))
    assert sum(j['line_um'], []) == pytest.approx([10, 144, 10, 146])
    assert all(q.geom_type == 'Polygon' for q in g['metal'][1])
    assert set(g) == {'metal', 'junctions'}


def test_clip_to_keeps_the_longest_piece_and_points_on_it():
    """clip_to() for a region: wires clipped to the rectangle (a wire cut in
    several pieces keeps its longest), wires outside dropped, and only
    points still on their clipped wire kept."""
    d = _base()
    wires, points = jj.normalize({
        'wires': [{'id': 'u', 'width_um': 3, 'points': [[-0.4, 0], [-0.4, 0.4], [0.4, 0.4], [0.4, 0.1]]},  # U shape
                  {'id': 'far', 'width_um': 3, 'points': [[0.45, -0.45], [0.49, -0.45]]}],
        'points': [_sized({'wire': 'u', 'name': 'L', 'pos': [-0.4, 0.2]}), _sized({'wire': 'u', 'name': 'R', 'pos': [0.4, 0.3]}),
                   _sized({'wire': 'far', 'name': 'F', 'pos': [0.47, -0.45]})]}, d)
    d = {**d, 'jj_wires': wires, 'jj_points': points}
    # Clip away the top bar: left leg 0.3 long (0..0.3), right leg 0.2 long (0.1..0.3).
    w, p = jj.clip_to(d, [-0.5, -0.1, 0.44, 0.3])
    assert [x['id'] for x in w] == ['u']
    assert w[0]['points'] == [[-0.4, 0.0], [-0.4, 0.3]]
    assert [x['name'] for x in p] == ['L']
    assert jj.clip_to({**d, 'jj_wires': [], 'jj_points': []}, [0, 0, 1, 1]) == ([], [])


# --- a junction always opens its wire -----------------------------------------
@pytest.mark.parametrize('kind, extra, wire', [
    # a SQUID along x whose arms' edges come out of sums that round
    ('squid_sym', {'loop_w_um': 27.3, 'loop_h_um': 22}, {'id': 'w1', 'name': 'wire1', 'width_um': 2, 'points': [[-0.011, 0.0], [0.061, 0.0]]}),
    # single junctions on wires off the axes
    ('single', {}, {'id': 'w1', 'name': 'wire1', 'width_um': 2, 'points': [[0.0, 0.0], [0.0371, 0.0457]]}),
    ('single', {}, {'id': 'w1', 'name': 'wire1', 'width_um': 3.3, 'points': [[0.0, 0.0], [-0.0613, 0.0291]]}),
])
def test_every_junction_cuts_its_wire_through(kind, extra, wire):
    """The wire's metal less its junctions' gaps falls apart into the side before and the side after: no thread of
    metal, however thin, is left across a gap (it would short the junction and join the island to the ground)."""
    (x0, y0), (x1, y1) = wire['points']
    d = _with([{'id': 'p1', 'name': 'J', 'wire': 'w1', 'pos': [(x0 + x1) / 2, (y0 + y1) / 2], 'length_um': 2, 'kind': kind, **extra}],
              wires=[wire])
    metal = jj.layout(d)['metal']['w1']
    assert len(list(getattr(metal, 'geoms', [metal]))) == 2
