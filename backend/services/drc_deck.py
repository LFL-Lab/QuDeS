"""DRC decks in the rule language (docs/drc/rule-language.md): each rule is one sentence, each layer is named once.

A deck in the language looks like this::

    {"version": 2, "name": "...",
     "layers": {"MET1": {"gds": "2/0 + 2/4", "description": "...", "color": "#FFFF00", "group": "base_metal", "tier": "Chip"},
                "MET": "MET1 + MET2"},
     "rules": {"MET.W.1": "width(MET1) >= 2",
               "VIA.E.1": {"check": "enclosure(VIA, VIA_KO) == 1", "note": "..."}},
     "span_bins": [...], "design_map": {...}, "library": {"summary", "notes", "purposes", "purposes_note", "chip_corner"}}

A layer is an expression of GDS keys ("1/0") and other names joined by "+", with at most one "-" (what the first part
covers and the second does not). An object with "gds" is a real layer, and its other fields are what the GDS 4 Fab
page shows. A rule is its check sentence, or an object with the sentence in "check" and the other RULE_FIELDS. "?" is
a number not known yet, so the rule is listed but not checked; so is 0 where only a number above 0 means anything.

Tiers, as the two chips of a flip-chip stack: "tiers": {"T": "B", "B": "T"} gives each tier's prefix and the prefix of
the tier opposite it. A rule may then name a layer without its tier ("PAD" for TPAD and BPAD) and write "opposite(JJ)"
for the other tier's layer. Such a rule is checked once per tier, its code led by the tier's prefix (KO.1 becomes TKO.1
and BKO.1). A rule whose layers read the same on every tier is checked once under its own code.

`expand(deck)` turns such a deck into the form drc.validate_deck checks (a list of rules with layer keys, and the
layer table the page shows as "library"), so the checks themselves are unchanged. `to_v2(deck)` writes a list-form deck
(rules as field lists) in the language, `short_text` is what the Edit rules window shows, and `Deck` with the check
builders (width, space, ...) writes a deck from Python. ``python -m backend.services.drc_deck check <deck.json>``
checks a deck and says what each rule checks.
"""
from __future__ import annotations

import json
import re
import sys
from pathlib import Path
from typing import Any

VERSION = 2
RULE_FIELDS = ('check', 'note', 'class', 'severity', 'if_absent', 'requires', 'exclude', 'enabled', 'pending')
LAYER_FIELDS = ('gds', 'description', 'color', 'group', 'tier', 'notes', 'waiver')
_NAME = re.compile(r'[A-Za-z][A-Za-z0-9_]*')
_KEY = re.compile(r'(\d+)(?:/(\d+))?')
_NUM = r'(?:[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?|\?)'
_CMP = re.compile(rf'(>=|<=|==)\s*({_NUM})(?:\s*x\s*({_NUM}))?')
_BETWEEN = re.compile(rf'between\s+({_NUM})\s+and\s+({_NUM})')
_SENTENCE = re.compile(r'\s*([A-Za-z_]\w*)\s*\((.*)\)\s*(?:\.\s*(\w+)\s*(?:\[\s*(\d+)\s*\])?)?\s*(.*?)\s*', re.S)
_WEIGHTED = re.compile(rf'(.+?)\s+/\s+({_NUM})\s*\+\s*(.+?)\s+/\s+({_NUM})', re.S)
_PAIR = re.compile(rf'({_NUM})\s*x\s*({_NUM})')
_OPPOSITE = re.compile(r'opposite\s*\(\s*([A-Za-z][A-Za-z0-9_]*)\s*\)')
# waive(D, distance in um): leave out what lies within that distance of a junction of the device layer D.
_WAIVE = re.compile(r'waive\s*\(\s*(.+?)\s*,\s*(\d+\.?\d*|\.\d+)\s*\)', re.S)
# The settings a check takes after its layers.
SETTINGS = {'space': ('no_notch', 'waive'), 'width': ('waive',), 'rectangle': ('rotated',)}

# Check name in the language -> the kind it runs. space with one layer is space, with two it is separation.
FUNCS = {'width': 'width', 'length': 'length', 'area': 'area', 'hole_area': 'hole_area', 'size': 'size',
         'diameter': 'diameter', 'vertices': 'vertex_count', 'angle': 'min_angle', 'space': 'space',
         'space_unconnected': 'separation_free', 'boundary_clearance': 'edge_clearance', 'enclosure': 'enclosure',
         'overlap_width': 'overlap_width', 'overlap_area': 'overlap_area', 'overlap_length': 'overlap_exact',
         'overlap_depth': 'overlap_past_edge', 'weighted_area': 'weighted_area', 'rectangle': 'rectangle',
         'centered': 'centered', 'no_overlap': 'no_overlap', 'not_inside': 'entirely_inside', 'grid': 'grid',
         'corner_keepout': 'corner_keepout', 'reaches': 'interact_inset', 'dolan_finger': 'dolan_finger',
         'dolan_array': 'dolan_array', 'bridge': 'bridge', 'x_width': 'x_width', 'manual': 'manual',
         'overlap_vertices': 'overlap_vertex_count', 'total_area': 'total_area', 'empty': 'empty'}
NAME_OF = {kind: f for f, kind in FUNCS.items()} | {'separation': 'space'}

