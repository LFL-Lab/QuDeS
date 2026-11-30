"""The design-like input made from a GDS cell (``services/gds_source``), on small layouts written here."""
from __future__ import annotations

import klayout.db as db
import pytest

from backend.services import gds_source
from backend.services.qcap import geometry


def _layout():
    layout = db.Layout()
    layout.dbu = 0.001
    return layout, layout.create_cell('TOP')


def _box(cell, layout, key, x0, y0, x1, y1):
    layer, datatype = (int(v) for v in key.split('/'))
    cell.shapes(layout.layer(layer, datatype)).insert(db.DBox(x0, y0, x1, y1))


def _cut(cell, layout, key, outer, *islands):
    """A cut-out on layer `key`: the box `outer` (x0, y0, x1, y1) minus the boxes `islands`, so the islands stay metal."""
    region = db.Region(db.DBox(*outer).to_itype(layout.dbu))
    for box in islands:
        region -= db.Region(db.DBox(*box).to_itype(layout.dbu))
    layer, datatype = (int(v) for v in key.split('/'))
    cell.shapes(layout.layer(layer, datatype)).insert(region)


def pads_layout():
    """A 1000 x 600 um ground (1/0) whose cut-out (1/1) frees two pads, and a marker on 20/0 outside the ground.

    The cut-outs are subtracted from the Metal layers, so the cut-out is the etched gap around the pads and the pads
    are the ground metal left standing inside it.
    """
    layout, cell = _layout()
    _box(cell, layout, '1/0', 0, 0, 1000, 600)
    _cut(cell, layout, '1/1', (300, 200, 700, 400), (320, 220, 480, 380), (520, 250, 680, 350))
    _box(cell, layout, '20/0', 1020, 100, 1060, 110)
    return layout, cell


def test_layer_table_gives_the_default_roles_of_the_import_dialog():
    layout, cell = pads_layout()
    table = gds_source.layer_table(layout, cell)
    by_key = {row['key']: row for row in table['layers']}
    assert by_key['1/0']['role'] == 'metal' and by_key['1/1']['role'] == 'cut' and by_key['20/0']['role'] == 'ignore'
    assert table['roles'] == {'metal': 'Metal', 'cut': 'Cut-out', 'ignore': 'Ignore'}
    assert by_key['1/1']['area_um2'] == pytest.approx(400 * 200 - 160 * 160 - 160 * 100)
    assert table['bbox'] == [0.0, 0.0, 1060.0, 600.0]


def test_a_given_role_replaces_the_default():
    layout, cell = pads_layout()
    rows = gds_source.layer_table(layout, cell, {'20/0': 'metal'})['layers']
    assert {r['key']: r['role'] for r in rows}['20/0'] == 'metal'
    with pytest.raises(gds_source.GdsSourceError, match='not one of'):
        gds_source.layer_table(layout, cell, {'20/0': 'banana'})


def test_cut_out_is_subtracted_and_bodies_are_the_nets():
    layout, cell = pads_layout()
    result = gds_source.build(layout, cell)
    assert [b.name for b in result.bodies] == ['ground', 'body_1', 'body_2']
    ground, a, b = result.bodies
    assert ground.ground and not a.ground and not b.ground
    assert ground.area_um2 == pytest.approx(1000 * 600 - 400 * 200)
    assert a.area_um2 == pytest.approx(160 * 160) and b.area_um2 == pytest.approx(160 * 100)  # body_1 is the larger
    # The cut-out is a hole of the ground.
    assert len(ground.polygons) == 1 and len(ground.polygons[0]) == 2


def test_design_has_the_shape_the_modules_read():
    layout, cell = pads_layout()
    design = gds_source.build(layout, cell).design
    assert design['units'] == 'um'
    assert [g['chip'] for g in design['ground']] == [''] and design['ground'][0]['layer'] == 1
    assert [s['component'] for s in design['shapes']] == ['body_1', 'body_2']
    assert all(s['element'] == 'metal' and not s['helper'] and not s['subtract'] for s in design['shapes'])
    assert [c['name'] for c in design['components']] == ['body_1', 'body_2']
    ring = design['shapes'][0]['polygons'][0][0]
    assert ring[0] == ring[-1] and len(ring) >= 4


def test_qcap_geometry_reads_the_design():
    layout, cell = pads_layout()
    design = gds_source.build(layout, cell).design
    prob = geometry.problem(design, ['body_1', 'body_2'], margin_um=50.0)
    assert prob.nets == ['ground', 'body_1', 'body_2']
    assert [c.selected for c in prob.conductors] == [False, True, True]
    assert prob.stack.eps_lo == pytest.approx(11.45)


def test_roles_change_what_is_metal():
    layout, cell = pads_layout()
    # Without the cut-out the pads sit inside the ground and are one body with it.
    assert [b.name for b in gds_source.build(layout, cell, {'1/1': 'ignore'}).bodies] == ['ground']
    # The marker layer set to Metal is a body of its own (and the metal's box grows to hold it).
    marked = gds_source.build(layout, cell, {'20/0': 'metal'})
    assert [b.name for b in marked.bodies] == ['ground', 'body_1', 'body_2', 'body_3']
    assert marked.bodies[-1].area_um2 == pytest.approx(40 * 10)
    with pytest.raises(gds_source.GdsSourceError, match='No layer is set to Metal'):
        gds_source.build(layout, cell, {'1/0': 'ignore'})


