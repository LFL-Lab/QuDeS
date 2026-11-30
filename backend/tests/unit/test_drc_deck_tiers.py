"""Rule-language features for decks of flip-chip stacks and decks whose numbers come later (services/drc_deck.py,
services/drc.py). Layers and codes are QPDK's where QPDK has one (backend/drc_decks); the other codes and every number in a rule are made up.

- Tiers: a deck with "tiers" ({"T": "B", "B": "T"}) reads a layer named without its tier as each tier's own (PAD:
  TPAD, BPAD) and opposite(X) as the other tier's; such a rule is checked once per tier, its code led by the tier
  (EDGE.1 -> TEDGE.1, BEDGE.1). A rule whose layers read the same on every tier stays one rule under its code; a name only
  one tier has gives that tier's rule alone; a name no tier has is an error naming the rule.
- 0 where only a number above 0 means anything is a placeholder (pending: listed, not checked), so a deck whose numbers
  are entered later can be saved; an enclosure above or equal to 0 is a real value, an enclosure of 0 a placeholder; a negative number is still refused.
- manual(): a rule checked by hand is listed with its note and never run. x_width(L): the extent along x of each shape.
- empty(), overlap_vertices(), total_area(), bridge short_edges and pitch, dolan_finger recognized.
- The "submission" section: hierarchy and cell names of a GDS handed to a foundry.
"""
from __future__ import annotations

import klayout.db as db
import pytest

from backend.services import drc, drc_deck as dd
from backend.services.drc import DrcError

LAYERS = {
    'TPAD': {'gds': '30/0', 'tier': 'Top Tier'}, 'TM1_DRAW': {'gds': '1/0 + 1/4', 'tier': 'Top Tier'},
    'TM2_DRAW': {'gds': '2/0 + 2/4', 'tier': 'Top Tier'}, 'TJJ_AREA': {'gds': '20/0', 'tier': 'Top Tier'},
    'TEdge': {'gds': '901/0', 'tier': 'Top Tier'}, 'TPADKO': {'gds': '32/0', 'tier': 'Top Tier'},
    'BPAD': {'gds': '31/0', 'tier': 'Bottom Tier'}, 'BM1_DRAW': {'gds': '3/1 + 3/4', 'tier': 'Bottom Tier'},
    'BM2_DRAW': {'gds': '4/1 + 4/4', 'tier': 'Bottom Tier'}, 'BJJ_AREA': {'gds': '20/1', 'tier': 'Bottom Tier'},
    'BEdge': {'gds': '951/0', 'tier': 'Bottom Tier'},
    'NOTE1': {'gds': '199/0', 'tier': 'Other'},
    'MET': 'M1_DRAW + M2_DRAW',
}
TIERS = {'T': 'B', 'B': 'T'}


def deck(rules, **extra):
    return {'version': 2, 'name': 'Stack', 'tiers': TIERS, 'layers': LAYERS, 'rules': rules, **extra}


def by_id(d):
    return {r['id']: r for r in drc.validate_deck(dd.expand(d))['rules']}


# ------------------------------------------------------------------ tiers
def test_a_rule_without_tiers_runs_on_each_tier_under_the_tier_s_code():
    r = by_id(deck({'EDGE.1': 'rectangle(Edge)', 'PAD.W.1': 'width(PAD) >= 2', 'MET.S.1.DFM': 'space(M1_DRAW) >= 3'}))
    assert set(r) == {'TEDGE.1', 'BEDGE.1', 'TPAD.W.1', 'BPAD.W.1', 'TMET.S.1.DFM', 'BMET.S.1.DFM'}
    assert (r['TEDGE.1']['layer'], r['BEDGE.1']['layer']) == ('901/0', '951/0')
    assert (r['TPAD.W.1']['layer'], r['BPAD.W.1']['layer']) == ('30/0', '31/0')
    # the class is the code's as written: the tier letter in front changes nothing
    assert r['TPAD.W.1']['class'] == 'M' and r['BMET.S.1.DFM']['class'] == 'D' and r['BMET.S.1.DFM']['severity'] == 'warning'


