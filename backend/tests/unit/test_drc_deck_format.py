"""The short deck form (services/drc_deck_format.py) and the defaults drc.validate_deck fills in for it.

- validate_deck: the name is the id, the class comes from a dotted code (a part the deck's "classes" table names gives
  its letter, .DFM alone without a table; several parts give several; else M; "class": null for none; "r1" has none),
  the severity from the class, and a rule without its number is pending.
- simplify: a deck in the long form (codes in the names, classes and severities that repeat the code, "pending",
  ">=" ops, color names, false waivers, empty and placeholder notes, a "_comment") checks the same as its converted form; only
  the names and notes change, the words after a code moving to the note.
- dumps: one rule, layer table row and purpose per line; writing the short form again changes nothing.
"""
from __future__ import annotations

import json

from backend.services import drc, drc_deck_format as fmt

LONG = {
    '_comment': 'How this deck works, at length.',
    'version': 1,
    'name': 'Lab',
    'classes': {'DFM': {'letter': 'D', 'name': 'recommendation'}, 'REV': {'letter': 'R', 'name': 'reviewed'}},
    'span_bins': [{'from': 4, 'upto': 12}],
    'design_map': {'chip_edge': '900/0', 'layers': {'1': {'shapes': '1/0'}}, 'junction': None},
    'library': {
        'title': 'Lab layers', 'summary': 'Layers of the lab.',
        'notes': {'1': 'PLACEHOLDER - text of note 1', '2': 'Needs a waiver.'},
        'tiers': [{'name': 'Tier', 'layers': [
            {'name': 'M1_DRAW', 'description': 'First metal', 'gds': 1, 'datatype': 0, 'color': '#FFFF00', 'color_name': 'yellow',
             'notes': [1, 2], 'waiver': False, 'group': 'base_metal'},
            {'name': 'JJ_AREA', 'description': 'Junction metal', 'gds': 11, 'datatype': 0, 'color': '#FFC0CB', 'color_name': '',
             'notes': [], 'waiver': True, 'group': 'fabricated'}]}],
        'purposes': [{'name': 'Drawing', 'datatype': 0, 'used_with': 'all'}, {'name': 'Fill', 'datatype': 4, 'used_with': 'base_metal'}],
    },
    'rules': [
        {'id': 'MET.W.1', 'name': 'MET.W.1 M1_DRAW minimum width', 'kind': 'width', 'layer': '1/0,1/4', 'value': 2, 'class': 'M', 'pending': False},
        {'id': 'EDGE.1.rect', 'name': 'EDGE.1 The chip edge must be a rectangle', 'kind': 'rectangle', 'layer': '900/0', 'class': 'M',
         'note': 'Chip level only.'},
        {'id': 'MET.S.1.DFM', 'name': 'MET.S.1.DFM M1_DRAW spacing (DFM)', 'kind': 'space', 'layer': '1/0', 'class': 'D',
         'severity': 'warning', 'pending': True},
        {'id': 'JJ.DJ.L.1.DFM', 'name': 'JJ.DJ.L.1.DFM Finger length', 'kind': 'dolan_finger', 'layer': '20/1', 'layer2': '20/0',
         'measure': 'finger_length', 'op': '==', 'class': 'D,R', 'pending': True},
        {'id': 'AB.3', 'name': 'AB.3 Rectangular', 'kind': 'bridge', 'layer': '4/0', 'layer2': '3/0', 'measure': 'rectangular',
         'op': '==', 'class': 'M', 'pending': False},
        {'id': 'JJ.D.1', 'name': 'JJ.D.1 Device spacing', 'kind': 'space', 'layer': '20/1', 'value': 1, 'class': 'D'},
        {'id': 'MET.ANG.1', 'name': 'MET.ANG.1 No acute angles (90 degrees or more)', 'kind': 'min_angle', 'layer': '1/0',
         'value': 90, 'note': 'Each metal on its own.'},
        {'id': 'SPC.1', 'name': 'SPC.1 Spacer spacing', 'kind': 'space', 'layer': '31/0', 'value': 3, 'class': 'M', 'severity': 'warning',
         'op': '>=', 'if_absent': 'flag', 'enabled': True},
        {'id': 'r9', 'name': 'Metal width', 'kind': 'width', 'layer': '31/0', 'value': 1},
    ],
}


