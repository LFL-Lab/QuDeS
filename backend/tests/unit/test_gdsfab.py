"""GDS 4 Fab engine (services/gdsfab.py): layers and their metadata, booleans, selecting / moving / deleting shapes,
drawing, cells and instances (and refusing a loop), undo, and saving with the sidecar + .lyp."""
import json

import klayout.db as db
import pytest

from backend.services import gdsfab
from backend.services.gdsfab import GdsError


@pytest.fixture
def doc():
    d = gdsfab.new('TOP')
    d.draw('TOP', '1/0', 'box', [[0, 0], [10, 10]])
    d.draw('TOP', '2/0', 'box', [[5, 5], [15, 15]])
    d._undo.clear()
    d.dirty = False
    yield d
    gdsfab.close(d.id)


def area(d, key, cell='TOP'):
    return sum(_poly_area(s['hull']) - sum(_poly_area(h) for h in s['holes']) for s in d.view(cell)['shapes'].get(key, []))


def _poly_area(pts):
    return abs(sum(a[0] * b[1] - b[0] * a[1] for a, b in zip(pts, pts[1:] + pts[:1]))) / 2


def test_new_layout_has_a_top_cell_and_the_drawn_layers(doc):
    d = doc.describe()
    assert d['top_cells'] == ['TOP'] and d['dbu'] == 0.001
    assert [(l['key'], l['shapes']) for l in d['layers']] == [('1/0', 1), ('2/0', 1)]
    assert all(l['color'].startswith('#') for l in d['layers'])


def test_add_and_delete_layers(doc):
    assert doc.layer_add(3, 0, name='Nb') == '3/0'
    assert doc.describe()['layers'][-1]['name'] == 'Nb'  # an empty layer is listed
    with pytest.raises(GdsError, match='already exists'):
        doc.layer_add(3, 0)
    assert doc.layer_delete('1/0') == 1  # its shape goes with it
    assert [l['key'] for l in doc.describe()['layers']] == ['2/0', '3/0']
    assert doc.view('TOP')['shapes'].get('1/0') is None
    with pytest.raises(GdsError, match='no layer'):
        doc.layer_delete('9/9')


def test_layer_metadata_is_kept_and_validated(doc):
    doc.layer_meta('1/0', name='Metal', description='base metal', purpose='drawing', material='Al', thickness='0.1',
                   extra={'etch': 'dry'})
    m = doc.describe()['layers'][0]
    assert (m['name'], m['material'], m['thickness'], m['extra']) == ('Metal', 'Al', 0.1, {'etch': 'dry'})
    with pytest.raises(GdsError, match='Unknown layer metadata'):
        doc.layer_meta('1/0', colour='red')
    with pytest.raises(GdsError, match='Thickness'):
        doc.layer_meta('1/0', thickness='thick')
    with pytest.raises(GdsError, match='key/value'):
        doc.layer_meta('1/0', extra=['x'])


def test_renumber_a_layer_moves_shapes_and_metadata(doc):
    doc.layer_meta('1/0', name='Metal')
    assert doc.layer_renumber('1/0', 7, 1) == '7/1'
    layers = {l['key']: l for l in doc.describe()['layers']}
    assert layers['7/1']['name'] == 'Metal' and layers['7/1']['shapes'] == 1 and '1/0' not in layers
    with pytest.raises(GdsError, match='already exists'):
        doc.layer_renumber('7/1', 2, 0)


@pytest.mark.parametrize('op,expected', [('and', 25), ('or', 175), ('xor', 150), ('not', 75)])
def test_boolean_between_two_layers(doc, op, expected):
    assert doc.boolean('TOP', '1/0', '2/0', op, '3/0') >= 1
    assert area(doc, '3/0') == pytest.approx(expected)
    assert area(doc, '1/0') == pytest.approx(100)  # the inputs are untouched


def test_boolean_size_and_merge_and_replace(doc):
    doc.boolean('TOP', '1/0', None, 'size', '3/0', amount=1)
    assert area(doc, '3/0') == pytest.approx(144)
    doc.boolean('TOP', '1/0', None, 'size', '3/0', amount=-1)  # replaces the layer by default
    assert area(doc, '3/0') == pytest.approx(64)
    doc.boolean('TOP', '2/0', None, 'merge', '3/0', replace=False)  # adds
    assert area(doc, '3/0') == pytest.approx(64 + 100)


def test_boolean_may_write_into_one_of_its_inputs(doc):
    doc.boolean('TOP', '1/0', '2/0', 'not', '1/0')
    assert area(doc, '1/0') == pytest.approx(75)