def test_opposite_names_the_other_tier_s_layer_and_combinations_read_per_tier():
    r = by_id(deck({'PAD.JJ.S.2': 'space(PAD, opposite(JJ_AREA)) >= 5', 'PAD.MET.E.1': 'enclosure(PAD, opposite(MET)) >= 1',
                    'MET.A.1': 'area(MET) >= 4'}))
    assert (r['TPAD.JJ.S.2']['layer'], r['TPAD.JJ.S.2']['layer2']) == ('30/0', '20/1')
    assert (r['BPAD.JJ.S.2']['layer'], r['BPAD.JJ.S.2']['layer2']) == ('31/0', '20/0')
    assert r['TPAD.MET.E.1']['layer2'] == '3/1,3/4,4/1,4/4'
    assert r['BMET.A.1']['layer'] == '3/1,3/4,4/1,4/4'
    assert r['TPAD.JJ.S.2']['stack'] and r['TPAD.MET.E.1']['stack'] and not r['BMET.A.1']['stack']


def test_a_rule_that_reads_the_same_on_every_tier_is_one_rule_and_a_one_tier_name_one_tier():
    r = by_id(deck({'EDGE.T.1': 'rectangle(TEdge)', 'TXT.1': 'width(NOTE1) >= 1', 'KO.E.1': 'enclosure(PAD, PADKO) == 2'}))
    assert set(r) == {'EDGE.T.1', 'TXT.1', 'TKO.E.1'}  # BPADKO is not a layer of this deck: the rule is the T tier's alone
    assert r['EDGE.T.1']['layer'] == '901/0'


def test_a_name_no_tier_has_is_an_error_naming_the_rule_and_tiers_are_checked():
    with pytest.raises(DrcError, match='Rule X.1: unknown layer'):
        dd.expand(deck({'X.1': 'width(NOPE) >= 1'}))
    with pytest.raises(DrcError, match='needs "tiers"'):
        dd.expand({'version': 2, 'layers': {'A': '1/0', 'B': '2/0'}, 'rules': {'X.1': 'space(A, opposite(B)) >= 1'}})
    with pytest.raises(DrcError, match='not a tier'):
        dd.expand(deck({}, tiers={'T': 'B'}))
    with pytest.raises(DrcError, match='"tiers" is written'):
        dd.expand(deck({}, tiers=['T', 'B']))


def test_the_layer_table_words_and_tier_keys_of_a_tiered_deck():
    d = deck({'MET.A.1': 'area(MET) >= 4'})
    out = dd.expand(d)
    assert [t['name'] for t in out['library']['tiers']] == ['Top Tier', 'Bottom Tier', 'Other']
    assert out['tier_keys']['1/0'] == '3/1' and out['tier_keys']['3/4'] == '1/4' and out['tier_keys']['901/0'] == '951/0'
    assert drc.validate_deck(out)['tier_keys'] == out['tier_keys']
    lines = dd.describe(d)
    assert lines[0].startswith('TMET.A.1: each shape of TMET [1/0, 1/4, 2/0, 2/4] at least 4 um2')
    assert dd.dumps(d).index('"tiers"') < dd.dumps(d).index('"layers"')


# ------------------------------------------------------------------ 0 as a placeholder
def test_zero_is_a_number_still_to_come_where_only_a_number_above_0_means_anything():
    r = by_id(deck({'PAD.W.1': 'width(TPAD) >= 0', 'PAD.KO.E.1': 'enclosure(TPAD, TPADKO) == 0',
                    'SZ.1': 'size(TPAD) == 0 x 0', 'V.1': 'vertices(TPAD) between 0 and 0',
                    'D.1': 'weighted_area(TJJ_AREA / 0 + TM1_DRAW / 0) <= 0'}))
    assert r['PAD.W.1']['pending'] and r['SZ.1']['pending'] and r['V.1']['pending'] and r['D.1']['pending']
    assert r['PAD.KO.E.1']['pending']  # exactly 0 beyond: a placeholder too
    assert not by_id(deck({'E.1': 'enclosure(TPAD, TPADKO) >= 0'}))['E.1']['pending']  # just inside: a real rule
    with pytest.raises(DrcError, match='above 0'):
        by_id(deck({'PAD.W.1': 'width(TPAD) >= -1'}))
    region = db.Region(db.Box(0, 0, 1000, 1000))
    result = drc.check({'30/0': region}, 0.001, dd.expand(deck({'PAD.W.1': 'width(TPAD) >= 0'})))
    assert result['rules'][0]['skipped'] == 'value not entered yet' and not result['markers']