def _validated(deck):
    deck = json.loads(json.dumps(deck))
    deck['layer_names'] = drc._layer_names(deck.get('library'))
    return drc.validate_deck(deck)


def test_validate_takes_the_name_class_severity_and_pending_from_what_the_rule_has():
    rules = drc.validate_deck({'rules': [
        {'id': 'MET.W.1', 'kind': 'width', 'layer': '31/0', 'value': 1},
        {'id': 'MET.W.1.DFM', 'kind': 'width', 'layer': '31/0'},
        {'id': 'MET.W.2.DFM.REV', 'kind': 'width', 'layer': '31/0', 'value': 1},
        {'id': 'MET.W.3', 'kind': 'width', 'layer': '31/0', 'value': 1, 'class': None},
        {'id': 'r5', 'kind': 'width', 'layer': '31/0', 'value': 1},
        {'kind': 'rectangle', 'layer': '31/0'},
    ], 'classes': {'DFM': {'letter': 'D'}, 'REV': {'letter': 'R'}}})['rules']
    assert [(r['name'], r['class'], r['severity'], r['pending']) for r in rules] == [
        ('MET.W.1', 'M', 'error', False), ('MET.W.1.DFM', 'D', 'warning', True), ('MET.W.2.DFM.REV', 'D,R', 'warning', False),
        ('MET.W.3', None, 'error', False), ('r5', None, 'error', False), ('Orthogonal rectangle 6', None, 'error', False)]


def test_the_deck_defines_its_class_tags_and_only_dfm_is_built_in():
    plain = drc.validate_deck({'rules': [{'id': 'MET.W.1.DFM.REV', 'kind': 'width', 'layer': '31/0', 'value': 1}]})
    assert plain['rules'][0]['class'] == 'D' and 'classes' not in plain  # REV means nothing without a table
    strict = {'KEY': {'letter': 'K', 'name': 'key rule', 'severity': 'error'}}
    deck = drc.validate_deck({'classes': strict, 'rules': [{'id': 'MET.W.1.KEY', 'kind': 'width', 'layer': '31/0', 'value': 1},
                                                           {'id': 'MET.W.2.DFM', 'kind': 'width', 'layer': '31/0', 'value': 1}]})
    assert [(r['class'], r['severity']) for r in deck['rules']] == [('K', 'error'), ('M', 'error')]  # DFM is not in this table
    assert deck['classes'] == strict
    for bad in ({'X': {'letter': 'M'}}, {'X': {'letter': 'xy'}}, {'X': {'letter': 'Q', 'severity': 'fatal'}}, ['DFM']):
        with pytest.raises(drc.DrcError, match='classes'):
            drc.validate_deck({'classes': bad, 'rules': []})
    with pytest.raises(drc.DrcError, match='class must be one of M, K'):
        drc.validate_deck({'classes': strict, 'rules': [{'id': 'a', 'kind': 'width', 'layer': '31/0', 'value': 1, 'class': 'D'}]})


def test_the_short_form_checks_exactly_as_the_long_one():
    short = fmt.simplify(LONG)
    a, b = _validated(LONG), _validated(short)
    strip = lambda rules: [{k: v for k, v in r.items() if k not in ('name', 'note')} for r in rules]  # noqa: E731
    assert strip(a['rules']) == strip(b['rules'])
    assert a['layer_names'] == b['layer_names'] and a['span_bins'] == b['span_bins'] and a['classes'] == b['classes']
    assert a['design_map'].get('junction') == b['design_map'].get('junction') is None
    by = {r['id']: r for r in short['rules']}
    assert by['MET.W.1'] == {'id': 'MET.W.1', 'kind': 'width', 'layer': '1/0,1/4', 'value': 2, 'note': 'M1_DRAW minimum width'}
    assert by['EDGE.1.rect']['note'] == 'The chip edge must be a rectangle. Chip level only.'
    assert by['MET.ANG.1']['note'] == 'No acute angles (90 degrees or more). Each metal on its own.'
    assert 'class' not in by['MET.ANG.1'] and b['rules'][6]['class'] == 'M'  # no class given: its code's
    assert by['JJ.D.1']['class'] == 'D' and by['SPC.1']['severity'] == 'warning'  # differ from what the code gives
    assert 'pending' not in by['MET.S.1.DFM'] and by['JJ.DJ.L.1.DFM']['class'] == 'D,R' and by['JJ.DJ.L.1.DFM']['op'] == '=='
    assert 'op' not in by['SPC.1'] and 'enabled' not in by['SPC.1'] and 'if_absent' not in by['SPC.1']
    assert by['r9'] == {'id': 'r9', 'kind': 'width', 'layer': '31/0', 'value': 1, 'name': 'Metal width'}  # not a code: kept


