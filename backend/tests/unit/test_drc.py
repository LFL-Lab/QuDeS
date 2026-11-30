"""Design rule checks (services/drc.py): deck validation and persistence, every rule kind on small known geometry
(width, spacing, spacing between layers, enclosure, area, no overlap, grid), severity / disabled / empty-layer
handling, marker content and cap, and the two region sources (a GDS cell, a built Design-tab layout).

The app ships the open QPDK deck (backend/drc_decks/). Without it and without a vault deck nothing is checked."""
import json
from pathlib import Path

import klayout.db as db
import pytest

from backend.services import drc, drc_design, gdsfab
from backend.services.drc import DrcError

DBU = 0.001


def box(x0, y0, x1, y1):
    """A box in um."""
    return db.Box(round(x0 / DBU), round(y0 / DBU), round(x1 / DBU), round(y1 / DBU))


def region(*boxes):
    r = db.Region()
    for b in boxes:
        r.insert(box(*b))
    return r.merged()


def rule(kind, layer='1/0', value=2.0, layer2=None, **extra):
    return {'id': extra.pop('id', 'r1'), 'name': extra.pop('name', 'rule'), 'kind': kind, 'layer': layer, 'layer2': layer2,
            'value': value, **extra}


SPAN_BINS = [{'from': 4, 'upto': 12}, {'over': 12, 'upto': 24}, {'over': 24, 'upto': 36}]  # made-up air bridge bins, um


def run(rules, regions, **kw):
    return drc.check(regions, DBU, {'rules': rules, 'span_bins': SPAN_BINS}, **kw)


# ------------------------------------------------------------------ the deck
def test_an_empty_deck_checks_nothing():
    out = run([], {'1/0': region((0, 0, 1, 1))})
    assert out['markers'] == [] and out['rules'] == [] and out['counts'] == {'error': 0, 'warning': 0}
    assert drc.empty_deck()['rules'] == []


def test_validate_fills_defaults_and_normalizes():
    deck = drc.validate_deck({'rules': [{'kind': 'width', 'layer': '3', 'value': '1.5'}]})
    r = deck['rules'][0]
    assert (r['id'], r['name'], r['layer'], r['value'], r['severity'], r['enabled']) == ('r1', 'Width 1', '3/0', 1.5, 'error', True)
    assert deck['version'] == 1


@pytest.mark.parametrize('rules,msg', [
    ([{'kind': 'nope', 'layer': '1/0', 'value': 1}], 'unknown kind'),
    ([{'kind': 'width', 'layer': 'metal', 'value': 1}], 'must be a layer'),
    ([{'kind': 'width', 'layer': '1/0', 'value': 'wide'}], 'must be a number'),
    ([{'kind': 'width', 'layer': '1/0', 'value': -1}], 'above 0'),  # 0 is a placeholder (pending), a negative is wrong
    ([{'kind': 'width', 'layer': '1/0', 'value': 1, 'severity': 'fatal'}], 'error or warning'),
    ([{'kind': 'separation', 'layer': '1/0', 'value': 1}], 'second layer'),
    ([{'kind': 'width', 'layer': '1/0', 'value': 1, 'id': 'a'}, {'kind': 'space', 'layer': '1/0', 'value': 1, 'id': 'a'}], 'used twice'),
    (['x'], 'not an object'),
])
def test_validate_rejects_bad_rules_with_the_reason(rules, msg):
    with pytest.raises(DrcError, match=msg):
        drc.validate_deck({'rules': rules})


def test_validate_rejects_a_non_deck():
    with pytest.raises(DrcError, match='rules'):
        drc.validate_deck([])


def test_no_overlap_needs_no_value():
    r = drc.validate_deck({'rules': [{'kind': 'no_overlap', 'layer': '1/0', 'layer2': '2/0'}]})['rules'][0]
    assert r['value'] is None and r['layer2'] == '2/0'


@pytest.fixture
def no_rules(tmp_path, monkeypatch):
    """An empty DRC vault."""
    monkeypatch.setenv('QUDES_DRC_VAULT', str(tmp_path / 'vault'))
    return tmp_path / 'vault'


def rules(name):
    return json.dumps({'name': name, 'rules': [{'kind': 'width', 'layer': '1/0', 'value': 1}]})


@pytest.fixture
def no_builtin(monkeypatch, tmp_path):
    """A checkout without backend/drc_decks, as the DRC service's code copy is."""
    monkeypatch.setattr(drc, 'BUILTIN_DIR', tmp_path / 'no_decks')


def test_without_a_vault_deck_the_open_qpdk_deck_is_the_rule_set(no_rules):
    assert drc.vault_ruleset_ids() == [] and drc.builtin_ruleset_ids() == ['qpdk']
    assert drc.ruleset_ids() == ['qpdk'] and drc.resolve(None) == 'qpdk'
    assert drc.load_deck()['name'] == 'QPDK (gdsfactory quantum-rf-pdk)'
    assert drc.builtin('qpdk') and not drc.encrypted('qpdk') and not drc.locked('qpdk')
    assert drc.deck_path('qpdk') == drc.BUILTIN_DIR / 'qpdk.json'


def test_without_any_deck_nothing_is_defined(no_rules, no_builtin):
    assert drc.ruleset_ids() == [] and drc.resolve(None) is None
    assert drc.load_deck()['rules'] == []


def test_the_rule_sets_are_the_decks_in_the_vault_by_name(no_rules):
    no_rules.mkdir()
    for rid in ('zeta', 'beta', 'alpha'):
        (no_rules / f'{rid}.json').write_text(rules(rid.upper()))
    (no_rules / 'Not A Set.json').write_text(rules('no'))
    assert drc.vault_ruleset_ids() == ['alpha', 'beta', 'zeta']
    assert drc.ruleset_ids() == ['qpdk', 'alpha', 'beta', 'zeta']  # the default first, the rest by name
    assert drc.load_deck('zeta')['name'] == 'ZETA'
    assert drc.load_deck('alpha')['rules'][0]['layer'] == '1/0'
    with pytest.raises(DrcError, match='Unknown rule set "nope"'):
        drc.load_deck('nope')
    with pytest.raises(DrcError, match='Unknown rule set'):
        drc.load_deck('../alpha')


