"""Design rule checks - the deck checks, rule-set listing and foundry-layout edges test_drc.py does not reach
(services/drc.py, drc_design.py, drc_dolan.py, drc_bridge.py).

- validate_deck refuses a comparison other than the known ones (>=, <=, ==...) and a corner other than the four corners
  or 'all'; span_bins must be a non-empty list of {"from" or "over": um, "upto": um} with upto above the start.
- rulesets() lists the decks in the DRC vault; a deck that cannot be read is still listed, with the
  reason in `error`, so choosing it explains itself.
- Spacing to unconnected metal (separation_free) only looks at metal near each shape: a shape with nothing near passes.
- A design's polygons are read ring by ring: rings with fewer than three points are dropped, holes are kept.
- drc_design writes a design on the foundry's layers: the design is written on its GDS grid (1 nm by default); the design's units must be
  known; a ground plane on a layer without a mapping is reported as unmapped; check_design needs a design_map.
- Dolan junctions: a device with only one junction-metal piece under it has no finger and base (only the orientation
  rule says so); between two gaps of an array, only junction metal counts as a window.
"""
import json
import shutil

import klayout.db as db
import pytest

from backend.services import drc, drc_bridge, drc_design, drc_dolan
from backend.services.drc import DrcError

DBU = 0.001


def box(x0, y0, x1, y1):
    return db.Box(round(x0 / DBU), round(y0 / DBU), round(x1 / DBU), round(y1 / DBU))


def region(*boxes):
    r = db.Region()
    for b in boxes:
        r.insert(box(*b))
    return r.merged()


def rule(kind, layer='1/0', value=2.0, layer2=None, **extra):
    return {'id': extra.pop('id', 'r1'), 'name': extra.pop('name', 'rule'), 'kind': kind, 'layer': layer, 'layer2': layer2,
            'value': value, **extra}


def run(rules, regions):
    return drc.check(regions, DBU, {'rules': rules})


# --- the deck ---------------------------------------------------------------------------------------------------------

def test_a_measurement_rule_needs_a_known_comparison():
    bad = rule('dolan_finger', '20/0', 1, layer2='25/0', measure='finger_width', op='~=')
    with pytest.raises(DrcError, match=f'op must be one of {", ".join(drc_dolan.OPS)}'):
        drc.validate_deck({'rules': [bad]})


def test_a_corner_keepout_names_a_corner_or_all():
    base = rule('corner_keepout', '95/0', 300, layer2='3/0', value2=100)
    assert drc.validate_deck({'rules': [{**base, 'corner': 'all'}]})['rules'][0]['corner'] == 'all'
    with pytest.raises(DrcError, match=f'corner must be one of {", ".join(drc.CORNERS)} or all'):
        drc.validate_deck({'rules': [{**base, 'corner': 'middle'}]})


@pytest.mark.parametrize('bins, message', [
    ([], 'span_bins must be a list'),
    ('4-12', 'span_bins must be a list'),
    ([{'from': 4}], 'span bin 1 must be'),
    ([{'from': 4, 'upto': 12}, {'over': 'x', 'upto': 24}], 'span bin 2 must be'),
    ([{'upto': 12}], 'span bin 1 must be'),
    ([{'from': 12, 'upto': 12}], 'span bin 1: upto must be above from / over'),
])
def test_span_bins_must_be_ranges(bins, message):
    with pytest.raises(ValueError, match=message):
        drc_bridge.parse_bins(bins)


def test_span_bins_keep_whether_their_start_is_included():
    assert drc_bridge.parse_bins([{'from': 4, 'upto': 12}, {'over': '12', 'upto': 24}]) == [
        {'from': 4.0, 'upto': 12.0}, {'over': 12.0, 'upto': 24.0}]


def test_a_deck_is_counted_by_its_enabled_rules(tmp_path, monkeypatch):
    tmp_path.joinpath('vault').mkdir()
    monkeypatch.setenv('QUDES_DRC_VAULT', str(tmp_path / 'vault'))
    (tmp_path / 'vault' / 'lab.json').write_text(json.dumps({'name': 'Lab', 'rules': [
        {'kind': 'width', 'layer': '1/0', 'value': 1}, {'kind': 'width', 'layer': '2/0', 'value': 1, 'enabled': False}]}), encoding='utf-8')
    lab = next(s for s in drc.rulesets() if s['id'] == 'lab')
    assert lab['label'] == 'Lab' and lab['count'] == 1 and lab['library'] is None and 'error' not in lab and lab['hash']


# --- rule kinds -------------------------------------------------------------------------------------------------------

def test_a_shape_with_no_metal_near_it_has_no_spacing_to_check():
    sep = rule('separation_free', '25/0', 5, layer2='3/0')
    assert run([sep], {'25/0': region((100, 0, 120, 2)), '3/0': region((0, 0, 20, 20))})['counts']['error'] == 0