def test_the_layer_table_keeps_what_the_page_shows():
    lib = fmt.simplify(LONG)['library']
    assert 'title' not in lib and lib['notes'] == {'2': 'Needs a waiver.'} and lib['summary'] == 'Layers of the lab.'
    m1, jj = lib['tiers'][0]['layers']
    assert m1 == {'name': 'M1_DRAW', 'description': 'First metal', 'gds': 1, 'color': '#FFFF00', 'group': 'base_metal', 'notes': [2]}
    assert jj == {'name': 'JJ_AREA', 'description': 'Junction metal', 'gds': 11, 'color': '#FFC0CB', 'waiver': True, 'group': 'fabricated'}
    assert lib['purposes'] == LONG['library']['purposes']


def test_dumps_writes_one_rule_per_line_and_is_stable():
    text = fmt.short_text(json.dumps(LONG, indent=2))
    lines = text.splitlines()
    assert sum(1 for line in lines if line.lstrip().startswith('{"id": ')) == len(LONG['rules'])
    assert sum(1 for line in lines if line.lstrip().startswith('{"name": "M1_DRAW"') or line.lstrip().startswith('{"name": "JJ_AREA"')) == 2
    assert '_comment' not in text and json.loads(text) == fmt.simplify(LONG)
    assert fmt.short_text(text) == text
    assert fmt.short_text('not json') == 'not json'


# ------------------------------------------------------------------ op on every numeric kind
import klayout.db as db  # noqa: E402
import pytest  # noqa: E402

DBU = 0.001


def _region(*boxes):
    r = db.Region()
    for x0, y0, x1, y1 in boxes:
        r.insert(db.Box(round(x0 / DBU), round(y0 / DBU), round(x1 / DBU), round(y1 / DBU)))
    return r.merged()


def _errors(rule, regions):
    rule = {'id': 'r1', 'layer': '31/0', **rule}
    return drc.check(regions, DBU, {'rules': [rule]})['counts']['error']


@pytest.mark.parametrize('kind,value,shapes,fails', [
    ('width', 4, [(0, 0, 3, 50)], {'>=': 1, '<=': 0, '==': 1}),  # 3 um wide
    ('width', 4, [(0, 0, 6, 50)], {'>=': 0, '<=': 1, '==': 1}),  # 6 um wide
    ('width', 4, [(0, 0, 4, 50)], {'>=': 0, '<=': 0, '==': 0}),
    ('area', 100, [(0, 0, 5, 10)], {'>=': 1, '<=': 0, '==': 1}),  # 50 um2
    ('area', 100, [(0, 0, 20, 10)], {'>=': 0, '<=': 1, '==': 1}),  # 200 um2
    ('area', 100, [(0, 0, 10, 10)], {'>=': 0, '<=': 0, '==': 0}),
    ('length', 30, [(0, 0, 5, 20)], {'>=': 1, '<=': 0, '==': 1}),
    ('length', 30, [(0, 0, 5, 40)], {'>=': 0, '<=': 1, '==': 1}),
])
def test_a_numeric_kind_compares_with_its_op(kind, value, shapes, fails):
    for op, n in fails.items():
        assert _errors({'kind': kind, 'value': value, 'op': op}, {'31/0': _region(*shapes)}) == n, op