def test_without_built_in_decks_the_default_is_the_first_vault_deck(no_rules, no_builtin):
    no_rules.mkdir()
    for rid in ('zeta', 'alpha'):
        (no_rules / f'{rid}.json').write_text(rules(rid.upper()))
    assert drc.ruleset_ids() == ['alpha', 'zeta'] and drc.resolve(None) == 'alpha'
    assert drc.load_deck()['name'] == 'ALPHA'


def test_a_vault_deck_of_a_built_in_id_wins(no_rules):
    no_rules.mkdir()
    (no_rules / 'qpdk.json').write_text(rules('Lab QPDK'))
    assert not drc.builtin('qpdk')
    assert drc.deck_path('qpdk') == no_rules / 'qpdk.json'
    assert drc.load_deck('qpdk')['name'] == 'Lab QPDK' and drc.load_deck()['name'] == 'Lab QPDK'
    by = {s['id']: s for s in drc.rulesets()}
    assert by['qpdk']['label'] == 'Lab QPDK' and by['qpdk']['builtin'] is False


def test_a_deck_that_cannot_be_used_is_reported_not_ignored(no_rules):
    no_rules.mkdir()
    bad = no_rules / 'lab.json'
    bad.write_text('{ not json')
    with pytest.raises(DrcError, match='lab.json cannot be used'):
        drc.load_deck('lab')
    bad.write_text(json.dumps({'rules': [{'kind': 'bogus'}]}))
    with pytest.raises(DrcError, match='unknown kind'):
        drc.load_deck('lab')


def test_a_deck_hash_follows_its_file(no_rules):
    no_rules.mkdir()
    (no_rules / 'lab.json').write_text(rules('a'))
    first = drc.deck_hash('lab')
    assert len(first) == 16 and drc.deck_hash('lab') == first
    (no_rules / 'lab.json').write_text(rules('b'))
    assert drc.deck_hash('lab') != first


def test_the_example_rules_file_is_a_valid_deck_but_is_never_loaded_by_itself(no_rules):
    example = Path(__file__).resolve().parents[3] / 'config' / 'drc_rules.example.json'
    deck = drc.validate_deck(json.loads(example.read_text(encoding='utf-8')))
    assert [r['id'] for r in deck['rules']] == ['MET.W.1', 'MET.S.1']
    assert drc.vault_ruleset_ids() == []  # shipping an example does not define any rules


def test_the_public_result_has_codes_and_regions_only(no_rules):
    no_rules.mkdir()
    (no_rules / 'lab.json').write_text(json.dumps({'name': 'lab', 'rules': [{'id': 'MET.W.1', 'name': 'Metal width 2 um', 'kind': 'width',
                                                                              'layer': '1/0', 'value': 2, 'class': 'M'}]}))
    raw = drc.check({'1/0': region((0, 0, 100, 1))}, DBU, drc.load_deck('lab'))
    assert raw['markers'][0]['message']  # the engine words it; what leaves the check does not
    out = drc.public(raw, 'lab')
    assert out['markers'] == [{'rule': 'MET.W.1', 'severity': 'error', 'poly': raw['markers'][0]['poly'], 'bbox': raw['markers'][0]['bbox']}]
    assert out['rules'] == [{'id': 'MET.W.1', 'severity': 'error', 'count': 1, 'skipped': None}]
    assert out['ruleset'] == 'lab' and out['deck_hash'] == drc.deck_hash('lab')
    assert 'width' not in json.dumps(out).lower() and '2 um' not in json.dumps(out)


# ------------------------------------------------------------------ the rule kinds
def test_width():
    regions = {'1/0': region((0, 0, 100, 1), (0, 10, 100, 50))}  # a 1 um wire and a fat bar
    out = run([rule('width', value=2)], regions)
    assert len(out['markers']) == 1 and out['counts']['error'] == 1
    assert 'Width 1 um is below 2 um' in out['markers'][0]['message']
    assert run([rule('width', value=0.5)], regions)['markers'] == []


def test_space_within_a_layer_ignores_what_is_merged():
    regions = {'1/0': region((0, 0, 10, 10), (11, 0, 21, 10))}  # 1 um apart
    assert len(run([rule('space', value=2)], regions)['markers']) == 1
    touching = {'1/0': region((0, 0, 10, 10), (10, 0, 20, 10))}  # merged into one shape: no gap
    assert run([rule('space', value=2)], touching)['markers'] == []


def test_separation_between_two_layers():
    regions = {'1/0': region((0, 0, 10, 10)), '2/0': region((11, 0, 20, 10))}
    out = run([rule('separation', layer2='2/0', value=2)], regions)
    assert out['markers'] and 'Spacing 1 um is below 2 um' in out['markers'][0]['message']
    assert run([rule('separation', layer2='2/0', value=0.5)], regions)['markers'] == []


def test_enclosure_margin_and_uncovered_part():
    regions = {'2/0': region((0, 0, 10, 10)), '1/0': region((1, 1, 9.5, 9))}  # inner is 0.5 from the outer edge on one side
    out = run([rule('enclosure', layer='1/0', layer2='2/0', value=1)], regions)
    assert any('Enclosure' in m['message'] for m in out['markers'])
    sticking_out = {'2/0': region((0, 0, 10, 10)), '1/0': region((5, 5, 15, 9))}
    out = run([rule('enclosure', layer='1/0', layer2='2/0', value=0.1)], sticking_out)
    assert any('Not covered by layer 2/0' in m['message'] for m in out['markers'])
    ok = {'2/0': region((0, 0, 10, 10)), '1/0': region((2, 2, 8, 8))}
    assert run([rule('enclosure', layer='1/0', layer2='2/0', value=1)], ok)['markers'] == []


def test_enclosure_with_nothing_on_the_outer_layer_flags_the_inner():
    out = run([rule('enclosure', layer='1/0', layer2='2/0', value=1)], {'1/0': region((0, 0, 5, 5))})
    assert len(out['markers']) == 1


def test_min_area():
    regions = {'1/0': region((0, 0, 2, 2), (10, 0, 30, 20))}  # 4 um2 and 400 um2
    out = run([rule('area', value=10)], regions)
    assert len(out['markers']) == 1 and 'Area 4 um2 is below 10 um2' in out['markers'][0]['message']