# What the deck's "checks" table says about each check. The app writes it; editing it changes nothing.
CHECKS = {
    'width': 'width(L) >= 2, also <= or ==: the width of the shapes of L everywhere (== both a minimum and a maximum). '
             'width(L, waive(D, 2)) leaves out what lies within 2 um of a junction of the device layer D (the distance '
             'is the deck\'s).',
    'length': 'length(L) >= 30, also <= or ==: the longer side of each shape (its bounding box).',
    'area': 'area(L) >= 4, also <= or ==: the area of each shape, um2.',
    'hole_area': 'hole_area(L) >= 1, also <= or ==: the area of each hole L encloses, um2.',
    'size': 'size(L) == 20 x 10, also >= or <=: == each shape is a rectangle of exactly 20 by 10 (either way round); '
            '>= or <= the sides of its bounding box, the shorter against the smaller number.',
    'diameter': 'diameter(L) == 15, also >= or <=: each shape as a circle, the distance between its two farthest corners.',
    'vertices': 'vertices(L) between 16 and 32, or vertices(L) == 4 (also >=, <=): the corners of each shape.',
    'angle': 'angle(L) >= 90: every corner, measured inside the material, in degrees (90: no acute angles).',
    'space': 'space(L) >= 3: shapes of L at least this far apart, and the sides of a notch in one shape (space and '
             'notch); space(L, no_notch) only between shapes; space(L, waive(D, 2)) leaves out what lies '
             'within 2 um of a junction of D. space(A, B) >= 5: shapes of A at least this far from B.',
    'space_unconnected': 'space_unconnected(A, B) >= 5: each shape of A this far from the shapes of B it does not '
                         'touch.',
    'boundary_clearance': 'boundary_clearance(A, B) >= 10: shapes of A keep this far from the boundary of B, inside '
                          'or out.',
    'enclosure': 'enclosure(A, B) >= 1, or == 1: B extends at least (exactly) this far beyond A all around (0: A just '
                 'inside B). enclosure(A, B, interacting) checks only the shapes of A that touch or overlap B.',
    'overlap_width': 'overlap_width(A, B) >= 2: where A and B overlap, the overlap is at least this wide.',
    'overlap_area': 'overlap_area(A, B) >= 4, also <= or ==: the area of each overlap of A and B, um2.',
    'overlap_length': 'overlap_length(A, B) == 2.5: one side of each overlap (its bounding box) is this long.',
    'overlap_depth': 'overlap_depth(A, B) >= 1: each shape of A that overlaps B reaches at least this far into it.',
    'weighted_area': 'weighted_area(A / 100 + B / 300) <= 10: the whole cell, area of A / 100 + area of B / 300.',
    'rectangle': 'rectangle(L): every shape is a rectangle with its edges along x and y; rectangle(L, rotated): a '
                 'rectangle at any angle.',
    'centered': 'centered(L): the bounding box of L is centered on the origin.',
    'no_overlap': 'no_overlap(A, B): A and B do not overlap anywhere.',
    'not_inside': 'not_inside(A, B): no shape of A lies completely inside B.',
    'grid': 'grid(L, 0.001): every corner of L lies on this grid, um.',
    'corner_keepout': 'corner_keepout(A, B, 300 x 150, lower-right): no shape of B in that corner of the bounding box of '
                      'A (upper-left, upper-right, lower-left, lower-right, or all, the default).',
    'reaches': 'reaches(A, B, 300): every shape of A touches or overlaps B shrunk by 300 um.',
    'dolan_finger': 'dolan_finger(device, junction).finger_width >= 0.1: a finger-style Dolan junction; measures '
                    'orientation and recognized (pass or fail: the device lies on the finger and taper), base_extension, '
                    'taper_extension, finger_width, finger_length, total_length.',
    'dolan_array': 'dolan_array(device, junction).window_width >= 0.2: an array-style Dolan junction; measures aligned '
                   '(pass or fail), window_width, window_length.',
    'bridge': 'bridge(AB, LAND).landing_length[2] == 20: an air bridge on layer AB landing on LAND; measures '
              'symmetric, rectangular, structure, landing_valid (pass or fail), short_edges (== 2: exactly four boundary edges '
              'of that length, in um), crossover_width, landing_width_extra, landing_length, pitch (center to center, to the nearest '
              'parallel bridge); [n] is crossover length bin n of span_bins.',
    'x_width': 'x_width(L) == 0.2, also >= or <=: the extent along x of each shape (its bounding box).',
    'overlap_vertices': 'overlap_vertices(A, B) >= 4, also <= or ==: the corners of each overlap of A and B.',
    'total_area': 'total_area(L) <= 5000, also >=: the area of L over the whole cell, um2.',
    'empty': 'empty(L): nothing may be drawn on L (a layer reserved for something else).',
    'manual': 'manual(): not a geometric check (a symmetry the DRC cannot judge, a version line); listed with its note.',
    '?': 'a number not known yet, as in space(M2) >= ?: the rule is listed but not checked. 0 where only a number '
         'above 0 means anything (a width, a space) is read the same way; an enclosure of 0 is a real value.',
    'tiers': '"tiers": {"T": "B", "B": "T"}: a rule may name a layer without its tier (PAD: TPAD and BPAD) and '
             'opposite(JJ) for the other tier\'s; it is checked on each tier, its code led by the tier (TKO.1, BKO.1).',
}


def _drc():
    """Return services/drc, imported late because drc imports this module lazily too."""
    from backend.services import drc

    return drc


def _error(msg: str) -> Exception:
    """Return a drc.DrcError with this message."""
    return _drc().DrcError(msg)


# ---------------------------------------------------------------------- numbers
def num(v: Any) -> str:
    """Return a number as a deck writes it: 2, 0.01, 1e-05, and "?" for None."""
    if v is None or v == '':
        return '?'
    f = float(v)
    return str(int(f)) if f.is_integer() and abs(f) < 1e15 else repr(f)


def _value(text: str | None) -> float | None:
    """Read a number of a sentence; "?" (not known yet) reads as None."""
    return None if text in (None, '?') else float(text)


# ---------------------------------------------------------------------- layers
class Layers:
    """The deck's named layers, resolving an expression to the "a,b-c" key form the checks take.

    Parameters
    ----------
    table : dict or None
        The deck's "layers" section.
    tier, opposite : str, optional
        The tier this table is read on and the tier opposite it. On a tier, a name without its tier is the tier's
        layer ("PAD" is TPAD on tier T).
    """

    def __init__(self, table: dict | None, tier: str | None = None, opposite: str | None = None):
        self.table = table if isinstance(table, dict) else {}
        self.tier, self.opposite = tier, opposite
        self._other: Layers | None = None
        for name, entry in self.table.items():
            if not _NAME.fullmatch(str(name)):
                raise _error(f'Layer "{name}": a name is letters, digits and _, starting with a letter.')
            if isinstance(entry, dict):
                unknown = set(entry) - set(LAYER_FIELDS)
                if unknown:
                    raise _error(f'Layer {name}: unknown field {", ".join(sorted(unknown))} (use {", ".join(LAYER_FIELDS)}).')
                if not entry.get('gds'):
                    raise _error(f'Layer {name}: a layer object needs "gds", the GDS layers it is (like "1/0 + 1/4").')
            elif not isinstance(entry, str):
                raise _error(f'Layer {name}: write an expression ("M1 + M2") or an object with "gds".')
        self._cache: dict[str, str] = {}

    def expr_of(self, name: str) -> str:
        """Return the expression a layer name stands for (a real layer's "gds")."""
        entry = self.table[name]
        return entry['gds'] if isinstance(entry, dict) else entry

    def resolve(self, text: str, _stack: tuple = ()) -> str:
        """Resolve an expression: "M1 + M2 - JJ" gives "1/0,1/4,2/0,2/4-11/0".

        Raises
        ------
        DrcError
            Saying what is wrong.
        """
        text = str(text or '').strip()
        if not text:
            raise _error('a layer is missing')
        sides = text.split('-')
        if len(sides) > 2:
            raise _error(f'"{text}": only one "-" is allowed in a layer expression')
        out = []
        for side in sides:
            keys: list[str] = []
            for term in side.split('+'):
                term = term.strip()
                keys += self._term(term, text, len(sides) == 1 and side.count('+') == 0, _stack)
            out.append(','.join(dict.fromkeys(keys)))
        return '-'.join(out)

    def _term(self, term: str, whole: str, alone: bool, stack: tuple) -> list[str]:
        """Resolve one term of an expression to its keys.

        `whole` is the whole expression, for messages. `alone` says the term is the whole expression, which a layer
        with its own "-" must be. `stack` holds the names being resolved, to catch a layer defined through itself.
        """
        if not term:
            raise _error(f'"{whole}": a "+" or "-" without a layer next to it')
        m = _KEY.fullmatch(term)
        if m:
            return [f'{int(m.group(1))}/{int(m.group(2) or 0)}']
        o = _OPPOSITE.fullmatch(term)
        if o:
            if not self.opposite:
                raise _error(f'{term}: opposite() names the other tier\'s layer, so the deck needs "tiers"')
            if self._other is None:
                self._other = Layers(self.table, self.opposite, self.tier)
            return self._other._term(o.group(1), whole, alone, ())
        if self.tier and f'{self.tier}{term}' in self.table:
            term = f'{self.tier}{term}'  # this tier's layer
        if term not in self.table:
            raise _error(f'unknown layer {term} (name it under "layers", or write its GDS key like 1/0)')
        if term in stack:
            raise _error(f'layer {term} is defined through itself ({" -> ".join((*stack, term))})')
        if term not in self._cache:
            self._cache[term] = self.resolve(self.expr_of(term), (*stack, term))
        got = self._cache[term]
        if '-' in got:
            if not alone:
                raise _error(f'layer {term} takes one layer away from another, so it cannot be joined with others in "{whole}"')
            return [got]  # the whole expression is this one layer: its own "-" stays
        return got.split(',')

    def sets(self) -> dict[str, str]:
        """Return every name with its resolved key form. A name that needs a tier, read outside one, is left out."""
        out = {}
        for name in self.table:
            try:
                out[name] = self.resolve(name)
            except _drc().DrcError:
                pass
        return out


