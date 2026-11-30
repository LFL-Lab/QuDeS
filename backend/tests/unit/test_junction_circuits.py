"""Junction circuits on the Simulate page (services/junctions.py, jj_circuits): validation, layout, previews, region
clipping, placing from a click, and what the GDS export makes of them.

The test design (mm): a ground plane with a pocket x -0.2..0.03, y -0.05..0.05 and an island pad x -0.15..0,
y -0.02..0.02 in it: a 30 um gap between the island's edge (x = 0) and the ground's (x = 0.03). A two-pad SQUID
circuit with the tests' illustrative sizes (jj_sizes: loop 10 x 14 um, 1.5 um leads, junctions 1.7 um long) placed with
its origin in the gap's middle (0.015, 0), pointing +x: its loop sides are at x 9.25 and 20.75 um, its junctions on
the arms at y +-7.75 um. No size is built in: a template with its settings empty is refused, listing them.
"""
import gdstk
import pytest
from shapely.geometry import box

from backend.services import gds_export, jj_circuit as jc, junctions as jj
from backend.services.geometry_export import compute_ground, geom_from_polygons
from backend.tests.unit import jj_sizes as sz


def _sq(x0, y0, x1, y1):
    return [[[x0, y0], [x1, y0], [x1, y1], [x0, y1], [x0, y0]]]


def _shape(i, el, poly, subtract=False, kind='poly', layer=1):
    return {'id': i, 'component': 'Q', 'element': el, 'kind': kind, 'layer': layer, 'chip': 'main',
            'subtract': subtract, 'helper': False, 'polygons': [poly], 'lines': []}


def _base():
    shapes = [_shape(0, 'pad', _sq(-0.15, -0.02, 0.0, 0.02)),
              _shape(1, 'pocket', _sq(-0.2, -0.05, 0.03, 0.05), True)]
    chips = [{'name': 'main', 'bounds': [-0.5, -0.5, 0.5, 0.5]}]
    return {'units': 'mm', 'bounds': chips[0]['bounds'], 'chips': chips, 'layers': [1], 'shapes': shapes,
            'ground': compute_ground(chips, shapes), 'components': []}


SQ = {'id': 'c1', 'name': 'SQ1', 'template': 'squid', 'settings': sz.squid(), 'at': [0.015, 0.0], 'angle': 0}


def _with(circuits, base=None, points=()):
    d = base or _base()
    return {**d, 'jj_circuits': jj.normalize_circuits(circuits, d, taken={p for p in points})}


# --- normalize -----------------------------------------------------------------

def test_normalize_fills_settings_and_lists_the_junctions():
    """A circuit keeps its template's settings as the user set them, gets its layer and chip, simulate on and source
    'drawn' by default, and the list of its junctions: full names <circuit>_<junction>, their wire's width (the
    sheet's width) and the taper, finger and gap together (the sheet's length)."""
    (c,) = jj.normalize_circuits([SQ], _base())
    assert c['settings'] == jc.settings_of('squid', sz.squid()) and c['settings']['cutout'] == sz.RING
    assert (c['layer'], c['chip'], c['simulate'], c['source'], c['as'], c['spec']) == (1, 'main', True, 'drawn', None, None)
    assert [j['name'] for j in c['junctions']] == ['SQ1_jj_a', 'SQ1_jj_b']
    assert c['junctions'][0]['width_um'] == 1.5
    assert c['junctions'][0]['length_um'] == pytest.approx(0.5 + 1.0 + 0.2)


def test_a_circuit_with_its_settings_not_set_is_refused_with_the_list():
    with pytest.raises(jj.JunctionError, match=r'SQ1: The squid junction template has settings still empty\. Set these first: '
                                               r'metal_gap, junction_offset, junction_gap, junction_width_a'):
        jj.normalize_circuits([{**SQ, 'settings': {}}], _base())
    with pytest.raises(jj.JunctionError, match=r'Set these first: loop_width\.$'):
        jj.normalize_circuits([{**SQ, 'settings': {**sz.squid(), 'loop_width': None}}], _base())


