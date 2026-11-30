"""How the DRC measures a foundry submission and real outlines (services/drc.py, services/drc_deck.py,
services/drc_design.py). The layer names, layer numbers, rule codes and every number in a rule are made up for the test; they are not a foundry's.

- A cell that places chips (with a deck "submission" section) is checked chip by chip, each chip in its own frame (its
  chip edge centered at 0,0 there); rules that read both tiers run on the chips of a flip-chip stack placed together;
  shapes in the top are left to the submission's top_level rule.
- space(L) is "space and notch"; space(L, no_notch) only between shapes (an air bridge's feet face each other across
  its crossover, which is no space).
- rectangle(L, rotated): a rectangle at any angle.
- enclosure(A, B) == v: B reaches exactly v beyond A all around; shapes joined to B beyond the margin (the crossover
  between two feet) are not a wider margin, a whole side further out is.
- On curved and rotated outlines (a polygon circle) a measurement short of the limit by less than one grid step
  (the design's GDS grid, 1 nm by default) passes; between shapes drawn along x and y it is exact.
- width/space(..., waive(D, d)): what lies within d um of a junction of the device layer D is waived.
- A chip of a Design-tab stack is checked alone; the chip under a flip chip moves to the other tier only when the
  design_map says so.
- The design check marks wirebond pads with the deck's Pad purpose (or a design_map layer's "pads") when the
  design_map says how to find them ("pad_marking"), and writes each check's GDS files in a folder of its own.
"""
from __future__ import annotations

import math
from pathlib import Path

import klayout.db as db
import pytest

from backend.services import drc, drc_deck as dd
from backend.services.drc import DrcError

LAYERS = {
    'TM1_DRAW': {'gds': '1/0', 'tier': 'Top Tier'}, 'TUBM': {'gds': '32/0', 'tier': 'Top Tier'},
    'TIND': {'gds': '30/0', 'tier': 'Top Tier'}, 'TEdge': {'gds': '901/0', 'tier': 'Top Tier'},
    'BM1_DRAW': {'gds': '3/1', 'tier': 'Bottom Tier'}, 'BUBM': {'gds': '3/0', 'tier': 'Bottom Tier'},
    'BIND': {'gds': '31/0', 'tier': 'Bottom Tier'}, 'BEdge': {'gds': '951/0', 'tier': 'Bottom Tier'},
}
SUBMISSION = {'top_level': {'code': 'SUB.TOP'}}
PAD_MARKING = {'square_um': 80.0, 'reach_um': 600.0}  # made-up pad size and reach, um


def _expand(rules, layers=None, **extra):
    return dd.expand({'version': 2, 'tiers': {'T': 'B', 'B': 'T'}, 'layers': layers or LAYERS, 'rules': rules, **extra})


def _counts(res):
    return {r['id']: r['count'] for r in res['rules']}


def _circle(r_dbu: float, n: int = 64, at=(0, 0)) -> db.Polygon:
    """A circle of n vertices, one on the x axis."""
    return db.Polygon([db.Point(round(at[0] + r_dbu * math.cos(2 * math.pi * k / n)),
                                round(at[1] + r_dbu * math.sin(2 * math.pi * k / n))) for k in range(n)])


# ------------------------------------------------------------------ chip by chip
def _submission(dbu=0.001):
    """T chip TA (edge centered) with an under-bump pad; B chip BA under it (a flip-chip stack); T chip TB elsewhere."""
    lay = db.Layout()
    lay.dbu = dbu
    top = lay.create_cell('TOP')
    ta, ba, tb = lay.create_cell('TA'), lay.create_cell('BA'), lay.create_cell('TB')
    for c, edge in ((ta, (901, 0)), (tb, (901, 0)), (ba, (951, 0))):
        c.shapes(lay.layer(*edge)).insert(db.Box(-60000, -60000, 60000, 60000))
        c.shapes(lay.layer(3, 1) if c is ba else lay.layer(1, 0)).insert(db.Box(-50000, -50000, -38000, 50000))
    ta.shapes(lay.layer(32, 0)).insert(db.Box(-18000, -18000, 18000, 18000))
    ba.shapes(lay.layer(31, 0)).insert(db.Box(-9000, -9000, 9000, 9000))  # 9 um inside TA's pad once stacked
    top.insert(db.CellInstArray(ta.cell_index(), db.Trans(db.Trans.M0, 250000, 0)))  # flipped onto BA
    top.insert(db.CellInstArray(ba.cell_index(), db.Trans(250000, 0)))
    top.insert(db.CellInstArray(tb.cell_index(), db.Trans(0, 0)))
    return lay, top