# ---------------------------------------------------------------------- reading a sentence
def _split_args(text: str) -> list[str]:
    """Split the text inside a check's parentheses at its commas.

    A comma inside nested parentheses, as in waive(D, 1), does not split.
    """
    parts, depth, cur = [], 0, ''
    for ch in text:
        if ch == ',' and depth == 0:
            parts.append(cur.strip())
            cur = ''
            continue
        depth += (ch == '(') - (ch == ')')
        cur += ch
    parts.append(cur.strip())
    return parts


def parse(sentence: str, layers: Layers) -> dict:
    """Read one check sentence into a rule in the form drc.validate_deck takes (without an id).

    Parameters
    ----------
    sentence : str
        For example "width(MET) >= 2" or "bridge(AB, LAND).landing_length[2] == 20".
    layers : Layers
        The deck's layers, read on the tier the rule is checked on.

    Raises
    ------
    DrcError
        Saying what is wrong with the sentence.
    """
    drc = _drc()
    m = _SENTENCE.fullmatch(str(sentence or ''))
    if not m:
        raise _error(f'"{sentence}" is not a check: write it like width(M1) >= 2')
    func, args_text, measure, bin_text, tail = m.groups()
    if func not in FUNCS:
        raise _error(f'unknown check {func} (use {", ".join(FUNCS)})')
    kind = FUNCS[func]
    spec = drc.KINDS[kind]
    args = _split_args(args_text) if func != 'weighted_area' else [args_text.strip()]
    rule: dict[str, Any] = {'kind': kind}
    if func in SETTINGS:  # no_notch, waive(D, d), rotated: after the layers
        words = [a for a in args if a in SETTINGS[func] or (_WAIVE.fullmatch(a) and 'waive' in SETTINGS[func])]
        args = [a for a in args if a not in words]
        for w in words:
            got = _WAIVE.fullmatch(w)
            if got:
                rule['waive'] = layers.resolve(got.group(1))
                rule['waive_um'] = float(got.group(2))
            else:
                rule[w] = True
        if rule.get('no_notch') and len(args) != 1:
            raise _error('no_notch is for the space of one layer: space(L, no_notch) >= 3')

    def layers_from(n_layers: int, extra: int = 0) -> list[str]:
        """Read the first `n_layers` arguments as layers and return the up to `extra` settings after them."""
        if not (n_layers <= len(args) <= n_layers + extra):
            want = f'{n_layers} layer{"s" if n_layers > 1 else ""}'
            raise _error(f'{func} takes {want}' + (f' and up to {extra} more setting{"s" if extra > 1 else ""}' if extra else ''))
        rule['layer'] = layers.resolve(args[0])
        if n_layers == 2:
            rule['layer2'] = layers.resolve(args[1])
        return args[n_layers:]

    # the layers and the settings inside the parentheses
    if spec['layers'] == 0:
        if args_text.strip():
            raise _error(f'{func}() takes nothing in its parentheses')
    elif func == 'space':
        if len(args) == 2:
            rule['kind'] = kind = 'separation'
            spec = drc.KINDS[kind]
        layers_from(len(args) if len(args) in (1, 2) else 1)
    elif func == 'weighted_area':
        w = _WEIGHTED.fullmatch(args[0])
        if not w:
            raise _error('weighted_area is written weighted_area(A / 1000 + B / 2000) <= 5')
        rule['layer'], rule['layer2'] = layers.resolve(w.group(1)), layers.resolve(w.group(3))
        rule['divisors'] = [_value(w.group(2)), _value(w.group(4))]
    elif func == 'enclosure':
        rest = layers_from(2, 1)
        if rest:
            if rest[0] != 'interacting':
                raise _error(f'enclosure takes "interacting" as its third setting, not "{rest[0]}"')
            rule['interacting'] = True
    elif func == 'grid':
        (step,) = layers_from(1, 1) or [None]
        if step is None or not re.fullmatch(_NUM, step):
            raise _error('grid is written grid(L, 0.001)')
        rule['value'] = _value(step)
    elif func == 'reaches':
        rest = layers_from(2, 1)
        if not rest or not re.fullmatch(_NUM, rest[0]):
            raise _error('reaches is written reaches(A, B, 300)')
        rule['value'] = _value(rest[0])
    elif func == 'corner_keepout':
        rest = layers_from(2, 2)
        box = _PAIR.fullmatch(rest[0]) if rest else None
        if not box:
            raise _error('corner_keepout is written corner_keepout(A, B, 300 x 150, lower-right)')
        rule['value'], rule['value2'] = _value(box.group(1)), _value(box.group(2))
        if len(rest) > 1:
            rule['corner'] = rest[1]
    else:
        layers_from(spec['layers'])

    # the measure after the dot
    if spec.get('measures'):
        if not measure:
            raise _error(f'{func} needs a measure after a dot, like {func}(A, B).{spec["measures"][1]} (one of {", ".join(spec["measures"])})')
        rule['measure'] = measure
        if bin_text:
            rule['bin'] = int(bin_text)
    elif measure:
        raise _error(f'{func} takes no measure (".{measure}")')

    return _parse_comparison(rule, func, spec, measure, tail)