@pytest.mark.parametrize('circuit, msg', [
    ({**SQ, 'template': 'triple'}, 'unknown template'),
    ({**SQ, 'settings': {'nope': 1}}, 'Unknown junction setting'),
    ({**SQ, 'settings': sz.squid(loop_length='wide')}, 'must be a number'),
    ({**SQ, 'settings': sz.squid(loop_length=40)}, 'does not fit'),
    ({**SQ, 'as': 'banana'}, "'as' must be"),
    ({**SQ, 'template': 'custom', 'spec': {}}, 'empty'),
])
def test_circuit_validation(circuit, msg):
    with pytest.raises(jj.JunctionError, match=msg):
        jj.normalize_circuits([circuit], _base())


def test_names_are_unique_across_circuits_points_and_wires():
    """Circuit names are unique and differ from the wires' (both are virtual metal of component 'jj'); junction full
    names are unique against the drawn points' too (they key the rows, jj/<name>)."""
    with pytest.raises(jj.JunctionError, match='Two junction circuits are named SQ1'):
        jj.normalize_circuits([SQ, {**SQ, 'id': 'c2'}], _base())
    with pytest.raises(jj.JunctionError, match='name of a junction wire'):
        jj.normalize_circuits([SQ], _base(), wires=[{'name': 'SQ1'}])
    with pytest.raises(jj.JunctionError, match='Two junctions are named SQ1_jj_a'):
        jj.normalize_circuits([SQ], _base(), taken={'SQ1_jj_a'})


# --- layout ------------------------------------------------------------------------

def test_layout_of_a_squid_gives_two_sheets_the_loop_metal_and_lines():
    """A two-pad SQUID circuit: two junction sheets (one per arm), as wide as the arm (1.5 um) and as long as the taper,
    finger and gap (1.7 um), with their lines along +x across them; the metal is pads, lead, loop sides, arms and wire
    (one piece each side of the sheets: island side and ground side), keyed by the circuit's id."""
    d = _with([SQ])
    lay = jj.layout(d)
    js = lay['junctions']
    assert [j['name'] for j in js] == ['SQ1_jj_a', 'SQ1_jj_b']
    assert [j['key'] for j in js] == ['jj/SQ1_jj_a', 'jj/SQ1_jj_b']
    assert [j['row_key'] for j in js] == ['jj/SQ1_jj_a', 'jj/SQ1_jj_b']
    assert [j['point_id'] for j in js] == ['c1:jj_a', 'c1:jj_b']
    assert all(j['kind'] == 'single' and j['wire_id'] == 'c1' and j['layer'] == 1 and j['arm'] is None for j in js)
    top = js[0]
    assert top['polygon'].bounds == pytest.approx((0.01415, 0.007, 0.01585, 0.0085))
    (x0, y0), (x1, y1) = top['line']
    assert (x0, x1) == pytest.approx((0.01415, 0.01585)) and y0 == pytest.approx(0.00775) == y1
    assert js[1]['polygon'].bounds[1] == pytest.approx(-0.0085)
    metal = lay['metal']['c1']
    assert lay['layers']['c1'] == 1
    # the loop's two sides are metal; the sheets are not
    assert metal.contains(box(0.0089, -0.005, 0.0096, 0.005))   # island side (x 8.5..10 um)
    assert metal.contains(box(0.0204, -0.005, 0.0211, 0.005))   # ground side (x 20..21.5 um)
    assert metal.intersection(top['polygon']).area == pytest.approx(0, abs=1e-12)
    # each sheet joins two pieces of the circuit's metal: the island side and the ground side
    pieces = list(getattr(metal, 'geoms', [metal]))
    assert len(pieces) == 2 and len(top['leads']) == 2


def test_circuits_with_simulate_off_are_left_out_but_previewed():
    """simulate off: nothing in the layout (so nothing is exported), but the viewer still gets its metal and sheets."""
    d = _with([{**SQ, 'simulate': False}])
    lay = jj.layout(d)
    assert lay['junctions'] == [] and lay['metal'] == {}
    pv = jj.previews(d)
    c = pv['circuits']['c1']
    assert c['error'] is None and c['metal']
    assert [s['point_id'] for s in c['sheets']] == ['c1:jj_a', 'c1:jj_b']
    assert geom_from_polygons(c['sheets'][0]['gap']).area == pytest.approx(1.7e-3 * 1.5e-3)


def test_port_rule_on_a_circuit_junction_is_its_sheet_mesh():
    d = _with([SQ])
    rule = {'kind': 'port', 'id': 'm1', 'name': 'm', 'shapes': [['jj', 'c1:jj_b']], 'length_um': 0.3}
    js = jj.layout({**d, 'mesh_rules': [rule]})['junctions']
    assert [j['mesh_jj_um'] for j in js] == [None, 0.3]