def test_a_submission_top_is_checked_chip_by_chip_and_stacks_together():
    lay, top = _submission()
    deck = _expand({'CE.C': 'centered(Edge)', 'MET.S.1': 'space(MET) >= 200',
                    'JOIN.E.1': 'enclosure(IND, opposite(UBM)) >= 8'},
                   layers={**LAYERS, 'MET': 'M1_DRAW'}, submission=SUBMISSION)
    res = drc.check_cell(lay, top, deck)
    # each chip's edge is centered in its own frame, and TA's metal is not measured against TB's (130 um away)
    assert _counts(res) == {'TCE.C': 0, 'BCE.C': 0, 'TMET.S.1': 0, 'BMET.S.1': 0, 'TJOIN.E.1': 0, 'BJOIN.E.1': 0,
                            'SUB.TOP': 0}
    assert [r['skipped'] for r in res['rules'] if r['id'] == 'BJOIN.E.1'] == [None]  # BA's bump met TA's pad
    assert res['layers'] == ['1/0', '3/1', '31/0', '32/0', '901/0', '951/0']
    # the same cell flattened: the chips' metal faces across the top, and the edges are not centered
    flat = drc.check(drc.regions_of_cell(lay, top), lay.dbu, deck)
    assert _counts(flat)['TCE.C'] == 1


def test_markers_of_a_chip_land_where_the_chip_is_placed_and_top_shapes_are_left_to_the_submission():
    lay, top = _submission()
    top.shapes(lay.layer(1, 0)).insert(db.Box(600000, 0, 601000, 500))  # thinner than the rule, but in the top
    deck = _expand({'MET.W.1': 'width(MET) >= 25'}, layers={**LAYERS, 'MET': 'M1_DRAW'}, submission=SUBMISSION)
    res = drc.check_cell(lay, top, deck)
    assert _counts(res) == {'TMET.W.1': 2, 'BMET.W.1': 1, 'SUB.TOP': 1}  # the 12 um strip of TA, TB and BA
    xs = sorted(round(m['bbox'][0]) for m in res['markers'] if m['rule'] == 'TMET.W.1')
    assert xs == [-50, 200]  # TB at 0, TA at 250 um (mirrored about x: x is unchanged)
    (top_message,) = [m['message'] for m in res['markers'] if m['rule'] == 'SUB.TOP']
    assert top_message == ('A shape at the top level (1/0): the submission rules allow shapes only inside a chip; '
                           'move it into a chip')


def test_a_cell_without_a_submission_section_is_checked_flattened():
    lay, top = _submission()
    res = drc.check_cell(lay, top, _expand({'CE.C': 'centered(Edge)'}))
    assert _counts(res)['TCE.C'] == 1


# ------------------------------------------------------------------ the measurements
def _run(rules, regions, dbu=0.001, layers=None, **extra):
    d = {'version': 2, 'layers': layers or {'A': '1/0', 'B': '2/0', 'D': '20/1'}, 'rules': rules, **extra}
    return _counts(drc.check(regions, dbu, dd.expand(d)))