# ------------------------------------------------------------------ manual() and x_width()
def test_a_rule_checked_by_hand_is_listed_with_its_note_and_never_run():
    d = deck({'PAD.SYM': {'check': 'manual()', 'note': 'Pads are placed symmetrically'},
              'DECK.VERSION': {'check': 'manual()', 'note': 'Example deck, version 1'}})
    r = by_id(d)
    assert set(r) == {'PAD.SYM', 'DECK.VERSION'} and r['PAD.SYM']['layer'] is None
    result = drc.check({'30/0': db.Region(db.Box(0, 0, 10, 10))}, 0.001, dd.expand(d))
    assert [e['skipped'] for e in result['rules']] == ['checked by hand: Pads are placed symmetrically',
                                                       'checked by hand: Example deck, version 1']
    assert not result['markers'] and dd.sentence(r['PAD.SYM']) == 'manual()'
    with pytest.raises(DrcError, match='takes nothing'):
        by_id(deck({'X.1': 'manual(TPAD)'}))


def test_x_width_measures_each_shape_along_x():
    # two junction gaps (device minus junction metal): 250 nm and 350 nm along x, both 1 um along y (dbu 1 nm)
    regions = {'20/1': db.Region([db.Box(0, 0, 250, 1000), db.Box(5000, 0, 5350, 1000)])}
    d = {'version': 2, 'layers': {'JJ_PATCH': '20/1', 'JJ_AREA': '20/0'}, 'rules': {'JJ.GAP.1': 'x_width(JJ_PATCH - JJ_AREA) == 0.25'}}
    result = drc.check(regions, 0.001, dd.expand(d))
    assert result['rules'][0]['count'] == 1 and 'Width along x 0.35 um' in result['markers'][0]['message']
    assert dd.sentence(by_id({**d, 'tiers': None})['JJ.GAP.1']) == 'x_width(20/1 - 20/0) == 0.25'


def test_span_bins_of_all_zeros_are_still_to_come_so_the_bridge_rules_are_listed_not_checked():
    d = {'version': 2, 'layers': {'AB': '4/0', 'LAND': '3/0'}, 'span_bins': [{'from': 0, 'upto': 0}, {'over': 0, 'upto': 0}],
         'rules': {'AB.1': 'bridge(AB, LAND).symmetric', 'AB.W.2': 'bridge(AB, LAND).crossover_width[2] == 0'}}
    plain = drc.validate_deck(dd.expand(d))
    assert all(r['pending'] for r in plain['rules']) and plain['span_bins'] == d['span_bins']
    assert all(r['pending'] for r in drc.validate_deck(plain)['rules'])  # read again: still to come
    with pytest.raises(DrcError, match='upto must be above'):
        drc.validate_deck(dd.expand({**d, 'span_bins': [{'from': 0, 'upto': 0}, {'over': 1, 'upto': 1}]}))


# ------------------------------------------------------------------ empty(), overlap_vertices(), total_area(), ...
def _run(layers, rules, regions, dbu=0.001, **extra):
    d = {'version': 2, 'layers': layers, 'rules': rules, **extra}
    res = drc.check(regions, dbu, dd.expand(d))
    return {r['id']: r['count'] for r in res['rules']}, res


def test_empty_overlap_vertices_and_total_area():
    old = db.Region(db.Box(0, 0, 1000, 1000))
    met = db.Region(db.Box(0, 0, 10000, 10000))
    # junction metal over the metal edge: a plain rectangle (4 corners inside) and a notched one (8 corners)
    jj = db.Region([db.Box(9000, 1000, 11000, 2000),
                    db.Polygon([db.Point(*p) for p in [(9000, 5000), (11000, 5000), (11000, 7000), (9000, 7000), (9000, 6500),
                                                        (9500, 6500), (9500, 5500), (9000, 5500)]])])
    counts, _ = _run({'OLD': '80/0', 'MET': '1/0', 'JJ_AREA': '20/0'},
                     {'OLD.1': 'empty(OLD)', 'JJ.V.1': 'overlap_vertices(MET, JJ_AREA) >= 6',
                      'JJ.TA.1': 'total_area(JJ_AREA) <= 5', 'JJ.TA.2': 'total_area(JJ_AREA) <= 6'},
                     {'80/0': old, '1/0': met, '20/0': jj})
    assert counts == {'OLD.1': 1, 'JJ.V.1': 1, 'JJ.TA.1': 1, 'JJ.TA.2': 0}  # the junction metal is 2 + 3.5 um2