def test_a_cut_out_that_removes_all_metal_is_refused():
    layout, cell = _layout()
    _box(cell, layout, '1/0', 0, 0, 100, 100)
    _box(cell, layout, '1/1', -10, -10, 110, 110)
    with pytest.raises(gds_source.GdsSourceError, match='remove all'):
        gds_source.build(layout, cell)


def test_touching_pieces_are_one_body_and_separate_ones_are_two():
    layout, cell = _layout()
    _box(cell, layout, '1/0', 0, 0, 1000, 600)  # ground
    # Two rectangles sharing an edge are one body; two 2 um apart are two.
    _cut(cell, layout, '1/1', (100, 100, 900, 500), (200, 200, 400, 300), (500, 200, 600, 300), (602, 200, 702, 300))
    result = gds_source.build(layout, cell)
    assert [round(b.area_um2) for b in result.bodies[1:]] == [20000, 10000, 10000]


def test_ground_is_the_largest_body_that_reaches_the_edge():
    layout, cell = _layout()
    _box(cell, layout, '1/0', 0, 0, 200, 600)  # reaches the edge, the smaller one
    _box(cell, layout, '1/0', 300, 100, 1000, 500)  # larger, and it reaches the right edge too
    _box(cell, layout, '1/0', 400, 520, 900, 590)  # reaches no edge
    result = gds_source.build(layout, cell)
    assert result.ground.area_um2 == pytest.approx(700 * 400)
    assert result.notes == []
    # A bigger body in the middle that touches no edge is not the ground.
    layout, cell = _layout()
    _box(cell, layout, '1/0', 0, 0, 100, 600)
    _box(cell, layout, '1/0', 900, 0, 1000, 600)
    _box(cell, layout, '1/0', 200, 100, 800, 500)
    result = gds_source.build(layout, cell)
    assert result.ground.area_um2 == pytest.approx(100 * 600)
    assert [round(b.area_um2) for b in result.bodies[1:]] == [240000, 60000]
    assert result.notes == []


def test_without_a_body_at_the_edge_the_largest_is_the_ground_with_a_note():
    layout, cell = _layout()
    _box(cell, layout, '1/0', 0, 0, 1000, 600)
    _box(cell, layout, '1/1', 0, 0, 1000, 20)  # cut-outs through the three edges leave the metal inside its box
    _box(cell, layout, '1/1', 0, 580, 1000, 600)
    _box(cell, layout, '1/1', 0, 0, 20, 600)
    _box(cell, layout, '1/1', 980, 0, 1000, 600)
    _box(cell, layout, '1/0', 400, 200, 500, 300)
    result = gds_source.build(layout, cell)
    assert result.ground.name == 'ground' and len(result.notes) == 1 and 'largest body' in result.notes[0]
    assert result.ground.area_um2 == pytest.approx(960 * 560)


def test_strips_running_into_the_ground_are_split_off():
    layout, cell = _layout()
    _box(cell, layout, '1/0', 0, 0, 1000, 600)
    # A CPW 12 um wide with 7 um gaps, shorted at its right end: the trace is part of the ground body.
    _cut(cell, layout, '1/1', (100, 300 - 6 - 7, 800, 300 + 6 + 7), (100 + 7, 300 - 6, 800, 300 + 6))
    whole = gds_source.build(layout, cell)
    assert [b.name for b in whole.bodies] == ['ground']
    split = gds_source.build(layout, cell, strip_um=30.0)
    assert [b.name for b in split.bodies] == ['ground', 'strip_1']
    strip = split.bodies[1]
    assert strip.kind == 'strip'
    assert strip.area_um2 == pytest.approx(12 * (800 - 107), rel=0.01)
    assert split.ground.area_um2 + strip.area_um2 == pytest.approx(whole.ground.area_um2, rel=1e-9)
    assert [s['component'] for s in split.design['shapes']] == ['strip_1']


def test_a_bump_of_the_ground_smaller_than_a_strip_is_not_split_off():
    layout, cell = _layout()
    _box(cell, layout, '1/0', 0, 0, 1000, 600)
    _box(cell, layout, '1/0', 480, 600, 490, 620)  # 10 x 20 um, area 200 um2 against the 900 um2 minimum of a 30 um strip
    split = gds_source.build(layout, cell, strip_um=30.0)
    assert [b.name for b in split.bodies] == ['ground']
    assert split.ground.area_um2 == pytest.approx(1000 * 600 + 200)


def test_the_helper_role_is_read_as_ignore():
    layout, cell = pads_layout()
    assert gds_source._checked_roles({'20/0': 'helper'}) == {'20/0': 'ignore'}
    helped = gds_source.build(layout, cell, {'20/0': 'helper'})
    default = gds_source.build(layout, cell)
    assert [b.name for b in helped.bodies] == [b.name for b in default.bodies]