def test_space_is_space_and_notch_and_no_notch_only_between_shapes():
    # a U whose arms are 2.5 um apart, and a box 4.5 um from it
    u = db.Polygon([db.Point(*p) for p in [(0, 0), (7000, 0), (7000, 12000), (4750, 12000), (4750, 2000), (2250, 2000),
                                            (2250, 12000), (0, 12000)]])
    regions = {'1/0': db.Region([u, db.Box(11500, 0, 14000, 12000)])}
    assert _run({'S.1': 'space(A) >= 3', 'S.2': 'space(A, no_notch) >= 3', 'S.3': 'space(A, no_notch) >= 6'}, regions) == \
        {'S.1': 1, 'S.2': 0, 'S.3': 1}
    with pytest.raises(DrcError, match='no_notch is for the space of one layer'):
        _run({'S.4': 'space(A, B, no_notch) >= 3'}, regions)


def test_rectangle_rotated_takes_a_rectangle_at_any_angle():
    rot = db.Polygon(db.DPolygon(db.DBox(-8000, -2500, 8000, 2500)).transformed(db.DCplxTrans(1, 25, False, 0, 0)))
    slanted = db.Polygon([db.Point(*p) for p in [(20000, 0), (31000, 0), (33500, 5000), (22500, 5000)]])  # parallelogram
    regions = {'1/0': db.Region([rot, slanted, db.Box(40000, 0, 46000, 2500)])}
    assert _run({'R.1': 'rectangle(A)', 'R.2': 'rectangle(A, rotated)'}, regions) == {'R.1': 2, 'R.2': 1}


@pytest.mark.parametrize('angle', [0, 37])
def test_exact_enclosure_lets_a_crossover_join_the_feet_but_not_a_wider_margin(angle):
    """Landing pads enclosed by the bridge feet by exactly 2 um: a bridge (two feet and the crossover between them)
    passes; a foot 0.5 um wider on one side, or one 0.5 um short, fails."""
    def bridge(extra=0.0, short=0.0):
        landings = [db.DBox(-20, -6, -14, 6), db.DBox(14, -6, 20, 6)]
        feet = [db.DBox(-22 - extra, -8, -12, 8), db.DBox(12, -8, 22, 8 - short)]
        return landings, feet + [db.DBox(-12, -3, 12, 3)]
    t = db.DCplxTrans(1 / 0.001, angle, False, 0, 0)
    for (extra, short), want in (((0, 0), 0), ((0.5, 0), 1), ((0, 0.5), 1)):
        landings, bridges = bridge(extra, short)
        regions = {'3/0': db.Region([db.Polygon(db.DPolygon(b).transformed(t)) for b in landings]).merged(),
                   '4/0': db.Region([db.Polygon(db.DPolygon(b).transformed(t)) for b in bridges]).merged()}
        assert _run({'LAND.E.1': 'enclosure(LAND, AB) == 2'}, regions, layers={'LAND': '3/0', 'AB': '4/0'}) == \
            {'LAND.E.1': want}, (angle, extra, short)


def test_a_curved_outline_short_by_less_than_a_grid_step_passes_and_a_straight_one_does_not():
    # a circle of radius 6 um in one of radius 12.005 um, 256 vertices each: the flats are about 0.5 nm short of 6 um apart
    regions = {'30/0': db.Region(_circle(6000, 256)), '32/0': db.Region(_circle(12005, 256))}
    layers = {'IND': '30/0', 'UBM': '32/0'}
    assert _run({'JOIN.E.1': 'enclosure(IND, UBM) >= 6'}, regions, layers=layers) == {'JOIN.E.1': 0}
    assert _run({'E.2': 'enclosure(IND, UBM) >= 6.02'}, regions, layers=layers)['E.2'] > 0
    # boxes: 5.998 um is short of 6 um, whatever the rounding of curves
    boxes = {'30/0': db.Region(db.Box(-12000, -12000, 12000, 12000)), '32/0': db.Region(db.Box(-17998, -17998, 17998, 17998))}
    assert _run({'JOIN.E.1': 'enclosure(IND, UBM) >= 6'}, boxes, layers=layers) == {'JOIN.E.1': 4}  # all four sides


