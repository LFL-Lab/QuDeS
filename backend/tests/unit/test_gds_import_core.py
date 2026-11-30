"""The GDS import without any design tool: roles, comparison, deconstruction, custom polygons and the matcher (on a fake
engine whose only component is a bar with a length and a width)."""
import json

import klayout.db as db
import pytest

from backend.services.gds_import import compare, deconstruct, regionio
from backend.services.gds_import import roles as rl
from backend.services.gds_import.match import Matcher
from backend.services.gds_import.pipeline import custom_payload
from backend.services.layout import imported_polygons


def box(x0, y0, x1, y1):
    return db.Region(db.Box(x0, y0, x1, y1))


# --- roles ------------------------------------------------------------------------------------------------------------

def test_layers_get_the_quantum_pdk_roles():
    assert rl.role_key(1, 0) == '1/0'
    assert rl.role_key(1, 1) == '1/1'
    assert rl.role_key(77, 0) == 'helper:77/0'
    assert rl.role_of_key('1/1') == 'cut' and rl.role_of_key('1/0') == 'metal' and rl.role_of_key('helper:15/2') == 'helper'


def test_a_layer_map_changes_roles_and_can_drop_a_layer():
    m = rl.layer_map_from_roles({'7/0': 'metal', '8/0': 'cut', '9/3': 'helper', '72/0': 'ignore'})
    assert rl.role_key(7, 0, m) == '7/0'
    assert rl.role_key(8, 0, m) == '8/1'
    assert rl.role_key(9, 3, m) == 'helper:9/3'
    assert rl.role_key(72, 0, m) is None


def test_design_roles_leave_the_ground_plane_out():
    design = {'units': 'mm', 'ground': [{'layer': 1, 'polygons': [[[[0, 0], [9, 0], [9, 9], [0, 9], [0, 0]]]]}], 'shapes': [
        {'component': 'A', 'layer': 1, 'subtract': False, 'helper': False, 'element': 'pad', 'polygons': [[[[0, 0], [1, 0], [1, 1], [0, 1], [0, 0]]]]},
        {'component': 'A', 'layer': 1, 'subtract': True, 'helper': False, 'element': 'pocket', 'polygons': [[[[0, 0], [2, 0], [2, 2], [0, 2], [0, 0]]]]},
        {'component': 'B', 'layer': 77, 'subtract': False, 'helper': True, 'element': '77/1', 'polygons': [[[[0, 0], [1, 0], [1, 1], [0, 1], [0, 0]]]]}]}
    out = rl.design_roles(design)
    assert sorted(out) == ['1/0', '1/1', 'helper:77']
    assert out['1/0'].bbox() == db.Box(0, 0, 1_000_000, 1_000_000)  # 1 mm, in nanometers: the 9 mm ground is not in it
    assert sorted(rl.design_roles(design, only={'B'})) == ['helper:77']


def test_source_roles_flatten_the_hierarchy_and_scale_to_one_nanometer():
    layout = db.Layout()
    layout.dbu = 0.0005
    top, sub = layout.create_cell('TOP'), layout.create_cell('SUB')
    sub.shapes(layout.layer(1, 0)).insert(db.Box(0, 0, 2000, 1000))  # 1000 x 500 nm in file units of 0.5 nm
    top.insert(db.CellInstArray(sub.cell_index(), db.Trans(4000, 0)))
    out = rl.source_roles(layout, top)
    assert out['1/0'].bbox() == db.Box(2000, 0, 3000, 500)


def test_source_roles_keep_a_finer_unit_when_the_import_runs_on_it():
    layout = db.Layout()
    layout.dbu = 0.0005
    top = layout.create_cell('TOP')
    top.shapes(layout.layer(1, 0)).insert(db.Box(0, 0, 2001, 1001))
    with regionio.using_unit(regionio.unit_for_dbu(layout.dbu)):
        assert rl.source_roles(layout, top)['1/0'].bbox() == db.Box(0, 0, 2001, 1001)
        assert rl.area_um2(rl.source_roles(layout, top)['1/0']) == pytest.approx(2001 * 1001 * 0.0005 ** 2)
    assert regionio.unit_um() == 0.001  # the unit is back to the default outside


# --- compare ----------------------------------------------------------------------------------------------------------

def test_width_of_a_difference_is_its_widest_piece():
    assert compare.width_nm(box(0, 0, 10, 5000)) == 10  # a long sliver is as wide as it is wide
    assert compare.width_nm(box(0, 0, 400, 400)) in (400, 399, 401)
    assert compare.width_nm(db.Region()) == 0


