"""Reading a GDS file for the import, and the coarse pictures used to rank components (services/gds_import/deconstruct.py,
raster.py) - the edges test_gds_import_core.py leaves open.

deconstruct.open_source(path, top=None): reads the file; ``top`` picks a cell by name, otherwise the top cell (the
largest when there are several). A file that cannot be read, a cell that is not there and a file without cells are
GdsImportError with a message for the user. analyze() states the file's unit when it is finer than the import's default 1 nm (the import keeps it).
pieces() refuses a top cell with more than MAX_INSTANCES instances (too many to recognize one by one).

raster: plane(region, box, n) is an n x n boolean picture of a region over a box (even-odd fill, row 0 at the bottom);
similarity(a, b) counts a pixel as shared when the other picture has one within a pixel, 1.0 for two empty pictures;
iou is the plain intersection over union.
"""
import klayout.db as db
import numpy as np
import pytest

from backend.services.gds_import import deconstruct, raster


def write(path, cells, dbu=0.001):
    """cells: {name: [box]} on layer 1/0; the first is placed in nothing (a top cell)."""
    layout = db.Layout()
    layout.dbu = dbu
    for name, boxes in cells.items():
        c = layout.create_cell(name)
        for b in boxes:
            c.shapes(layout.layer(1, 0)).insert(db.Box(*b))
    layout.write(str(path))
    return str(path)


# --- open_source ------------------------------------------------------------------------------------------------------

def test_a_file_that_is_not_gds_cannot_be_read(tmp_path):
    bad = tmp_path / 'bad.gds'
    bad.write_bytes(b'not a gds file at all')
    with pytest.raises(deconstruct.GdsImportError, match='Could not read'):
        deconstruct.open_source(str(bad))


def test_a_named_top_cell_must_exist(tmp_path):
    path = write(tmp_path / 'a.gds', {'TOP': [(0, 0, 10, 10)]})
    assert deconstruct.open_source(path, 'TOP').cell.name == 'TOP'
    with pytest.raises(deconstruct.GdsImportError, match="No cell 'OTHER'"):
        deconstruct.open_source(path, 'OTHER')


def test_of_several_top_cells_the_largest_is_taken(tmp_path):
    path = write(tmp_path / 'a.gds', {'SMALL': [(0, 0, 10, 10)], 'BIG': [(0, 0, 1000, 1000)]})
    assert deconstruct.open_source(path).cell.name == 'BIG'


def test_a_file_without_cells_says_so(tmp_path):
    layout = db.Layout()
    path = tmp_path / 'empty.gds'
    layout.write(str(path))
    with pytest.raises(deconstruct.GdsImportError, match='has no cells'):
        deconstruct.open_source(str(path))


def test_a_grid_finer_than_a_nanometer_is_kept_and_noted(tmp_path):
    src = deconstruct.open_source(write(tmp_path / 'f.gds', {'T': [(0, 0, 10, 11)]}, dbu=0.0005))
    fine = deconstruct.analyze(src)
    assert fine['grid_note'] == 'The file uses a 0.5 nm grid, which the import keeps.'
    assert src.unit_um == 0.0005 and fine['bbox'] == [0, 0, 0.005, 0.0055]
    assert fine['layers'][0]['bbox'] == [0, 0, 0.005, 0.0055]  # half-nanometer coordinates are not rounded to 1 nm
    plain = deconstruct.analyze(deconstruct.open_source(write(tmp_path / 'p.gds', {'T': [(0, 0, 10, 10)]})))
    assert plain['grid_note'] is None
    coarse = deconstruct.open_source(write(tmp_path / 'c.gds', {'T': [(0, 0, 10, 10)]}, dbu=0.005))
    assert coarse.unit_um == 0.001 and deconstruct.analyze(coarse)['grid_note'] is None  # coarser files import on 1 nm


def test_too_many_instances_are_refused(tmp_path, monkeypatch):
    layout = db.Layout()
    top, leaf = layout.create_cell('TOP'), layout.create_cell('LEAF')
    leaf.shapes(layout.layer(1, 0)).insert(db.Box(0, 0, 10, 10))
    for i in range(4):
        top.insert(db.CellInstArray(leaf.cell_index(), db.Trans(i * 100, 0)))
    layout.write(str(tmp_path / 'many.gds'))
    monkeypatch.setattr(deconstruct, 'MAX_INSTANCES', 3)
    with pytest.raises(deconstruct.GdsImportError, match=r'4 instances in the top cell: too many .* \(the limit is 3\)'):
        deconstruct.pieces(deconstruct.open_source(str(tmp_path / 'many.gds')))


@pytest.mark.parametrize('name, clean', [('double_pad_transmon_a1b2c3_4', 'double_pad_transmon'), ('pad$3', 'pad'),
                                         ('12', '12'), ('launch_pad', 'launch_pad'), ('x_deadbeef', 'x')])
def test_cell_names_lose_the_hashes_and_counters_tools_add(name, clean):
    assert deconstruct._clean(name) == clean


# --- raster -----------------------------------------------------------------------------------------------------------

def test_the_picture_of_a_region_fills_the_cells_it_covers():
    box = db.Box(0, 0, 400, 400)
    left_half = raster.plane(db.Region(db.Box(0, 0, 200, 400)), box, n=4)
    assert left_half.tolist() == [[True, True, False, False]] * 4


def test_a_hole_is_left_empty():
    ring = db.Region(db.Box(0, 0, 300, 300)) - db.Region(db.Box(100, 100, 200, 200))
    pic = raster.plane(ring, db.Box(0, 0, 300, 300), n=3)
    assert pic.tolist() == [[True, True, True], [True, False, True], [True, True, True]]


def test_an_empty_region_or_box_gives_an_empty_picture():
    assert not raster.plane(db.Region(), db.Box(0, 0, 10, 10), n=4).any()
    assert not raster.plane(db.Region(db.Box(0, 0, 10, 10)), db.Box(0, 0, 0, 10), n=4).any()


def test_roles_missing_from_a_stack_are_empty_planes():
    s = raster.stack({'1/0': db.Region(db.Box(0, 0, 10, 10))}, db.Box(0, 0, 10, 10), ['1/0', '1/1'], n=2)
    assert s.shape == (2, 2, 2) and s[0].all() and not s[1].any()


def test_iou_and_similarity():
    a = np.zeros((4, 4), bool)
    b = np.zeros((4, 4), bool)
    assert raster.iou(a, b) == 1.0 and raster.similarity(a, b) == 1.0  # nothing on either side: the same
    a[1, 1] = True
    b[1, 2] = True  # one pixel apart
    assert raster.iou(a, b) == 0.0
    assert raster.similarity(a, b) == 1.0  # within a pixel counts as shared
    b[1, 2], b[3, 3] = False, True
    assert raster.similarity(a, b) == 0.0


def test_orientations_turn_then_mirror_like_klayout():
    roles = {'1/0': db.Region(db.Box(0, 0, 100, 10))}
    turned = raster.oriented(roles, 90, False)['1/0'].bbox()
    assert turned == db.Box(-10, 0, 0, 100)
    flipped = raster.oriented(roles, 0, True)['1/0'].bbox()
    assert flipped == db.Box(0, -10, 100, 0)
    assert len(raster.ORIENTATIONS) == 8