def _parse_comparison(rule: dict, func: str, spec: dict, measure: str | None, tail: str) -> dict:
    """Read the comparison after a check's parentheses (">= 2", "== 20 x 10", "between 16 and 32") into `rule`."""
    takes = func not in ('grid', 'reaches', 'corner_keepout') and (bool(spec.get('ops')) or bool(spec.get('measures')))
    if spec.get('measures') and measure in spec.get('no_value', ()):
        takes = False
    if not tail:
        if takes:
            ops = spec.get('ops') or ('>=', '<=', '==')
            raise _error(f'{func} needs a comparison, like {func}(...) {ops[0]} 2 (use {", ".join(ops)}; ? for a number not known yet)')
        return rule
    if not takes:
        raise _error(f'{func}{"." + measure if measure else ""} passes or fails on its own; it takes no comparison ("{tail}")')
    between = _BETWEEN.fullmatch(tail)
    if between:
        if func != 'vertices':
            raise _error('only vertices takes "between"')
        rule['op'], rule['value'], rule['value2'] = 'between', _value(between.group(1)), _value(between.group(2))
        return rule
    c = _CMP.fullmatch(tail)
    if not c:
        raise _error(f'"{tail}" is not a comparison: write >=, <= or == and a number (? when not known yet)')
    rule['op'], rule['value'] = c.group(1), _value(c.group(2))
    if func == 'size':
        if c.group(3) is None:
            raise _error('size compares two numbers: size(L) == 20 x 10')
        rule['value2'] = _value(c.group(3))
    elif c.group(3) is not None:
        raise _error(f'{func} compares one number, not "{c.group(2)} x {c.group(3)}"')
    return rule


# ---------------------------------------------------------------------- a deck in the language -> the checks' form
def _tiers(deck: dict) -> dict[str, str]:
    """The deck's "tiers": {prefix: the opposite tier's prefix}, checked."""
    raw = deck.get('tiers')
    if raw in (None, {}):
        return {}
    if not isinstance(raw, dict) or not all(
            isinstance(k, str) and _NAME.fullmatch(k) and isinstance(v, str) for k, v in raw.items()):
        raise _error('"tiers" is written {"T": "B", "B": "T"}: each tier\'s prefix and the prefix of the tier opposite it')
    for t, o in raw.items():
        if o not in raw:
            raise _error(f'"tiers": tier {t} faces {o}, which is not a tier of the deck')
    return dict(raw)


def is_v2(deck: Any) -> bool:
    """Whether a deck is in the rule language (its rules keyed by code)."""
    return isinstance(deck, dict) and isinstance(deck.get('rules'), dict)


def _check_layer_names(layers: Layers, contexts: dict[str, Layers]) -> None:
    """Raise DrcError for a layer name that reads neither on its own nor on any tier ("MET": "M1 + M2" on each)."""
    drc = _drc()
    for name in layers.table:
        errors = []
        for ctx in [layers, *contexts.values()]:
            try:
                ctx.resolve(name)
                break
            except drc.DrcError as exc:
                errors.append(exc)
        else:
            raise drc.DrcError(f'Layer {name}: {errors[0]}') from None


def _tier_of_keys(layers: Layers, tiers: dict[str, str]) -> dict[str, str]:
    """Map each GDS key of a tiered layer to the tier it belongs to ("7/0" to "T")."""
    tier_of_key: dict[str, str] = {}
    for tier, opposite in tiers.items():
        for name, entry in layers.table.items():
            if isinstance(entry, dict) and name.startswith(tier) and f'{opposite}{name[len(tier):]}' in layers.table:
                for key in re.split('[,-]', layers.resolve(name)):
                    tier_of_key.setdefault(key, tier)
    return tier_of_key


def _read_rule(entry: dict, ctx: Layers, tier_of_key: dict[str, str]) -> dict:
    """Read one rule entry on one tier (or on no tier): its sentence, requires and exclude."""
    rule = parse(entry['check'], ctx)
    if entry.get('requires'):
        rule['requires'] = ctx.resolve(entry['requires'])
    if entry.get('exclude'):
        rule['exclude'] = ctx.resolve(entry['exclude'])
        if '-' in rule['exclude']:
            raise _error('exclude takes layers joined with + (what is left out), not "-".')
    fields = ','.join(str(rule.get(f) or '') for f in ('layer', 'layer2', 'requires', 'exclude'))
    keys = re.split('[,-]', fields)
    if len({tier_of_key[k] for k in keys if k in tier_of_key}) > 1:
        rule['stack'] = True  # both tiers: checked on the chips of a flip-chip stack placed together
    return rule


def _expand_rules(rule_entries: dict, layers: Layers, contexts: dict[str, Layers],
                  tier_of_key: dict[str, str], classes: dict) -> list[dict]:
    """Read the deck's rules, once per tier where they differ between tiers.

    `classes` is the deck's class table, as drc.read_classes gives it.
    """
    drc = _drc()
    rules = []
    for code, entry in rule_entries.items():
        if isinstance(entry, str):
            entry = {'check': entry}
        if not isinstance(entry, dict) or 'check' not in entry:
            raise drc.DrcError(f'Rule {code}: write the check sentence, or an object with it in "check".')
        unknown = set(entry) - set(RULE_FIELDS)
        if unknown:
            raise drc.DrcError(f'Rule {code}: unknown field {", ".join(sorted(unknown))} (use {", ".join(RULE_FIELDS)}).')
        read = {}  # tier (None: no tiers) -> the rule
        errors = []
        for tier, ctx in (contexts.items() if contexts else [(None, layers)]):
            try:
                read[tier] = _read_rule(entry, ctx, tier_of_key)
            except drc.DrcError as exc:
                errors.append(exc)
        if not read:
            raise drc.DrcError(f'Rule {code}: {errors[0]}') from None
        same = len(read) == len(contexts or [None]) and len({json.dumps(r, sort_keys=True) for r in read.values()}) == 1
        # Read the same on every tier: once, under its code. Otherwise once per tier it reads on, led by the tier.
        if same:
            per_tier = [(None, next(iter(read.values())))]
        else:
            per_tier = read.items()
        for tier, rule in per_tier:
            rule['id'] = f'{tier or ""}{code}'
            for field in ('note', 'class', 'severity', 'if_absent', 'enabled', 'pending'):
                if field in entry:
                    rule[field] = entry[field]
            if 'class' not in entry and tier:
                rule['class'] = drc.class_of(code, classes)  # the class of the code as written, without the tier prefix
            rules.append(rule)
    return rules


