"""services/gdsfab.py: Undo gives back exactly the shapes there were, also for a polygon of more than 8000 corners
(KLayout's GDS writer splits those), and Save keeps such a polygon whole."""
import math

import klayout.db as db

from backend.services import gdsfab


def _big_polygon_doc(tmp_path, corners=9000):
    lay = db.Layout()
    lay.dbu = 0.001
    top = lay.create_cell('TOP')
    li = lay.layer(1, 0)
    pts = [db.Point(int(1e6 * math.cos(2 * math.pi * k / corners)), int(1e6 * math.sin(2 * math.pi * k / corners)))
           for k in range(corners)]
    top.shapes(li).insert(db.Polygon(pts))
    p = tmp_path / 'big.gds'
    opts = db.SaveLayoutOptions()
    opts.gds2_max_vertex_count = 8191
    lay.write(str(p), opts)
    return p


def test_undo_gives_back_the_same_shapes(tmp_path):
    p = _big_polygon_doc(tmp_path, corners=8100)  # one polygon, over KLayout's default of 8000 corners
    d = gdsfab.open_file(str(p))
    count = lambda: {l['key']: l['shapes'] for l in d.layers()}
    assert count() == {'1/0': 1}
    d.draw('TOP', '1/0', 'box', [[0, 0], [10, 10]])
    assert count() == {'1/0': 2}
    assert d.undo() and count() == {'1/0': 1}
    assert d.redo() and count() == {'1/0': 2}


def test_save_keeps_a_polygon_of_up_to_8191_corners_whole(tmp_path):
    p = _big_polygon_doc(tmp_path, corners=8100)
    d = gdsfab.open_file(str(p))
    out = d.save(str(tmp_path / 'saved.gds'))
    back = db.Layout()
    back.read(str(out))
    assert back.top_cell().shapes(back.layer(1, 0)).size() == 1
