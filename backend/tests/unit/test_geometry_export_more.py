"""QDesign -> JSON payload (services/geometry_export.py), in-process.

The payload every other module works on:
  {design_class, design_name, units, bounds, chips [{name, bounds,
   material, size_z, ...}], layers, components [{name, id, class_name,
   module, shape_count, options, pins [{name, middle, normal, width, gap}]}],
   shapes [{id, component, element, kind, layer, chip, subtract, helper,
   polygons, lines}], ground [{chip, layer, polygons}], variables}
Paths are filleted like Metal's own renderer and buffered by width/2;
zero-width paths stay lines; the ground plane per (chip, layer) is the chip
minus the cutouts plus shapes merged into ground, minus open-end cutouts.
"""
import math

import pytest
from shapely.geometry import GeometryCollection, LineString, MultiLineString, MultiPolygon, Point, Polygon, box

from backend.services import geometry_export as gx


def test_polygon_and_line_extraction():
    """_polygons_of / _lines_of flatten any shapely result into polygons or
    lines (collections included); empty or other types give []."""
    a, b = box(0, 0, 1, 1), box(2, 2, 3, 3)
    assert gx._polygons_of(None) == [] and gx._polygons_of(Polygon()) == []
    assert gx._polygons_of(a) == [a] and len(gx._polygons_of(MultiPolygon([a, b]))) == 2
    assert len(gx._polygons_of(GeometryCollection([a, LineString([(0, 0), (1, 1)])]))) == 1
    assert gx._polygons_of(LineString([(0, 0), (1, 1)])) == []
    ln = LineString([(0, 0), (1, 0)])
    assert gx._lines_of(ln) == [ln] and len(gx._lines_of(MultiLineString([ln, ln]))) == 2
    assert gx._lines_of(a) == [] and gx._lines_of(None) == []


def test_num_and_json_safe():
    """_num reads Metal's table values (None, strings, NaN -> the default);
    _json_safe stringifies anything JSON cannot hold (component options)."""
    assert gx._num('2.5') == 2.5 and gx._num(None) == 0.0 and gx._num('x', 1.0) == 1.0
    assert gx._num(math.nan, 3.0) == 3.0
    assert gx._json_safe({'a': Point(0, 0), 'b': [1, 'x']}) == {'a': 'POINT (0 0)', 'b': [1, 'x']}


def test_encode_and_decode_polygons_roundtrip():
    """encode_polygons -> [polygon][ring][point] (ring 0 exterior, then holes)
    and geom_from_polygons back; degenerate rings are ignored."""
    ring = box(0, 0, 4, 4).difference(box(1, 1, 2, 2))
    enc = gx.encode_polygons(ring)
    assert len(enc) == 1 and len(enc[0]) == 2
    assert gx.geom_from_polygons(enc).area == pytest.approx(15)
    assert gx.geom_from_polygons([]).is_empty and gx.geom_from_polygons([[[[0, 0], [1, 1], [0, 0]]]]).is_empty
    two = gx.geom_from_polygons(gx.encode_polygons(MultiPolygon([box(0, 0, 1, 1), box(3, 3, 4, 4)])))
    assert two.area == pytest.approx(2)


def _shape(comp, poly, *, subtract=False, helper=False, ground=False, chip='main', layer=1):
    return {'component': comp, 'element': 'e', 'kind': 'poly', 'layer': layer, 'chip': chip, 'subtract': subtract,
            'helper': helper, 'ground': ground, 'polygons': gx.encode_polygons(poly), 'lines': []}


def test_compute_ground_cutouts_merges_open_ends_and_chips():
    """compute_ground: one plane per (chip, layer) that has a cutout, a merged
    shape or an open end; helpers are ignored; merged metal is clipped to
    the chip; open ends (um sized) are cut out; other chips are untouched."""
    chips = [{'name': 'main', 'bounds': [0, 0, 10, 10]}, {'name': 'flip', 'bounds': [0, 0, 5, 5]}]
    shapes = [_shape('A', box(1, 1, 3, 3), subtract=True),
              _shape('H', box(5, 5, 6, 6), subtract=True, helper=True),
              _shape('M', box(9, 4, 12, 5), ground=True),
              _shape('B', box(0, 0, 1, 1), layer=2)]  # plain metal: no plane on layer 2
    end = {'chip': 'main', 'layer': 1, 'edge': [[4, 8], [4, 9]], 'normal': [1, 0], 'length_um': 1000,
           'margin_um': 0}
    (g,) = gx.compute_ground(chips, shapes, [end], 'mm')
    assert (g['chip'], g['layer']) == ('main', 1)
    plane = gx.geom_from_polygons(g['polygons'])
    assert not plane.contains(Point(2, 2)) and plane.contains(Point(5.5, 5.5))
    assert plane.bounds[2] == 10  # merged metal clipped to the chip
    assert not plane.contains(Point(4.5, 8.5))  # the open end: 1 mm out from x = 4
    assert gx.compute_ground(chips, [], None) == []