def test_placed_circuits_turn_with_their_angle_and_move_with_at():
    """at (design units) and angle (degrees) place the circuit's frame: turned 90 degrees, its junction lines run
    along +y."""
    d = _with([{**SQ, 'at': [0.1, 0.2], 'angle': 90}])
    top = jj.layout(d)['junctions'][0]
    (x0, y0), (x1, y1) = top['line']
    assert x0 == pytest.approx(x1) == pytest.approx(0.1 - 0.00775)
    assert (y0, y1) == pytest.approx((0.2 - 0.00085, 0.2 + 0.00085))


def test_clip_circuits_keeps_whole_circuits_only():
    d = _with([SQ])
    assert [c['id'] for c in jj.clip_circuits(d, [-0.1, -0.1, 0.1, 0.1])] == ['c1']
    assert jj.clip_circuits(d, [0.0, -0.1, 0.1, 0.1]) == []


def test_virtual_metal_and_port_objects_of_a_circuit():
    """The circuit's metal is a virtual metal shape (component 'jj', element = its name) for fine mesh, and each of
    its junctions a port object ('jj', '<circuit>:<junction>')."""
    from backend.services import port_mesh, virtual_shapes

    d = _with([SQ])
    assert ('jj', 'SQ1') in virtual_shapes.keys(d)
    objs = port_mesh.objects(d)
    o = objs[('jj', 'c1:jj_a')]
    assert o['name'] == 'SQ1_jj_a' and o['kind'] == 'junction'
    assert o['feature_um'] == pytest.approx(1.5) and o['auto_um'] == pytest.approx(0.75)


# --- placing from a click -------------------------------------------------------

def test_fit_from_a_click_in_the_gap_finds_the_edges():
    """A click 4 um into the gap, pointing +x: the gap's two edges are found (30 um apart) and the circuit's origin is
    the gap's middle. Every other setting is the user's: none set, the list of them comes back."""
    f = jj.fit_circuit(_base(), 'squid', [0.004, 0.0], 0, sz.SQUID)
    assert f['at'] == pytest.approx([0.015, 0.0], abs=1e-9) and f['angle'] == 0 and f['layer'] == 1
    assert f['settings']['metal_gap'] == pytest.approx(30.0)
    with pytest.raises(jj.JunctionError, match=r'Set these first: junction_offset, junction_gap, '):
        jj.fit_circuit(_base(), 'squid', [0.004, 0.0], 0, {})
    # it normalizes into a circuit as it is
    (c,) = jj.normalize_circuits([{**f, 'id': 'c1', 'name': 'SQ1'}], _base())
    assert len(c['junctions']) == 2


def test_fit_on_metal_or_with_an_unknown_template_is_refused():
    with pytest.raises(jj.JunctionError, match='not on the metal'):
        jj.fit_circuit(_base(), 'squid', [-0.05, 0.0], 0, sz.SQUID)
    with pytest.raises(jj.JunctionError, match='Unknown junction template'):
        jj.fit_circuit(_base(), 'nope', [0.01, 0.0], 0, {})


# --- GDS export ------------------------------------------------------------------

def test_gds_export_writes_circuit_metal_on_the_metal_layer_and_sheets_on_the_junction_layer(tmp_path):
    """build_library: the circuit's metal joins the base metal (layer 1) and its two sheets are on the junction layer,
    listed as two junctions with their lines and rows; the design's own 'junction' shapes stay out."""
    d = _with([SQ])
    d['shapes'].append(_shape(2, 'jj_metal', _sq(0.0, -0.001, 0.03, 0.001), kind='junction', layer=20))
    lib, summary = gds_export.build_library(d, {'junction_layer': 14}, center=False)
    js = summary['junctions']
    assert [j['key'] for j in js] == ['jj/SQ1_jj_a', 'jj/SQ1_jj_b']
    assert [j['row_key'] for j in js] == ['jj/SQ1_jj_a', 'jj/SQ1_jj_b']
    top = js[0]
    assert top['center_um'] == pytest.approx([15.0, 7.75], abs=1e-3)
    assert [v for q in top['line_um'] for v in q] == pytest.approx([14.15, 7.75, 15.85, 7.75])
    cell = lib.top_level()[0]
    sheets = [p for p in cell.polygons if p.layer == 14]
    assert len(sheets) == 2
    assert sorted(round(p.area(), 4) for p in sheets) == [2.55, 2.55]
    assert not [p for p in cell.polygons if p.layer == 20]
    metal = [p for p in cell.polygons if p.layer == 1]
    from shapely.geometry import Point, Polygon
    shapes = [Polygon(p.points) for p in metal]
    assert any(s.contains(Point(9.25, 0.0)) for s in shapes)    # the loop's island side is metal
    assert any(s.contains(Point(20.75, 0.0)) for s in shapes)   # its ground side too
    assert not any(s.contains(Point(15.0, 7.75)) for s in shapes)  # the sheet is not
    # each sheet bridges the island side and the ground side
    assert all(len(j['bodies']) == 2 for j in js)
    path = tmp_path / 'x.gds'
    lib.write_gds(str(path))
    assert gdstk.read_rawcells(str(path))