def air_bridge(shoulder=2000, dx=0, dy=0, turn=False):
    """An air bridge: feet 12 um wide and 9 um long, a crossover 12 - 2 * shoulder wide and 22 um long (1 nm units);
    turn: along y."""
    t, s = 6000, 6000 - shoulder
    pts = [(0, -t), (9000, -t), (9000, -s), (31000, -s), (31000, -t), (40000, -t),
           (40000, t), (31000, t), (31000, s), (9000, s), (9000, t), (0, t)]
    return db.Polygon([db.Point(*((-y, x) if turn else (x, y))) for x, y in pts]).moved(dx, dy)


def test_bridge_short_edges_finds_the_four_shoulders_of_a_bridge():
    regions = {'4/0': db.Region([air_bridge(2000), air_bridge(2500, dy=60000)])}
    counts, res = _run({'AB': '4/0', 'LAND': '3/0'}, {'AB.SH.1': 'bridge(AB, LAND).short_edges == 2'}, regions,
                       span_bins=[{'from': 4, 'upto': 30}])
    assert counts == {'AB.SH.1': 1} and 'has 0 edges of 2 um' in res['markers'][0]['message']


def test_bridge_pitch_is_center_to_center_to_the_nearest_parallel_bridge():
    # three bridges side by side 60 um apart, a fourth 57 um past the third, and a lone one turned a quarter
    br = db.Region([air_bridge(dy=0), air_bridge(dy=60000), air_bridge(dy=120000), air_bridge(dy=177000), air_bridge(dx=400000, turn=True)])
    layers = {'AB': '4/0', 'LAND': '3/0'}
    bins = [{'from': 4, 'upto': 30}]
    counts, res = _run(layers, {'AB.P': 'bridge(AB, LAND).pitch == 60'}, {'4/0': br}, span_bins=bins)
    assert counts == {'AB.P': 2}  # the third and the fourth: 57 um to their nearest (each other); the lone one skipped
    assert all('Pitch to the nearest parallel bridge 57 um is not == 60 um' in m['message'] for m in res['markers'])
    counts, _ = _run(layers, {'AB.P': 'bridge(AB, LAND).pitch <= 59'}, {'4/0': br}, span_bins=bins)
    assert counts == {'AB.P': 2}  # the first and the second: 60 um to their nearest
    counts, _ = _run(layers, {'AB.P': 'bridge(AB, LAND).pitch == 0'}, {'4/0': br}, span_bins=bins)
    assert counts == {'AB.P': 0}  # 0: a value still to come, listed, not checked


def test_a_finger_junction_whose_device_is_not_on_the_finger_and_taper_is_not_recognized():
    # junction metal: finger (taper + 0.25 um finger) on the left, base on the right, a 0.15 um gap (1 nm units)
    finger = db.Polygon([db.Point(*p) for p in [(0, -1200), (1200, -1200), (2200, -125), (3200, -125), (3200, 125),
                                                 (2200, 125), (1200, 1200), (0, 1200)]])
    base = db.Box(3350, -1600, 5200, 1600)
    jj = db.Region([finger, base])
    good = db.Polygon([db.Point(*p) for p in [(1200, -1200), (2200, -125), (3350, -125), (3350, 125), (2200, 125), (1200, 1200)]])
    loose = db.Box(1200, -1200, 3350, 1200)  # a rectangle around taper, finger and gap: more than the gap is off the metal
    for device, expected in ((good, 0), (loose, 1)):
        counts, _ = _run({'JJ_PATCH': '20/1', 'JJ_AREA': '20/0'}, {'JJ.REC': 'dolan_finger(JJ_PATCH, JJ_AREA).recognized'},
                         {'20/0': jj, '20/1': db.Region(device)})
        assert counts == {'JJ.REC': expected}