def test_chip_helpers_and_pins_tolerate_bad_data():
    """_chip_rect/_chip_info never raise (missing chip -> None / {});
    _pins_of skips unreadable pins and components without pins."""
    class NoChips:
        chips = {}

    assert gx._chip_rect(NoChips(), 'main') is None and gx._chip_info(NoChips(), 'main') == {}

    class Pins:
        def items(self):
            return [('ok', {'middle': [1, 2], 'normal': [1, 0], 'width': '0.01', 'gap': None}),
                    ('bad', {'middle': None})]

    class Comp:
        pins = Pins()

    (p,) = gx._pins_of(Comp())
    assert p == {'name': 'ok', 'middle': [1.0, 2.0], 'normal': [1.0, 0.0], 'width': 0.01, 'gap': 0.0}
    assert gx._pins_of(object()) == []


@pytest.fixture(scope='module')
def exported():
    """A tiny QDesign built in-process with every qgeometry kind: a poly, a
    filleted path, a zero-width path, a cutout, a helper and a junction."""
    from qiskit_metal import designs, draw
    from qiskit_metal.qlibrary.core import QComponent
    from qiskit_metal.toolbox_python.attr_dict import Dict

    class Kinds(QComponent):
        default_options = Dict()

        def make(self):
            self.add_qgeometry('poly', {'pad': draw.rectangle(0.1, 0.1, 0, 0)})
            self.add_qgeometry('poly', {'pocket': draw.rectangle(0.2, 0.2, 0, 0)}, subtract=True)
            self.add_qgeometry('poly', {'marker': draw.rectangle(0.05, 0.05, 0.5, 0.5)}, helper=True)
            bend = LineString([(-0.4, -0.4), (0.0, -0.4), (0.0, -0.2)])
            self.add_qgeometry('path', {'trace': bend}, width=0.01, fillet=0.05)
            self.add_qgeometry('path', {'thin': LineString([(0.3, 0), (0.4, 0)])}, width=0)
            self.add_qgeometry('junction', {'jj': LineString([(0.05, 0), (0.1, 0)])}, width=0.005)

    d = designs.DesignPlanar()
    d.overwrite_enabled = True
    d.chips.main.size.size_x = '2mm'
    d.chips.main.size.size_y = '1mm'
    Kinds(d, 'K')
    return gx.export_design(d)


def test_export_design_kinds(exported):
    """Every row becomes a shape: polys as-is, paths filleted and buffered
    (a filleted bend has more points than its 3 vertices), zero-width paths
    stay lines, junctions buffered; subtract/helper flags are kept."""
    by = {s['element']: s for s in exported['shapes']}
    assert set(by) == {'pad', 'pocket', 'marker', 'trace', 'thin', 'jj'}
    assert by['pocket']['subtract'] and by['marker']['helper'] and by['jj']['kind'] == 'junction'
    assert by['thin']['polygons'] == [] and by['thin']['lines'] == [[[0.3, 0.0], [0.4, 0.0]]]
    trace = gx.geom_from_polygons(by['trace']['polygons'])
    assert len(by['trace']['polygons'][0][0]) > 8 and trace.area == pytest.approx(0.01 * 0.6, rel=0.05)
    jj = gx.geom_from_polygons(by['jj']['polygons'])
    assert jj.bounds == pytest.approx((0.05, -0.0025, 0.1, 0.0025))
    assert [s['id'] for s in exported['shapes']] == list(range(6))


