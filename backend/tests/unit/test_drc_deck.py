"""The DRC rule language (services/drc_deck.py, docs/drc/rule-language.md).

- The template deck (docs/drc/template-deck.json) lists how every check is written, reads without an error, and its
  example rules mean what their sentences say.
- Layers: names, "+" and one "-", names of names; unknown names, cycles, joining a "-" layer and bad fields are errors.
- Sentences: every check written by `sentence` reads back to the same rule; "?" is pending; a malformed sentence says
  what is wrong, with the rule code.
- A list-form deck written in the language (to_v2) checks the same as its converted form, its layer table on the GDS 4 Fab page is the
  same, and writing it again changes nothing; a deck already in the language keeps its sentences as written.
- A checked layout gives the same markers from both forms.
- Deck (Python) builds a valid deck and refuses a malformed rule at once; the command line checks a deck.
"""
from __future__ import annotations

import json
from pathlib import Path

import klayout.db as db
import pytest

from backend.services import drc, drc_deck as dd
from backend.services.drc import DrcError

ROOT = Path(__file__).resolve().parents[3]
TEMPLATE = ROOT / 'docs' / 'drc' / 'template-deck.json'
LAYERS = {'M1_DRAW': {'gds': '1/0 + 1/4', 'description': 'First metal', 'color': '#FFFF00', 'group': 'base_metal', 'tier': 'Chip'},
          'M2_DRAW': {'gds': '2/0 + 2/4', 'group': 'base_metal', 'tier': 'Chip'},
          'MET': 'M1_DRAW + M2_DRAW', 'JJ_AREA': '20/0', 'JJ_PATCH': '20/1', 'ROUTE': 'JJ_AREA - JJ_PATCH'}


def deck(rules, layers=None, **extra):
    return {'version': 2, 'name': 'Lab', 'layers': LAYERS if layers is None else layers, 'rules': rules, **extra}


def rules_of(d):
    return drc.validate_deck(d)['rules']


# ------------------------------------------------------------------ the template
def test_the_template_lists_every_check_and_reads_cleanly():
    t = json.loads(TEMPLATE.read_text(encoding='utf-8'))
    rules = rules_of(t)
    assert len(rules) == len(t['rules']) == 14
    assert set(t['checks']) == set(dd.CHECKS)
    by = {r['id']: r for r in rules}
    assert (by['MET.W.1']['kind'], by['MET.W.1']['layer'], by['MET.W.1']['op'], by['MET.W.1']['value']) == ('width', '1/0,1/4', '>=', 2)
    assert by['M2.S.1']['pending'] and by['MET.W.2.DFM']['severity'] == 'warning'
    assert by['JJ.D.2.DFM']['class'] == 'D,R'
    assert (by['AB.L.1']['measure'], by['AB.L.1']['bin']) == ('landing_length', 2) and by['EDGE.2']['interacting']
    lines = dd.describe(t)
    assert 'MET.W.1: shapes of M1_DRAW [1/0, 1/4] at least 2 um wide everywhere (error, class M)' in lines


def test_the_template_shows_its_layer_table_on_the_gds_4_fab_page():
    lib = dd.expand(json.loads(TEMPLATE.read_text(encoding='utf-8')))['library']
    (chip,) = lib['tiers']
    m1 = next(r for r in chip['layers'] if r['name'] == 'M1_DRAW')
    assert (m1['gds'], m1['datatype'], m1['group']) == (1, 0, 'base_metal') and lib['purposes'][1]['datatype'] == 4


# ------------------------------------------------------------------ layers
def test_layer_names_resolve_to_keys():
    L = dd.Layers(LAYERS)
    assert L.resolve('MET') == '1/0,1/4,2/0,2/4' and L.resolve('ROUTE') == '20/0-20/1'
    assert L.resolve('M1_DRAW + 900/0 - JJ_AREA') == '1/0,1/4,900/0-20/0' and L.resolve('15') == '15/0'


