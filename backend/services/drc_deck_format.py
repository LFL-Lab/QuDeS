"""A rule deck in its short form, for people to read and edit (services/drc.py describes the format).

    python -m backend.services.drc_deck_format <deck.json>      the short form on stdout (a plain deck only)

`simplify(deck)` leaves out every field that only repeats its default: a rule's name when it is its code (the words
after the code move to the note), a class its dotted code already gives, the severity its class gives, "pending" when
the missing number says it, ">=" ops, empty or false fields, the layer table's default datatype, empty note lists,
placeholder notes and color names, and "_comment"-style keys. It adds "kinds", the table of what each kind checks
(`kinds_table`). What it gives checks exactly as the deck did
(`drc.validate_deck` of both differs only in the rules' names and notes). `dumps(deck)` writes it with one rule (one
layer, one purpose) per line.
"""
from __future__ import annotations

import json
import sys
from typing import Any

from backend.services import drc

RULE_ORDER = ('id', 'kind', 'layer', 'layer2', 'measure', 'op', 'bin', 'value', 'value2', 'divisors', 'corner',
              'interacting', 'no_notch', 'rotated', 'waive', 'waive_um', 'stack', 'requires', 'exclude', 'if_absent', 'class',
              'severity', 'enabled', 'pending', 'name', 'note')
RULE_DEFAULTS = {'if_absent': 'flag', 'enabled': True, 'interacting': False, 'corner': 'all', 'no_notch': False,
                 'rotated': False, 'stack': False}
TOP_ORDER = ('version', 'name', 'kinds', 'classes', 'tiers', 'rules', 'span_bins', 'design_map', 'submission',
             'tier_keys', 'library')
_NO_DEFAULT = object()  # stands for "this field has no default" in RULE_DEFAULTS lookups


def _empty(v: Any) -> bool:
    """Whether a value is None, an empty string, list or dict."""
    return v is None or v == '' or v == [] or v == {}


def _short_kind(short: dict, raw: dict) -> None:
    """Write the rule's kind and its op only when it is not the kind's default."""
    kind, op = drc.kind_and_op(raw)
    if kind not in drc.KINDS:
        return
    spec = drc.KINDS[kind]
    if spec['layers'] == 1:
        short.pop('layer2', None)  # a one-layer check reads no second layer
    short['kind'] = kind
    if spec.get('measures'):
        default_op = '>='
    else:
        default_op = (spec.get('ops') or (None,))[0]
    if op is not None and op != default_op:
        short['op'] = op
    else:
        short.pop('op', None)


def _short_name(short: dict, raw: dict) -> None:
    """Drop a name that only repeats the code; words after the code in "<code> <what it means>" join the note."""
    rule_id = str(raw.get('id') or '')
    name = str(raw.get('name') or '').strip()
    first, _, rest = name.partition(' ')
    if rule_id and name and (first == rule_id or (first and rule_id.startswith(first + '.'))):
        short.pop('name', None)
        note = str(raw.get('note') or '').strip()
        text = rest.strip()
        if text and note:
            text = f'{text}{"" if text.endswith((".", "?", "!")) else "."} {note}'
        if text or note:
            short['note'] = text or note
    elif name == rule_id:
        short.pop('name', None)


def _short_class(short: dict, raw: dict, classes: dict) -> None:
    """Drop the class and severity when the code and class already give them.

    `classes` is the deck's class table, as drc.read_classes gives it.
    """
    derived = drc.class_of(raw.get('id'), classes)
    cls = raw['class'] if 'class' in raw else derived  # left out means the code's class
    normalized = ','.join(c.strip() for c in str(cls).split(',')) if cls else None
    if normalized == derived:
        short.pop('class', None)
    elif normalized is None and derived is not None:
        short['class'] = None  # the code would give one; this rule has none
    if raw.get('severity') and raw['severity'] == drc.severity_of(normalized, classes):
        short.pop('severity', None)


def _rule(raw: dict, classes: dict | None = None) -> dict:
    """Return one rule in its short form, its fields in RULE_ORDER.

    `classes` is the deck's class table, as drc.read_classes gives it. DEFAULT_CLASSES when None.
    """
    short = {k: v for k, v in raw.items() if not _empty(v) and RULE_DEFAULTS.get(k, _NO_DEFAULT) != v}
    _short_kind(short, raw)
    _short_name(short, raw)
    if classes is None:
        classes = drc.DEFAULT_CLASSES
    _short_class(short, raw, classes)
    if 'pending' in raw and bool(raw['pending']) == drc.needs_value(raw):
        short.pop('pending', None)
    order = {k: i for i, k in enumerate(RULE_ORDER)}
    return dict(sorted(short.items(), key=lambda kv: order.get(kv[0], len(order))))