def test_boolean_errors(doc):
    with pytest.raises(GdsError, match='Unknown operation'):
        doc.boolean('TOP', '1/0', '2/0', 'nand', '3/0')
    with pytest.raises(GdsError, match='second layer'):
        doc.boolean('TOP', '1/0', None, 'and', '3/0')
    with pytest.raises(GdsError, match='no layer'):
        doc.boolean('TOP', '8/0', '2/0', 'and', '3/0')


def test_boolean_sees_through_the_hierarchy(doc):
    doc.cell_add('SUB')
    doc.draw('SUB', '1/0', 'box', [[0, 0], [4, 4]])
    doc.instance_add('TOP', 'SUB', x=20, y=0)
    doc.boolean('TOP', '1/0', None, 'merge', '15/0')
    assert area(doc, '15/0') == pytest.approx(100 + 16)


def test_move_selected_shapes_only(doc):
    doc.draw('TOP', '1/0', 'box', [[20, 0], [30, 10]])
    assert doc.transform('TOP', [{'layer': '1/0', 'i': 1}], dx=5, dy=2) == 1
    boxes = [s['hull'][0] for s in doc.view('TOP')['shapes']['1/0']]
    assert [0.0, 0.0] in boxes and [25.0, 2.0] in boxes


def test_copy_rotate_and_mirror(doc):
    doc.transform('TOP', [{'layer': '1/0', 'i': 0}], dx=50, copy=True)
    assert len(doc.view('TOP')['shapes']['1/0']) == 2
    doc.draw('TOP', '4/0', 'box', [[0, 0], [10, 2]])
    doc.transform('TOP', [{'layer': '4/0', 'i': 0}], rot=90)  # about its own center
    xs = [p[0] for p in doc.view('TOP')['shapes']['4/0'][0]['hull']]
    assert max(xs) - min(xs) == pytest.approx(2)
    with pytest.raises(GdsError, match='90'):
        doc.transform('TOP', [{'layer': '4/0', 'i': 0}], rot=45)


def test_mirror_flips_the_selection_left_to_right_about_its_center(doc):
    doc.draw('TOP', '15/0', 'polygon', [[0, 0], [4, 0], [0, 4]])
    doc.transform('TOP', [{'layer': '15/0', 'i': 0}], mirror=True)
    hull = doc.view('TOP')['shapes']['15/0'][0]['hull']
    assert sorted(map(tuple, hull)) == [(0.0, 0.0), (4.0, 0.0), (4.0, 4.0)]


def test_mirror_and_a_quarter_turn_together_mirror_first(doc):
    doc.draw('TOP', '15/0', 'polygon', [[0, 0], [4, 0], [0, 4]])
    doc.transform('TOP', [{'layer': '15/0', 'i': 0}], mirror=True, rot=90)
    hull = doc.view('TOP')['shapes']['15/0'][0]['hull']
    assert sorted(map(tuple, hull)) == [(0.0, 4.0), (4.0, 0.0), (4.0, 4.0)]


def test_delete_shapes_and_stale_selection(doc):
    assert doc.delete('TOP', [{'layer': '1/0', 'i': 0}, {'layer': '2/0', 'i': 0}]) == 2
    assert doc.view('TOP')['shapes'] == {}
    with pytest.raises(GdsError, match='no longer exists'):
        doc.delete('TOP', [{'layer': '1/0', 'i': 0}])


def test_draw_every_kind_and_reject_bad_ones(doc):
    doc.draw('TOP', '6/0', 'polygon', [[0, 0], [4, 0], [0, 4]])
    doc.draw('TOP', '6/0', 'path', [[0, 0], [10, 0]], width=2)
    doc.draw('TOP', '6/0', 'text', [[1, 1]], text='Q1', size=3)
    kinds = sorted(s['k'] for s in doc.view('TOP')['shapes']['6/0'])
    assert kinds == ['path', 'polygon', 'text']
    path = next(s for s in doc.view('TOP')['shapes']['6/0'] if s['k'] == 'path')
    assert path['width'] == 2 and _poly_area(path['hull']) == pytest.approx(20)
    for kind, kw, msg in [('box', {'pts': [[0, 0], [0, 5]]}, 'two opposite corners'),
                          ('polygon', {'pts': [[0, 0], [1, 1]]}, 'at least 3'),
                          ('path', {'pts': [[0, 0], [1, 1]], 'width': 0}, 'width'),
                          ('text', {'pts': [[0, 0]]}, 'string'),
                          ('circle', {'pts': []}, 'Unknown shape')]:
        with pytest.raises(GdsError, match=msg):
            doc.draw('TOP', '6/0', kind, **kw)