def test_report_flags_roles_that_differ_by_more_than_the_tolerance():
    a = {'1/0': box(0, 0, 1000, 1000)}
    close = {'1/0': box(0, 0, 1000, 1005)}  # 5 nm taller
    far = {'1/0': box(0, 0, 1000, 1200)}
    assert compare.report(a, close, 0.02)['equivalent']
    bad = compare.report(a, far, 0.02)
    assert not bad['equivalent'] and bad['markers'] and bad['roles'][0]['extra_um2'] > 0
    assert not compare.report(a, {}, 0.02)['equivalent']  # a missing role is a difference


def test_regions_survive_the_trip_between_processes():
    r = box(0, 0, 100, 100) - box(20, 20, 40, 40)
    back = regionio.unpack(json.loads(json.dumps(regionio.pack(r))))
    assert (back ^ r).is_empty() and back.area() == r.area()


# --- custom polygons -------------------------------------------------------------------------------------------------

def test_custom_payload_is_relative_to_the_origin_and_keeps_holes():
    roles = {'1/0': box(1000, 1000, 2000, 2000) - box(1200, 1200, 1400, 1400), 'helper:77/0': box(1000, 1000, 1100, 1100)}
    shapes = imported_polygons.parse(custom_payload(roles, (1000, 1000)))
    assert {(s['layer'], s['datatype']) for s in shapes} == {(1, 0), (77, 0)}
    metal = next(s for s in shapes if s['layer'] == 1)
    rings = metal['polygons'][0]
    assert len(rings) == 2  # hull + hole
    xs = [p[0] for p in rings[0]]
    assert min(xs) == 0.0 and max(xs) == 1.0  # micrometers, relative to the origin


def test_a_bad_shapes_text_is_a_value_error():
    with pytest.raises(ValueError):
        imported_polygons.parse('{nope')
    with pytest.raises(ValueError):
        imported_polygons.parse(json.dumps({'shapes': [{'role': 'x', 'polygons': []}]}))


# --- deconstruction --------------------------------------------------------------------------------------------------

def _hierarchical(path):
    layout = db.Layout()
    layout.dbu = 0.001
    top, wrap = layout.create_cell('TOP'), layout.create_cell('WRAP')
    pad, line = layout.create_cell('pad_a1b2c3d4_7'), layout.create_cell('line')
    pad.shapes(layout.layer(1, 0)).insert(db.Box(-100000, -100000, 100000, 100000))
    pad.shapes(layout.layer(1, 1)).insert(db.Box(-120000, -120000, 120000, 120000))
    line.shapes(layout.layer(1, 0)).insert(db.Box(0, 0, 300000, 10000))
    top.insert(db.CellInstArray(wrap.cell_index(), db.Trans(0, 0)))
    wrap.insert(db.CellInstArray(pad.cell_index(), db.Trans(0, 0)))
    wrap.insert(db.CellInstArray(pad.cell_index(), db.Trans(1, False, 500000, 0)))
    wrap.insert(db.CellInstArray(line.cell_index(), db.Trans(900000, 0)))
    layout.write(str(path))


def test_instances_become_pieces_with_their_cleaned_cell_name(tmp_path):
    _hierarchical(tmp_path / 'h.gds')
    src = deconstruct.open_source(str(tmp_path / 'h.gds'))
    pieces = deconstruct.pieces(src)
    assert [p['kind'] for p in pieces] == ['instance'] * 3
    assert [p['hint'] for p in pieces] == ['pad', 'pad', 'line']
    assert sorted(pieces[0]['roles']) == ['1/0', '1/1']
    info = deconstruct.analyze(src)
    assert info['unwrapped_to'] == 'WRAP' and info['instances'] == 3
    assert [l['key'] for l in info['layers']] == ['1/0', '1/1']


def test_flat_geometry_is_grouped_by_touching(tmp_path):
    layout = db.Layout()
    top = layout.create_cell('TOP')
    m = layout.layer(1, 0)
    top.shapes(m).insert(db.Box(0, 0, 1000, 1000))
    top.shapes(m).insert(db.Box(1000, 0, 2000, 1000))   # shares an edge: same piece
    top.shapes(m).insert(db.Box(5000, 0, 6000, 1000))   # apart: another piece
    top.shapes(layout.layer(1, 1)).insert(db.Box(-100, -100, 2100, 1100))  # a cut-out around the first two
    layout.write(str(tmp_path / 'f.gds'))
    pieces = deconstruct.pieces(deconstruct.open_source(str(tmp_path / 'f.gds')))
    assert len(pieces) == 2 and all(p['kind'] == 'shapes' for p in pieces)
    assert sorted(len(p['roles']) for p in pieces) == [1, 2]


