"""GDS 4 Fab's GDS grid (services/gdsfab.py): shown with the document, set by the page, applied on save (a coarse snap,
then the fine step as the database unit) and kept in the sidecar."""
import json

import klayout.db as db
import pytest

from backend.services import gdsfab


def test_gds4fab_shows_the_grid_and_a_save_applies_the_two_step_snap(tmp_path):
    doc = gdsfab.new('TOP', 0.001)
    top = doc.layout.cell('TOP')
    top.shapes(doc.layout.layer(1, 0)).insert(db.Box(0, 0, 10_003, 5_002))
    assert doc.describe()['grid_um'] == [0.001]  # the layout's own unit
    assert doc.grid_set([0.005, 0.001]) == [0.005, 0.001] and doc.dirty
    path = doc.save(tmp_path / 'chip.gds')
    back = db.Layout()
    back.read(str(path))
    assert back.dbu == pytest.approx(0.001)
    box = db.Region(back.top_cell().begin_shapes_rec(back.layer(1, 0))).bbox()
    assert (box.right, box.top) == (10_005, 5_000)  # 10.003 -> 10.005 and 5.002 -> 5.0 on 5 nm
    side = json.loads((tmp_path / 'chip.gds.gds4fab.json').read_text(encoding='utf-8'))
    assert side['gds_grid_um'] == [0.005, 0.001]
    again = gdsfab.open_file(path)
    assert again.describe()['grid_um'] == [0.005, 0.001] and not again.dirty


def test_gds4fab_moves_to_a_finer_unit_and_refuses_a_grid_that_does_not_fit(tmp_path):
    doc = gdsfab.new('TOP', 0.001)
    doc.layout.cell('TOP').shapes(doc.layout.layer(1, 0)).insert(db.Box(0, 0, 1_001, 1_001))
    doc.grid_set([0.0005])
    back = db.Layout()
    back.read(str(doc.save(tmp_path / 'fine.gds')))
    assert back.dbu == pytest.approx(0.0005)
    assert db.Region(back.top_cell().begin_shapes_rec(back.layer(1, 0))).bbox().right == 2_002  # same 1.001 um
    with pytest.raises(gdsfab.GdsError, match='whole multiple'):
        doc.grid_set([0.005, 0.002])
    with pytest.raises(gdsfab.GdsError, match='whole multiple of the other'):
        gdsfab.new('T', 0.001).grid_set([0.0007])
    assert doc.grid_set(None) == [0.0005]  # cleared: the layout's own unit