def test_no_overlap():
    regions = {'1/0': region((0, 0, 10, 10)), '2/0': region((5, 5, 15, 15))}
    out = run([rule('no_overlap', layer2='2/0', value=None)], regions)
    assert len(out['markers']) == 1 and 'overlap' in out['markers'][0]['message']
    assert out['markers'][0]['bbox'] == [5, 5, 10, 10]
    far = {'1/0': region((0, 0, 1, 1)), '2/0': region((5, 5, 6, 6))}
    assert run([rule('no_overlap', layer2='2/0', value=None)], far)['markers'] == []


def test_grid():
    r = db.Region(db.Polygon([db.Point(0, 0), db.Point(1003, 0), db.Point(1003, 500), db.Point(0, 500)]))
    out = run([rule('grid', value=0.01)], {'1/0': r})
    assert len(out['markers']) >= 1 and 'off the 0.01 um grid' in out['markers'][0]['message']
    assert run([rule('grid', value=0.001)], {'1/0': r})['markers'] == []


# ------------------------------------------------------------------ results
def test_severity_counts_and_per_rule_summary():
    regions = {'1/0': region((0, 0, 100, 1))}
    out = run([rule('width', value=2, id='a', name='W', severity='warning'), rule('area', value=1, id='b', name='A')], regions)
    assert out['counts'] == {'error': 0, 'warning': 1}
    assert [(r['id'], r['count'], r['severity']) for r in out['rules']] == [('a', 1, 'warning'), ('b', 0, 'error')]
    assert out['markers'][0]['severity'] == 'warning' and out['markers'][0]['name'] == 'W'


def test_disabled_rules_and_rules_on_empty_layers_are_skipped_not_failed():
    out = run([rule('width', value=2, id='a', enabled=False), rule('width', layer='9/0', value=2, id='b')],
              {'1/0': region((0, 0, 100, 1))})
    assert out['markers'] == []
    assert [(r['id'], r['skipped']) for r in out['rules']] == [('a', 'off'), ('b', 'no shapes on 9/0')]


def test_markers_carry_the_picture_of_the_error_and_scale():
    regions = {'1/0': region((0, 0, 100, 1))}
    m = run([rule('width', value=2)], regions)['markers'][0]
    assert m['bbox'] == [0, 0, 100, 1] and len(m['edges']) == 2 and len(m['poly']) >= 3
    mm = run([rule('width', value=2)], regions, scale=1e-3)['markers'][0]
    assert mm['bbox'] == pytest.approx([0, 0, 0.1, 0.001])


def test_markers_are_capped_but_the_counts_stay_exact(monkeypatch):
    monkeypatch.setattr(drc, 'MAX_MARKERS', 3)
    regions = {'1/0': region(*[(i * 10, 0, i * 10 + 1, 1) for i in range(8)])}
    out = run([rule('area', value=100)], regions)
    assert len(out['markers']) == 3 and out['truncated'] and out['rules'][0]['count'] == 8 and out['counts']['error'] == 8


# ------------------------------------------------------------------ sources
def test_regions_of_a_cell_include_the_hierarchy_and_merge():
    doc = gdsfab.new('TOP')
    doc.draw('TOP', '1/0', 'box', [[0, 0], [10, 10]])
    doc.draw('TOP', '1/0', 'box', [[5, 0], [15, 10]])  # overlaps the first: one merged shape
    doc.cell_add('SUB')
    doc.draw('SUB', '2/0', 'box', [[0, 0], [1, 1]])
    doc.instance_add('TOP', 'SUB', x=50, y=0)
    regions = drc.regions_of_cell(doc.layout, doc.cell('TOP'))
    assert sorted(regions) == ['1/0', '2/0'] and regions['1/0'].count() == 1 and regions['2/0'].bbox().left == 50000
    gdsfab.close(doc.id)


def _design(units='mm'):
    sq = lambda x0, y0, x1, y1: [[[[x0, y0], [x1, y0], [x1, y1], [x0, y1], [x0, y0]]]]  # [polygon][ring][point]
    return {
        'units': units,
        'shapes': [
            {'layer': 1, 'subtract': False, 'helper': False, 'polygons': sq(0, 0, 0.1, 0.0005)},  # a 0.5 um wide wire
            {'layer': 1, 'subtract': True, 'helper': False, 'polygons': sq(0.2, 0.2, 0.3, 0.3)},   # ground cut-out
            {'layer': 1, 'subtract': False, 'helper': True, 'polygons': sq(0.5, 0.5, 0.6, 0.6)},   # a helper: ignored
        ],
        'ground': [{'chip': 'main', 'layer': 1, 'polygons': [[[[0.0, 1.0], [1.0, 1.0], [1.0, 2.0], [0.0, 2.0], [0.0, 1.0]]]]}],
    }


def test_a_design_becomes_metal_n_0_and_cutouts_n_1_in_um_and_markers_come_back_in_its_units():
    regions, scale = drc.regions_of_design(_design())
    assert sorted(regions) == ['1/0', '1/1'] and scale == pytest.approx(1e-3)
    assert regions['1/1'].bbox().width() == 100000 // 1  # 0.1 mm = 100 um = 100000 dbu
    out = drc.check_design(_design(), {'rules': [{'kind': 'width', 'layer': '1/0', 'value': 2}]})
    assert out['counts']['error'] == 1 and out['unit'] == 'mm' and out['layers'] == ['1/0', '1/1']
    assert out['markers'][0]['bbox'][2] == pytest.approx(0.1)  # mm, where the canvas draws
    assert 'Width 0.5 um' in out['markers'][0]['message']


def test_a_design_in_um_and_an_unknown_unit():
    out = drc.check_design(_design('um'), {'rules': []})
    assert out['unit'] == 'um' and out['markers'] == []
    with pytest.raises(DrcError, match='expected one of'):
        drc.regions_of_design(_design('furlong'))


def test_a_design_without_geometry_has_no_layers():
    out = drc.check_design({'units': 'mm', 'shapes': [], 'ground': []}, {'rules': [{'kind': 'width', 'layer': '1/0', 'value': 1}]})
    assert out['layers'] == [] and out['rules'][0]['skipped'] == 'no shapes on 1/0'