@pytest.mark.parametrize('layers,check,msg', [
    (LAYERS, 'width(METL) >= 1', 'unknown layer METL'),
    ({'A': 'B', 'B': 'A'}, 'width(A) >= 1', 'defined through itself'),
    (LAYERS, 'width(M1_DRAW - JJ_AREA - JJ_PATCH) >= 1', 'only one "-"'),
    (LAYERS, 'width(ROUTE + M1_DRAW) >= 1', 'cannot be joined'),
    ({'M1_DRAW': {'gds': '1/0', 'colour': 'x'}}, 'width(M1_DRAW) >= 1', 'unknown field colour'),
    ({'M1_DRAW': {'color': '#fff'}}, 'width(M1_DRAW) >= 1', 'needs "gds"'),
    ({'1M': '1/0'}, 'width(1/0) >= 1', 'a name is letters'),
])
def test_layer_mistakes_are_named(layers, check, msg):
    with pytest.raises(DrcError, match=msg):
        rules_of(deck({'X.1': check}, layers))


# ------------------------------------------------------------------ sentences
@pytest.mark.parametrize('check', [
    'width(M1_DRAW) >= 2', 'width(M1_DRAW) <= 500', 'width(M1_DRAW) == 3', 'length(M1_DRAW) >= 30', 'area(M1_DRAW) <= 4', 'hole_area(M1_DRAW) == 1',
    'size(1/0) == 20 x 10', 'size(1/0) >= 2 x 3', 'diameter(1/0) == 15', 'vertices(1/0) between 16 and 32',
    'vertices(1/0) == 4', 'angle(M1_DRAW) >= 90', 'space(M1_DRAW) >= 2', 'space(1/0, MET) >= 5', 'space_unconnected(1/7, M1_DRAW) >= 20',
    'boundary_clearance(1/7, 900/0) >= 50', 'enclosure(1/0, 10/0) >= 1', 'enclosure(1/0, 10/0) == 1',
    'enclosure(900/0, 901/0, interacting) >= 0', 'overlap_width(JJ_AREA, MET) >= 2', 'overlap_area(JJ_AREA, MET) >= 4',
    'overlap_length(JJ_PATCH, JJ_AREA) == 0.2', 'overlap_depth(JJ_AREA, MET) >= 1', 'weighted_area(32/0 / 100 + 30/0 / 300) <= 10',
    'rectangle(900/0)', 'centered(900/0)', 'no_overlap(30/0, JJ_AREA)', 'not_inside(JJ_PATCH, MET)', 'grid(MET, 0.001)',
    'corner_keepout(900/0, MET, 300 x 100, upper-left)', 'corner_keepout(900/0, MET, 300 x 300, all)',
    'reaches(1/7, 900/0, 300)', 'dolan_finger(JJ_PATCH, JJ_AREA).orientation', 'dolan_finger(JJ_PATCH, JJ_AREA).finger_width >= 0.1',
    'dolan_array(JJ_PATCH, JJ_AREA).aligned', 'dolan_array(JJ_PATCH, JJ_AREA).window_length <= 2', 'bridge(4/0, 3/0).structure',
    'bridge(4/0, 3/0).landing_length[2] == 20', 'width(ROUTE) <= 5', 'space(M1_DRAW) >= ?', 'size(1/0) == ? x ?',
])
def test_a_sentence_reads_back_the_same(check):
    rule = dd.parse(check, dd.Layers(LAYERS))
    namer = dd._Namer(dd.Layers(LAYERS))
    again = dd.sentence({**rule, 'id': 'x'}, namer)
    assert dd.parse(again, dd.Layers(LAYERS)) == rule
    rules_of(deck({'X.1': check}, span_bins=[{'from': 4, 'upto': 12}, {'over': 12, 'upto': 24}]))  # and it validates