def test_waive_leaves_out_what_lies_within_the_deck_s_distance_of_a_junction():
    # finger junction (1 nm units): taper + finger on the left, base on the right; the notch between the taper and
    # the base is narrow next to the finger. The same notch drawn 20 um away from any device is not waived.
    taper = db.Polygon([db.Point(*p) for p in [(-2300, -1000), (-2300, 1000), (-1300, 100), (-1300, -100)]])
    finger = db.Box(-1300, -100, -300, 100)
    base = db.Box(0, -1000, 1500, 1000)
    pad = db.Box(-2800, -1000, -2300, 1000)
    device = db.Polygon([db.Point(*p) for p in [(-2300, -1000), (-2300, 1000), (-1300, 100), (0, 100), (0, -100), (-1300, -100)]])
    far = [s.moved(0, 20000) for s in (taper, finger, base, pad)]
    jj = db.Region([taper, finger, base, pad] + far)
    regions = {'20/0': jj, '20/1': db.Region(device), '25/0': db.Region(device.moved(0, 20000))}
    layers = {'JJ_AREA': '20/0', 'D': '20/1', 'X': '25/0'}
    counts = _run({'S.1': 'space(JJ_AREA + D + X, waive(D, 1.8)) >= 2', 'S.2': 'space(JJ_AREA + D + X) >= 2'}, regions, layers=layers)
    assert counts == {'S.1': 2, 'S.2': 4}  # the far junction's two notches (above and below), without the waiver all four
    with pytest.raises(DrcError, match='waive needs "waive_um"'):
        drc.validate_deck({'rules': [{'kind': 'space', 'layer': '20/0', 'value': 2, 'waive': '20/1'}]})


def test_the_settings_are_read_and_written_back_and_both_tier_rules_are_marked():
    d = {'version': 2, 'tiers': {'T': 'B', 'B': 'T'}, 'layers': {**LAYERS, 'TBR': {'gds': '4/0', 'tier': 'Top Tier'},
                                                                   'BBR': {'gds': '3/1', 'tier': 'Bottom Tier'},
                                                                   'TJJ_PATCH': {'gds': '20/1', 'tier': 'Top Tier'},
                                                                   'BJJ_PATCH': {'gds': '20/1', 'tier': 'Bottom Tier'}},
         'rules': {'BR.S.1': 'space(BR, no_notch) >= 6', 'PAD.R.1': 'rectangle(UBM, rotated)',
                   'MET.W.J': 'width(M1_DRAW, waive(JJ_PATCH, 1.8)) >= 0.6', 'BR.BB.S.1': 'space(TBR, BBR) >= 6',
                   'JOIN.E.1': 'enclosure(IND, opposite(UBM)) >= 8', 'MET.W.1': 'width(M1_DRAW) >= 2'}}
    rules = {r['id']: r for r in drc.validate_deck(dd.expand(d))['rules']}
    assert rules['TBR.S.1']['no_notch'] and rules['BPAD.R.1']['rotated'] and rules['BMET.W.J']['waive'] == '20/1'
    assert rules['BMET.W.J']['waive_um'] == 1.8
    assert [k for k, r in rules.items() if r['stack']] == ['BR.BB.S.1', 'TJOIN.E.1', 'BJOIN.E.1']
    text = {k: dd.sentence(r) for k, r in rules.items()}  # written back as sentences (Edit rules, converting a deck)
    assert (text['TBR.S.1'], text['BPAD.R.1'], text['BMET.W.J']) == \
        ('space(4/0, no_notch) >= 6', 'rectangle(3/0, rotated)', 'width(3/1, waive(20/1, 1.8)) >= 0.6')
    with pytest.raises(DrcError):
        dd.expand({**d, 'rules': {'A.1': 'area(M1_DRAW, no_notch) >= 1'}})


def test_an_empty_layer_is_centered():
    assert _run({'C.1': 'centered(A)'}, {'1/0': db.Region()}, layers={'A': '1/0'}) == {'C.1': 0}