# ------------------------------------------------------------------ chip edge rules (rectangle, centered, corner, interacting enclosure)
def test_the_chip_edge_must_be_an_orthogonal_rectangle():
    square = region((-50, -50, 50, 50))
    ell = region((-50, -50, 50, 0), (-50, 0, 0, 50))
    assert run([rule('rectangle', '95/0', None)], {'95/0': square})['counts']['error'] == 0
    bad = run([rule('rectangle', '95/0', None)], {'95/0': ell})
    assert bad['counts']['error'] == 1 and 'orthogonal rectangle' in bad['markers'][0]['message']
    tilted = db.Region(db.Polygon([db.Point(0, 0), db.Point(100000, 10000), db.Point(90000, 110000), db.Point(-10000, 100000)]))
    assert run([rule('rectangle', '95/0', None)], {'95/0': tilted})['counts']['error'] == 1


def test_the_chip_edge_must_be_centered_at_the_origin():
    assert run([rule('centered', '95/0', None)], {'95/0': region((-50, -30, 50, 30))})['counts']['error'] == 0
    off = run([rule('centered', '95/0', None)], {'95/0': region((0, 0, 100, 60))})
    assert off['counts']['error'] == 1 and 'not (0, 0)' in off['markers'][0]['message']


def corner_rule(**kw):
    return rule('corner_keepout', '95/0', 300, layer2='3/0,4/0', value2=100, corner='upper-left', **kw)


def test_base_metal_must_stay_out_of_the_upper_left_corner():
    edge = region((-1000, -1000, 1000, 1000))
    clear = {'95/0': edge, '3/0': region((-900, -900, 0, 0)), '4/0': region((-100, 950, 900, 990))}  # the second metal starts right of the corner zone (x -1000..-700, y 900..1000)
    assert run([corner_rule()], clear)['counts']['error'] == 0
    hit = run([corner_rule()], {**clear, '3/0': region((-900, 920, -800, 980))})
    assert hit['counts']['error'] == 1 and 'corner of 95/0' in hit['markers'][0]['message']
    other_corner = run([{**corner_rule(), 'corner': 'lower-right'}], {**clear, '3/0': region((-900, 920, -800, 980))})
    assert other_corner['counts']['error'] == 0  # the same metal is not in the lower-right corner


def test_a_chip_edge_enclosure_only_applies_where_the_two_edges_interact():
    enclose = rule('enclosure', '95/0', 0, layer2='96/0', interacting=True)
    inside = {'95/0': region((0, 0, 10, 10)), '96/0': region((-5, -5, 20, 20))}
    assert run([enclose], inside)['counts']['error'] == 0
    sticking = {'95/0': region((0, 0, 30, 10)), '96/0': region((-5, -5, 20, 20))}
    assert run([enclose], sticking)['counts']['error'] == 1
    apart = {'95/0': region((100, 100, 110, 110)), '96/0': region((-5, -5, 20, 20))}
    assert run([enclose], apart)['counts']['error'] == 0  # does not interact: nothing required
    assert run([{**enclose, 'interacting': False}], apart)['counts']['error'] == 1


def test_rule_class_sets_the_default_severity_and_is_reported():
    deck = drc.validate_deck({'rules': [{'kind': 'rectangle', 'layer': '95/0', 'class': 'M'},
                                        {'kind': 'rectangle', 'layer': '95/0', 'class': 'D'}]})
    assert [(r['class'], r['severity']) for r in deck['rules']] == [('M', 'error'), ('D', 'warning')]
    with pytest.raises(DrcError, match='class must be'):
        drc.validate_deck({'rules': [{'kind': 'rectangle', 'layer': '95/0', 'class': 'X'}]})
    out = run([rule('rectangle', '95/0', None, **{'class': 'M'})], {'95/0': region((0, 0, 1, 1))})
    assert out['rules'][0]['class'] == 'M'


# ------------------------------------------------------------------ block rules: exact size, exact enclosure, layer unions, pending values
def test_a_rule_with_a_pending_value_is_listed_but_not_checked():
    pending = rule('width', '1/0', None, pending=True)
    out = run([pending], {'1/0': region((0, 0, 1, 1))})
    assert out['counts']['error'] == 0 and out['rules'][0]['skipped'] == 'value not entered yet'
    deck = drc.validate_deck({'rules': [{'kind': 'width', 'layer': '1/0', 'pending': True}]})
    assert deck['rules'][0]['value'] is None and deck['rules'][0]['pending'] is True
    deck = drc.validate_deck({'rules': [{'kind': 'width', 'layer': '1/0'}]})  # no number yet: pending without saying so
    assert deck['rules'][0]['pending'] is True
    with pytest.raises(DrcError, match='must be a number'):
        drc.validate_deck({'rules': [{'kind': 'width', 'layer': '1/0', 'pending': False}]})  # said not pending: a value is required


def test_exact_size_accepts_either_orientation_and_flags_anything_else():
    r = rule('size', '1/0', 20, value2=10, op='==')
    assert run([r], {'1/0': region((0, 0, 20, 10), (100, 0, 110, 20))})['counts']['error'] == 0
    out = run([r], {'1/0': region((0, 0, 20, 10), (100, 0, 125, 10))})
    assert out['counts']['error'] == 1 and 'is not 20 x 10 um' in out['markers'][0]['message']


def test_exact_enclosure_wants_the_margin_to_match_not_just_to_be_big_enough():
    r = rule('enclosure', '1/0', 2, layer2='8/0', op='==')
    block = region((0, 0, 10, 10))
    assert run([r], {'1/0': block, '8/0': region((-2, -2, 12, 12))})['counts']['error'] == 0
    assert run([r], {'1/0': block, '8/0': region((-3, -3, 13, 13))})['counts']['error'] >= 1  # too generous
    assert run([r], {'1/0': block, '8/0': region((-1, -1, 11, 11))})['counts']['error'] >= 1  # too tight


def test_the_second_layer_may_be_several_layers_taken_together():
    sep = rule('separation', '1/0', 5, layer2='3/0,4/0')
    block = region((0, 0, 10, 10))
    assert run([sep], {'1/0': block, '3/0': region((12, 0, 20, 10))})['counts']['error'] == 1  # 2 um from the first metal
    assert run([sep], {'1/0': block, '3/0': region((50, 0, 60, 10)), '4/0': region((11, 0, 20, 10))})['counts']['error'] == 1  # the second metal is close
    assert run([sep], {'1/0': block, '3/0': region((50, 0, 60, 10)), '4/0': region((70, 0, 80, 10))})['counts']['error'] == 0
    enc = rule('enclosure', '1/0', 0, layer2='2/1,3/1')
    assert run([enc], {'1/0': block, '2/1': region((-5, -5, 5, 15)), '3/1': region((4, -5, 15, 15))})['counts']['error'] == 0  # covered by the two together