@pytest.mark.parametrize('check,msg', [
    ('wdth(M1_DRAW) >= 2', 'unknown check wdth'),
    ('width(M1_DRAW)', 'needs a comparison'),
    ('width(M1_DRAW) > 2', 'not a comparison'),
    ('space(M1_DRAW, M2_DRAW) <= 2', 'compares with op >='),
    ('rectangle(M1_DRAW) == 2', 'takes no comparison'),
    ('size(M1_DRAW) == 20', 'two numbers'),
    ('width(M1_DRAW) >= 2 x 3', 'compares one number'),
    ('width(M1_DRAW, M2_DRAW) >= 2', 'width takes 1 layer'),
    ('enclosure(M1_DRAW, M2_DRAW, inside) >= 0', '"interacting"'),
    ('dolan_finger(JJ_PATCH, JJ_AREA) >= 2', 'needs a measure'),
    ('dolan_finger(JJ_PATCH, JJ_AREA).orientation == 1', 'takes no comparison'),
    ('dolan_finger(JJ_PATCH, JJ_AREA).finger_size >= 1', 'measure must be one of'),
    ('width(M1_DRAW).finger_width >= 1', 'takes no measure'),
    ('grid(M1_DRAW)', 'grid is written'),
    ('width M1_DRAW >= 2', 'is not a check'),
])
def test_a_malformed_sentence_says_what_is_wrong_with_the_code(check, msg):
    with pytest.raises(DrcError, match=msg) as err:
        rules_of(deck({'MET.W.9': check}))
    assert str(err.value).startswith('Rule MET.W.9') or 'Rule "MET.W.9"' in str(err.value)


def test_rule_objects_and_their_fields():
    rules = rules_of(deck({
        'A.1': {'check': 'width(M1_DRAW) >= 2', 'note': 'n', 'class': 'D', 'if_absent': 'skip', 'requires': 'JJ_AREA', 'enabled': False},
        'A.2': {'check': 'width(M1_DRAW) >= 2', 'pending': True}}))
    a1, a2 = rules
    assert (a1['note'], a1['class'], a1['severity'], a1['if_absent'], a1['requires'], a1['enabled']) == ('n', 'D', 'warning', 'skip', '20/0', False)
    assert a2['pending'] and a2['value'] == 2
    with pytest.raises(DrcError, match='unknown field nots'):
        rules_of(deck({'A.1': {'check': 'width(M1_DRAW) >= 2', 'nots': 'x'}}))


# ------------------------------------------------------------------ decks in the version 1 format
OLD = {
    'version': 1, 'name': 'Lab',
    'library': {'title': 'Lab layers', 'summary': 's', 'notes': {'1': 'PLACEHOLDER'}, 'purposes': [
        {'name': 'Drawing', 'datatype': 0, 'used_with': 'all', 'manufactured': True},
        {'name': 'Fill', 'datatype': 4, 'used_with': 'base_metal', 'manufactured': True},
        {'name': 'Pad', 'datatype': 7, 'used_with': 'base_metal', 'manufactured': False}],
        'tiers': [{'name': 'Top', 'layers': [
            {'name': 'M1_DRAW', 'description': 'First metal', 'gds': 1, 'datatype': 0, 'color': '#FF0', 'color_name': 'y', 'notes': [1], 'waiver': False, 'group': 'base_metal'},
            {'name': 'M2_DRAW', 'description': 'Second metal', 'gds': 2, 'datatype': 0, 'color': '#D2B', 'group': 'base_metal'},
            {'name': 'JJ_AREA', 'description': 'Junction metal', 'gds': 20, 'datatype': 0, 'color': '#FCC', 'group': 'fabricated'},
            {'name': 'NbTiN', 'description': 'device', 'gds': 25, 'datatype': 0, 'color': '#F6B', 'group': 'auxiliary'},
            {'name': 'Edge', 'description': 'edge', 'gds': 900, 'color': '#888', 'group': 'auxiliary'}]}]},
    'span_bins': [{'from': 4, 'upto': 12}],
    'rules': [
        {'id': 'MET.W.1', 'name': 'MET.W.1 M1_DRAW minimum width', 'kind': 'width', 'layer': '1/0,1/4', 'value': 2, 'class': 'M'},
        {'id': 'MET.S.1', 'name': 'MET.S.1 Base metal spacing', 'kind': 'space', 'layer': '1/0,1/4,2/0,2/4', 'value': 3},
        {'id': 'JJ.W.1.DFM', 'name': 'JJ.W.1.DFM route width', 'kind': 'width', 'op': '<=', 'layer': '20/0-25/0', 'pending': True},
        {'id': 'EDGE.1', 'name': 'EDGE.1 metal on chip', 'kind': 'enclosure', 'layer': '1/0,1/4,2/0,2/4', 'layer2': '900/0', 'value': 0, 'if_absent': 'skip'},
        {'id': 'PAD.1', 'name': 'PAD.1 pad', 'kind': 'rectangle', 'layer': '1/7,2/7', 'note': 'Pad purpose only.'},
        {'id': 'JJ.F.1', 'name': 'JJ.F.1 base', 'kind': 'dolan_finger', 'layer': '25/0', 'layer2': '20/0', 'measure': 'base_extension', 'op': '>=', 'value': 0.2},
        {'id': 'MET.ANG.1', 'name': 'MET.ANG.1 angles', 'kind': 'min_angle', 'layer': '1/0,1/4', 'value': 90},
        {'id': 'r8', 'name': 'Lab width', 'kind': 'width', 'layer': '31/0', 'value': 1, 'severity': 'warning'},
    ],
}