def test_the_first_op_is_the_default():
    rules = drc.validate_deck({'rules': [
        {'id': 'a', 'kind': 'width', 'layer': '31/0', 'value': 1},
        {'id': 'b', 'kind': 'width', 'op': '<=', 'layer': '31/0', 'value': 1},
        {'id': 'c', 'kind': 'enclosure', 'op': '==', 'layer': '31/0', 'layer2': '2/0', 'value': 1},
        {'id': 'd', 'kind': 'size', 'op': '==', 'layer': '31/0', 'value': 1, 'value2': 2},
        {'id': 'e', 'kind': 'diameter', 'layer': '31/0', 'value': 1},
        {'id': 'f', 'kind': 'vertex_count', 'layer': '31/0', 'value': 4, 'op': '=='},  # no value2 needed
        {'id': 'g', 'kind': 'rectangle', 'layer': '31/0'},
    ]})['rules']
    assert [(r['kind'], r['op'], r['pending']) for r in rules] == [
        ('width', '>=', False), ('width', '<=', False), ('enclosure', '==', False), ('size', '==', False),
        ('diameter', '==', False), ('vertex_count', '==', False), ('rectangle', None, False)]
    for bad, msg in (({'kind': 'space', 'value': 1, 'op': '<='}, 'compares with op >='),
                     ({'kind': 'rectangle', 'op': '=='}, 'takes no op')):
        with pytest.raises(drc.DrcError, match=msg):
            drc.validate_deck({'rules': [{'id': 'x', 'layer': '31/0', **bad}]})


def test_enclosure_exact_and_a_size_range_check_what_they_say():
    inner, outer = _region((0, 0, 10, 10)), _region((-2, -2, 12, 12))
    assert _errors({'kind': 'enclosure', 'layer2': '2/0', 'value': 2, 'op': '=='}, {'31/0': inner, '2/0': outer}) == 0
    assert _errors({'kind': 'enclosure', 'layer2': '2/0', 'value': 1, 'op': '=='}, {'31/0': inner, '2/0': outer}) > 0
    block = {'31/0': _region((0, 0, 10, 20))}
    assert _errors({'kind': 'size', 'value': 8, 'value2': 15, 'op': '>='}, block) == 0
    assert _errors({'kind': 'size', 'value': 8, 'value2': 25, 'op': '>='}, block) == 1
    assert _errors({'kind': 'size', 'value': 20, 'value2': 10}, block) == 0  # ==, either way round


def test_the_deck_carries_the_kinds_table_and_writes_an_op_only_when_it_is_not_the_default():
    short = fmt.simplify({'rules': [{'id': 'a', 'kind': 'width', 'op': '<=', 'layer': '31/0', 'value': 1},
                                    {'id': 'b', 'kind': 'width', 'layer': '31/0', 'value': 1, 'op': '>='}]})
    assert list(short) == ['kinds', 'rules']
    assert short['rules'] == [{'id': 'a', 'kind': 'width', 'layer': '31/0', 'op': '<=', 'value': 1},
                              {'id': 'b', 'kind': 'width', 'layer': '31/0', 'value': 1}]
    kinds = short['kinds']
    assert set(kinds) == set(drc.KINDS) and kinds['width']['op'] == ['>=', '<=', '==']
    assert 'op' not in kinds['rectangle'] and kinds['vertex_count']['value2'] == 'count (op between)'
    assert kinds['bridge']['measure'][0] == 'symmetric' and kinds['bridge']['op'] == ['>=', '<=', '==']
    text = fmt.dumps(short)
    assert sum(1 for line in text.splitlines() if line.lstrip().startswith('"width": {')) == 1  # one line per kind


def test_a_one_layer_check_drops_a_stray_second_layer_and_a_letter_is_an_unknown_kind():
    short = fmt.simplify({'rules': [{'id': 'b', 'kind': 'separation', 'layer': '31/0', 'layer2': '2/0', 'value': 1},
                                    {'id': 'w', 'kind': 'width', 'layer': '31/0', 'layer2': '2/0', 'value': 1}]})['rules']
    assert [(r['kind'], r.get('layer2')) for r in short] == [('separation', '2/0'), ('width', None)]
    with pytest.raises(drc.DrcError, match='unknown kind "W"'):
        drc.validate_deck({'rules': [{'id': 'x', 'kind': 'W', 'layer': '31/0', 'value': 1}]})


def test_the_usage_message_is_the_command_line():
    """Run without a deck, the module prints its usage paragraph: the command line, not the description."""
    usage = fmt.__doc__.split('\n\n')[1]
    assert usage.strip().startswith('python -m backend.services.drc_deck_format <deck.json>')