# ------------------------------------------------------------------ base metal rules: layers taken together, holes, overlaps, "requires"
def test_a_rule_layer_may_be_several_layers_taken_together():
    """A metal's drawing (3/0) and fill (3/4) are one metal: a gap between them is not a gap."""
    w = rule('width', '3/0,3/4', 4)
    touching = {'3/0': region((0, 0, 3, 50)), '3/4': region((3, 0, 6, 50))}  # two 3 um strips that join into a 6 um wire
    assert run([w], touching)['counts']['error'] == 0
    assert run([rule('width', '3/0', 4)], touching)['counts']['error'] >= 1  # on its own the strip is too narrow
    absent = run([w], {'1/0': region((0, 0, 9, 9))})
    assert absent['rules'][0]['skipped'] == 'no shapes on 3/0, 3/4'


def test_hole_area_flags_small_holes_only():
    metal = region((0, 0, 100, 100)) - region((10, 10, 12, 12)) - region((40, 40, 60, 60))  # a 4 um2 and a 400 um2 hole
    out = run([rule('hole_area', '3/0', 25)], {'3/0': metal})
    assert out['counts']['error'] == 1 and 'Hole area 4 um2 is below 25 um2' in out['markers'][0]['message']


def test_overlap_width_and_area_look_only_at_where_two_layers_overlap():
    m1, m2 = region((0, 0, 100, 10)), region((50, -20, 52, 30))  # the overlap is 2 x 10 um
    layers = {'3/0': m1, '4/0': m2}
    assert run([rule('overlap_width', '3/0', 3, layer2='4/0')], layers)['counts']['error'] >= 1
    assert run([rule('overlap_width', '3/0', 1, layer2='4/0')], layers)['counts']['error'] == 0
    area = run([rule('overlap_area', '3/0', 30, layer2='4/0')], layers)
    assert area['counts']['error'] == 1 and 'Overlap area 20 um2' in area['markers'][0]['message']
    assert run([rule('overlap_area', '3/0', 10, layer2='4/0')], layers)['counts']['error'] == 0


def test_a_rule_that_requires_shapes_is_skipped_without_them():
    r = rule('enclosure', '3/0', 0, layer2='95/0', requires='3/4,22/4')
    no_fill = run([r], {'3/0': region((0, 0, 9, 9)), '95/0': region((1, 1, 5, 5))})
    assert no_fill['counts']['error'] == 0 and no_fill['rules'][0]['skipped'] == 'only checked when there are shapes on 3/4,22/4'
    with_fill = run([r], {'3/0': region((0, 0, 9, 9)), '3/4': region((0, 0, 1, 1)), '95/0': region((1, 1, 5, 5))})
    assert with_fill['counts']['error'] >= 1


# ------------------------------------------------------------------ Dolan junctions (a device layer over the junction metal)
def poly(*pts):
    return db.Region(db.Polygon([db.Point(round(x / DBU), round(y / DBU)) for x, y in pts]))


def finger_jj():
    """Wire -> taper -> finger | 1 um gap | base, all in um: finger 1 wide and 7 long, taper 4 long and 4.5 past the finger,
    taper + finger + gap 12 long, base 2.5 past the finger."""
    left = poly((-30, -5), (-12, -5), (-8, -0.5), (-1, -0.5), (-1, 0.5), (-8, 0.5), (-12, 5), (-30, 5))
    base = poly((0, -3), (20, -3), (20, 3), (0, 3))
    jj_metal = left + base
    return {'20/0': region((-12, -6, 2, 6)), '25/0': jj_metal.merged()}


def dolan(measure, op='>=', value=None, **kw):
    return {**rule('dolan_finger', '20/0', value, layer2='25/0', measure=measure, op=op), **kw}


def finger_errors(measure, op, value, regions=None):
    out = run([dolan(measure, op, value)], regions or finger_jj())
    return out['counts']['error'], [m['message'] for m in out['markers']]


def test_finger_style_measurements():
    assert finger_errors('finger_width', '==', 1)[0] == 0
    assert finger_errors('finger_width', '>=', 1.5)[0] == 1 and finger_errors('finger_width', '<=', 0.5)[0] == 1
    assert finger_errors('finger_length', '==', 7)[0] == 0 and finger_errors('finger_length', '==', 6)[0] == 1
    assert finger_errors('total_length', '==', 12)[0] == 0 and finger_errors('total_length', '==', 14)[0] == 1
    assert finger_errors('base_extension', '>=', 2.5)[0] == 0 and finger_errors('base_extension', '>=', 3)[0] == 1
    assert finger_errors('taper_extension', '<=', 4.5)[0] == 0 and finger_errors('taper_extension', '<=', 4)[0] == 1
    assert 'Finger width 1 um is not >= 1.5 um' in finger_errors('finger_width', '>=', 1.5)[1][0]


def test_the_finger_may_be_on_either_side_of_the_gap():
    assert finger_errors('orientation', '>=', None)[0] == 0
    mirrored = finger_jj()
    # mirrored in x: the base is on the left, the finger on the right of the gap
    mirrored['25/0'] = db.Region([db.Polygon([db.Point(-pt.x, pt.y) for pt in reversed(list(p.each_point_hull()))])
                                  for p in mirrored['25/0'].each()])
    mirrored['20/0'] = region((-2, -6, 12, 6))
    assert finger_errors('orientation', '>=', None, mirrored)[0] == 0
    for measure, value in (('finger_width', 1), ('finger_length', 7), ('total_length', 12), ('base_extension', 2.5),
                           ('taper_extension', 4.5)):
        assert finger_errors(measure, '==', value, mirrored)[0] == 0, measure  # the same numbers both ways round
    assert finger_errors('finger_width', '>=', 1.5, mirrored)[0] == 1


def test_a_junction_with_equal_edges_facing_the_gap_has_no_finger():
    left = poly((-30, -1), (-1, -1), (-1, 1), (-30, 1))
    base = poly((0, -1), (20, -1), (20, 1), (0, 1))
    regions = {'20/0': region((-12, -6, 2, 6)), '25/0': (left + base).merged()}
    errors, messages = finger_errors('orientation', '>=', None, regions)
    assert errors == 1 and 'The finger and the base cannot be told apart' in messages[0]
    assert finger_errors('finger_width', '>=', 5, regions)[0] == 0  # nothing to measure