# ------------------------------------------------------------------ submission: hierarchy and cell names
SUBMISSION = {'top_level': {'code': 'SUB.TOP'}, 'chip_name': {'code': 'SUB.CHIP', 'pattern': '^CHIP[0-9]+$'},
              'cell_name': {'code': 'SUB.CELL', 'pattern': '^[A-Za-z][A-Za-z0-9_]*$'}}


def test_the_submission_s_top_holds_only_chips_and_every_name_is_allowed():
    lay = db.Layout()
    lay.dbu = 0.001
    top = lay.create_cell('WAFER')
    good, bad, other = lay.create_cell('CHIP7'), lay.create_cell('chip_1'), lay.create_cell('CHIPX')
    inner = lay.create_cell('9inner')  # a cell name must start with a letter
    li = lay.layer(1, 0)
    for c in (good, bad, other, inner):
        c.shapes(li).insert(db.Box(0, 0, 1000, 1000))
    good.insert(db.CellInstArray(inner.cell_index(), db.Trans()))
    for n, c in enumerate((good, bad, other)):
        top.insert(db.CellInstArray(c.cell_index(), db.Trans(n * 20000, 0)))
    top.shapes(li).insert(db.Box(-5000, -5000, -4000, -4000))  # a shape at the top level
    result = {'rules': [], 'markers': [], 'counts': {'error': 0, 'warning': 0}}
    drc.check_submission(lay, top, drc.validate_submission(SUBMISSION), result)
    counts = {r['id']: r['count'] for r in result['rules']}
    assert counts == {'SUB.TOP': 1, 'SUB.CHIP': 2, 'SUB.CELL': 1} and result['counts']['error'] == 4
    messages = ' '.join(m['message'] for m in result['markers'])
    assert '"chip_1"' in messages and '"CHIPX"' in messages and '"9inner"' in messages and 'top level (1/0)' in messages
    # one chip checked on its own: its name is the chip's, and its shapes are not "at the top level"
    alone = {'rules': [], 'markers': [], 'counts': {'error': 0, 'warning': 0}}
    drc.check_submission(lay, bad, drc.validate_submission(SUBMISSION), alone)
    assert {r['id']: r['count'] for r in alone['rules']} == {'SUB.TOP': 0, 'SUB.CHIP': 1, 'SUB.CELL': 0}


def test_a_submission_section_is_checked_and_carried_through_the_language():
    with pytest.raises(DrcError, match='unknown part'):
        drc.validate_submission({'top': {'code': 'X'}})
    with pytest.raises(DrcError, match='needs a "pattern"'):
        drc.validate_submission({'chip_name': {'code': 'X'}})
    with pytest.raises(DrcError, match='not a regular expression'):
        drc.validate_submission({'cell_name': {'code': 'X', 'pattern': '('}})
    d = {'version': 2, 'layers': {'M1_DRAW': '1/0'}, 'rules': {'MET.W.1': 'width(M1_DRAW) >= 1'}, 'submission': SUBMISSION}
    assert drc.validate_deck(dd.expand(d))['submission']['chip_name']['code'] == 'SUB.CHIP'
    assert dd.dumps(d).index('"submission"') > dd.dumps(d).index('"rules"')


def test_a_list_form_deck_keeps_its_submission_through_to_v2():
    listed = dd.expand(deck({'MET.A.1': 'area(MET) >= 4'}, submission=SUBMISSION))
    assert listed['submission'] == SUBMISSION
    again = dd.expand(dd.to_v2(listed))
    assert again['submission'] == listed['submission']
    assert again['tier_keys'] == listed['tier_keys']


def test_a_list_form_deck_keeps_a_hand_written_tier_keys_through_to_v2():
    listed = dd.expand(deck({'MET.A.1': 'area(MET) >= 4'}))
    listed['tier_keys'] = {'1/0': '2/0'}
    again = dd.expand(dd.to_v2(listed))
    assert again['tier_keys'] == {'1/0': '2/0'}