def test_export_design_chips_ground_components_and_bounds(exported):
    """Chips come from the design's chip sizes; the ground is the chip minus
    the pocket (helper ignored); the component carries its shape count and
    options; bounds cover chip and shapes; variables are JSON."""
    (chip,) = exported['chips']
    assert chip['bounds'] == pytest.approx([-1, -0.5, 1, 0.5]) and 'material' in chip
    (g,) = exported['ground']
    plane = gx.geom_from_polygons(g['polygons'])
    assert not plane.contains(Point(0.05, 0.05)) and plane.contains(Point(0.6, 0.2))
    (comp,) = exported['components']
    assert comp['name'] == 'K' and comp['shape_count'] == 6 and comp['class_name'] == 'Kinds'
    assert exported['bounds'] == pytest.approx([-1, -0.5, 1, 0.525])  # the helper sticks out of the chip
    assert exported['layers'] == [1] and exported['units'] == 'mm'
    assert isinstance(exported['variables'], dict)


def test_export_skips_empty_tables_and_rows_without_drawable_geometry():
    """Rows that would draw nothing never become shapes (they would only add
    invisible, unselectable ids): a missing or empty table, a row with no
    geometry or an empty geometry, and a row that is neither polygon nor
    line (a stray point)."""
    from unittest import mock

    from qiskit_metal import designs, draw
    from qiskit_metal.qlibrary.core import QComponent
    from qiskit_metal.toolbox_python.attr_dict import Dict

    class OnePad(QComponent):
        default_options = Dict()

        def make(self):
            self.add_qgeometry('poly', {'pad': draw.rectangle(0.1, 0.1, 0, 0)})

    d = designs.DesignPlanar()
    d.overwrite_enabled = True
    comp = OnePad(d, 'P')

    class Table:
        def __init__(self, rows):
            self.rows = rows

        def __len__(self):
            return len(self.rows)

        def to_dict(self, orient):
            return self.rows

    rows = [{'component': comp.id, 'geometry': None},
            {'component': comp.id, 'geometry': Polygon()},
            {'component': comp.id, 'geometry': Point(0, 0)},  # not a polygon or a line
            {'component': comp.id, 'geometry': box(0, 0, 0.2, 0.2), 'name': 'keep'}]
    tables = {'poly': Table(rows), 'path': None, 'junction': Table([])}
    with mock.patch.object(type(d.qgeometry), 'tables', new_callable=mock.PropertyMock, return_value=tables):
        out = gx.export_design(d)
    assert len(out['shapes']) == 1
    assert out['shapes'][0]['id'] == 0 and out['shapes'][0]['component'] == 'P'


def test_a_path_ends_square_to_its_pin():
    """A route whose arc reaches its end (a fillet with end_straight == fillet, or a router drawing its own arcs)
    ends on an arc chord a few degrees off the pin direction. The centerline gets a vertex half a chord back on the
    pin's normal, so the flat cap is square and exactly as wide as the path - flush with the straight end of the part
    it meets (a tilted cap left a wedge of ground across the gap and a crack into the trace). Without a pin there, a
    filleted path uses its original end segment; a square end is left alone."""
    a = math.radians(-90 + 2.8)
    arc_end = LineString([(0, 0), (60, 0), (100 - 4 * math.cos(a), -100 - 4 * math.sin(a)), (100, -100)])
    pins = [{'name': 'end', 'middle': [100, -100], 'normal': [0, -1]}]
    dirs = gx._end_directions(arc_end, arc_end, pins)
    assert dirs == [None, [0, -1]]  # the start has no pin and the path is not filleted
    sq = gx._square_ends(arc_end, dirs)
    assert list(sq.coords)[:2] == [(0, 0), (60, 0)]
    assert list(sq.coords)[-2:] == [pytest.approx((100, -98)), (100, -100)]
    poly = sq.buffer(13, cap_style='flat', join_style='mitre')
    end = sorted(c for c in poly.exterior.coords if abs(c[1] + 100) < 1e-9)
    assert poly.is_valid and end == [pytest.approx((87, -100)), pytest.approx((113, -100))]
    # filleted, no pins: the original end segments give the directions
    orig = LineString([(0, 0), (100, 0), (100, -100)])
    assert gx._end_directions(arc_end, orig, []) == [(-100, 0), (0, -100)]
    assert gx._square_ends(orig, gx._end_directions(orig, orig, pins)).equals(orig)