def test_necks_separate_a_thin_line_from_a_wide_body():
    body = box(0, 0, 100000, 100000)
    line = box(100000, 45000, 400000, 55000)  # 10 um wide, leaves the body
    parts = deconstruct.split_necks({'1/0': body + line}, thin_nm=20000)
    areas = sorted(rl.total_area(p) for p in parts)
    assert len(parts) == 2
    assert 2500 < areas[0] < 3100 and 9900 < areas[1] < 10300  # the line (200 x 10 um, a little given to the body) and the body


def test_a_missing_file_says_so(tmp_path):
    with pytest.raises(deconstruct.GdsImportError):
        deconstruct.open_source(str(tmp_path / 'nope.gds'))


# --- the matcher, on a fake engine ------------------------------------------------------------------------------------

class BarEngine:
    """One component, 'bar' (length, width), a metal rectangle with its lower left corner at the origin; rotation turns
    it about the origin by quarter turns, mirror flips y first. A second, 'blob', is a square (side)."""

    def library(self):
        return [{'name': 'bar', 'category': 'x', 'doc': '', 'params': [
                    {'name': 'length', 'type': 'number', 'default': 100.0}, {'name': 'width', 'type': 'number', 'default': 10.0}]},
                {'name': 'blob', 'category': 'x', 'doc': '', 'params': [{'name': 'side', 'type': 'number', 'default': 50.0}]}]

    def build(self, doc):
        inst = doc['instances'][0]
        p = inst['params']
        if inst['component'] == 'bar':
            w, h = p.get('length', 100.0), p.get('width', 10.0)
        else:
            w = h = p.get('side', 50.0)
        pts = [(0, 0), (w, 0), (w, h), (0, h)]
        if inst['mirror']:
            pts = [(x, -y) for x, y in pts]
        for _ in range(int(inst['rotation']) // 90):
            pts = [(-y, x) for x, y in pts]
        pts = [((x + inst['x'] * 1000) / 1000.0, (y + inst['y'] * 1000) / 1000.0) for x, y in pts]
        ring = [list(q) for q in pts] + [list(pts[0])]
        return {'errors': {}, 'instances': {'X': {'ports': []}},
                'design': {'units': 'mm', 'shapes': [{'component': 'X', 'layer': 1, 'subtract': False, 'helper': False,
                                                      'element': 'bar', 'polygons': [[ring]]}], 'ground': []}}


def target(x0, y0, x1, y1):
    return {'1/0': box(x0, y0, x1, y1)}


def test_matcher_finds_the_component_its_size_and_its_place():
    m = Matcher(BarEngine(), 'gdswell')
    res = m.match(target(100000, 50000, 100000 + 300000, 50000 + 24000))
    assert res['component'] == 'bar' and res['exact']
    assert res['params'] == {'length': 300.0, 'width': 24.0}
    assert res['rotation'] == 0 and not res['mirror']


def test_matcher_finds_a_turned_component():
    m = Matcher(BarEngine(), 'gdswell')
    res = m.match(target(0, 0, 8000, 250000))  # a bar standing up
    assert res['component'] == 'bar' and res['exact']
    assert res['rotation'] in (90, 270) and res['params'] == {'length': 250.0, 'width': 8.0}


def test_matcher_finds_a_square_whichever_component_makes_one():
    m = Matcher(BarEngine(), 'gdswell')
    res = m.match(target(0, 0, 70000, 70000))
    assert res['exact'] and (res['params'] in ({'side': 70.0}, {'length': 70.0, 'width': 70.0}))


def test_matcher_reports_a_shape_it_cannot_make_as_rejected():
    m = Matcher(BarEngine(), 'gdswell')
    lshape = {'1/0': box(0, 0, 100000, 20000) + box(0, 0, 20000, 100000)}
    res = m.match(lshape)
    assert res is None or res.get('rejected')


def test_matcher_does_not_mirror_for_tools_that_cannot():
    assert not Matcher(BarEngine(), 'metal').mirror and Matcher(BarEngine(), 'gdswell').mirror