def _library_tiers(layers: Layers) -> dict[str, list]:
    """Return the layer table the GDS 4 Fab page shows: tier name -> rows of its real layers."""
    tiers: dict[str, list] = {}
    for name, entry in layers.table.items():
        if not isinstance(entry, dict):
            continue
        first = layers.resolve(name).split('-')[0].split(',')[0]
        gds, datatype = (int(x) for x in first.split('/'))
        row = {'name': name, 'description': entry.get('description', ''), 'gds': gds, 'datatype': datatype}
        for field in ('color', 'group', 'notes', 'waiver'):
            if field in entry:
                row[field] = entry[field]
        tiers.setdefault(str(entry.get('tier') or 'Layers'), []).append(row)
    return tiers


def _tier_key_pairs(layers: Layers, tiers: dict[str, str]) -> dict[str, str]:
    """Map each key of a tier's layer to the same key of the opposite tier's ("7/0" to "17/0")."""
    pairs: dict[str, str] = {}
    for tier, opposite in tiers.items():
        for name, entry in layers.table.items():
            other = f'{opposite}{name[len(tier):]}'
            if isinstance(entry, dict) and name.startswith(tier) and isinstance(layers.table.get(other), dict):
                mine = layers.resolve(name).split('-')[0].split(',')
                theirs = layers.resolve(other).split('-')[0].split(',')
                if len(mine) == len(theirs):
                    pairs.update(zip(mine, theirs))
    return pairs


def expand(deck: dict) -> dict:
    """Turn a deck in the language into the form drc.validate_deck checks.

    Returns
    -------
    dict
        ``{"version": 1, "name", "rules": [...], "library": {... "tiers"}, "layer_names", ...}``, with tier_keys,
        span_bins, design_map and submission when they apply.

    Raises
    ------
    DrcError
        Naming the rule or layer that is wrong.
    """
    drc = _drc()
    layers = Layers(deck.get('layers'))
    tiers = _tiers(deck)
    contexts = {tier: Layers(layers.table, tier, opposite) for tier, opposite in tiers.items()}
    _check_layer_names(layers, contexts)
    tier_of_key = _tier_of_keys(layers, tiers)
    rules = _expand_rules(deck['rules'], layers, contexts, tier_of_key, drc.read_classes(deck.get('classes')))
    library = dict(deck.get('library') or {})
    library_tiers = _library_tiers(layers)
    if library_tiers:
        library['tiers'] = [{'name': tier, 'layers': rows} for tier, rows in library_tiers.items()]
    expanded = {'version': 1, 'name': deck.get('name'), 'rules': rules}
    for key in ('classes', 'span_bins', 'design_map', 'submission'):
        if key in deck:
            expanded[key] = deck[key]
    if library.get('tiers'):
        expanded['library'] = library
    # The pad purpose, kept also for a deck without a layer table (drc_design marks pads with it).
    for purpose in library.get('purposes') or []:
        if not isinstance(purpose, dict):
            continue
        if str(purpose.get('name') or '').strip().lower() == 'pad' and isinstance(purpose.get('datatype'), int):
            expanded['pad_datatype'] = purpose['datatype']
            break
    names = drc._layer_names(library)
    # Every key of a named layer gets its name ("M1" for 1/4 too, unless a purpose already named it).
    for name, entry in layers.table.items():
        if isinstance(entry, dict):
            for key in layers.resolve(name).split('-')[0].split(','):
                names.setdefault(key, name)
    expanded['layer_names'] = names
    pairs = _tier_key_pairs(layers, tiers)
    if pairs:
        expanded['tier_keys'] = pairs
    elif isinstance(deck.get('tier_keys'), dict):
        expanded['tier_keys'] = deck['tier_keys']  # written out by hand: nothing in the layer table gives it
    return expanded


# ---------------------------------------------------------------------- writing a sentence
class _Namer:
    """Write a key form ("1/0,1/4,2/0,2/4-12/0") with the deck's names ("M1 + M2 - JJ_device")."""

    def __init__(self, layers: Layers):
        self.named: list[tuple[str, frozenset]] = []
        for name, keys in layers.sets().items():
            if '-' not in keys:
                self.named.append((name, frozenset(keys.split(','))))
        self.whole = {keys: name for name, keys in layers.sets().items()}
        # Larger layers first; the sort is stable, so the table's order stays among layers of the same size.
        self.named.sort(key=lambda nk: -len(nk[1]))

    def __call__(self, keys: str | None) -> str:
        if not keys:
            return ''
        if keys in self.whole:
            return self.whole[keys]
        return ' - '.join(self._side(side) for side in keys.split('-'))

    def _side(self, side: str) -> str:
        """Name one side of a "-": a name for all its keys, else names for the keys they cover and keys for the rest."""
        want = list(dict.fromkeys(side.split(',')))
        left = set(want)
        for name, keys in self.named:
            if keys == left:
                return name
        at = {k: i for i, k in enumerate(want)}
        parts = []  # (where its first key was, label): the names in the order the keys were written
        for name, keys in self.named:
            if keys and keys <= left:
                parts.append((min(at[k] for k in keys), name))
                left -= keys
        parts += [(at[k], k) for k in want if k in left]
        return ' + '.join(label for _, label in sorted(parts))


def sentence(rule: dict, name: Any = None) -> str:
    """Write a rule in the checks' form (kind, layer, layer2, value...) as its sentence.

    `name` turns a key form into the deck's layer names (see _Namer). Without it the keys are written as they are.
    """
    drc = _drc()

    def keys_as_written(keys):
        """Write a key form with " + " and " - "."""
        if not keys:
            return ''
        return ' + '.join(str(keys).split(',')).replace('-', ' - ')

    name = name or keys_as_written
    kind, op = drc.kind_and_op(rule)
    func = NAME_OF[kind]
    a, b = name(rule.get('layer')), name(rule.get('layer2'))
    v, v2 = num(rule.get('value')), num(rule.get('value2'))
    if kind == 'weighted_area':
        d1, d2 = (rule.get('divisors') or [None, None])[:2]
        return f'weighted_area({a} / {num(d1)} + {b} / {num(d2)}) {op} {v}'
    if kind == 'grid':
        return f'grid({a}, {v})'
    if kind == 'interact_inset':
        return f'reaches({a}, {b}, {v})'
    if kind == 'corner_keepout':
        return f'corner_keepout({a}, {b}, {v} x {v2}, {rule.get("corner") or "all"})'
    spec = drc.KINDS[kind]
    head = f'{func}({a}, {b}' if spec['layers'] == 2 else f'{func}({a}'
    if kind == 'enclosure' and rule.get('interacting'):
        head += ', interacting'
    for word in ('no_notch', 'rotated'):
        if rule.get(word):
            head += f', {word}'
    if rule.get('waive'):
        head += f', waive({name(rule["waive"])}, {num(rule.get("waive_um"))})'
    head += ')'
    if spec.get('measures'):
        head += f'.{rule.get("measure")}' + (f'[{rule["bin"]}]' if rule.get('bin') else '')
        return head if rule.get('measure') in spec.get('no_value', ()) else f'{head} {op} {v}'
    if not spec.get('ops'):
        return head
    if kind == 'vertex_count' and op == 'between':
        return f'{head} between {v} and {v2}'
    if kind == 'size':
        return f'{head} {op} {v} x {v2}'
    return f'{head} {op} {v}'