def _same_checks(a, b):
    strip = lambda rules: [{k: v for k, v in r.items() if k not in ('name', 'note')} for r in rules]  # noqa: E731
    return strip(a['rules']) == strip(b['rules'])


def test_a_version_1_deck_checks_the_same_as_its_converted_form():
    new = dd.to_v2(OLD)
    old_v = drc.validate_deck({**OLD, 'layer_names': drc._layer_names(OLD['library'])})
    assert _same_checks(old_v, drc.validate_deck(new))
    assert new['layers']['M1_DRAW'] == {'gds': '1/0 + 1/4', 'description': 'First metal', 'color': '#FF0', 'group': 'base_metal', 'tier': 'Top'}
    assert new['layers']['JJ_AREA']['gds'] == '20/0'  # fill is a base-metal purpose only
    assert new['rules']['MET.W.1'] == {'check': 'width(M1_DRAW) >= 2', 'note': 'M1_DRAW minimum width'}
    assert new['rules']['MET.S.1']['check'] == 'space(M1_DRAW + M2_DRAW) >= 3'
    assert new['rules']['JJ.W.1.DFM']['check'] == 'width(JJ_AREA - NbTiN) <= ?'
    assert new['rules']['PAD.1']['check'] == 'rectangle(1/7 + 2/7)' and new['rules']['PAD.1']['note'] == 'pad. Pad purpose only.'
    assert new['rules']['r8'] == {'check': 'width(31/0) >= 1', 'note': 'Lab width', 'severity': 'warning'}
    assert 'library' in new and 'tiers' not in new['library'] and new['library']['summary'] == 's'


def test_the_converted_deck_shows_the_same_layer_table_and_is_stable():
    text = dd.short_text(json.dumps(OLD))
    rows = dd.expand(json.loads(text))['library']['tiers'][0]['layers']
    assert [(r['name'], r['gds'], r['datatype']) for r in rows] == [('M1_DRAW', 1, 0), ('M2_DRAW', 2, 0), ('JJ_AREA', 20, 0), ('NbTiN', 25, 0), ('Edge', 900, 0)]
    assert dd.short_text(text) == text
    lines = text.splitlines()
    assert sum(1 for line in lines if line.strip().startswith('"MET.W.1"')) == 1  # one line per rule
    assert lines[1].strip() == '"version": 2,' and '"checks": {' in text