def test_the_device_polygon_must_have_four_to_six_vertices():
    r = rule('vertex_count', '20/0', 4, value2=6)
    assert run([r], {'20/0': region((0, 0, 5, 5))})['counts']['error'] == 0
    octagon = poly((0, 0), (2, 0), (3, 1), (3, 3), (2, 4), (0, 4), (-1, 3), (-1, 1), (0, 0))
    bad = run([r], {'20/0': octagon})
    assert bad['counts']['error'] == 1 and '8 vertices (4-6 expected)' in bad['markers'][0]['message']


def array_jj(width=5, length=20, shift=0):
    """A junction-metal band with three gaps (device layer with no metal under it), 5 um windows between them, 20 um long."""
    band = region((0, 0, 100, length))
    gaps = [(10, 11), (16, 17), (22, 23)]
    jj_metal = band
    for x0, x1 in gaps:
        jj_metal = jj_metal - region((x0, 0, x1, length))
    dev = region(*[(x0, 0 + (shift if i == 2 else 0), x1, length) for i, (x0, x1) in enumerate(gaps)])
    return {'20/0': dev, '25/0': jj_metal}


def dolan_array(measure, op='>=', value=None):
    return {**rule('dolan_array', '20/0', value, layer2='25/0', measure=measure, op=op)}


def test_array_windows_are_the_junction_metal_between_gaps():
    assert run([dolan_array('window_width', '==', 5)], array_jj())['counts']['error'] == 0
    out = run([dolan_array('window_width', '==', 4)], array_jj())
    assert out['counts']['error'] == 2 and 'Window width 5 um is not == 4 um' in out['markers'][0]['message']
    assert run([dolan_array('window_length', '>=', 20)], array_jj())['counts']['error'] == 0
    assert run([dolan_array('window_length', '<=', 10)], array_jj())['counts']['error'] == 2


def test_array_gaps_and_windows_must_line_up_top_and_bottom():
    assert run([dolan_array('aligned')], array_jj())['counts']['error'] == 0
    out = run([dolan_array('aligned')], array_jj(shift=3))  # the last gap starts 3 um higher
    assert out['counts']['error'] == 1 and 'do not line up' in out['markers'][0]['message']


# ------------------------------------------------------------------ junction routing: layer expressions, max width, unconnected spacing, overlaps, weighted area
def test_a_layer_expression_can_subtract_one_layer_from_another():
    routing = rule('width', '25/0-20/0', 3)
    regions = {'25/0': region((0, 0, 100, 2), (0, 10, 50, 20)), '20/0': region((60, -1, 100, 3))}  # the thin 2 um strip is mostly a junction
    out = run([routing], regions)
    assert out['counts']['error'] == 1  # only the 0..60 part of the strip is routing, and it is too thin
    assert drc.validate_deck({'rules': [routing]})['rules'][0]['layer'] == '25/0-20/0'
    with pytest.raises(DrcError, match='only once'):
        drc.validate_deck({'rules': [rule('width', '1/0-2/0-3/0', 3)]})


def test_maximum_width_flags_where_the_layer_is_wider_than_allowed():
    wide = region((0, 0, 100, 4), (0, 10, 100, 30))  # a 4 um wire and a 20 um bar
    out = run([rule('width', '31/0', 10, op='<=')], {'31/0': wide})
    assert out['counts']['error'] == 1 and 'Wider than 10 um' in out['markers'][0]['message']
    assert run([rule('width', '31/0', 20, op='<=')], {'31/0': wide})['counts']['error'] == 0  # exactly 20 wide is allowed


def test_space_to_unconnected_metal_allows_overlap_and_touching():
    sep = rule('separation_free', '25/0,31/0', 5, layer2='3/0')
    pad = region((0, 0, 20, 20))
    wire = region((20, 5, 100, 7))  # ends on the pad's edge: a connection
    assert run([sep], {'25/0': wire, '3/0': pad})['counts']['error'] == 0
    on_pad = region((10, 5, 100, 7))
    assert run([sep], {'25/0': on_pad, '3/0': pad})['counts']['error'] == 0  # overlapping is permitted
    near = region((23, 5, 100, 7))  # 3 um short of the pad
    assert run([sep], {'25/0': near, '3/0': pad})['counts']['error'] >= 1
    other = {'25/0': on_pad, '3/0': pad + region((60, 10, 70, 20))}  # connected to one pad, 3 um from a second metal
    assert run([sep], other)['counts']['error'] >= 1


def test_junction_metal_must_reach_far_enough_into_the_metal_it_overlaps():
    r = rule('overlap_past_edge', '25/0', 3, layer2='3/0')
    metal = region((0, 0, 20, 20))
    assert run([r], {'25/0': region((-10, 5, 8, 7)), '3/0': metal})['counts']['error'] == 0  # 8 um onto the pad
    assert run([r], {'25/0': region((-10, 5, 1, 7)), '3/0': metal})['counts']['error'] == 1  # only 1 um
    assert run([r], {'25/0': region((30, 5, 40, 7)), '3/0': metal})['counts']['error'] == 0  # not overlapping: not a connection


def test_the_overlap_of_two_junction_layers_must_be_exact():
    r = rule('overlap_exact', '25/0', 2, layer2='31/0')
    fine, broad = region((0, 0, 50, 10)), region((48, 0, 100, 10))  # overlapping 2 um
    assert run([r], {'25/0': fine, '31/0': broad})['counts']['error'] == 0
    assert run([r], {'25/0': fine, '31/0': region((46, 0, 100, 10))})['counts']['error'] == 1  # 4 um


def test_the_weighted_area_adds_both_layers_areas_with_their_divisors():
    r = rule('weighted_area', '25/0', 10.0, layer2='31/0', divisors=[100, 400])
    regions = {'25/0': region((0, 0, 20, 25)), '31/0': region((200, 0, 240, 25))}  # 500 um2 and 1000 um2
    out = run([r], regions)  # 5 + 2.5 = 7.5
    assert out['counts']['error'] == 0
    over = run([{**r, 'value': 7.0}], regions)
    assert over['counts']['error'] == 1 and 'Weighted area 7.5 is above 7' in over['markers'][0]['message']
    assert run([{**r, 'value': 5.0}], {'25/0': regions['25/0']})['counts']['error'] == 0  # the first layer alone: 5 is not above 5
    with pytest.raises(DrcError, match='divisors'):
        drc.validate_deck({'rules': [{'kind': 'weighted_area', 'layer': '25/0', 'layer2': '31/0', 'value': 1, 'divisors': [1]}]})