# ---------------------------------------------------------------------- a list-form deck -> the language
def _layer_table(library: dict | None) -> dict:
    """Turn the rows of a list-form deck's layer table (library.tiers) into named layer objects.

    A layer is its drawing datatype plus the other purposes that are manufactured for its group (a base metal's fill:
    M1 = 1/0 + 1/4).
    """
    if not isinstance(library, dict):
        return {}
    purposes = [p for p in library.get('purposes') or [] if isinstance(p, dict)]
    out: dict[str, Any] = {}
    for tier in library.get('tiers') or []:
        for row in tier.get('layers') or []:
            gds, base = row.get('gds'), int(row.get('datatype') or 0)
            group = row.get('group')
            dts = [base] + [int(p['datatype']) for p in purposes if _purpose_applies(p, base, group)]
            entry: dict[str, Any] = {'gds': ' + '.join(f'{gds}/{dt}' for dt in dts)}
            for f in ('description', 'color', 'group'):
                if row.get(f) not in (None, ''):
                    entry[f] = row[f]
            entry['tier'] = tier.get('name') or 'Layers'
            if row.get('notes'):
                entry['notes'] = row['notes']
            if row.get('waiver'):
                entry['waiver'] = True
            out[str(row.get('name'))] = entry
    return out


def _purpose_applies(purpose: dict, base: int, group: Any) -> bool:
    """Whether a manufactured purpose other than the drawing one belongs to a layer of `group`."""
    if not purpose.get('manufactured') or purpose.get('datatype') == base:
        return False
    used_with = purpose.get('used_with')
    if used_with == 'all' or used_with == group:
        return True
    if used_with == 'manufactured':
        return group != 'auxiliary'
    return False


def to_v2(deck: dict) -> dict:
    """Write a list-form deck (rules as field lists, the layer table under library.tiers) in the language.

    It checks the same rules: expand(to_v2(d)) validates to the same rules, and only names and notes differ.
    """
    from backend.services import drc_deck_format as fmt

    if is_v2(deck):
        return deck
    short = fmt.simplify(deck)  # notes from names, defaults left out, the layer table cleaned
    library = dict(short.get('library') or {})
    layers = Layers(_layer_table(library))
    library.pop('tiers', None)
    namer = _Namer(layers)
    rules: dict[str, Any] = {}
    for n, r in enumerate(short.get('rules') or [], 1):
        code = str(r.get('id') or f'r{n}')
        extras = {k: r[k] for k in ('note', 'class', 'severity', 'if_absent', 'enabled') if k in r}
        if r.get('name') and r.get('name') != code:  # a rule named in words rather than by a code: the words lead the note
            extras['note'] = f'{r["name"]}. {extras["note"]}' if extras.get('note') else r['name']
        if r.get('requires'):
            extras['requires'] = namer(_drc()._layer_keys(r['requires'], 'requires'))
        if r.get('exclude'):
            extras['exclude'] = namer(_drc()._layer_keys(r['exclude'], 'exclude'))
        if r.get('pending') and not _drc().needs_value(r):
            extras['pending'] = True  # pending although its number is there
        keyed = dict(r)
        for f in ('layer', 'layer2'):
            if keyed.get(f):
                keyed[f] = _drc()._layer_keys(keyed[f], f)
        check = sentence(keyed, namer)
        order = {k: i for i, k in enumerate(RULE_FIELDS)}
        rules[code] = check if not extras else {'check': check, **dict(sorted(extras.items(), key=lambda kv: order[kv[0]]))}
    out: dict[str, Any] = {'version': VERSION, 'name': short.get('name') or 'Untitled rule deck', 'checks': dict(CHECKS),
                           'layers': layers.table, 'rules': rules}
    for key in ('classes', 'span_bins', 'design_map', 'submission', 'tier_keys'):
        if key in short:
            out[key] = short[key]
    library = {k: v for k, v in library.items() if v not in (None, '', [], {})}
    if library:
        out['library'] = library
    return out


# ---------------------------------------------------------------------- the file
TOP_ORDER = ('version', 'name', 'checks', 'classes', 'tiers', 'layers', 'rules', 'span_bins', 'design_map',
             'submission', 'tier_keys', 'library')


def _flat(v: Any) -> bool:
    """Whether a value is short enough for one line: scalars, lists of scalars, objects of those."""
    if isinstance(v, dict):
        return all(not isinstance(x, (dict, list)) or (isinstance(x, list) and all(not isinstance(y, (dict, list)) for y in x))
                   for x in v.values())
    if isinstance(v, list):
        return all(not isinstance(x, (dict, list)) for x in v)
    return True


def _fmt(v: Any, ind: int) -> str:
    """Format a value as JSON: one entry per line in a section (a rule, a layer, a purpose), short objects below."""
    pad, inner = ' ' * ind, ' ' * (ind + 2)
    if isinstance(v, dict) and v and (ind <= 2 or not _flat(v)):
        return '{\n' + ',\n'.join(f'{inner}{json.dumps(k, ensure_ascii=False)}: {_fmt(x, ind + 2)}' for k, x in v.items()) + f'\n{pad}}}'
    if isinstance(v, list) and v and not _flat(v):
        return '[\n' + ',\n'.join(f'{inner}{_fmt(x, ind + 2)}' for x in v) + f'\n{pad}]'
    return json.dumps(v, ensure_ascii=False)


def dumps(deck: dict) -> str:
    """Return a deck in the language as text, its sections in TOP_ORDER."""
    order = {k: i for i, k in enumerate(TOP_ORDER)}
    deck = dict(sorted(deck.items(), key=lambda kv: order.get(kv[0], len(order))))
    return _fmt(deck, 0) + '\n'


def short_text(text: str) -> str:
    """Return what the Edit rules window shows: the deck in the language, with this version's "checks" table.

    A list-form deck is written in the language. A deck already in it keeps its layers and sentences exactly as
    written.
    Text that is not a deck is returned as it is.
    """
    try:
        deck = json.loads(text)
    except ValueError:
        return text
    if not isinstance(deck, dict):
        return text
    deck = to_v2(deck) if not is_v2(deck) else dict(deck)
    deck['version'], deck['checks'] = VERSION, dict(CHECKS)
    return dumps(deck)