# ------------------------------------------------------------------ a chip of a Design-tab stack
def test_a_chip_of_a_stack_is_checked_alone_and_the_chip_under_a_flip_chip_moves_tier_only_when_asked(tmp_path):
    """The Design tab sends the chip shown (its shapes tagged with it): that chip is checked with its own outline as
    the chip edge, centered. With "under_flip_chip": "opposite_tier" in the design_map, the chip under a flipped chip
    is checked on the other tier's layers."""
    from backend.services import drc_design

    def square(h, at=0.0):
        return [[[(at - h, -h), (at + h, -h), (at + h, h), (at - h, h)]]]

    chips = [{'name': 'c1', 'bounds': [-3.0, -3.0, 3.0, 3.0], 'flipped': False},
             {'name': 'c2', 'bounds': [-2.0, -2.0, 2.0, 2.0], 'flipped': True}]
    dmap = {'chip_edge': '901/0', 'layers': {'1': {'shapes': '1/0'}}}
    rules = {'CE.C': 'centered(Edge)', 'CE.SIZE': 'size(Edge) == 6000 x 6000'}
    v = drc.validate_deck(_expand(rules, design_map={**dmap, 'under_flip_chip': 'opposite_tier'}))
    assert v['tier_keys']['1/0'] == '3/1' and v['tier_keys']['901/0'] == '951/0' and v['tier_keys']['951/0'] == '901/0'
    for chip, keys, opposite in ((chips[0], {'3/1', '951/0'}, True), (chips[1], {'1/0', '901/0'}, False)):
        design = {'units': 'mm', 'chips': chips,
                  'shapes': [{'layer': 1, 'kind': 'poly', 'chip': chip['name'], 'polygons': square(0.1, 0.5)}], 'ground': []}
        res = drc_design.check_design(design, v, tmp_path / chip['name'])
        assert set(res['layers']) == keys and res['opposite_tier'] is opposite and res['chip'] == chip['name']
        counts = _counts(res)
        assert counts['BCE.C' if opposite else 'TCE.C'] == 0
        assert counts['BCE.SIZE' if opposite else 'TCE.SIZE'] == (0 if opposite else 1)  # the 4 mm chip alone
    # without the setting the chip under the flip chip stays on the design_map's own layers
    plain = drc.validate_deck(_expand(rules, design_map=dmap))
    design = {'units': 'mm', 'chips': chips,
              'shapes': [{'layer': 1, 'kind': 'poly', 'chip': 'c1', 'polygons': square(0.1, 0.5)}], 'ground': []}
    res = drc_design.check_design(design, plain, tmp_path / 'plain')
    assert set(res['layers']) == {'1/0', '901/0'} and res['opposite_tier'] is False and _counts(res)['TCE.SIZE'] == 0
    # a single chip is written as it is
    single = {'units': 'mm', 'chips': [chips[0]], 'shapes': [{'layer': 1, 'kind': 'poly', 'polygons': square(0.1)}], 'ground': []}
    assert set(drc_design.check_design(single, plain, tmp_path / 'single')['layers']) == {'1/0', '901/0'}