def test_a_deck_in_the_language_keeps_its_sentences_as_written():
    mine = deck({'X.1': 'space(1/0 + 1/4, 2/0) >= 3'}, layers={'M1_DRAW': '1/0 + 1/4'}, checks={'old': 'table'})
    out = json.loads(dd.short_text(json.dumps(mine)))
    assert out['rules'] == mine['rules'] and out['layers'] == mine['layers'] and out['checks'] == dd.CHECKS


def test_both_forms_mark_the_same_violations():
    lay = db.Layout()
    lay.dbu = 0.001
    reg = {'1/0': db.Region(db.Box(0, 0, 1000, 50000)), '2/0': db.Region(db.Box(2500, 0, 20000, 50000)),
           '900/0': db.Region(db.Box(-1000, -1000, 30000, 60000))}
    a = drc.check(reg, 0.001, {**OLD, 'layer_names': drc._layer_names(OLD['library'])})
    b = drc.check(reg, 0.001, dd.to_v2(OLD))
    assert a['counts'] == b['counts'] and a['counts']['error'] > 0
    assert [(m['rule'], m['bbox']) for m in a['markers']] == [(m['rule'], m['bbox']) for m in b['markers']]


# ------------------------------------------------------------------ Python and the command line
def test_a_deck_built_in_python_is_valid_and_a_bad_rule_fails_at_once(tmp_path):
    d = dd.Deck('Lab', layers={'M1_DRAW': '1/0 + 1/4', 'M2_DRAW': '2/0 + 2/4', 'MET': 'M1_DRAW + M2_DRAW'})
    d.layer('TSV', '31/0', description='spacers', group='fabricated')
    d.rule('MET.W.1', dd.width('M1_DRAW') >= 2, note='M1_DRAW minimum width')
    d.rule('SPC.WL.1', dd.size('TSV') == (20, 10))
    d.rule('MET.S.1', dd.space('MET') >= 3).rule('SPC.1', dd.rectangle('TSV'))
    d.rule('B.1', dd.vertices('TSV').between(4, 8)).rule('J.1', dd.dolan_finger('TSV', 'M1_DRAW', 'orientation'))
    d.rule('G.1', dd.grid('MET', 0.01)).rule('E.1', dd.enclosure('TSV', 'MET', interacting=True) >= 0)
    path = d.write(tmp_path / 'lab.json')
    rules = rules_of(json.loads(path.read_text(encoding='utf-8')))
    assert [r['kind'] for r in rules] == ['width', 'size', 'space', 'rectangle', 'vertex_count', 'dolan_finger', 'grid', 'enclosure']
    with pytest.raises(DrcError, match='Rule X.1: unknown layer M3'):
        d.rule('X.1', dd.width('M3') >= 1)
    with pytest.raises(DrcError, match='needs a comparison'):
        d.rule('X.2', dd.width('M1_DRAW'))


def test_the_command_line_checks_a_deck(tmp_path, capsys):
    assert dd.main(['check', str(TEMPLATE)]) == 0
    out = capsys.readouterr().out
    assert out.startswith('Example foundry (template): 14 rules') and 'EDGE.1:' in out
    bad = tmp_path / 'bad.json'
    bad.write_text(json.dumps(deck({'MET.W.1': 'width(M3) >= 2'})), encoding='utf-8')
    assert dd.main(['check', str(bad)]) == 1 and 'Rule MET.W.1: unknown layer M3' in capsys.readouterr().err
    old = tmp_path / 'old.json'
    old.write_text(json.dumps(OLD), encoding='utf-8')
    assert dd.main(['check', str(old)]) == 0  # a version 1 deck is read in the language first
    assert dd.main(['convert', str(old)]) == 0 and '"MET.W.1": {"check": "width(M1_DRAW) >= 2"' in capsys.readouterr().out


# ------------------------------------------------------------------ exclude: an exception to a rule
EXCL_LAYERS = {'M1_DRAW': {'gds': '1/0 + 1/4 + 1/7', 'group': 'base_metal', 'tier': 'Chip'}, 'M1_FILL': '1/4', 'M1_PAD': '1/7',
               'Edge': {'gds': '95/0', 'group': 'auxiliary', 'tier': 'Chip'}}