# ---------------------------------------------------------------------- what a rule checks, in words
PHRASES = {
    'width': 'shapes of {A} {op} {v} um wide everywhere',
    'length': 'the longer side of each shape of {A} {op} {v} um',
    'area': 'each shape of {A} {op} {v} um2 in area',
    'hole_area': 'each hole in {A} {op} {v} um2 in area',
    'size': 'each shape of {A} {op} {v} x {v2} um',
    'diameter': 'each shape of {A} {op} {v} um across',
    'vertex_count': 'each shape of {A} with {op} {v} corners',
    'min_angle': 'every corner of {A} {op} {v} degrees',
    'space': 'shapes of {A} {op} {v} um apart',
    'separation': 'shapes of {A} {op} {v} um from {B}',
    'separation_free': 'shapes of {A} {op} {v} um from the shapes of {B} they do not touch',
    'edge_clearance': 'shapes of {A} {op} {v} um from the boundary of {B}',
    'enclosure': '{B} reaching {op} {v} um beyond {A} all around',
    'overlap_width': 'overlaps of {A} and {B} {op} {v} um wide',
    'overlap_area': 'each overlap of {A} and {B} {op} {v} um2 in area',
    'overlap_exact': 'each overlap of {A} and {B} {op} {v} um long on one side',
    'overlap_past_edge': 'shapes of {A} reaching {op} {v} um into {B} where they overlap it',
    'weighted_area': 'area of {A} / {d1} + area of {B} / {d2} over the whole cell {op} {v}',
    'rectangle': 'every shape of {A} an orthogonal rectangle',
    'centered': '{A} centered on the origin',
    'no_overlap': '{A} and {B} never overlapping',
    'entirely_inside': 'no shape of {A} completely inside {B}',
    'grid': 'every corner of {A} on the {v} um grid',
    'corner_keepout': 'no shape of {B} in the {v} x {v2} um {corner} corner of {A}',
    'interact_inset': 'every shape of {A} touching {B} shrunk by {v} um',
    'dolan_finger': 'finger-style junctions ({A} devices, {B} metal): {m}',
    'dolan_array': 'array-style junctions ({A} devices, {B} metal): {m}',
    'bridge': 'air bridges ({A} bridge, {B} landing): {m}',
    'x_width': 'each shape of {A} {op} {v} um along x',
    'overlap_vertex_count': 'each overlap of {A} and {B} with {op} {v} corners',
    'total_area': 'the area of {A} over the whole cell {op} {v} um2',
    'empty': 'nothing drawn on {A}',
    'manual': 'checked by hand, not by the DRC',
}
OP_WORDS = {'>=': 'at least', '<=': 'at most', '==': 'exactly', 'between': 'between'}


def describe(deck: dict) -> list[str]:
    """Describe each rule of a deck in the language in words.

    For example "MET.W.1: shapes of MET [2/0, 2/4] at least 2 um wide everywhere".
    """
    drc = _drc()
    plain = drc.validate_deck(expand(deck))
    by_keys: dict[str, str] = {}
    table = deck.get('layers') or {}
    for ctx in [Layers(table), *(Layers(table, t, o) for t, o in _tiers(deck).items())]:
        for name, keys in ctx.sets().items():
            tiered = ctx.tier and f'{ctx.tier}{name}' not in table and not isinstance(table.get(name), dict)
            by_keys.setdefault(keys, f'{ctx.tier}{name}' if tiered else name)

    def show(keys):
        """Write a key form with the layer's name, when it has one."""
        listed = keys.replace(',', ', ').replace('-', ' minus ')
        return f'{by_keys[keys]} [{listed}]' if keys in by_keys else f'[{listed}]'

    out = []
    for r in plain['rules']:
        kind, op = r['kind'], r.get('op')
        v, v2 = num(r.get('value')), num(r.get('value2'))
        words = OP_WORDS.get(op, '')
        if kind == 'vertex_count' and op == 'between':
            words, v = 'between', f'{v} and {v2}'
        m = ''
        if r.get('measure'):
            m = r['measure'].replace('_', ' ') + (f' (length bin {r["bin"]})' if r.get('bin') else '')
            if op and (r.get('value') is not None or r['pending']):
                m += f' {words} {v} um'
        d1, d2 = (num(x) for x in (r.get('divisors') or [None, None])[:2])
        first = show(r['layer']) if r['layer'] else ''
        second = show(r['layer2']) if r.get('layer2') else ''
        what = PHRASES[kind].format(A=first, B=second, op=words, v=v, v2=v2, m=m, d1=d1, d2=d2,
                                    corner=r.get('corner') or 'all')
        if kind == 'enclosure' and r.get('interacting'):
            what += ' (only shapes of the first layer that touch the second)'
        if r.get('no_notch'):
            what += ' (between shapes only, not across a notch)'
        if r.get('rotated'):
            what += ' (at any angle)'
        if r.get('waive'):
            what += f' (waived within {num(r.get("waive_um"))} um of a junction of {show(r["waive"])})'
        if r['pending']:
            what += ' (a number is not entered yet: listed, not checked)'
        flags = [r['severity']] + ([f'class {r["class"]}'] if r['class'] else []) + ([] if r['enabled'] else ['off'])
        out.append(f'{r["id"]}: {what} ({", ".join(flags)})')
    return out


# ---------------------------------------------------------------------- writing a deck from Python
class _Measure:
    """What a check measures, before it is compared: ``width("M1") >= 2`` gives "width(M1) >= 2"."""

    def __init__(self, text: str):
        self.text = text

    def _cmp(self, op: str, v: Any) -> str:
        """Return the sentence comparing the measure with a number, or with a pair for size."""
        if isinstance(v, (tuple, list)):
            return f'{self.text} {op} {num(v[0])} x {num(v[1])}'
        return f'{self.text} {op} {num(v)}'

    def __ge__(self, v):
        return self._cmp('>=', v)

    def __le__(self, v):
        return self._cmp('<=', v)

    def __eq__(self, v):  # noqa: D105 - a comparison builds the sentence
        return self._cmp('==', v)

    __hash__ = None

    def between(self, lo, hi) -> str:
        """Return the sentence for a count between two numbers (vertices)."""
        return f'{self.text} between {num(lo)} and {num(hi)}'


def _m(func: str, *layers: str) -> _Measure:
    """Return the measure of a check on some layers."""
    return _Measure(f'{func}({", ".join(layers)})')


# The check builders. Each returns a _Measure to compare, or the finished sentence for a check that compares nothing.
def width(layer):
    """Return the width of the shapes of a layer, to compare."""
    return _m('width', layer)


def length(layer):
    """Return the longer side of each shape of a layer, to compare."""
    return _m('length', layer)


def area(layer):
    """Return the area of each shape of a layer, to compare."""
    return _m('area', layer)


def hole_area(layer):
    """Return the area of each hole a layer encloses, to compare."""
    return _m('hole_area', layer)


def size(layer):
    """Return the size of each shape of a layer, to compare with a (width, height) pair."""
    return _m('size', layer)


def diameter(layer):
    """Return the diameter of each shape of a layer, to compare."""
    return _m('diameter', layer)