# ------------------------------------------------------------------ wirebond pads marked with the pad purpose
def test_the_design_check_marks_wirebond_pads_with_the_pad_purpose_and_the_edge_rule_leaves_them_out(tmp_path):
    """An edge rule may leave out bondpads (marked with the deck's Pad purpose, here 7, drawn over the pad's metal,
    which stays on drawing) and the ground plane (fill). The design check marks each wirebond pad from the geometry: the
    deck's square (80 um here) fits, within the deck's reach (600 um) of the chip's edge, facing it. A line along the edge, a big pad in the
    middle of the chip, a pad behind another component's metal and a qubit (a component with a junction) are not
    pads."""
    from backend.services import drc_design

    def rect(x0, y0, x1, y1):
        return [[[(x0, y0), (x1, y0), (x1, y1), (x0, y1)]]]

    deck = drc.validate_deck(dd.expand({
        'version': 2, 'name': 'Lab',
        'layers': {'M1_DRAW': {'gds': '1/0 + 1/4', 'group': 'base_metal', 'tier': 'Chip'}, 'M1_FILL': '1/4', 'M1_PAD': '1/7',
                   'Edge': {'gds': '95/0', 'group': 'auxiliary', 'tier': 'Chip'}},
        'rules': {'EDGE.1': {'check': 'enclosure(M1_DRAW, Edge) >= 100', 'exclude': 'M1_PAD + M1_FILL',
                             'requires': 'M1_FILL'}},
        'design_map': {'center_on_chip': False, 'chip_edge': '95/0', 'layers': {'1': {'shapes': '1/0', 'ground': '1/4'}},
                       'pad_marking': PAD_MARKING},
        'library': {'purposes': [{'name': 'Drawing', 'datatype': 0}, {'name': 'Fill', 'datatype': 4},
                                 {'name': 'Pad', 'datatype': 7}]}}))
    assert drc_design.pad_datatype(deck) == 7
    design = {'units': 'mm', 'chips': [{'name': 'main', 'bounds': [0, 0, 4, 4]}], 'ground': [
        {'layer': 1, 'polygons': rect(0.01, 0.01, 3.99, 0.02)}],  # a ground strip along the bottom edge (fill)
        'shapes': [
            {'layer': 1, 'component': 'LP1', 'polygons': rect(0.05, 1.9, 0.25, 2.1)},     # a pad 50 um from the edge
            {'layer': 1, 'component': 'R1', 'polygons': rect(0.25, 1.99, 1.5, 2.01)},     # its 20 um line, 250 um in
            {'layer': 1, 'component': 'L1', 'polygons': rect(0.5, 0.06, 3.5, 0.07)},      # a 10 um line 60 um from the edge
            {'layer': 1, 'component': 'Q1', 'polygons': rect(1.8, 1.8, 2.2, 2.2)},        # a big pad mid chip
            {'layer': 1, 'component': 'LP2', 'polygons': rect(3.7, 1.0, 3.9, 1.2)},       # a pad 100 um in ...
            {'layer': 1, 'component': 'W', 'polygons': rect(3.92, 0.9, 3.94, 1.3)},       # ... behind a wall of metal
            {'layer': 1, 'component': 'Q2', 'polygons': rect(1.0, 3.75, 1.3, 3.9)},       # a qubit pad 100 um from the top
            {'layer': 1, 'component': 'Q2', 'kind': 'junction', 'polygons': rect(1.1, 3.7, 1.11, 3.75)}]}  # its junction
    res = drc_design.check_design(design, deck, tmp_path)
    assert res['pads_marked'] == 1 and '1/7' in res['layers']
    pads = drc.regions_of_cell(*_read(res['gds']))['1/7']
    assert pads.bbox() == db.Box(50_000, 1_900_000, 250_000, 2_100_000)  # LP1 only (50-250 x 1900-2100 um at 1 nm)
    del deck['design_map']['pad_marking']
    assert drc_design.check_design(design, deck, tmp_path / 'unmarked')['pads_marked'] == 0  # the deck says how, or none
    # the 10 um line 60 um from the bottom edge and the wall 60 um from the right one; LP1 (50 um) and the ground strip
    # (10 um) do not count
    near = sorted((round(e[0][0], 4), round(e[0][1], 4)) for e in (m['edges'][0] for m in res['markers']))
    assert len(res['markers']) == 2 and {m['rule'] for m in res['markers']} == {'EDGE.1'}
    assert any(abs(y - 0.06) < 1e-9 for _x, y in near) and any(abs(x - 3.94) < 1e-9 for x, _y in near)


def test_pad_marking_must_be_two_numbers_above_0():
    from backend.services import drc_design

    assert drc_design.pad_marking({}) is None
    assert drc_design.pad_marking({'pad_marking': {'square_um': '80', 'reach_um': 600}}) == PAD_MARKING
    for bad in ({'square_um': 80}, {'square_um': 0, 'reach_um': 600}, [80, 600], {'square_um': 'x', 'reach_um': 1}):
        with pytest.raises(DrcError, match='pad_marking'):
            drc_design.pad_marking({'pad_marking': bad})


