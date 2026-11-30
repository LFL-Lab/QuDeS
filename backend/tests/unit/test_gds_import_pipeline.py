"""GDS file -> Design-tab document (services/gds_import/pipeline.py), on a stand-in for the design tools.

Conversion(path, tool, mode=..., ...).run() / convert():

1. *Read* the file and cut it into pieces (deconstruct.py); a file with nothing on importable layers is refused.
2. *Recenter*: with recenter='auto' a drawing far from the origin (its center more than a tenth of its size away) is moved
   so its center is at the origin, rounded to whole micrometers; True always moves it, False never. ``offset_um`` says by
   how much.
3. *Recognize* each piece by asking the tool's engine host ('import_match', match.py). The same shape seen again (moved
   only) is not asked again. A piece no component reproduces is split at its necks (thin runs leaving a wide body) and
   the parts tried; what is still not recognized becomes an ``imported_polygons`` instance (the polygons as drawn).
   mode='polygons' recognizes nothing.
4. *Merge neighbors*: pieces that are polygons or plain primitives (rectangle, circle...) and lie close together are
   tried as one component (a pair of pads).
5. *Assemble* a document - instance ids from the component (or the piece's hint), made unique and valid - and
   *validate*: build it and compare with the file. A library instance that fails to build, or does not draw its piece,
   is replaced by polygons and the check repeated (at most twice), so the result always equals the file.

The stand-in engine knows 'bar' (length x width), 'rectangle' (a primitive) and 'twin' (two squares and the gap between
them); recognizing is done by the real Matcher on it, building by drawing those rectangles (and imported_polygons).
"""
import klayout.db as db
import pytest

from backend.services.gds_import import deconstruct, pipeline, regionio
from backend.services.gds_import.match import Matcher
from backend.services.gds_import.roles import normalize
from backend.services.layout import imported_polygons, manager

BAR = {'name': 'bar', 'params': [{'name': 'length', 'type': 'number', 'default': 100.0},
                                 {'name': 'width', 'type': 'number', 'default': 10.0}]}
RECTANGLE = {'name': 'rectangle', 'params': [{'name': 'w', 'type': 'number', 'default': 20.0},
                                             {'name': 'h', 'type': 'number', 'default': 20.0}]}
TWIN = {'name': 'twin', 'params': [{'name': 'side', 'type': 'number', 'default': 20.0},
                                   {'name': 'gap', 'type': 'number', 'default': 20.0}]}


def rects_of(component, p):
    if component == 'bar':
        return [(0, 0, p.get('length', 100.0), p.get('width', 10.0))]
    if component == 'rectangle':
        return [(0, 0, p.get('w', 20.0), p.get('h', 20.0))]
    s, g = p.get('side', 20.0), p.get('gap', 20.0)
    return [(0, 0, s, s), (s + g, 0, 2 * s + g, s)]