# ------------------------------------------------------------------ air bridges (the bridge layer and its landing layer)
def air_bridge(tw=10, tl=6, cl=10, cw=4, tl2=None, angle=0):
    """A bridge: two feet (tw wide, tl long) with a cw wide, cl long crossover between; `angle` turns it (degrees)."""
    tl2 = tl if tl2 is None else tl2
    x0, x1, x2, x3 = 0, tl, tl + cl, tl + cl + tl2
    pts = [(x0, -tw / 2), (x1, -tw / 2), (x1, -cw / 2), (x2, -cw / 2), (x2, -tw / 2), (x3, -tw / 2),
           (x3, tw / 2), (x2, tw / 2), (x2, cw / 2), (x1, cw / 2), (x1, tw / 2), (x0, tw / 2)]
    br = poly(*pts)
    if angle:
        br = br.transformed(db.ICplxTrans(1.0, angle, False, 0, 0))
    return br


def bridge_rule(measure, value=None, bin=None, **kw):
    return {**rule('bridge', '10/0', value, layer2='10/1', measure=measure, op='==', bin=bin), **kw}


def landing_squares(angle=0, size=6, tl=6, cl=10):
    """A landing square in the middle of each foot."""
    left = box(tl / 2 - size / 2, -size / 2, tl / 2 + size / 2, size / 2)
    right = box(tl + cl + tl / 2 - size / 2, -size / 2, tl + cl + tl / 2 + size / 2, size / 2)
    r = db.Region()
    r.insert(left)
    r.insert(right)
    return r.transformed(db.ICplxTrans(1.0, angle, False, 0, 0)) if angle else r


def count(measure, regions, value=None, bin=None):
    out = run([bridge_rule(measure, value, bin)], regions)
    return out['counts']['error'], [m['message'] for m in out['markers']]


def test_a_symmetric_bridge_passes_even_when_turned_and_a_lopsided_one_fails():
    for angle in (0, 45, 90, 30):
        assert count('symmetric', {'10/0': air_bridge(angle=angle)})[0] == 0, angle
        assert count('structure', {'10/0': air_bridge(angle=angle)})[0] == 0, angle
    lopsided = {'10/0': air_bridge(tl=6, tl2=8)}
    assert count('symmetric', lopsided)[0] == 1
    assert count('structure', lopsided) == (1, ['The two feet are not the same size'])


def test_a_bridge_that_is_not_two_feet_and_a_crossover_fails_the_structure_and_shape_rules():
    bar = {'10/0': region((0, 0, 30, 4))}
    assert count('structure', bar)[0] == 1
    sloped = {'10/0': poly((0, 0), (30, 0), (24, 4), (6, 4))}
    assert count('rectangular', sloped)[0] == 1 and count('rectangular', {'10/0': air_bridge()})[0] == 0
    assert count('crossover_width', sloped, 4, 1)[0] == 0  # the measuring rules leave it to the structure rule


def test_crossover_width_is_compared_per_length_bin():
    regions = {'10/0': air_bridge(cl=10, cw=4)}  # crossover length 10: bin 1
    assert count('crossover_width', regions, 4, 1)[0] == 0
    out = count('crossover_width', regions, 5, 1)
    assert out[0] == 1 and 'Crossover width 4 um is not 5 um' in out[1][0]
    assert count('crossover_width', regions, 5, 2)[0] == 0  # not a bin 2 bridge
    long = {'10/0': air_bridge(cl=20, cw=4)}  # bin 2 (12 < L <= 24)
    assert count('crossover_width', long, 5, 2)[0] == 1 and count('crossover_width', long, 5, 1)[0] == 0
    assert count('crossover_width', {'10/0': air_bridge(cl=12)}, 4, 1)[0] == 0 and count('crossover_width', {'10/0': air_bridge(cl=12)}, 9, 2)[0] == 0  # 12.0 is bin 1


def test_landing_size_follows_the_crossover_width_and_the_bin_length():
    regions = {'10/0': air_bridge(), '10/1': landing_squares()}  # landings 6 x 6 on a 4 wide crossover
    assert count('landing_width_extra', regions, 2)[0] == 0 and count('landing_width_extra', regions, 3)[0] == 2
    assert count('landing_length', regions, 6, 1)[0] == 0 and count('landing_length', regions, 7, 1)[0] == 2
    turned = {'10/0': air_bridge(angle=45), '10/1': landing_squares(angle=45)}
    assert count('landing_width_extra', turned, 2)[0] == 0 and count('landing_length', turned, 6, 1)[0] == 0


def test_a_landing_that_belongs_to_no_valid_bridge_is_flagged():
    ok = {'10/0': air_bridge(), '10/1': landing_squares()}
    assert count('landing_valid', ok)[0] == 0
    stray = {'10/0': air_bridge(), '10/1': landing_squares() + region((100, 100, 106, 106))}
    assert count('landing_valid', stray) == (1, ['Landing shape is not on a bridge foot'])
    too_long = {'10/0': air_bridge(cl=40), '10/1': landing_squares(cl=40)}  # crossover 40 um fits no bin
    assert count('landing_valid', too_long)[0] == 2


def test_a_bridge_to_nowhere_is_a_warning_when_it_lies_entirely_on_metal():
    r = {**rule('entirely_inside', '10/0', None, layer2='25/0,3/0'), 'severity': 'warning'}
    bridge_shape = region((0, 0, 20, 5))
    assert run([r], {'10/0': bridge_shape, '3/0': region((-5, -5, 30, 10))})['counts']['warning'] == 1
    assert run([r], {'10/0': bridge_shape, '3/0': region((-5, -5, 8, 10)), '25/0': region((12, -5, 30, 10))})['counts']['warning'] == 0  # spans a gap


# ------------------------------------------------------------------ bumps and wirebond pads
def circle(cx, cy, d, n=24):
    import math
    pts = [(cx + d / 2 * math.cos(2 * math.pi * i / n), cy + d / 2 * math.sin(2 * math.pi * i / n)) for i in range(n)]
    return poly(*pts)