def test_design_polygons_drop_degenerate_rings_and_keep_holes():
    ring = [[0, 0], [10, 0], [10, 10], [0, 10]]
    hole = [[2, 2], [4, 2], [4, 4], [2, 4]]
    got = drc._polygon_region([[ring, hole, [[5, 5], [6, 6]]], [[[0, 0], [1, 1]]], []], 1.0, 1.0)
    assert got.count() == 1 and got.area() == 100 - 4  # the hole stays, the two-point ring and polygon do not


# --- Dolan junctions --------------------------------------------------------------------------------------------------

def test_a_device_over_a_single_metal_piece_has_no_finger_and_base():
    metal = region((-30, -5, -1, 5))  # the finger side only: no base across the gap
    regions = {'20/0': region((-12, -6, 2, 6)), '25/0': metal}
    orient = rule('dolan_finger', '20/0', None, layer2='25/0', measure='orientation', op='>=')
    out = run([orient], regions)
    assert out['counts']['error'] == 1
    assert out['markers'][0]['message'].endswith('The junction needs a finger and a base of junction metal with a gap between them')
    width = rule('dolan_finger', '20/0', 1, layer2='25/0', measure='finger_width', op='==')
    assert run([width], regions)['counts']['error'] == 0  # the measurements need both pieces: nothing to measure


def test_between_two_gaps_only_junction_metal_is_a_window():
    band = region((0, 0, 100, 20))
    gaps = [(10, 11), (16, 17), (22, 23)]
    metal = band
    for x0, x1 in gaps:
        metal = metal - region((x0, 0, x1, 20))
    metal = metal - region((13, 8, 14, 9))  # a hole in the junction metal between the first two gaps
    regions = {'20/0': region(*[(x0, 0, x1, 20) for x0, x1 in gaps]), '25/0': metal}
    out = run([rule('dolan_array', '20/0', 4, layer2='25/0', measure='window_width', op='==')], regions)
    assert out['counts']['error'] == 1  # only the second window (17..22) is a window; it is 5 um, not 4


def test_a_finger_without_a_horizontal_edge_at_its_tip_has_no_length():
    tri = db.Polygon([db.Point(0, 0), db.Point(10, 5), db.Point(0, 10)])
    assert drc_dolan._finger_length(tri, (10, 5, 5)) is None
    assert drc_dolan._taper(db.Polygon(box(0, 0, 5, 5))) is None  # an orthogonal piece has no taper


# --- the foundry layout -----------------------------------------------------------------------------------------------

def mm_square(x0, y0, x1, y1):
    return [[[(x0, y0), (x1, y0), (x1, y1), (x0, y1)]]]


def test_the_design_is_written_on_the_1_nm_grid():
    design = {'units': 'mm', 'chips': [], 'shapes': [{'layer': 1, 'kind': 'poly', 'polygons': mm_square(0, 0, 0.0010004, 0.001)}],
              'ground': []}
    dmap = {'layers': {'1': {'shapes': '3/0'}}}
    layout, cell, _ = drc_design.build_layout(design, dmap)
    assert layout.dbu == pytest.approx(0.001)
    shapes = db.Region(cell.begin_shapes_rec(layout.layer(3, 0)))
    assert shapes.bbox().width() == 1000 and shapes.bbox().height() == 1000  # 1000.4 nm snapped to 1000 nm


def test_a_design_in_an_unknown_unit_is_refused():
    with pytest.raises(DrcError, match='The design is in "inch"'):
        drc_design.build_layout({'units': 'inch'}, {})


def test_ground_planes_without_a_mapping_and_degenerate_rings_are_handled():
    design = {'units': 'mm', 'chips': [],
              'shapes': [{'layer': 1, 'kind': 'poly', 'polygons': [mm_square(0, 0, 1, 1)[0] + [[(0.2, 0.2), (0.4, 0.2), (0.4, 0.4), (0.2, 0.4)]],
                                                                   [[(0, 0), (1, 1)]]]}],
              'ground': [{'layer': 1, 'polygons': mm_square(0, 0, 2, 2)}, {'layer': 3, 'polygons': mm_square(0, 0, 2, 2)}]}
    dmap = {'layers': {'1': {'shapes': '3/0', 'ground': '3/4'}}}
    layout, cell, report = drc_design.build_layout(design, dmap)
    assert report['unmapped'] == [3] and report['written'] == ['3/0', '3/4'] and report['origin'] == (0.0, 0.0)
    shapes = db.Region(cell.begin_shapes_rec(layout.layer(3, 0)))
    assert shapes.count() == 1 and shapes.area() * 0.001 ** 2 == pytest.approx(1e6 - 0.04e6)  # um2: the hole is kept


def test_checking_a_design_needs_a_design_map():
    with pytest.raises(DrcError, match='This rule set has no design_map'):
        drc_design.check_design({'units': 'mm'}, {'rules': []})