EDGE_RULE = {'check': 'enclosure(M1_DRAW, Edge) >= 100', 'exclude': 'M1_PAD + M1_FILL', 'requires': 'M1_FILL'}


def _chip(fill=True):
    """A 1 mm chip: a ground plane (fill) and a bondpad (pad purpose) 20 um from the left edge, the pad's line well
    inside, and one drawn feature 30 um from the edge, the only real violation once pads and ground do not count."""
    reg = {'95/0': db.Region(db.Box(0, 0, 1_000_000, 1_000_000)),
           '1/7': db.Region(db.Box(20_000, 450_000, 100_000, 550_000)),
           '1/0': db.Region(db.Box(100_000, 490_000, 500_000, 510_000)) + db.Region(db.Box(30_000, 200_000, 60_000, 230_000))}
    if fill:
        reg['1/4'] = db.Region(db.Box(10_000, 10_000, 990_000, 150_000))
    return reg


def test_exclude_leaves_the_pads_and_the_ground_plane_out_of_a_rule():
    without = drc.check(_chip(), 0.001, deck({'EDGE.1': {'check': EDGE_RULE['check']}}, layers=EXCL_LAYERS))
    assert without['counts']['error'] >= 3  # the pad, the ground plane and the feature are all too close to the edge
    out = drc.check(_chip(), 0.001, deck({'EDGE.1': EDGE_RULE}, layers=EXCL_LAYERS))
    assert out['counts']['error'] == 1
    [m] = out['markers']
    assert m['rule'] == 'EDGE.1' and m['edges'][0] == [[30.0, 200.0], [30.0, 230.0]]  # the feature's edge, 30 um in


def test_exclude_counts_area_so_a_line_joined_to_a_pad_is_still_checked():
    reg = _chip()
    reg['1/0'] = db.Region(db.Box(40_000, 490_000, 500_000, 510_000))  # the pad's line drawn from under the pad, 40 um in
    out = drc.check(reg, 0.001, deck({'EDGE.1': EDGE_RULE}, layers=EXCL_LAYERS))
    assert out['counts']['error'] == 0  # the part of the line under the pad is the pad's; the rest is 100 um in
    reg['1/0'] = reg['1/0'] + db.Region(db.Box(40_000, 600_000, 60_000, 700_000))  # a line of its own at 40 um
    assert drc.check(reg, 0.001, deck({'EDGE.1': EDGE_RULE}, layers=EXCL_LAYERS))['counts']['error'] == 1


def test_a_rule_that_requires_the_fill_purpose_is_skipped_without_it():
    out = drc.check(_chip(fill=False), 0.001, deck({'EDGE.1': EDGE_RULE}, layers=EXCL_LAYERS))
    [rule] = out['rules']
    assert out['counts']['error'] == 0 and rule['skipped'] == 'only checked when there are shapes on 1/4'


def test_exclude_resolves_names_and_refuses_a_minus():
    [r] = rules_of(deck({'E.1': EDGE_RULE}, layers=EXCL_LAYERS))
    assert (r['exclude'], r['requires']) == ('1/7,1/4', '1/4')
    with pytest.raises(DrcError, match='exclude takes layers joined with'):
        rules_of(deck({'E.1': {**EDGE_RULE, 'exclude': 'M1_DRAW - M1_PAD'}}, layers=EXCL_LAYERS))
    with pytest.raises(DrcError, match='NOPE'):
        rules_of(deck({'E.1': {**EDGE_RULE, 'exclude': 'NOPE'}}, layers=EXCL_LAYERS))


def test_exclude_is_written_back_by_the_deck_writer():
    short = {'version': 1, 'name': 'Lab', 'rules': [{'id': 'E.1', 'kind': 'enclosure', 'layer': '1/0', 'layer2': '95/0',
                                                    'value': 100, 'exclude': '1/7,1/4'}]}
    [r] = rules_of(dd.to_v2(short))
    assert r['exclude'] == '1/7,1/4'