def test_a_bump_is_a_circle_of_the_right_diameter_and_vertex_count():
    d15 = rule('diameter', '30/0', 15)
    assert run([d15], {'30/0': circle(0, 0, 15)})['counts']['error'] == 0
    bad = run([d15], {'30/0': circle(0, 0, 14)})
    assert bad['counts']['error'] == 1 and 'Diameter 14 um is not 15 um' in bad['markers'][0]['message']
    n = rule('vertex_count', '30/0', 16, value2=32)
    assert run([n], {'30/0': circle(0, 0, 15, 16) + circle(100, 0, 15, 32)})['counts']['error'] == 0
    assert run([n], {'30/0': circle(0, 0, 15, 12)})['counts']['error'] == 1


def test_every_corner_of_the_chip_edge_is_kept_clear_of_bumps():
    r = rule('corner_keepout', '95/0', 300, layer2='30/0', value2=300, corner='all')
    chip = region((-1000, -1000, 1000, 1000))
    assert run([r], {'95/0': chip, '30/0': circle(0, 0, 15)})['counts']['error'] == 0  # a bump in the middle
    for x, y in ((-900, 900), (900, 900), (-900, -900), (900, -900)):
        assert run([r], {'95/0': chip, '30/0': circle(x, y, 15)})['counts']['error'] == 1, (x, y)
    assert run([r], {'95/0': chip, '30/0': circle(-650, 650, 15)})['counts']['error'] == 0  # 350 from both edges: outside the 300 square


def test_wirebond_pad_length_clearance_and_chip_edge_rules():
    length = rule('length', '3/7', 100)
    assert run([length], {'3/7': region((0, 0, 100, 60))})['counts']['error'] == 0
    assert run([length], {'3/7': region((0, 0, 90, 60))})['counts']['error'] == 1
    ce = rule('interact_inset', '3/7', 300, layer2='95/0')
    chip = region((-1000, -1000, 1000, 1000))
    assert run([ce], {'95/0': chip, '3/7': region((-950, 0, -650, 50))})['counts']['error'] == 0  # reaches inside the 300 um margin
    assert run([ce], {'95/0': chip, '3/7': region((-990, 0, -850, 50))})['counts']['error'] == 1  # entirely in the margin
    clear = rule('edge_clearance', '3/7', 50, layer2='96/0')
    other = region((0, 0, 1000, 1000))
    assert run([clear], {'96/0': other, '3/7': region((200, 200, 300, 260))})['counts']['error'] == 0
    assert run([clear], {'96/0': other, '3/7': region((-20, 300, 40, 360))})['counts']['error'] == 1  # straddles the edge


# ------------------------------------------------------------------ no acute angles in base metal
def angles(regions, layer='3/0'):
    out = run([rule('min_angle', layer, 90)], regions)
    return out['counts']['error'], [m['message'] for m in out['markers']]


def test_right_angles_and_obtuse_corners_pass():
    assert angles({'3/0': region((0, 0, 50, 20))})[0] == 0
    l_shape = region((0, 0, 50, 10), (0, 10, 10, 40))  # the inner corner is 270 degrees
    assert angles({'3/0': l_shape})[0] == 0
    chamfered = poly((0, 0), (40, 0), (50, 10), (50, 40), (0, 40))  # 135 degree cuts
    assert angles({'3/0': chamfered})[0] == 0
    assert angles({'3/0': circle(0, 0, 30, 24)})[0] == 0


def test_acute_corners_are_flagged_with_their_angle():
    triangle = poly((0, 0), (40, 0), (20, 30))  # about 56, 56 and 68 degrees: three acute corners
    n, messages = angles({'3/0': triangle})
    assert n == 3 and all('Acute angle' in m and 'degrees' in m for m in messages)
    spike = poly((0, 0), (50, 0), (50, 8), (80, 10), (50, 12), (50, 20), (0, 20))  # a thin metal spike: the tip is about 8 degrees
    assert angles({'3/0': spike})[0] == 1
    notch = poly((0, 0), (50, 0), (50, 20), (0, 20), (0, 12), (30, 10), (0, 8))  # a thin slot: the acute tip is empty space, not metal
    assert angles({'3/0': notch})[0] == 0  # (the spacing rule is what sees a slot)
    rhombus = poly((0, 0), (30, 0), (45, 26), (15, 26))  # 60 degrees at two corners
    assert angles({'3/0': rhombus})[0] == 2


def test_a_turned_rectangle_still_has_right_angles_and_holes_are_measured_on_the_material_side():
    turned = db.Region(db.Polygon([db.Point(0, 0), db.Point(40000, 0), db.Point(40000, 20000), db.Point(0, 20000)]).transformed(db.ICplxTrans(1.0, 37.0, False, 0, 0)))
    assert angles({'3/0': turned})[0] == 0
    triangular_hole = region((0, 0, 100, 100)) - poly((20, 20), (60, 20), (40, 55))
    assert angles({'3/0': triangular_hole})[0] == 0  # material around a hole corner is over 270 degrees
    pointed_into_metal = region((0, 0, 100, 100)) - region((20, 20, 60, 60))
    assert angles({'3/0': pointed_into_metal})[0] == 0


# ------------------------------------------------------------------ a design that is not finished: skip what cannot be checked yet
def test_an_enclosure_can_be_skipped_while_its_enclosing_layer_is_not_drawn_yet():
    metal = {'3/0': region((0, 0, 10, 10))}
    flagged = run([rule('enclosure', '3/0', 0, layer2='95/0')], metal)
    assert flagged['counts']['error'] == 1  # default: nothing encloses it, so it is not enclosed
    skipped = run([rule('enclosure', '3/0', 0, layer2='95/0', if_absent='skip')], metal)
    assert skipped['counts']['error'] == 0 and skipped['rules'][0]['skipped'] == 'no shapes on 95/0'
    assert run([rule('enclosure', '3/0', 0, layer2='95/0', if_absent='skip')], {**metal, '95/0': region((1, 1, 5, 5))})['counts']['error'] >= 1
    with pytest.raises(DrcError, match='if_absent'):
        drc.validate_deck({'rules': [{'kind': 'enclosure', 'layer': '1/0', 'layer2': '2/0', 'value': 1, 'if_absent': 'maybe'}]})