def test_cells_hierarchy_and_instances(doc):
    doc.cell_add('PAD')
    doc.draw('PAD', '1/0', 'box', [[0, 0], [2, 2]])
    doc.instance_add('TOP', 'PAD', x=30, y=0)
    doc.instance_add('TOP', 'PAD', x=0, y=30, na=3, nb=2, dx=5, dy=5)
    tree = {c['name']: c for c in doc.describe()['cells']}
    assert tree['TOP']['children'] == [{'name': 'PAD', 'count': 7}] and tree['TOP']['top'] and not tree['PAD']['top']
    v = doc.view('TOP')
    assert len(v['instances']) == 2 and v['instances'][1]['array']['na'] == 3
    assert len(v['context']['1/0']) == 7  # the geometry inside the instances is drawn for context
    with pytest.raises(GdsError, match='loop'):
        doc.instance_add('PAD', 'TOP')
    with pytest.raises(GdsError, match='loop'):
        doc.instance_add('PAD', 'PAD')


def test_move_and_delete_an_instance_and_flatten(doc):
    doc.cell_add('PAD')
    doc.draw('PAD', '1/0', 'box', [[0, 0], [2, 2]])
    doc.instance_add('TOP', 'PAD', x=30, y=0)
    doc.transform('TOP', [{'inst': 0}], dx=10)
    assert doc.view('TOP')['instances'][0]['x'] == 40
    assert doc.flatten('TOP', [{'inst': 0}]) == 1
    v = doc.view('TOP')
    assert v['instances'] == [] and len(v['shapes']['1/0']) == 2
    doc.instance_add('TOP', 'PAD')
    assert doc.delete('TOP', [{'inst': 0}]) == 1 and doc.view('TOP')['instances'] == []
    with pytest.raises(GdsError, match='Select at least one'):
        doc.flatten('TOP', [{'layer': '1/0', 'i': 0}])


def test_cell_rename_and_delete(doc):
    doc.cell_add('A')
    assert doc.cell_rename('A', 'B') == 'B'
    with pytest.raises(GdsError, match='already exists'):
        doc.cell_add('B')
    with pytest.raises(GdsError, match='already exists'):
        doc.cell_rename('B', 'TOP')
    doc.cell_delete('B')
    assert [c['name'] for c in doc.describe()['cells']] == ['TOP']
    with pytest.raises(GdsError, match='last cell'):
        doc.cell_delete('TOP')
    with pytest.raises(GdsError, match='no cell'):
        doc.cell('nope')


def test_undo_and_redo(doc):
    doc.layer_meta('1/0', name='Metal')
    doc.delete('TOP', [{'layer': '1/0', 'i': 0}])
    assert doc.view('TOP')['shapes'].get('1/0') is None
    assert doc.undo() and len(doc.view('TOP')['shapes']['1/0']) == 1
    assert doc.undo() and doc.describe()['layers'][0]['name'] == ''
    assert not doc.undo()
    assert doc.redo() and doc.describe()['layers'][0]['name'] == 'Metal'
    doc.draw('TOP', '1/0', 'box', [[0, 0], [1, 1]])
    assert not doc.redo()  # a new edit forgets the redo stack


def test_save_and_reopen_keeps_layers_metadata_and_cells(doc, tmp_path):
    doc.layer_meta('1/0', name='Metal', thickness=0.2, extra={'k': 'v'})
    doc.layer_add(9, 0, name='Empty')
    doc.cell_add('PAD')
    doc.instance_add('TOP', 'PAD', x=5, y=5)
    out = doc.save(tmp_path / 'chip.gds')
    assert not doc.dirty and doc.path == out
    side = json.loads((tmp_path / 'chip.gds.gds4fab.json').read_text())
    assert side['layers']['1/0']['name'] == 'Metal'
    lyp = (tmp_path / 'chip.lyp').read_text()
    assert '<name>Metal</name>' in lyp and '<source>2/0@*</source>' in lyp
    again = gdsfab.open_file(out)
    layers = {l['key']: l for l in again.describe()['layers']}
    assert layers['1/0']['name'] == 'Metal' and layers['1/0']['extra'] == {'k': 'v'} and '9/0' in layers  # the empty layer survives
    assert {c['name'] for c in again.describe()['cells']} == {'TOP', 'PAD'}
    assert again.describe()['name'] == 'chip.gds'