# --- the solvers' side: HFSS sheet matching and Palace's lumped ports (no AEDT, no Palace) ----------------------

ROWS = [{'key': 'jj/SQ1_jj_a', 'lj': '12nH', 'cj': '2fF', 'rj': ''},
        {'key': 'jj/SQ1_jj_b', 'lj': '14nH', 'cj': '2fF', 'rj': ''}]


def _exported():
    lib, summary = gds_export.build_library(_with([SQ]), {'junction_layer': 14})
    sheets = [p for p in lib.top_level()[0].polygons if p.layer == 14]
    return summary, sheets


def test_hfss_build_matches_the_two_sheets_of_one_squid_circuit():
    """ansys_build.import_junctions on the GDS summary of one two-pad SQUID circuit: the junction layer imports as the two
    sheets, each matched to its junction by center, named after it, with its own Lj row and its line along the arm."""
    from fake_aedt import GDS, FakeApp, default_gds, default_model, make_builder

    summary, sheets = _exported()
    gds = default_gds(junctions=summary['junctions'], junction_layer=14, offset_um=summary['offset_um'])
    b, _ = make_builder(model=default_model(junctions=ROWS), gds=gds)
    app = FakeApp()
    boxes = []
    for p in reversed(sheets):  # imported in another order than listed
        (x0, y0), (x1, y1) = p.bounding_box()
        boxes.append((x0, y0, x1, y1))
    app.world.gds[(GDS, 14)] = boxes
    out = b.import_junctions(app, 'rlc')
    assert [o['sheet'] for o in out] == ['JJ1_SQ1_jj_a', 'JJ2_SQ1_jj_b']
    by = {r['key']: r for r in b.junction_rows()}
    assert by['jj/SQ1_jj_a']['lj'] == '12nH' and by['jj/SQ1_jj_b']['lj'] == '14nH'
    rlc = app.world.find('assign_lumped_rlc_to_sheet')
    assert len(rlc) == 2
    for call in rlc:  # along +x, across the sheet (mm)
        (x0, y0, _z0), (x1, y1, _z1) = call['start_direction']
        assert x1 - x0 == pytest.approx(0.0017) and y1 == pytest.approx(y0)
    assert not b.warnings


def test_palace_gets_two_lumped_junctions_from_one_squid_circuit():
    """mesh/spec.port_entries lists both sheets as junctions with their rows' Lj / Cj and their direction (+x); the
    Palace config makes each a LumpedPort with its own L and C."""
    from fake_aedt import layer_row

    from backend.services.mesh import spec as ms
    from backend.services.palace import config as pc

    summary, _ = _exported()
    entries = ms.port_entries(_with([SQ]), summary, [layer_row()], {'junctions': ROWS})
    assert [e['key'] for e in entries] == ['jj/SQ1_jj_a', 'jj/SQ1_jj_b']
    assert all(e['kind'] == 'junction' and e['direction'] == [1.0, 0.0, 0.0] for e in entries)
    tags = {e['group']: [10 + k, 2, e] for k, e in enumerate(entries)}
    ports = pc.lumped_ports(pc.rf_ports(tags), driven=False)
    assert len(ports) == 2
    assert [p['L'] for p in ports] == pytest.approx([12e-9, 14e-9])
    assert all(p['C'] == pytest.approx(2e-15) and p['Direction'] == [1.0, 0.0, 0.0] for p in ports)