def test_a_design_map_layer_can_name_its_pad_layer_itself(tmp_path):
    """A design_map layer entry's "pads" is where its wirebond pads are marked, for a deck with no Pad purpose."""
    from backend.services import drc_design

    deck = drc.validate_deck(dd.expand({
        'version': 2, 'name': 'Lab', 'layers': {'M1_DRAW': {'gds': '3/0', 'tier': 'Chip'}, 'Edge': {'gds': '95/0', 'tier': 'Chip'}},
        'rules': {'MET.W.1': 'width(M1_DRAW) >= 2'},
        'design_map': {'center_on_chip': False, 'chip_edge': '95/0', 'layers': {'1': {'shapes': '3/0', 'pads': '44/0'}},
                       'pad_marking': PAD_MARKING}}))
    assert drc_design.pad_datatype(deck) is None
    design = {'units': 'mm', 'chips': [{'name': 'main', 'bounds': [0, 0, 2, 2]}], 'ground': [],
              'shapes': [{'layer': 1, 'component': 'LP', 'polygons': [[[(0.05, 0.9), (0.25, 0.9), (0.25, 1.1), (0.05, 1.1)]]]}]}
    res = drc_design.check_design(design, deck, tmp_path)
    assert res['pads_marked'] == 1 and '44/0' in res['layers'] and '3/0' in res['layers']


def test_each_design_check_writes_its_gds_in_a_folder_of_its_own(tmp_path):
    """Two checks at once must not read back each other's files."""
    from backend.services import drc_design

    deck = drc.validate_deck(dd.expand({
        'version': 2, 'name': 'Lab', 'layers': {'M1_DRAW': {'gds': '3/0', 'tier': 'Chip'}, 'Edge': {'gds': '95/0', 'tier': 'Chip'}},
        'rules': {'MET.W.1': 'width(M1_DRAW) >= 2'},
        'design_map': {'chip_edge': '95/0', 'layers': {'1': {'shapes': '3/0'}}}}))
    design = {'units': 'mm', 'chips': [{'name': 'main', 'bounds': [0, 0, 1, 1]}], 'ground': [],
              'shapes': [{'layer': 1, 'component': 'A', 'polygons': [[[(0.1, 0.1), (0.2, 0.1), (0.2, 0.2), (0.1, 0.2)]]]}]}
    a = drc_design.check_design(design, deck, tmp_path)
    b = drc_design.check_design(design, deck, tmp_path)
    assert Path(a['gds']).parent != Path(b['gds']).parent and Path(a['gds']).is_file() and Path(b['gds']).is_file()
    assert all(Path(p).parent.parent == tmp_path and Path(p).parent.name.startswith('check_') for p in [a['gds']])


def _read(path):
    layout = db.Layout()
    layout.read(path)
    return layout, layout.top_cell()


def test_a_helper_or_cut_out_shape_is_not_written_even_with_a_gds_layer_of_its_own():
    from backend.services import drc_design

    square = [[[(0.0, 0.0), (0.1, 0.0), (0.1, 0.1), (0.0, 0.1)]]]
    deck = drc.validate_deck(_expand({'R': 'width(Edge) >= 1'}, design_map={'chip_edge': '901/0', 'layers': {'1': {'shapes': '1/0'}}}))
    shapes = [{'layer': 1, 'kind': 'poly', 'polygons': square, 'gds': [7, 0]},
              {'layer': 1, 'kind': 'poly', 'polygons': square, 'gds': [8, 0], 'helper': True},
              {'layer': 1, 'kind': 'poly', 'polygons': square, 'gds': [9, 0], 'subtract': True}]
    design = {'units': 'mm', 'chips': [{'name': 'c1', 'bounds': [-3.0, -3.0, 3.0, 3.0], 'flipped': False}],
              'shapes': shapes, 'ground': []}
    report = drc_design.build_layout(design, deck['design_map'], deck.get('tier_keys'))[2]
    assert '7/0' in report['written'] and '8/0' not in report['written'] and '9/0' not in report['written']