def test_a_half_nanometer_file_keeps_its_unit_and_coordinates_through_a_save(tmp_path):
    layout = db.Layout()
    layout.dbu = 0.0005
    layout.create_cell('TOP').shapes(layout.layer(1, 0)).insert(db.Box(0, 0, 2001, 1001))
    layout.write(str(tmp_path / 'f.gds'))
    d = gdsfab.open_file(tmp_path / 'f.gds')
    try:
        assert d.describe()['dbu'] == 0.0005
        d.draw('TOP', '1/0', 'box', [[3.0, 0.0], [4.0005, 0.5]])
        out = d.save(tmp_path / 'g.gds')
    finally:
        gdsfab.close(d.id)
    back = db.Layout()
    back.read(str(out))
    boxes = sorted((p.bbox().left, p.bbox().right) for p in db.Region(back.top_cell().begin_shapes_rec(back.layer(1, 0))).each())
    assert back.dbu == 0.0005 and boxes == [(0, 2001), (6000, 8001)]


def test_save_needs_a_name_and_adds_the_extension(doc, tmp_path):
    with pytest.raises(GdsError, match='file name'):
        doc.save()
    assert doc.save(tmp_path / 'noext').name == 'noext.gds'


def test_open_errors(tmp_path):
    with pytest.raises(GdsError, match='There is no file'):
        gdsfab.open_file(tmp_path / 'none.gds')
    bad = tmp_path / 'bad.gds'
    bad.write_bytes(b'not a gds file at all')
    with pytest.raises(GdsError, match='could not be read'):
        gdsfab.open_file(bad)
    with pytest.raises(GdsError, match='not open'):
        gdsfab.get('zzz')


def test_a_damaged_sidecar_only_loses_the_metadata(doc, tmp_path):
    out = doc.save(tmp_path / 'chip.gds')
    (tmp_path / 'chip.gds.gds4fab.json').write_text('{ not json')
    assert gdsfab.open_file(out).describe()['layers'][0]['name'] == ''


def test_view_truncates_huge_layouts(doc, monkeypatch):
    monkeypatch.setattr(gdsfab, 'MAX_SHAPES', 1)
    assert doc.view('TOP')['truncated'] is True


def test_new_layout_validation():
    with pytest.raises(GdsError, match='database unit'):
        gdsfab.new('T', 0)


# ------------------------------------------------------------------ the chip corner cut-out
def chip(d):
    d.draw('TOP', '90/0', 'box', [[-500, -300], [500, 300]])  # the chip edge, 1000 x 600 um
    d.draw('TOP', '1/0', 'box', [[-500, -300], [500, 300]])  # base metal over all of it


def test_corner_cutout_removes_the_upper_left_corner_of_the_metal(doc):
    chip(doc)
    assert doc.corner_cutout('TOP', '90/0', ['1/0'], 150, 80, corner='upper-left') == 1
    assert abs(area(doc, '1/0') - (1000 * 600 - 150 * 80)) < 1e-6
    # undo brings back the fixture's own 10 x 10 um box on 1/0 as a shape of its own
    assert doc.undo() and abs(area(doc, '1/0') - (1000 * 600 + 100)) < 1e-6


def test_corner_cutout_other_corner_and_untouched_layers(doc):
    chip(doc)
    assert doc.corner_cutout('TOP', '90/0', ['1/0', '2/0'], 150, 80, corner='lower-right') == 1  # layer 2/0 is elsewhere
    assert abs(area(doc, '1/0') - (1000 * 600 - 150 * 80)) < 1e-6
    assert abs(area(doc, '2/0') - 100) < 1e-6


def test_corner_cutout_cuts_metal_that_sits_in_a_child_cell(doc):
    doc.cell_add('PAD')
    doc.draw('PAD', '1/0', 'box', [[-500, 230], [-400, 300]])
    doc.instance_add('TOP', 'PAD', 0, 0)
    doc.draw('TOP', '90/0', 'box', [[-500, -300], [500, 300]])
    assert doc.corner_cutout('TOP', '90/0', ['1/0'], 150, 80, corner='upper-left') == 1
    # the pad was entirely inside the corner; TOP keeps only the fixture's 10 x 10 um box
    assert abs(area(doc, '1/0') - 100) < 1e-6 and area(doc, '1/0', 'PAD') < 1e-6