def kinds_table() -> dict:
    """Return what each kind checks, one line each, for whoever writes rules.

    Each entry gives the layers the kind takes, its ops (the first is the default), its measures, what value and
    value2 are, and the kind's help text. The app writes this table; editing it changes nothing.
    """
    table = {}
    for name, spec in drc.KINDS.items():
        entry: dict[str, Any] = {'layers': spec['layers']}
        if spec.get('measures'):
            entry['measure'] = list(spec['measures'])
            entry['op'] = list(drc.drc_dolan.OPS)
        elif spec.get('ops'):
            entry['op'] = list(spec['ops'])
        if spec.get('unit'):
            entry['value'] = spec['unit']
        if spec.get('unit2'):
            value2_ops = f' (op {" / ".join(spec["value2_ops"])})' if spec.get('value2_ops') else ''
            entry['value2'] = spec['unit2'] + value2_ops
        if spec.get('binned'):
            entry['bin'] = 'with measure ' + ' / '.join(spec['binned'])
        if spec.get('divisors'):
            entry['divisors'] = 'two numbers'
        entry['help'] = spec['help']
        table[name] = entry
    return table


def _placeholder(text: Any) -> bool:
    """Whether a note is empty or a "PLACEHOLDER..." text."""
    return _empty(text) or str(text).strip().upper().startswith('PLACEHOLDER')


def _library(lib: dict, deck_name: str) -> dict:
    """Return the layer library without placeholder notes, default datatypes, color names or empty fields."""
    lib = dict(lib)
    notes = {k: v for k, v in (lib.get('notes') or {}).items() if not _placeholder(v)}
    lib.pop('notes', None)
    if notes:
        lib['notes'] = notes
    if lib.get('title') == f'{deck_name} layers':  # the page's own title for it
        lib.pop('title')
    tiers = []
    for tier in lib.get('tiers') or []:
        layers = []
        for layer in tier.get('layers') or []:
            short = {k: v for k, v in layer.items() if not _empty(v)}
            if short.get('datatype') == 0:
                short.pop('datatype')
            if short.get('waiver') is False:
                short.pop('waiver')
            short.pop('color_name', None)  # a tooltip name for the color, nothing else
            kept = [n for n in layer.get('notes') or [] if str(n) in notes]
            short.pop('notes', None)
            if kept:
                short['notes'] = kept
            layers.append(short)
        tiers.append({**tier, 'layers': layers})
    if 'tiers' in lib:
        lib['tiers'] = tiers
    return {k: v for k, v in lib.items() if not _empty(v)}


def simplify(deck: dict) -> dict:
    """Return a plain deck in its short form (see the module docstring), its sections in TOP_ORDER."""
    short = {k: v for k, v in deck.items() if not str(k).startswith('_')}
    short['kinds'] = kinds_table()  # always the app's own, so it says what this version checks
    try:
        classes = drc.read_classes(deck.get('classes'))
    except drc.DrcError:
        classes = drc.DEFAULT_CLASSES  # shown as it is; checking the deck says what is wrong with its classes
    short['rules'] = [_rule(r, classes) if isinstance(r, dict) else r for r in deck.get('rules') or []]
    if isinstance(short.get('design_map'), dict):
        short['design_map'] = {k: v for k, v in short['design_map'].items() if v is not None}
    if isinstance(short.get('library'), dict):
        short['library'] = _library(short['library'], str(deck.get('name') or ''))
    order = {k: i for i, k in enumerate(TOP_ORDER)}
    return dict(sorted(short.items(), key=lambda kv: order.get(kv[0], len(order))))


def _flat(v: Any) -> bool:
    """Whether a value is short enough for one line: scalars, lists of scalars, objects of those."""
    if isinstance(v, dict):
        return all(not isinstance(x, (dict, list)) or (isinstance(x, list) and all(not isinstance(y, (dict, list)) for y in x))
                   for x in v.values())
    if isinstance(v, list):
        return all(not isinstance(x, (dict, list)) for x in v)
    return True


def _fmt(v: Any, ind: int) -> str:
    """Format a value as JSON, nested objects and lists over several lines, flat ones on one line."""
    pad, inner = ' ' * ind, ' ' * (ind + 2)
    if isinstance(v, dict) and v and not _flat(v):
        items = [f'{inner}{json.dumps(k)}: {_fmt(x, ind + 2)}' for k, x in v.items()]
        return '{\n' + ',\n'.join(items) + f'\n{pad}}}'
    if isinstance(v, list) and v and not _flat(v):
        return '[\n' + ',\n'.join(f'{inner}{_fmt(x, ind + 2)}' for x in v) + f'\n{pad}]'
    return json.dumps(v, ensure_ascii=False)


def dumps(deck: dict) -> str:
    """Return a deck as text, one rule (one layer, one purpose) per line."""
    return _fmt(deck, 0) + '\n'


def short_text(text: str) -> str:
    """Return a deck's text in the short form (the text itself when it is not a deck)."""
    try:
        deck = json.loads(text)
    except ValueError:
        return text
    return dumps(simplify(deck)) if isinstance(deck, dict) else text


if __name__ == '__main__':
    if len(sys.argv) != 2:
        print(__doc__.split('\n\n')[1], file=sys.stderr)
        sys.exit(1)
    sys.stdout.write(short_text(open(sys.argv[1], encoding='utf-8').read()))