class World:
    """The engine (library + build) and the engine host's import_match, in this process.
    lie: the full design's bars come out 3 um longer than asked; refuse: the full design's library instances fail."""

    def __init__(self, library=(BAR,), lie=False, refuse=False, host_down=False):
        self.lib, self.lie, self.refuse, self.host_down = list(library), lie, refuse, host_down
        self.matcher = Matcher(self, 'gdswell')
        self.docs, self.asked = [], []

    def library(self):
        return self.lib

    def build(self, doc):
        full = doc['name'] != 'probe'
        if full:  # the components of each full design built (the document is changed in place afterwards)
            self.docs.append([i['component'] for i in doc['instances']])
        shapes, errors, insts = [], {}, {}
        for inst in doc['instances']:
            if inst['component'] == imported_polygons.NAME:
                for s in imported_polygons.parse(inst['params']['shapes']):
                    polys = [[[[x / 1000 + inst['x'], y / 1000 + inst['y']] for x, y in ring] for ring in rings]
                             for rings in s['polygons']]
                    shapes.append({'component': inst['id'], 'layer': s['layer'], 'subtract': s['datatype'] == 1,
                                   'helper': False, 'element': 'x', 'polygons': polys})
                insts[inst['id']] = {'ports': []}
                continue
            if full and self.refuse:
                errors[inst['id']] = 'refused'
                continue
            polys = []
            for x0, y0, x1, y1 in rects_of(inst['component'], inst['params']):
                x1 += 3 if full and self.lie else 0
                pts = [(x0, y0), (x1, y0), (x1, y1), (x0, y1)]
                if inst['mirror']:
                    pts = [(x, -y) for x, y in pts]
                for _ in range(int(inst['rotation']) // 90):
                    pts = [(-y, x) for x, y in pts]
                ring = [[x / 1000 + inst['x'], y / 1000 + inst['y']] for x, y in pts]
                polys.append([ring + ring[:1]])
            shapes.append({'component': inst['id'], 'layer': 1, 'subtract': False, 'helper': False, 'element': 'e',
                           'polygons': polys})
            insts[inst['id']] = {'ports': [{'name': 'p', 'x': inst['x'], 'y': inst['y'], 'angle': 0, 'width': 0.01}]}
        return {'errors': errors, 'instances': insts, 'design': {'units': 'mm', 'shapes': shapes, 'ground': []}}

    def call(self, tool, op, args, timeout=None):
        assert (tool, op, timeout) == ('gdswell', 'import_match', pipeline.MATCH_TIMEOUT_S)
        self.asked.append(args)
        if self.host_down:
            raise manager.LayoutError('engine host died')
        return self.matcher.match(normalize(regionio.unpack_roles(args['roles'])), args['hint'], args['accept_ratio'])


@pytest.fixture
def world(monkeypatch):
    def make(**kw):
        w = World(**kw)
        monkeypatch.setattr(manager, '_call', w.call)
        monkeypatch.setattr(manager, 'build', w.build)
        return w
    return make


def gds(path, rects, layer=(1, 0), dx=0.0, dy=0.0):
    layout = db.Layout()
    layout.dbu = 0.001
    top = layout.create_cell('TOP')
    li = layout.layer(*layer)
    for x0, y0, x1, y1 in rects:
        top.shapes(li).insert(db.Box(*(int(round(v * 1000)) for v in (x0 + dx, y0 + dy, x1 + dx, y1 + dy))))
    layout.write(str(path))
    return str(path)


def kinds(result):
    return [(i['kind'], i['component']) for i in result['instances']]


# --- the request ------------------------------------------------------------------------------------------------------

def test_only_gdsfactory_gdswell_and_metal_can_import(tmp_path):
    with pytest.raises(deconstruct.GdsImportError, match="not 'devicelayout'"):
        pipeline.Conversion(str(tmp_path / 'a.gds'), 'devicelayout')
    with pytest.raises(deconstruct.GdsImportError, match='not \'cadence\''):
        pipeline.Conversion(str(tmp_path / 'a.gds'), 'cadence')


def test_the_mode_must_be_one_of_three(tmp_path):
    with pytest.raises(deconstruct.GdsImportError, match="mode must be 'exact', 'approximate' or 'polygons'"):
        pipeline.Conversion(str(tmp_path / 'a.gds'), 'gdswell', mode='fuzzy')


def test_the_design_is_named_after_the_file_unless_named(tmp_path):
    assert pipeline.Conversion(str(tmp_path / 'my chip-v2.gds'), 'gdswell').name == 'my_chip_v2'
    assert pipeline.Conversion(str(tmp_path / '---.gds'), 'gdswell').name == 'imported'
    assert pipeline.Conversion(str(tmp_path / 'a.gds'), 'metal', name='Mine').name == 'Mine'


def test_the_custom_component_is_named_per_tool():
    assert pipeline.custom_name('metal') == 'ImportedPolygons'
    assert pipeline.custom_name('gdswell') == pipeline.custom_name('gdsfactory') == 'imported_polygons'


# --- the whole conversion ---------------------------------------------------------------------------------------------

def test_a_bar_is_recognized_placed_and_checked(world, tmp_path):
    w = world()
    res = pipeline.convert(gds(tmp_path / 'a.gds', [(-150, -12, 150, 12)]), 'gdswell')
    assert kinds(res) == [('library', 'bar')]
    inst = res['instances'][0]
    assert inst['params'] == {'length': 300.0, 'width': 24.0} and inst['exact'] is True
    assert (inst['x'], inst['y']) == (-0.15, -0.012)
    assert res['validation']['equivalent'] and res['offset_um'] == [0.0, 0.0] and res['mode'] == 'exact'
    assert res['doc']['tool'] == 'gdswell' and res['doc']['name'] == 'a'
    assert len(w.asked) == 1 and w.asked[0]['accept_ratio'] is None and w.asked[0]['tol_um'] == 0.02


def test_approximate_mode_lets_the_matcher_accept_a_close_fit(world, tmp_path):
    w = world()
    pipeline.convert(gds(tmp_path / 'a.gds', [(-150, -12, 150, 12)]), 'gdswell', mode='approximate')
    assert w.asked[0]['accept_ratio'] == pipeline.APPROX_RATIO


def test_a_drawing_far_from_the_origin_is_moved_to_it(world, tmp_path):
    world()
    res = pipeline.convert(gds(tmp_path / 'a.gds', [(0, 0, 300, 24)], dx=5000, dy=3000), 'gdswell')
    assert res['offset_um'] == [-5150.0, -3012.0]  # its center, in whole micrometers
    assert (res['instances'][0]['x'], res['instances'][0]['y']) == (-0.15, -0.012)
    assert res['doc']['chip'] == {'size_x': 0.7, 'size_y': 0.424}  # around the moved drawing, with a margin
    assert res['validation']['equivalent']


def test_recentering_can_be_forced_or_turned_off(world, tmp_path):
    world()
    path = gds(tmp_path / 'a.gds', [(0, 0, 300, 24)], dx=5000)
    assert pipeline.convert(path, 'gdswell', recenter=False)['offset_um'] == [0.0, 0.0]
    near = gds(tmp_path / 'b.gds', [(-150, -10, 150, 14)])  # centered within a tenth of its size: 'auto' leaves it
    assert pipeline.convert(near, 'gdswell')['offset_um'] == [0.0, 0.0]
    assert pipeline.convert(near, 'gdswell', recenter=True)['offset_um'] == [0.0, -2.0]


def test_the_same_shape_moved_is_recognized_once(world, tmp_path):
    w = world()
    res = pipeline.convert(gds(tmp_path / 'a.gds', [(0, 0, 300, 24), (0, 100, 300, 124), (0, 200, 300, 224)]), 'gdswell')
    assert kinds(res) == [('library', 'bar')] * 3
    assert [i['id'] for i in res['instances']] == ['bar', 'bar_2', 'bar_3']
    assert sorted(i['y'] for i in res['instances']) == pytest.approx([-0.112, -0.012, 0.088])
    assert len(w.asked) == 1


def test_polygons_mode_recognizes_nothing(world, tmp_path):
    w = world()
    res = pipeline.convert(gds(tmp_path / 'a.gds', [(0, 0, 300, 24)]), 'gdswell', mode='polygons')
    assert kinds(res) == [('custom', 'imported_polygons')]
    assert res['instances'][0]['area_um2'] == 7200.0 and res['instances'][0]['polygons'] == 1
    assert w.asked == [] and res['validation']['equivalent']


def gds_units(path, boxes, dbu):
    """A file whose boxes are given in its own database units."""
    layout = db.Layout()
    layout.dbu = dbu
    top = layout.create_cell('TOP')
    for b in boxes:
        top.shapes(layout.layer(1, 0)).insert(db.Box(*b))
    layout.write(str(path))
    return str(path)


def payload_coordinates(result):
    """Every x and y (um) in the imported polygons of a result."""
    shapes = imported_polygons.parse(result['doc']['instances'][0]['params']['shapes'])
    return {v for s in shapes for rings in s['polygons'] for ring in rings for pt in ring for v in pt}


def test_a_half_nanometer_file_keeps_its_half_nanometer_coordinates(world, tmp_path):
    world()
    res = pipeline.convert(gds_units(tmp_path / 'f.gds', [(0, 0, 200_001, 40_001)], 0.0005), 'gdswell', mode='polygons')
    assert res['validation']['equivalent'] and res['source']['grid_note']
    assert res['doc']['gds_grid_um'] == [0.0005]  # the design keeps the file's unit as its GDS grid
    assert sorted(payload_coordinates(res)) == pytest.approx([-50.0, -10.0, 10.0005, 50.0005])
    assert res['instances'][0]['area_um2'] == pytest.approx(100.0005 * 20.0005, abs=1e-3)


def test_a_one_nanometer_file_is_imported_on_the_default_unit(world, tmp_path):
    world()
    res = pipeline.convert(gds_units(tmp_path / 'g.gds', [(0, 0, 100_001, 20_001)], 0.001), 'gdswell', mode='polygons')
    assert res['source']['grid_note'] is None and 'gds_grid_um' not in res['doc']
    assert sorted(payload_coordinates(res)) == pytest.approx([-50.0, -10.0, 10.001, 50.001])
    assert regionio.unit_um() == 0.001


def test_a_piece_with_a_neck_is_split_and_its_parts_recognized(world, tmp_path):
    world()
    res = pipeline.convert(gds(tmp_path / 'a.gds', [(0, 0, 100, 100), (100, 45, 400, 55)]), 'gdswell', recenter=False)
    # the 10 um line leaving the body is a bar; the body (with the start of the line) stays polygons
    assert sorted(kinds(res)) == [('custom', 'imported_polygons'), ('library', 'bar')]
    bar = next(i for i in res['instances'] if i['kind'] == 'library')
    assert bar['params']['length'] == pytest.approx(294.0) and bar['exact']
    assert res['validation']['equivalent']


def test_nearby_plain_pieces_are_tried_as_one_component(world, tmp_path):
    world(library=(RECTANGLE, TWIN))
    res = pipeline.convert(gds(tmp_path / 'a.gds', [(0, 0, 20, 20), (50, 0, 70, 20)]), 'gdswell')
    assert kinds(res) == [('library', 'twin')]
    assert res['instances'][0]['params'] == {'gap': 30.0} and res['validation']['equivalent']


def test_a_group_no_component_makes_stays_as_its_pieces(world, tmp_path):
    world(library=(RECTANGLE,))
    res = pipeline.convert(gds(tmp_path / 'a.gds', [(0, 0, 20, 20), (50, 0, 70, 20)]), 'gdswell')
    assert kinds(res) == [('library', 'rectangle')] * 2


def test_an_instance_that_does_not_draw_its_piece_is_replaced_by_polygons(world, tmp_path):
    w = world(lie=True)
    res = pipeline.convert(gds(tmp_path / 'a.gds', [(0, 0, 300, 24)]), 'gdswell')
    assert kinds(res) == [('custom', 'imported_polygons')]
    assert res['instances'][0]['id'] == 'bar'  # it keeps its id
    assert res['validation']['equivalent'] and len(w.docs) == 2  # built, repaired, built again


def test_an_instance_that_does_not_build_is_replaced_by_polygons(world, tmp_path):
    w = world(refuse=True)
    res = pipeline.convert(gds(tmp_path / 'a.gds', [(0, 0, 300, 24)]), 'gdswell')
    assert kinds(res) == [('custom', 'imported_polygons')] and res['validation']['equivalent']
    assert w.docs == [['bar'], ['imported_polygons']]


def test_an_engine_host_that_fails_leaves_everything_as_polygons(world, tmp_path):
    world(host_down=True)
    res = pipeline.convert(gds(tmp_path / 'a.gds', [(0, 0, 300, 24)]), 'gdswell')
    assert kinds(res) == [('custom', 'imported_polygons')] and res['validation']['equivalent']


def test_a_file_with_nothing_importable_is_refused(world, tmp_path):
    world()
    path = gds(tmp_path / 'a.gds', [(0, 0, 10, 10)])
    with pytest.raises(deconstruct.GdsImportError, match='no geometry on layers that can be imported'):
        pipeline.convert(path, 'gdswell', layer_map={'1/0': 'ignore'})


def test_progress_is_reported_and_a_cancel_stops_the_conversion(world, tmp_path):
    world()
    path = gds(tmp_path / 'a.gds', [(0, 0, 300, 24)])
    said = []
    pipeline.convert(path, 'gdswell', progress=lambda text, f: said.append((text, f)))
    assert said[0] == ('Reading the GDS file', 0.02)
    assert ('Recognizing component 1 of 1 (shapes_1)', 0.05) in said and ('Building the design', 0.7) in said
    with pytest.raises(pipeline.ConversionCanceled):
        pipeline.convert(path, 'gdswell', canceled=lambda: True)


# --- helpers ------------------------------------------------------------------------------------------------------------

@pytest.mark.parametrize('text, used, expected', [
    ('TransmonPocket', set(), 'TransmonPocket'),
    ('pad (2)', set(), 'pad_2'),
    ('3way', set(), 'c_3way'),
    ('', set(), 'part'),
    ('class', set(), 'class_1'),  # a Python keyword is not a valid instance name
    ('design', set(), 'design_1'),  # nor a name the generated script uses
    ('bar', {'bar', 'bar_2'}, 'bar_3'),
])
def test_instance_ids_are_valid_and_unique(text, used, expected):
    assert pipeline._identifier(text, set(used), 'part') == expected


def test_the_chip_holds_the_drawing_symmetrically_with_a_margin():
    # half sizes 1 mm and 0.25 mm about the origin: a margin of 10 % of the larger size, at least 0.2 mm, on each side
    assert pipeline._chip_for(db.Box(-1_000_000, -100_000, 500_000, 250_000)) == {'size_x': 2.4, 'size_y': 0.9}
    assert pipeline._chip_for(db.Box(0, 0, 100_000, 100_000)) == {'size_x': 0.6, 'size_y': 0.6}


def test_a_moved_copy_has_the_same_shape_key():
    a = {'1/0': db.Region(db.Box(0, 0, 10, 5))}
    b = {'1/0': db.Region(db.Box(100, 200, 110, 205))}
    c = {'1/0': db.Region(db.Box(0, 0, 5, 10))}
    assert pipeline._translated_key(a) == pipeline._translated_key(b) != pipeline._translated_key(c)


def test_recentering_nothing_leaves_everything_alone(tmp_path):
    conv = pipeline.Conversion(str(tmp_path / 'a.gds'), 'gdswell', recenter=True)
    conv._recenter([], {})
    assert conv.offset_nm == (0, 0)


# --- CPW traces cut free (cpw_split.py) -------------------------------------------------------------------------------

def gds_regions(path, layers):
    """A GDS file with one region (nm) per (layer, datatype)."""
    layout = db.Layout()
    layout.dbu = 0.001
    top = layout.create_cell('TOP')
    for (layer, datatype), region in layers.items():
        top.shapes(layout.layer(layer, datatype)).insert(region)
    layout.write(str(path))
    return str(path)


def line_gaps(x_end=1_200_000, open_end=True):
    """The gaps of a CPW (10 um wide, 6 um gaps) shorted at x=200 um, running to `x_end` (nm)."""
    pts = [db.Point(200_000, 0), db.Point(x_end, 0)]
    outer = db.Path(pts, 22_000, 0, 6_000 if open_end else 0)
    inner = db.Path(pts, 10_000, 0, 0)
    return db.Region(outer.polygon()) - db.Region(inner.polygon())


CHIP_BOX = db.Box(0, -500_000, 1_500_000, 500_000)
BRIDGE = db.Box(600_000, -20_000, 610_000, 20_000)  # an airbridge over the line, on helper layer 33


def test_a_shorted_line_is_cut_free_of_the_ground_plane(world, tmp_path):
    world()
    metal = db.Region(CHIP_BOX) - line_gaps()
    path = gds_regions(tmp_path / 'r.gds', {(1, 0): metal, (33, 0): db.Region(BRIDGE)})
    res = pipeline.convert(path, 'gdswell', mode='polygons', recenter=False)
    # the stand-in engine draws helper polygons as metal, so only the metal is checked here
    assert [r['ok'] for r in res['validation']['roles'] if r['role'] == '1/0'] == [True]
    split = res['cpw_split']
    assert split['enabled'] and split['traces_cut'] == 1
    (cut,) = split['cuts']
    assert cut['kind'] == 'short' and cut['role'] == '1/0' and cut['width_um'] == 10.0
    assert sorted(cut['points']) == [[200.0, -5.0], [200.0, 5.0]]
    # three instances: the line, the ground, and the airbridge that touches both (it must not join them again)
    assert len(res['instances']) == 3
    areas = sorted(i['area_um2'] for i in res['instances'])
    assert areas[0] == 400.0  # the airbridge, 10 x 40 um
    assert 10_000.0 in areas  # the line, 1000 x 10 um, exactly as drawn
    assert len(cut['trace_instances']) == 1 and len(cut['other_instances']) == 1
    (seg,) = split['segments']
    assert seg['width_um'] == 10.0 and seg['gap_um'] == 6.0 and seg['length_um'] == pytest.approx(1000.0, rel=1e-3)


def test_the_cpw_split_can_be_turned_off(world, tmp_path):
    world()
    metal = db.Region(CHIP_BOX) - line_gaps()
    path = gds_regions(tmp_path / 'r.gds', {(1, 0): metal, (33, 0): db.Region(BRIDGE)})
    res = pipeline.convert(path, 'gdswell', mode='polygons', recenter=False, cpw_split=False)
    assert res['cpw_split'] == {'enabled': False}
    assert len(res['instances']) == 1  # ground, line and airbridge in one piece


def test_a_file_without_lines_is_not_changed_by_the_split(world, tmp_path):
    world()
    res = pipeline.convert(gds(tmp_path / 'a.gds', [(0, 0, 300, 24), (0, 100, 300, 124)]), 'gdswell')
    assert kinds(res) == [('library', 'bar')] * 2
    assert res['cpw_split']['enabled'] and res['cpw_split']['cuts'] == [] and res['cpw_split']['traces_cut'] == 0


def test_cut_outs_are_split_where_a_line_meets_a_pocket(world, tmp_path):
    """A negative file: the line's gaps and a pad's pocket are one cut-out polygon. The pad end is cut across the gaps,
    so the line's two gaps are one piece and the pocket another."""
    world()
    pocket = db.Region(db.Box(950_000, -150_000, 1_250_000, 150_000)) - db.Region(db.Box(1_000_000, -100_000, 1_200_000, 100_000))
    pocket -= db.Region(db.Box(950_000, -5_000, 1_000_000, 5_000))  # the line runs on into the pocket to the pad
    cutouts = (line_gaps(1_000_000, open_end=False) + pocket).merged()
    cutouts.insert(db.Box(0, -500_000, 1_000, -499_000))  # a speck at a chip corner, so the ground spans the chip
    path = gds_regions(tmp_path / 'n.gds', {(1, 1): cutouts})
    res = pipeline.convert(path, 'gdswell', mode='polygons', recenter=False)
    assert res['validation']['equivalent']
    assert sorted(c['kind'] for c in res['cpw_split']['cuts']) == ['pad', 'short']
    shapes = sorted((i['polygons'], round(i['area_um2'])) for i in res['instances'])
    assert (2, 2 * 750 * 6) in shapes  # the line's two 6 um gaps together, from x=200 to the pocket mouth at x=950
    assert len(res['instances']) == 3  # the line's gaps, the pocket, the speck