def test_corner_cutout_refuses_a_child_cell_that_another_cell_also_places(doc):
    doc.cell_add('PAD')
    doc.draw('PAD', '1/0', 'box', [[-500, 230], [-400, 300]])
    doc.instance_add('TOP', 'PAD', 0, 0)
    doc.cell_add('OTHER')
    doc.instance_add('OTHER', 'PAD', 0, 0)
    doc.draw('TOP', '90/0', 'box', [[-500, -300], [500, 300]])
    with pytest.raises(GdsError, match='also placed by a cell outside TOP'):
        doc.corner_cutout('TOP', '90/0', ['1/0'], 150, 80, corner='upper-left')
    assert area(doc, '1/0', 'PAD') > 0


def test_corner_cutout_needs_a_chip_edge_and_known_layers(doc):
    with pytest.raises(GdsError, match='There is no layer 90/0'):
        doc.corner_cutout('TOP', '90/0', ['1/0'], 150, 80, corner='upper-left')
    chip(doc)
    with pytest.raises(GdsError, match='There is no layer 9/9'):
        doc.corner_cutout('TOP', '90/0', ['9/9'], 150, 80, corner='upper-left')
    with pytest.raises(GdsError, match='Unknown corner'):
        doc.corner_cutout('TOP', '90/0', ['1/0'], 150, 80, corner='middle')
    with pytest.raises(GdsError, match='needs a corner'):
        doc.corner_cutout('TOP', '90/0', ['1/0'], 150, 80)  # there is no default corner
    with pytest.raises(GdsError, match='above 0'):
        doc.corner_cutout('TOP', '90/0', ['1/0'], 0, 80, corner='upper-left')
    with pytest.raises(GdsError, match='needs a width and a height'):
        doc.corner_cutout('TOP', '90/0', ['1/0'], corner='upper-left')  # no size of its own
    assert doc.corner_cutout('TOP', '90/0', [], 150, 80, corner='upper-left') == 0


# ------------------------------------------------------------------ a stray Save must not change or lose a file
def _two_tops(path):
    """A file whose first top cell is nearly empty and whose second holds the design (as some exports are)."""
    lay = db.Layout()
    lay.dbu = 0.001
    li = lay.layer(1, 0)
    small, main = lay.create_cell('A_marker'), lay.create_cell('Z_chip')
    small.shapes(li).insert(db.Box(0, 0, 1000, 1000))
    for i in range(20):
        main.shapes(li).insert(db.Box(i * 50000, 0, i * 50000 + 20000, 400000))
    lay.write(str(path))
    return path


def test_save_without_changes_leaves_the_file_alone(tmp_path):
    path = _two_tops(tmp_path / 'design.gds')
    before = path.read_bytes()
    doc = gdsfab.open_file(path)
    assert doc.save() == path and doc.last_save == {'unchanged': True, 'backup': None}
    assert path.read_bytes() == before and not (tmp_path / 'design.gds.bak').exists()
    assert not (tmp_path / 'design.gds.gds4fab.json').exists()


def test_saving_a_change_keeps_the_replaced_file_as_bak(tmp_path):
    path = _two_tops(tmp_path / 'design.gds')
    before = path.read_bytes()
    doc = gdsfab.open_file(path)
    doc.draw('Z_chip', '1/0', 'box', [[0, -50], [10, -40]])
    doc.save()
    assert doc.last_save == {'unchanged': False, 'backup': str(tmp_path / 'design.gds.bak')}
    assert (tmp_path / 'design.gds.bak').read_bytes() == before  # the version it replaced, byte for byte
    assert not list(tmp_path.glob('*.saving.gds'))  # written beside it, then moved over it
    doc.layer_meta('1/0', name='Metal')
    doc.save()  # the second save keeps the sidecar it replaced too
    assert (tmp_path / 'design.gds.gds4fab.json.bak').is_file()
    assert sum(1 for _ in gdsfab.open_file(path).layout.cell('Z_chip').shapes(0).each()) == 21


def test_a_new_file_gets_no_backup_and_save_as_writes_even_unchanged(doc, tmp_path):
    doc.save(tmp_path / 'chip.gds')
    assert doc.last_save['backup'] is None
    doc.save(tmp_path / 'copy.gds')  # unchanged, but another file: written
    assert (tmp_path / 'copy.gds').is_file() and doc.last_save['unchanged'] is False


def test_the_design_cell_is_shown_first_before_and_after_a_save(tmp_path):
    path = _two_tops(tmp_path / 'design.gds')
    doc = gdsfab.open_file(path)
    assert doc.describe()['top_cells'] == ['Z_chip', 'A_marker']  # the largest, not the first in the file
    doc.draw('Z_chip', '1/0', 'box', [[0, -50], [10, -40]])
    doc.save()
    assert gdsfab.open_file(path).describe()['top_cells'][0] == 'Z_chip'
