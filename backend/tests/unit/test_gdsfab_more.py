"""GDS 4 Fab engine (services/gdsfab.py) - the refusals and edge cases test_gdsfab.py does not reach.

- A view lists at most MAX_SHAPES shapes, counting the geometry drawn inside child cells for context too, and says
  when it was cut. Only boxes, polygons, paths and texts are drawn; other shape types are left out.
- Layer operations on a layer that does not exist, a selection naming a vanished instance or an unknown layer, an empty
  name for a cell, a rotation that is not a multiple of 90 degrees and a chip-edge layer with nothing on it in the
  cell are refused with a message.
- Deleting or moving an empty selection does nothing (and changes nothing to undo); copying an instance places a
  transformed copy and keeps the original.
"""
import klayout.db as db
import pytest

from backend.services import gdsfab
from backend.services.gdsfab import GdsError


@pytest.fixture
def doc():
    d = gdsfab.new('TOP')
    d.draw('TOP', '1/0', 'box', [[0, 0], [10, 10]])
    d.cell_add('PAD')
    d.draw('PAD', '1/0', 'box', [[0, 0], [2, 2]])
    d.instance_add('TOP', 'PAD', x=30, y=0)
    d._undo.clear()
    d.dirty = False
    yield d
    gdsfab.close(d.id)


def test_context_geometry_counts_towards_the_view_limit(doc, monkeypatch):
    assert doc.view('TOP')['truncated'] is False and len(doc.view('TOP')['context']['1/0']) == 1
    monkeypatch.setattr(gdsfab, 'MAX_SHAPES', 1)  # the TOP box uses it up; the pad inside the instance is cut
    v = doc.view('TOP')
    assert v['truncated'] is True and len(v['shapes']['1/0']) == 1 and 'context' in v and v['context'] == {}


def test_only_drawable_shapes_become_view_shapes(doc):
    cell = doc.cell('TOP')
    edge = cell.shapes(doc.layout.layer(1, 0)).insert(db.Edge(0, 0, 100, 100))
    assert doc._shape_json(0, edge) is None
    text = cell.shapes(doc.layout.layer(1, 0)).insert(db.Text('Q1', db.Trans(db.Point(5000, 6000))))
    assert doc._shape_json(1, text) == {'i': 1, 'k': 'text', 'text': 'Q1', 'x': 5.0, 'y': 6.0, 'size': 0.0}


@pytest.mark.parametrize('call', [
    lambda d: d.layer_meta('9/9', name='x'),
    lambda d: d.layer_renumber('9/9', 3, 0),
])
def test_layer_operations_need_an_existing_layer(doc, call):
    with pytest.raises(GdsError, match='There is no layer 9/9'):
        call(doc)


def test_a_selection_naming_a_vanished_instance_or_unknown_layer_is_refused(doc):
    with pytest.raises(GdsError, match='That instance no longer exists'):
        doc.delete('TOP', [{'inst': 5}])
    with pytest.raises(GdsError, match='There is no layer 7/7'):
        doc.transform('TOP', [{'layer': '7/7', 'i': 0}], dx=1)


def test_an_empty_selection_changes_nothing(doc):
    assert doc.delete('TOP', []) == 0
    assert doc.transform('TOP', [], dx=5) == 0
    assert doc.dirty is False and doc.undo() is False


def test_copying_an_instance_keeps_the_original(doc):
    doc.transform('TOP', [{'inst': 0}], dx=0, dy=20, copy=True)
    insts = doc.view('TOP')['instances']
    assert sorted((i['x'], i['y']) for i in insts) == [(30.0, 0.0), (30.0, 20.0)]


def test_cells_need_a_name(doc):
    with pytest.raises(GdsError, match='A cell needs a name'):
        doc.cell_add('   ')
    with pytest.raises(GdsError, match='A cell needs a name'):
        doc.cell_rename('PAD', '')


def test_instances_turn_by_quarter_turns_only(doc):
    with pytest.raises(GdsError, match='Rotation must be a multiple of 90 degrees'):
        doc.instance_add('TOP', 'PAD', rot=45)


def test_a_corner_cutout_needs_the_chip_edge_drawn_in_that_cell(doc):
    doc.cell_add('OTHER')
    doc.draw('OTHER', '90/0', 'box', [[-5, -5], [5, 5]])  # the layer exists, but nothing on it is in TOP
    with pytest.raises(GdsError, match='There is nothing on 90/0 in TOP: draw the chip edge first'):
        doc.corner_cutout('TOP', '90/0', ['1/0'], 150, 80, corner='upper-left')