def vertices(layer):
    """Return the corners of each shape of a layer, to compare or to check with between()."""
    return _m('vertices', layer)


def angle(layer):
    """Return every corner angle of a layer, to compare."""
    return _m('angle', layer)


def space(a, b=None):
    """Return the space within a layer, or between two layers, to compare."""
    return _m('space', a, *([b] if b else []))


def space_unconnected(a, b):
    """Return the space from a layer to the shapes of another it does not touch, to compare."""
    return _m('space_unconnected', a, b)


def boundary_clearance(a, b):
    """Return the distance of a layer from the boundary of another, to compare."""
    return _m('boundary_clearance', a, b)


def enclosure(a, b, interacting=False):
    """Return how far b extends beyond a, to compare."""
    return _m('enclosure', a, b, *(['interacting'] if interacting else []))


def overlap_width(a, b):
    """Return the width of the overlaps of two layers, to compare."""
    return _m('overlap_width', a, b)


def overlap_area(a, b):
    """Return the area of each overlap of two layers, to compare."""
    return _m('overlap_area', a, b)


def overlap_length(a, b):
    """Return one side of each overlap of two layers, to compare."""
    return _m('overlap_length', a, b)


def overlap_depth(a, b):
    """Return how far a reaches into b where they overlap, to compare."""
    return _m('overlap_depth', a, b)


def weighted_area(a, da, b, db):
    """Return area(a) / da + area(b) / db over the whole cell, to compare."""
    return _Measure(f'weighted_area({a} / {num(da)} + {b} / {num(db)})')


def rectangle(layer):
    """Return the sentence: every shape of a layer is an orthogonal rectangle."""
    return f'rectangle({layer})'


def centered(layer):
    """Return the sentence: the layer is centered on the origin."""
    return f'centered({layer})'


def no_overlap(a, b):
    """Return the sentence: two layers never overlap."""
    return f'no_overlap({a}, {b})'


def not_inside(a, b):
    """Return the sentence: no shape of a lies completely inside b."""
    return f'not_inside({a}, {b})'


def grid(layer, step):
    """Return the sentence: every corner of a layer lies on a grid of `step` um."""
    return f'grid({layer}, {num(step)})'


def corner_keepout(a, b, w, h, corner='all'):
    """Return the sentence: no shape of b in the w x h um corner of a's bounding box."""
    return f'corner_keepout({a}, {b}, {num(w)} x {num(h)}, {corner})'


def reaches(a, b, inset):
    """Return the sentence: every shape of a touches b shrunk by `inset` um."""
    return f'reaches({a}, {b}, {num(inset)})'


def x_width(layer):
    """Return the extent along x of each shape of a layer, to compare."""
    return _m('x_width', layer)


def manual():
    """Return the sentence of a rule checked by hand."""
    return 'manual()'


def overlap_vertices(a, b):
    """Return the corners of each overlap of two layers, to compare."""
    return _m('overlap_vertices', a, b)


def total_area(layer):
    """Return the area of a layer over the whole cell, to compare."""
    return _m('total_area', layer)


def empty(layer):
    """Return the sentence: nothing may be drawn on a layer."""
    return f'empty({layer})'


def opposite(layer):
    """Return the other tier's layer, in a deck with "tiers"."""
    return f'opposite({layer})'


def dolan_finger(device, junction, measure):
    """Return a finger-style Dolan junction measure: a sentence for pass or fail, else a _Measure to compare."""
    return _structure('dolan_finger', device, junction, measure)


def dolan_array(device, junction, measure):
    """Return an array-style Dolan junction measure: a sentence for pass or fail, else a _Measure to compare."""
    return _structure('dolan_array', device, junction, measure)


def bridge(bridge_layer, landing_layer, measure, bin=None):  # noqa: A002 - the deck's word
    """Return an air bridge measure (`bin`: the crossover length bin): a sentence for pass or fail, else a _Measure."""
    return _structure('bridge', bridge_layer, landing_layer, measure, bin)


def _structure(func, a, b, measure, bin_=None):
    """Return the sentence of a structure measure, or a _Measure when the measure is compared with a number."""
    text = f'{func}({a}, {b}).{measure}' + (f'[{bin_}]' if bin_ else '')
    return text if measure in _drc().KINDS[FUNCS[func]].get('no_value', ()) else _Measure(text)


class Deck:
    """A deck written from Python; every rule is read back as it is added, so a malformed one fails at once.

        deck = Deck('Lab', layers={'MET': '2/0 + 2/4'})
        deck.rule('MET.W.1', width('MET') >= 2, note='MET minimum width')
        deck.write('lab.json')
    """

    def __init__(self, name: str, layers: dict | None = None, **sections):
        self.data: dict[str, Any] = {'version': VERSION, 'name': name, 'checks': dict(CHECKS), 'layers': dict(layers or {}),
                                     'rules': {}, **sections}

    def layer(self, name: str, gds: str, **fields) -> 'Deck':
        """Add a real layer (its GDS layers and what the page shows), or with only gds an expression of others."""
        self.data['layers'][name] = {'gds': gds, **fields} if fields else gds
        return self

    def rule(self, code: str, check: str | _Measure, **fields) -> 'Deck':
        """Add a rule and read it back at once, so a malformed one fails here."""
        if isinstance(check, _Measure):
            raise _error(f'Rule {code}: {check.text} needs a comparison, like >= 2')
        self.data['rules'][code] = {'check': check, **fields} if fields else check
        expand({**self.data, 'rules': {code: self.data['rules'][code]}})
        return self

    def to_dict(self) -> dict:
        """Return the deck, validated."""
        _drc().validate_deck(expand(self.data))
        return self.data

    def write(self, path: str | Path) -> Path:
        """Write the validated deck to `path` and return the path."""
        path = Path(path)
        path.write_text(dumps(self.to_dict()), encoding='utf-8')
        return path


# ---------------------------------------------------------------------- command line
def main(argv: list[str]) -> int:
    """check <deck.json>: the problems by rule code (exit 1), else every rule in words (exit 0).
    convert <deck.json>: a list-form deck written in the language, on stdout."""
    if len(argv) != 2 or argv[0] not in ('check', 'convert'):
        print(main.__doc__, file=sys.stderr)
        return 2
    text = Path(argv[1]).read_text(encoding='utf-8')
    if argv[0] == 'convert':
        sys.stdout.write(short_text(text))
        return 0
    drc = _drc()
    try:
        deck = json.loads(text)
        if not is_v2(deck):
            deck = to_v2(deck)
        lines = describe(deck)
    except (ValueError, drc.DrcError) as exc:
        print(f'{argv[1]}: {exc}', file=sys.stderr)
        return 1
    print(f'{deck.get("name")}: {len(lines)} rules')
    for line in lines:
        print('  ' + line)
    return 0


if __name__ == '__main__':
    sys.exit(main(sys.argv[1:]))
