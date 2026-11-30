"""Design rule checks (DRC) on KLayout's region engine, shared by the Design and GDS 4 Fab tabs.

The rules live on the backend, not in the pages. Both tabs only have a "Run DRC" button. A *deck* is a JSON file your
foundry or group provides, kept in the DRC vault (`vault_dir`, see "where the rules come from" below). The app also
ships the open QPDK decks (`BUILTIN_DIR`), so Run DRC works without a vault. A deck is
``{"version": 1, "name": str, "rules": [rule, ...]}`` and a rule looks like this::

    {"id": "MET.W.1", "kind": "width", "layer": "2/0,2/4", "value": 2.0, "note": "MET minimum width"}

"kind" names the check (see `KINDS`: width, space, area, enclosure, rectangle, dolan_finger and so on). A rule carries
only the fields its check needs, such as "layer2" for two-layer kinds, "value2", "op", "measure", "bin", "if_absent" or
"corner". "op" (>=, <=, ==, or "between" for a vertex count) says how a numeric kind compares. Each kind lists the ops
it takes in `KINDS`, the first being the default, so "width" with ">=" is a minimum width and with "<=" a maximum.

A field left out takes its default. The name is the id. The class comes from a dotted code: a part of the code that
the deck's "classes" table names gives that class, and any other dotted code is a requirement, M (``"class": null``
means none). Without a table only a .DFM part is known, a recommendation (D). The severity comes from the class: M is
an error, and the others take the severity the table gives them. A rule without the number its kind needs is pending:
it is listed but not checked.
services/drc_deck_format.py writes a deck in this short form, one rule per line, and adds the `KINDS` table as "kinds"
(editing that table changes nothing). A deck may instead be written in the rule language (services/drc_deck.py,
docs/drc/rule-language.md, for example "width(M1) >= 2" with layers named once). `validate_deck` reads such a deck into
this form first, and the Edit rules window shows every deck in the rule language.

Layers are "layer/datatype" keys. Values are in um and areas in um^2. Adding a kind means adding an entry to `KINDS`
and a function to `_CHECKS`, nothing else, because the API and both pages read `KINDS`.

A check takes ``{layer key: Region}`` and returns markers in the caller's coordinates. The regions are merged, so
overlapping shapes on one layer count as one. They come from one of two sources:

- a cell of a GDS 4 Fab layout (`regions_of_cell`): every layer, with the hierarchy below the cell flattened;
- a built Design-tab layout (`regions_of_design`): for each layer n the metal is "n/0" (shapes plus ground plane) and
  the ground cut-outs are "n/1", the quantum-PDK DRAW / ETCH convention used everywhere else in the app.
"""
from __future__ import annotations

import hashlib
import json
import math
import os
import re
import time
from pathlib import Path
from typing import Any, Callable

import klayout.db as db

from backend.services import drc_bridge, drc_dolan
from backend.services import app_paths
from backend.services.geometry_export import UNIT_TO_UM

DECK_VERSION = 1
MAX_MARKERS = 5000  # markers returned in all; the per-rule counts stay exact
SEVERITIES = ('error', 'warning')
ROOT = Path(__file__).resolve().parents[2]
UNIT_UM = UNIT_TO_UM

# The kind table. For each kind:
#   layers         how many layers the rule names;
#   unit, unit2    the unit of "value" and "value2";
#   ops            the comparisons "op" may name, the first being the default. A kind without ops compares nothing: it
#                  passes or fails, or its value is a grid step or a box size;
#   value2_ops     the ops that take value2 (all of them when left out);
#   measures       a kind with measures names one in "measure" and compares it with "op" (">=" unless given).
# drc_deck_format writes this table into the deck as "kinds" for whoever edits the rules.
CMP = ('>=', '<=', '==')
KINDS: dict[str, dict] = {
    'width': {
        'label': 'Width', 'layers': 1, 'unit': 'um', 'ops': CMP,
        'help': 'Width of the shapes everywhere: >= a minimum, <= a maximum, == both.',
    },
    'space': {
        'label': 'Minimum spacing', 'layers': 1, 'unit': 'um', 'ops': ('>=',),
        'help': 'Shapes on the layer must be at least this far apart, and so must the sides of a notch in one shape '
                '("no_notch": true measures only between shapes).',
    },
    'separation': {
        'label': 'Spacing between layers', 'layers': 2, 'unit': 'um', 'ops': ('>=',),
        'help': 'Shapes of the first layer must stay at least this far from shapes of the second.',
    },
    'enclosure': {
        'label': 'Enclosure', 'layers': 2, 'unit': 'um', 'zero_ok': True, 'ops': ('>=', '=='),
        'help': '>=: the first layer lies inside the second with at least this margin all around (0: just inside; '
                '"interacting": true checks only the shapes that touch or overlap the second). ==: the second layer '
                'extends beyond the first by exactly this margin (the first grown by it equals the second).',
    },
    'area': {
        'label': 'Area', 'layers': 1, 'unit': 'um2', 'ops': CMP,
        'help': 'Area of each shape on the layer.',
    },
    'no_overlap': {
        'label': 'No overlap', 'layers': 2, 'unit': None,
        'help': 'The two layers must not overlap at all.',
    },
    'grid': {
        'label': 'Manufacturing grid', 'layers': 1, 'unit': 'um',
        'help': 'Every corner of the layer must sit on a multiple of this grid.',
    },
    'size': {
        'label': 'Rectangle size', 'layers': 1, 'unit': 'um', 'unit2': 'um', 'ops': ('==', '>=', '<='),
        'help': '==: every shape is a rectangle of exactly value x value2 (either way round). >= / <=: the sides of '
                'each shape (its bounding box), the shorter against the smaller value, the longer against the larger.',
    },
    'hole_area': {
        'label': 'Hole area', 'layers': 1, 'unit': 'um2', 'ops': CMP,
        'help': 'Area of each hole enclosed by the layer.',
    },
    'overlap_width': {
        'label': 'Width of overlap', 'layers': 2, 'unit': 'um', 'ops': ('>=',),
        'help': 'Where the two layers overlap, the overlap must be at least this wide.',
    },
    'overlap_area': {
        'label': 'Area of overlap', 'layers': 2, 'unit': 'um2', 'ops': CMP,
        'help': 'Area of each overlap of the two layers.',
    },
    'vertex_count': {
        'label': 'Vertex count', 'layers': 1, 'unit': 'count', 'unit2': 'count', 'ops': ('between', *CMP),
        'value2_ops': ('between',),
        'help': 'Corners of every shape on the layer: between value and value2, or compared with value.',
    },
    'dolan_finger': {
        'label': 'Finger-style Dolan junction', 'layers': 2, 'unit': 'um', 'measures': drc_dolan.FINGER_MEASURES,
        'no_value': drc_dolan.NO_VALUE,
        'help': 'First layer: the junction device layer, second: the junction metal. "measure" is one of '
                + ', '.join(drc_dolan.FINGER_MEASURES)
                + '; "op" compares it with the value.',
    },
    'dolan_array': {
        'label': 'Array-style Dolan junction', 'layers': 2, 'unit': 'um', 'measures': drc_dolan.ARRAY_MEASURES,
        'no_value': drc_dolan.NO_VALUE,
        'help': 'First layer: the junction device layer (the gaps), second: the junction metal. "measure" is one of '
                + ', '.join(drc_dolan.ARRAY_MEASURES) + '; "op" compares it with the value.',
    },
    'separation_free': {
        'label': 'Spacing to unconnected layer', 'layers': 2, 'unit': 'um', 'ops': ('>=',),
        'help': 'A shape of the first layer must stay at least this far from every shape of the second that it does '
                'not overlap or touch (overlapping is a connection and is allowed).',
    },
    'overlap_past_edge': {
        'label': 'Overlap past the edge', 'layers': 2, 'unit': 'um', 'ops': ('>=',),
        'help': 'Where a shape of the first layer overlaps the second, it must reach at least this far into it from '
                'its edge.',
    },
    'overlap_exact': {
        'label': 'Exact overlap', 'layers': 2, 'unit': 'um', 'ops': ('==',),
        'help': 'Each overlap of the two layers must be exactly this long (one side of its bounding box).',
    },
    'weighted_area': {
        'label': 'Weighted area', 'layers': 2, 'unit': 'metric', 'divisors': True, 'ops': ('<=',),
        'help': 'area(first) / divisors[0] + area(second) / divisors[1] (um2) must not exceed the value; checked on '
                'the whole cell (chip level).',
    },
    'bridge': {
        'label': 'Air bridge', 'layers': 2, 'unit': 'um', 'measures': drc_bridge.MEASURES,
        'no_value': drc_bridge.NO_VALUE, 'binned': drc_bridge.BINNED,
        'help': 'First layer: the bridge layer, second: the landing layer (where each bridge lands on the metal '
                'below). "measure" is one of ' + ', '.join(drc_bridge.MEASURES)
                + '; the binned ones take "bin" (1, 2...: an entry of the deck\'s "span_bins", the crossover length '
                  'ranges in um).',
    },
    'entirely_inside': {
        'label': 'Entirely inside', 'layers': 2, 'unit': None,
        'help': 'No shape of the first layer may lie completely inside the second layer(s).',
    },
    'diameter': {
        'label': 'Diameter', 'layers': 1, 'unit': 'um', 'ops': ('==', '>=', '<='),
        'help': 'Diameter of every shape, a circle or a polygon approximating one (its two farthest corners).',
    },
    'length': {
        'label': 'Length', 'layers': 1, 'unit': 'um', 'ops': CMP,
        'help': 'The longer side of every shape on the layer (its bounding box).',
    },
    'interact_inset': {
        'label': 'Interacts with inset layer', 'layers': 2, 'unit': 'um',
        'help': 'Every shape of the first layer must touch or overlap the second layer shrunk by this value.',
    },
    'edge_clearance': {
        'label': 'Clear of boundary', 'layers': 2, 'unit': 'um', 'ops': ('>=',),
        'help': 'No shape of the first layer may lie within this distance of the boundary of the second layer.',
    },
    'min_angle': {
        'label': 'Corner angle', 'layers': 1, 'unit': 'deg', 'ops': ('>=',),
        'help': 'Every corner of the layer, measured inside the shape, must be at least this many degrees (90: no '
                'acute angles). Holes count: a corner of a hole is measured on the material side.',
    },
    'rectangle': {
        'label': 'Orthogonal rectangle', 'layers': 1, 'unit': None,
        'help': 'Every shape on the layer must be a rectangle with all four edges parallel to x or y ("rotated": '
                'true takes a rectangle at any angle).',
    },
    'centered': {
        'label': 'Centered at 0,0', 'layers': 1, 'unit': None,
        'help': 'The bounding box of the layer must be centered at the origin.',
    },
    'x_width': {
        'label': 'Width along x', 'layers': 1, 'unit': 'um', 'ops': CMP,
        'help': 'The extent along x of each shape (its bounding box), e.g. a Dolan junction gap.',
    },
    'overlap_vertex_count': {
        'label': 'Corners of each overlap', 'layers': 2, 'unit': 'count', 'ops': CMP,
        'help': 'The corners of each overlap of the two layers (e.g. the base metal inside a junction layer, drawn as a '
                'contact of a given shape).',
    },
    'total_area': {
        'label': 'Total area', 'layers': 1, 'unit': 'um2', 'ops': ('<=', '>='),
        'help': 'The area of the layer over the whole cell (chip level), e.g. a limit on how much of a layer is drawn.',
    },
    'empty': {
        'label': 'Not allowed', 'layers': 1, 'unit': None,
        'help': 'Nothing may be drawn on the layer (for example a layer reserved for something else).',
    },
    'manual': {
        'label': 'Checked by hand', 'layers': 0, 'unit': None,
        'help': 'Not a geometric check (a symmetry the DRC cannot judge, a version line): listed with its note, '
                'never run.',
    },
    'corner_keepout': {
        'label': 'Corner keep-out', 'layers': 2, 'unit': 'um', 'unit2': 'um',
        'help': 'No shape of the second layer (or layers, comma separated) may lie in the value x value2 corner of '
                'the first layer bounding box (rule field "corner"; all four corners by default).',
    },
}
ANGLE_TOL = 0.5  # degrees: a corner within this of the limit passes (a 90 degree corner is rounded to the grid)
CORNERS = ('upper-left', 'upper-right', 'lower-left', 'lower-right')
# Rule classes. A dotted rule code with none of the deck's class tags in it is a requirement, always an error. Its
# letter is M, for mandatory, since a deck's own classes often use R (for example "reviewed").
REQUIRED_CLASS = 'M'
# The class tags of a deck without a "classes" table: a code part "DFM" marks a recommendation.
DEFAULT_CLASSES = {'DFM': {'letter': 'D', 'name': 'recommendation', 'severity': 'warning'}}
_CLASS_LETTER = re.compile(r'[A-Z]')


class DrcError(ValueError):
    """A deck or request that cannot be used. The message is shown to the user."""


def empty_deck() -> dict:
    """Return a deck with no rules, used when the vault has none."""
    return {'version': DECK_VERSION, 'name': 'Untitled rule deck', 'rules': []}


def _layer_keys(value: Any, what: str) -> str:
    """Normalize a layer expression to the key form the checks read.

    The expression is one layer key, several separated by commas ("1/0,2/0", the layers taken together), or "A-B"
    (A without B). `what` names the field in the error message.
    """
    sides = str(value or '').split('-')
    if len(sides) > 2:
        raise DrcError(f'{what} can subtract one layer expression from another only once (got "{value}").')
    normalized = []
    for side in sides:
        normalized.append(','.join(_layer_key(part, what) for part in side.split(',')))
    return '-'.join(normalized)


def _layer_key(value: Any, what: str) -> str:
    """Normalize one "layer/datatype" key ("3" reads as "3/0")."""
    text = str(value or '').strip()
    layer, sep, datatype = text.partition('/')
    if not (layer.isdigit() and (datatype.isdigit() or not sep)):
        raise DrcError(f'{what} must be a layer like 1/0 (got "{value}").')
    return f'{int(layer)}/{int(datatype or 0)}'


def read_classes(raw: Any) -> dict:
    """Validate a deck's "classes" table, or return DEFAULT_CLASSES when the deck has none.

    The table maps a part of a dotted rule code to its class::

        "classes": {"DFM": {"letter": "D", "name": "recommendation", "severity": "warning"},
                    "REV": {"letter": "R", "name": "reviewed", "severity": "warning"}}

    Parameters
    ----------
    raw : Any
        The table as the deck has it, or None.

    Returns
    -------
    dict
        Code part to ``{letter, name, severity}``. The severity defaults to warning and the name to the code part.

    Raises
    ------
    DrcError
        When the table is not an object, or a letter or severity is invalid.
    """
    if raw is None:
        return dict(DEFAULT_CLASSES)
    if not isinstance(raw, dict):
        raise DrcError('"classes" must be an object of code part -> {"letter", "name", "severity"}.')
    classes = {}
    for tag, spec in raw.items():
        if not isinstance(spec, dict):
            raise DrcError(f'classes.{tag} must be an object with "letter", "name" and "severity".')
        letter = str(spec.get('letter') or '').strip()
        if not _CLASS_LETTER.fullmatch(letter) or letter == REQUIRED_CLASS:
            raise DrcError(f'classes.{tag}: "letter" must be one capital letter other than {REQUIRED_CLASS}.')
        severity = spec.get('severity') or 'warning'
        if severity not in SEVERITIES:
            raise DrcError(f'classes.{tag}: severity must be error or warning.')
        classes[str(tag)] = {'letter': letter, 'name': str(spec.get('name') or tag), 'severity': severity}
    return classes


def class_of(rule_id: Any, classes: dict | None = None) -> str | None:
    """Return the class a dotted rule code carries.

    Parameters
    ----------
    rule_id : Any
        The rule's id, such as "MET.W.1" or "MET.W.2.DFM".
    classes : dict, optional
        The deck's class table (see `read_classes`). DEFAULT_CLASSES when None.

    Returns
    -------
    str or None
        The letters of the code's parts that `classes` names, joined with commas when there are several ("D,R").
        REQUIRED_CLASS for any other dotted code, and None for an id that is not a dotted code ("r1").
    """
    if classes is None:
        classes = DEFAULT_CLASSES
    parts = str(rule_id or '').split('.')
    if len(parts) < 2:
        return None
    letters = []
    for tag, spec in classes.items():
        if tag in parts and spec['letter'] not in letters:
            letters.append(spec['letter'])
    if not letters:
        return REQUIRED_CLASS
    return ','.join(letters)


def severity_of(cls: str | None, classes: dict | None = None) -> str:
    """Return the default severity of a class.

    Parameters
    ----------
    cls : str or None
        A class as `class_of` gives it: one letter, several joined with commas, or None.
    classes : dict, optional
        The deck's class table (see `read_classes`). DEFAULT_CLASSES when None.

    Returns
    -------
    str
        'error' for a requirement (REQUIRED_CLASS) or no class. Otherwise each letter takes the severity `classes`
        gives it, and one 'error' among them makes an 'error'; else 'warning'.
    """
    if not cls or REQUIRED_CLASS in cls.split(','):
        return 'error'
    if classes is None:
        classes = DEFAULT_CLASSES
    severity_by_letter = {spec['letter']: spec['severity'] for spec in classes.values()}
    for letter in cls.split(','):
        if severity_by_letter.get(letter, 'warning') == 'error':
            return 'error'
    return 'warning'


def kind_and_op(raw: dict) -> tuple[Any, str | None]:
    """Return the rule's kind and the op it compares with.

    The op is None for a kind that compares nothing; a kind that compares takes the rule's op, else its first one.
    """
    kind = raw.get('kind')
    spec = KINDS.get(kind, {})
    if spec.get('measures'):
        return kind, raw.get('op') or '>='
    if spec.get('ops'):
        return kind, raw.get('op') or spec['ops'][0]
    return kind, None


def _takes(spec: dict, field: str, op: str | None) -> bool:
    """Whether a rule of this kind and op takes `field` ("value" or "value2")."""
    if not spec.get('unit' if field == 'value' else 'unit2'):
        return False
    if field == 'value' or not spec.get('value2_ops'):
        return True
    return op in spec['value2_ops']


def _zero(v: Any) -> bool:
    """Whether `v` is a number equal to 0 (a missing value is not)."""
    try:
        return v not in (None, '') and float(v) == 0
    except (TypeError, ValueError):
        return False


def _placeholder(raw: dict, spec: dict, op: str | None, no_value: bool) -> bool:
    """Whether a rule holds 0 where its kind needs a number above 0.

    Such a 0 is a placeholder for a value still to come (a deck whose numbers are entered later), so the rule is
    listed but not checked. Where 0 means something, as an enclosure of 0 (just inside), it is a real value. An
    enclosure of exactly 0 beyond means nothing, so with "==" it is a placeholder too.
    """
    if no_value or (spec.get('zero_ok') and op != '=='):
        return False
    return any(_takes(spec, field, op) and _zero(raw.get(field)) for field in ('value', 'value2'))


SUBMISSION_PARTS = ('top_level', 'chip_name', 'cell_name')


def validate_submission(raw: Any) -> dict:
    """Validate a deck's "submission" section.

    The section holds optional checks on the cell structure of a GDS rather than its layer geometry, so they are not
    rules. GDS 4 Fab runs them on the cell it checks. Every part is optional, and the deck gives each one's code and
    name pattern::

        "submission": {
          "top_level": {"code": "SUB.TOP", "note": "..."},                       no shapes beside the placed cells
          "chip_name": {"code": "SUB.CHIP", "pattern": "^CHIP[0-9]+$"},          the name of each placed cell
          "cell_name": {"code": "SUB.CELL", "pattern": "^[A-Za-z][A-Za-z0-9_]*$"}  the name of every cell
        }

    Each part also takes "severity" (default error) and "class" (default M), like a rule.

    Parameters
    ----------
    raw : Any
        The section as the deck has it.

    Returns
    -------
    dict
        Part name to ``{code, note, pattern, severity, class}``.

    Raises
    ------
    DrcError
        When a part is unknown, has no code, or has a missing or invalid pattern or severity.
    """
    if not isinstance(raw, dict):
        raise DrcError('"submission" must be an object of top_level, chip_name and cell_name.')
    parts = {}
    for part, spec in raw.items():
        if part not in SUBMISSION_PARTS:
            raise DrcError(f'submission: unknown part "{part}" (use {", ".join(SUBMISSION_PARTS)}).')
        if not isinstance(spec, dict) or not spec.get('code'):
            raise DrcError(f'submission.{part} needs a "code".')
        if part != 'top_level':
            try:
                re.compile(str(spec.get('pattern') or ''))
            except re.error as exc:
                raise DrcError(f'submission.{part}: the pattern is not a regular expression ({exc}).') from None
            if not spec.get('pattern'):
                raise DrcError(f'submission.{part} needs a "pattern" the names must match.')
        severity = spec.get('severity') or 'error'
        if severity not in SEVERITIES:
            raise DrcError(f'submission.{part}: severity must be error or warning.')
        parts[part] = {'code': str(spec['code']), 'note': str(spec.get('note') or ''), 'pattern': spec.get('pattern'),
                       'severity': severity, 'class': spec.get('class', REQUIRED_CLASS)}
    return parts


def needs_value(raw: dict) -> bool:
    """Whether a rule's kind takes a number (value, value2) that the rule does not have yet, so it is pending."""
    kind, op = kind_and_op(raw)
    spec = KINDS.get(kind, {})
    if spec.get('measures') and raw.get('measure') in spec.get('no_value', ()):
        return False
    return any(_takes(spec, field, op) and raw.get(field) in (None, '') for field in ('value', 'value2'))


# ---------------------------------------------------------------------- reading a deck
def _span_bins(deck: dict) -> tuple[list[dict] | None, bool]:
    """Read the deck's "span_bins" and say whether their numbers are still to come.

    Bins whose numbers are all 0 are placeholders for values entered later. They get stand-in ranges that are never
    measured, and the bridge rules become pending (listed, not checked).
    """
    if deck.get('span_bins') is None:
        return None, False
    raw_bins = deck['span_bins']
    all_zero = (isinstance(raw_bins, list) and raw_bins
                and all(isinstance(b, dict) and b and all(_zero(v) for v in b.values()) for b in raw_bins))
    if all_zero:
        stand_ins = [{'from': float(n), 'upto': float(n + 1)} for n in range(len(raw_bins))]
        return stand_ins, True
    try:
        return drc_bridge.parse_bins(raw_bins), False
    except ValueError as exc:
        raise DrcError(str(exc)) from exc


def _rule_kind(raw: dict, n: int) -> tuple[str, str | None]:
    """Return the kind and op of rule number `n`, or raise DrcError for an unknown kind."""
    kind, op = kind_and_op(raw)
    if kind in KINDS:
        return kind, op
    raise DrcError(f'Rule {n}: unknown kind "{raw.get("kind")}" (use {", ".join(KINDS)}).')


def _rule_class(raw: dict, name: str, classes: dict) -> tuple[str | None, str]:
    """Return a rule's class (REQUIRED_CLASS, a deck class letter, several joined with commas, or None) and severity."""
    cls = raw['class'] if 'class' in raw else class_of(raw.get('id'), classes)
    # A rule may belong to several classes at once, as "D,R".
    parts = [c.strip() for c in str(cls).split(',')] if cls else []
    allowed = [REQUIRED_CLASS]
    for spec in classes.values():
        if spec['letter'] not in allowed:
            allowed.append(spec['letter'])
    if cls is not None and (not parts or any(c not in allowed for c in parts)):
        raise DrcError(f'Rule "{name}": class must be one of {", ".join(allowed)} (or several joined with commas).')
    cls = ','.join(parts) or None
    severity = raw.get('severity') or severity_of(cls, classes)
    if severity not in SEVERITIES:
        raise DrcError(f'Rule "{name}": severity must be error or warning.')
    return cls, severity


def _read_layers(rule: dict, raw: dict, spec: dict, name: str) -> None:
    """Fill in the rule's second layer, "requires" and "exclude" layers."""
    if spec['layers'] == 2:
        rule['layer2'] = _layer_keys(raw.get('layer2'), f'Rule "{name}": the second layer')
    rule['requires'] = _layer_keys(raw['requires'], f'Rule "{name}": requires') if raw.get('requires') else None
    if raw.get('exclude'):
        # The area of these layers does not count for the rule (see check()).
        rule['exclude'] = _layer_keys(raw['exclude'], f'Rule "{name}": exclude')
        if '-' in rule['exclude']:
            raise DrcError(f'Rule "{name}": exclude takes layers joined with + (what is left out), not "-".')


def _read_divisors(rule: dict, raw: dict, name: str) -> None:
    """Fill in a weighted-area rule's two divisors. A divisor of 0 is not entered yet, so the rule is pending."""
    message = f'Rule "{name}": divisors must be two numbers above 0.'
    try:
        divisors = [float(x) for x in raw.get('divisors')]
    except (TypeError, ValueError) as exc:
        raise DrcError(message) from exc
    rule['divisors'] = divisors
    if len(divisors) == 2 and any(x == 0 for x in divisors) and 'pending' not in raw:
        rule['pending'] = True
        rule['divisors'] = [x or 1.0 for x in divisors]
    if not (len(rule['divisors']) == 2 and all(x > 0 for x in rule['divisors'])):
        raise DrcError(message)


def _read_measure(rule: dict, raw: dict, spec: dict, kind: str, name: str, bins: list[dict] | None,
                  bins_to_come: bool) -> bool:
    """Fill in the measure, op and bin of a kind with measures. Return whether the measure is pass or fail only."""
    rule['measure'], rule['op'] = raw.get('measure'), raw.get('op') or '>='
    if rule['measure'] not in spec['measures']:
        raise DrcError(f'Rule "{name}": measure must be one of {", ".join(spec["measures"])}.')
    if rule['op'] not in drc_dolan.OPS:
        raise DrcError(f'Rule "{name}": op must be one of {", ".join(drc_dolan.OPS)}.')
    no_value = rule['measure'] in spec['no_value']
    if no_value:
        rule['op'] = None  # a pass or fail measure compares nothing
    rule['bin'] = raw.get('bin') if rule['measure'] in spec.get('binned', ()) else None
    if kind != 'bridge':
        return no_value
    if bins is None:
        raise DrcError(f'Rule "{name}": a bridge rule needs the deck to define "span_bins".')
    rule['bins'] = bins
    if bins_to_come and 'pending' not in raw:
        rule['pending'] = True
    if rule['measure'] in spec['binned'] and rule['bin'] not in range(1, len(bins) + 1):
        raise DrcError(f'Rule "{name}": bin must be a number from 1 to {len(bins)}.')
    return no_value


def _read_options(rule: dict, raw: dict, kind: str, name: str) -> None:
    """Fill in if_absent and the settings particular to some kinds (interacting, no_notch, waive, corner...)."""
    if rule['if_absent'] not in ('flag', 'skip'):
        raise DrcError(f'Rule "{name}": if_absent must be flag or skip.')
    if kind == 'enclosure':
        rule['interacting'] = bool(raw.get('interacting', False))
    if kind == 'space':
        rule['no_notch'] = bool(raw.get('no_notch', False))
    if kind == 'rectangle':
        rule['rotated'] = bool(raw.get('rotated', False))
    if kind in ('width', 'space') and raw.get('waive'):
        rule['waive'] = _layer_keys(raw['waive'], f'Rule "{name}": waive')
        _read_waive_distance(rule, raw, name)
    # A stack rule reads layers of both tiers, so it is checked on chips placed together.
    rule['stack'] = bool(raw.get('stack', False))
    if kind == 'corner_keepout':
        rule['corner'] = raw.get('corner', 'all')
        if rule['corner'] not in (*CORNERS, 'all'):
            raise DrcError(f'Rule "{name}": corner must be one of {", ".join(CORNERS)} or all.')


def _read_waive_distance(rule: dict, raw: dict, name: str) -> None:
    """Fill in "waive_um", how far around each junction a waived rule is waived (a deck value, um, above 0)."""
    try:
        rule['waive_um'] = float(raw.get('waive_um'))
        assert rule['waive_um'] > 0
    except (TypeError, ValueError, AssertionError) as exc:
        raise DrcError(f'Rule "{name}": waive needs "waive_um", how far around each junction the rule is '
                       'waived (a number above 0, um).') from exc


def _value_to_come(value: Any, spec: dict, op: str | None) -> bool:
    """Whether a pending rule's number is not known yet: missing, or a 0 that cannot be a real value."""
    if value in (None, ''):
        return True
    return _zero(value) and (not spec.get('zero_ok') or op == '==')


def _read_values(rule: dict, raw: dict, spec: dict, name: str, no_value: bool) -> None:
    """Fill in value and value2 as numbers. A number not known yet on a pending rule stays None."""
    for field in ('value', 'value2'):
        if not _takes(spec, field, rule['op']) or no_value:
            continue
        if rule['pending'] and _value_to_come(raw.get(field), spec, rule['op']):
            continue
        try:
            rule[field] = float(raw.get(field))
        except (TypeError, ValueError) as exc:
            raise DrcError(f'Rule "{name}": the {field} must be a number.') from exc
        if not (rule[field] > 0 or (spec.get('zero_ok') and rule[field] == 0)):
            raise DrcError(f'Rule "{name}": the {field} must be above 0.')


def _validate_rule(raw: Any, n: int, seen: set[str], bins: list[dict] | None, bins_to_come: bool,
                   classes: dict) -> dict:
    """Clean up rule number `n` of a deck, or raise DrcError saying what is wrong with it."""
    if not isinstance(raw, dict):
        raise DrcError(f'Rule {n} is not an object.')
    kind, op = _rule_kind(raw, n)
    spec = KINDS[kind]
    rule_id = str(raw.get('id') or f'r{n}')
    # A rule's name is its code (the id) unless it has a name of its own. What it means is its note.
    name = str(raw.get('name') or '').strip()
    if not name:
        name = rule_id if raw.get('id') else f'{spec["label"]} {n}'
    if rule_id in seen:
        raise DrcError(f'Rule "{name}": the id "{rule_id}" is used twice.')
    seen.add(rule_id)
    cls, severity = _rule_class(raw, name, classes)
    layer = _layer_keys(raw.get('layer'), f'Rule "{name}": the layer') if spec['layers'] else None
    rule = {'id': rule_id, 'name': name, 'kind': kind, 'severity': severity, 'enabled': bool(raw.get('enabled', True)),
            'note': str(raw.get('note') or ''), 'layer': layer, 'layer2': None, 'value': None, 'value2': None,
            'class': cls, 'pending': bool(raw.get('pending', False)), 'if_absent': raw.get('if_absent') or 'flag',
            'measure': None, 'op': None, 'bin': None}
    _read_layers(rule, raw, spec, name)
    if spec.get('divisors'):
        _read_divisors(rule, raw, name)
    no_value = False
    if spec.get('measures'):
        no_value = _read_measure(rule, raw, spec, kind, name, bins, bins_to_come)
    elif spec.get('ops'):
        rule['op'] = op
        if op not in spec['ops']:
            raise DrcError(f'Rule "{name}": a {kind} rule compares with op {" or ".join(spec["ops"])} (got "{op}").')
    elif raw.get('op'):
        raise DrcError(f'Rule "{name}": a {kind} rule compares nothing, so it takes no op.')
    _read_options(rule, raw, kind, name)
    # No number yet (missing, or 0 where only a number above 0 means anything): listed, not checked.
    if 'pending' not in raw and (needs_value(raw) or _placeholder(raw, spec, rule['op'], no_value)):
        rule['pending'] = True
    _read_values(rule, raw, spec, name, no_value)
    return rule


def _pad_datatype_of(library: Any) -> int | None:
    """Return the datatype of the library purpose named "Pad", or None."""
    for purpose in (library or {}).get('purposes') or []:
        if not isinstance(purpose, dict):
            continue
        if str(purpose.get('name') or '').strip().lower() == 'pad' and isinstance(purpose.get('datatype'), int):
            return purpose['datatype']
    return None


def validate_deck(deck: Any) -> dict:
    """Validate a deck and return it cleaned up: ids filled in, numbers as numbers, defaults applied.

    A deck in the rule language (rules keyed by code, see services/drc_deck.py) is read into the list form first.

    Parameters
    ----------
    deck : Any
        The deck as read from JSON.

    Returns
    -------
    dict
        ``{version, name, rules}``, plus classes, design_map, submission, layer_names, tier_keys, pad_datatype and
        span_bins when the deck has them.

    Raises
    ------
    DrcError
        Saying which rule is wrong and why.
    """
    from backend.services import drc_deck

    if drc_deck.is_v2(deck):
        deck = drc_deck.expand(deck)
    if not isinstance(deck, dict) or not isinstance(deck.get('rules', []), list):
        raise DrcError('A rule deck is {"rules": [...]}.')
    bins, bins_to_come = _span_bins(deck)
    classes = read_classes(deck.get('classes'))
    seen: set[str] = set()
    rules = [_validate_rule(raw, n, seen, bins, bins_to_come, classes)
             for n, raw in enumerate(deck.get('rules', []), 1)]
    cleaned = {'version': DECK_VERSION, 'name': str(deck.get('name') or 'Untitled rule deck'), 'rules': rules}
    if deck.get('classes') is not None:
        cleaned['classes'] = classes
    if isinstance(deck.get('design_map'), dict):
        # How a Design-tab layout lands on this foundry's layers (services/drc_design.py).
        cleaned['design_map'] = deck['design_map']
    if deck.get('submission') is not None:
        # Hierarchy and cell names (gdsfab.Doc.drc).
        cleaned['submission'] = validate_submission(deck['submission'])
    if isinstance(deck.get('layer_names'), dict):
        cleaned['layer_names'] = {str(k): str(v) for k, v in deck['layer_names'].items()}
    if isinstance(deck.get('tier_keys'), dict):
        # A tier's layer key mapped to the opposite tier's.
        cleaned['tier_keys'] = {str(k): str(v) for k, v in deck['tier_keys'].items()}
    if isinstance(deck.get('pad_datatype'), int):
        # drc_deck keeps it for a deck whose library has no layer table.
        cleaned['pad_datatype'] = deck['pad_datatype']
    # The pad purpose of the layer library wins: drc_design marks wirebond pads with it.
    library_pad = _pad_datatype_of(deck.get('library'))
    if library_pad is not None:
        cleaned['pad_datatype'] = library_pad
    if bins is not None:
        # Placeholder zeros stay zeros, so reading the deck again still finds them to come.
        cleaned['span_bins'] = deck['span_bins'] if bins_to_come else bins
    return cleaned


# ---------------------------------------------------------------------- where the rules come from
# Two sources, and a rule set's id is its file name without the extension.
#
# The built-in decks (backend/drc_decks/) are the open QPDK rules, public like the rest of the app. They are never
# encrypted, never in the vault and never need the DRC service: the app lists and checks them in-process, whatever the
# service's state. qpdk.json is for layouts the Design tab draws and GDS it exports (docs/drc/examples/README.md). A vault deck with the same id replaces the built-in one, so a group can
# override QPDK. The DRC service's code copy has no backend/drc_decks folder, so it lists the vault only.
#
# The foundries' decks belong to the foundries and their values are not for the app, the pages or an agent to read.
# They live in the DRC vault (app_paths.drc_vault_dir()), which only the DRC service's own Windows account can read once
# the service is installed (backend/drc_service.py, packaging/windows/drc-service-install.ps1).
#
# A deck is <ruleset id>.qdeck, encrypted with the user's passphrase (services/drc_crypt.py). The service decrypts it
# into memory when the user unlocks it after each start of the service (`unlock`), and the file stays encrypted. A
# plain <ruleset id>.json is read as it is: a test deck, or one just copied in that the service's setup will encrypt.
#
# What leaves a check is `public(result)`: the rule codes and the regions, never a value or a rule's wording. Until the
# service is installed, the app checks in-process from the same folder (services/drc_client.py).
GROUND = 'ground'  # not a deck: services/ground_check.py
_RULESET_ID = re.compile(r'[a-z][a-z0-9_]{0,31}')
BUILTIN_DIR = ROOT / 'backend' / 'drc_decks'  # the deck that ships with the app (QPDK)
DEFAULT_RULESET = 'qpdk'  # the rule set a check uses when none is chosen
_UNLOCKED: dict[str, bytes] = {}  # ruleset id -> its decrypted deck, once the user unlocked the vault


def unlock_how(platform: str | None = None) -> str:
    """Return where the user types the passphrase on this OS (`platform` defaults to sys.platform)."""
    import sys

    platform = platform or sys.platform
    if platform == 'win32':
        script = r'packaging\windows\drc-unlock.ps1'
    elif platform == 'darwin':
        script = 'packaging/macos/drc-unlock.sh'
    else:
        script = 'packaging/linux/drc-unlock.sh'
    return f'Unlock rules, next to Stop DRC service in the Design tab, opens the passphrase window, or run {script}'


UNLOCK_HOW = unlock_how()


def vault_dir() -> Path:
    """Return the DRC vault folder."""
    return app_paths.drc_vault_dir()


def builtin_ruleset_ids() -> list[str]:
    """Return the rule sets that ship with the app, by name (none when the app has no ``backend/drc_decks`` folder)."""
    try:
        return sorted(path.stem for path in BUILTIN_DIR.iterdir()
                      if path.suffix == '.json' and _RULESET_ID.fullmatch(path.stem))
    except OSError:
        return []


def vault_ruleset_ids() -> list[str]:
    """Return the rule sets in the vault, by name. An unreadable vault (the service's alone) lists nothing."""
    try:
        return sorted({path.stem for path in vault_dir().iterdir()
                       if path.suffix in ('.json', '.qdeck') and _RULESET_ID.fullmatch(path.stem)})
    except OSError:
        return []


def ruleset_ids() -> list[str]:
    """Return every rule set, built-in and vault, by name with the default first and the rest sorted."""
    ids = sorted(set(builtin_ruleset_ids()) | set(vault_ruleset_ids()))
    if DEFAULT_RULESET in ids:
        ids.remove(DEFAULT_RULESET)
        ids.insert(0, DEFAULT_RULESET)
    return ids


def in_vault(ruleset: str) -> bool:
    """Whether the vault holds a deck of this rule set (a .qdeck or a .json)."""
    return any(os.path.exists(vault_dir() / f'{ruleset}{suffix}') for suffix in ('.qdeck', '.json'))


def builtin(ruleset: str) -> bool:
    """Whether a check of this rule set uses the deck that ships with the app (no vault deck replaces it)."""
    return ruleset in builtin_ruleset_ids() and not in_vault(ruleset)


def deck_path(ruleset: str) -> Path:
    """Return the ruleset's file: the vault's .qdeck or .json, else the app's built-in deck, else the vault's .json."""
    for suffix in ('.qdeck', '.json'):
        if os.path.exists(vault_dir() / f'{ruleset}{suffix}'):
            return vault_dir() / f'{ruleset}{suffix}'
    if ruleset in builtin_ruleset_ids():
        return BUILTIN_DIR / f'{ruleset}.json'
    return vault_dir() / f'{ruleset}.json'


def encrypted(ruleset: str) -> bool:
    """Whether the rule set's deck is an encrypted .qdeck."""
    return deck_path(ruleset).suffix == '.qdeck'


def locked(ruleset: str) -> bool:
    """Whether the rule set is encrypted and not unlocked yet."""
    return encrypted(ruleset) and ruleset not in _UNLOCKED


def unlock(passphrase: str) -> list[str]:
    """Decrypt every encrypted deck of the vault with the user's passphrase and keep them in memory.

    Returns
    -------
    list of str
        The ids unlocked, sorted.

    Raises
    ------
    drc_crypt.CryptError
        For a wrong passphrase. Nothing is unlocked then.
    DrcError
        When the vault holds no encrypted deck.
    """
    from backend.services import drc_crypt

    found = {}
    for ruleset in ruleset_ids():
        if encrypted(ruleset):
            found[ruleset] = drc_crypt.decrypt(deck_path(ruleset).read_bytes(), passphrase)
    if not found:
        raise DrcError('There is no encrypted rule deck in the vault.')
    _UNLOCKED.update(found)
    return sorted(found)


def lock_all() -> None:
    """Forget every decrypted deck."""
    _UNLOCKED.clear()


def _label_of_locked(ruleset: str) -> str:
    """Return the label an encrypted deck shows while locked (its name), or the ruleset id."""
    from backend.services import drc_crypt

    try:
        return drc_crypt.label_of(deck_path(ruleset).read_bytes()) or ruleset
    except (OSError, ValueError):
        return ruleset


def _deck_bytes(ruleset: str) -> bytes:
    """Return the deck's plain bytes, or raise DrcError for a locked or unreadable deck."""
    path = deck_path(ruleset)
    if path.suffix == '.qdeck':
        if ruleset not in _UNLOCKED:
            raise DrcError(f'The {_label_of_locked(ruleset)} rules are locked: unlock them with your passphrase '
                           f'({UNLOCK_HOW}).')
        return _UNLOCKED[ruleset]
    try:
        return path.read_bytes()
    except OSError as exc:
        raise DrcError(f'The DRC rules in {path} cannot be used: {exc.strerror or exc}') from exc


def deck_hash(ruleset: str) -> str:
    """Return which version of a deck checked something, for saved results to compare.

    It is a short SHA-256 of the deck itself. For an encrypted deck it is the hash of the decrypted deck, so
    encrypting it again does not change it.
    """
    return hashlib.sha256(_deck_bytes(ruleset)).hexdigest()[:16]


def _layer_names(library: Any) -> dict[str, str]:
    """Map "layer/datatype" to a name from a deck's layer library: "Edge" for 900/0, "M1 (pad)" for 1/7."""
    names: dict[str, str] = {}
    if not isinstance(library, dict):
        return names
    purposes = [p for p in library.get('purposes', []) if isinstance(p, dict)]
    for tier in library.get('tiers', []):
        for layer in tier.get('layers', []):
            base = f'{layer.get("gds")}/{layer.get("datatype", 0)}'
            names[base] = str(layer.get('name'))
            for purpose in purposes:
                key = f'{layer.get("gds")}/{purpose.get("datatype")}'
                names.setdefault(key, f'{layer.get("name")} ({str(purpose.get("name")).lower()})')
    return names


def _plain(raw: Any) -> Any:
    """Read a deck in the rule language into the checks' form (its layer table as library.tiers); others pass."""
    from backend.services import drc_deck

    if drc_deck.is_v2(raw):
        return drc_deck.expand(raw)
    return raw


def _read_deck(ruleset: str) -> dict:
    """Read and validate a rule set's deck, or raise DrcError naming the file."""
    data = _deck_bytes(ruleset)  # a locked or unreadable deck says so itself
    try:
        raw = _plain(json.loads(data.decode('utf-8')))
        if isinstance(raw, dict) and 'layer_names' not in raw:
            raw['layer_names'] = _layer_names(raw.get('library'))
        return validate_deck(raw)
    except (UnicodeDecodeError, ValueError) as exc:  # DrcError is a ValueError
        raise DrcError(f'The DRC rules in {deck_path(ruleset)} cannot be used: {exc}') from exc


def _library(ruleset: str) -> dict | None:
    """Return the deck's optional layer table, shown on the GDS 4 Fab page, or None when it has none.

    The table is ``{"library": {title, summary, notes, tiers: [{name, layers: [{name, description, gds, datatype,
    color, notes, waiver}]}]}}``. It holds layer names and numbers only, no rule values.
    """
    raw = _plain(json.loads(_deck_bytes(ruleset).decode('utf-8'))).get('library')
    if isinstance(raw, dict) and isinstance(raw.get('tiers'), list):
        return raw
    return None


def rulesets() -> list[dict]:
    """List the rule sets to choose from, the default first.

    Returns
    -------
    list of dict
        ``[{id, label, count (enabled rules), hash, library, locked, builtin}]``. `builtin` is true for a deck that
        ships with the app. A set whose deck cannot be read still appears, with `error`, so choosing it shows why. A
        locked one has its label only.
    """
    entries = []
    for ruleset in ruleset_ids():
        entry = {'id': ruleset, 'label': ruleset, 'count': 0, 'locked': locked(ruleset), 'builtin': builtin(ruleset)}
        if entry['locked']:
            entry.update(label=_label_of_locked(ruleset), count=None,
                         error=f'The {_label_of_locked(ruleset)} rules are locked: unlock them with your passphrase '
                               f'({UNLOCK_HOW}).')
            entries.append(entry)
            continue
        try:
            deck = _read_deck(ruleset)
            entry.update(label=deck['name'], count=sum(1 for r in deck['rules'] if r['enabled']),
                         hash=deck_hash(ruleset), library=_library(ruleset))
        except DrcError as exc:
            entry['error'] = str(exc)
        entries.append(entry)
    return entries


def load_deck(ruleset: str | None = None) -> dict:
    """Load a rule deck, from the vault or else the app's built-in decks.

    Parameters
    ----------
    ruleset : str or None
        The rule set id. None takes the default (`resolve`), and with no deck at all an empty deck (nothing is
        checked).

    Raises
    ------
    DrcError
        For a deck that cannot be used, naming it, so a typo in the rules is shown instead of silently checking
        nothing. A locked deck says how to unlock it.
    """
    if ruleset == GROUND:
        raise DrcError('The ground geometry check runs on a Design-tab build (Run DRC there), not on a GDS file.')
    if ruleset is None:
        ruleset = resolve(None)
        if ruleset is None:
            return empty_deck()
    if not isinstance(ruleset, str) or not _RULESET_ID.fullmatch(ruleset) or not os.path.exists(deck_path(ruleset)):
        raise DrcError(f'Unknown rule set "{ruleset}" (there are: {", ".join(ruleset_ids()) or "none"}).')
    return _read_deck(ruleset)


def resolve(ruleset: str | None) -> str | None:
    """Return the rule set a check of `ruleset` uses, or None when there is none.

    None takes `DEFAULT_RULESET`, else the first rule set there is.
    """
    if ruleset is not None:
        return ruleset
    return next(iter(ruleset_ids()), None)


# What a check may tell the caller: per rule its code, severity, count and why it was skipped; per violation its code,
# severity and region. Not the rule's wording, kind or class, nor any measured or required value.
_PUBLIC_RULE = ('id', 'severity', 'count', 'skipped')
_PUBLIC_MARKER = ('rule', 'severity', 'poly', 'bbox')
_PUBLIC_RESULT = ('counts', 'truncated', 'elapsed_s', 'deck', 'scale', 'offset', 'layers', 'unit', 'cell', 'gds',
                  'grid_um', 'unmapped', 'pads_marked', 'chip', 'opposite_tier')


def public(result: dict, ruleset: str | None) -> dict:
    """Return the part of a check's result that may leave the DRC service: codes, severities, counts and regions.

    A manual rule's note is the foundry's wording and may state the value, so only the fact that it is checked by
    hand is passed on.
    """
    out = {k: result[k] for k in _PUBLIC_RESULT if k in result}
    out['rules'] = [{k: r.get(k) for k in _PUBLIC_RULE} for r in result.get('rules', [])]
    for r in out['rules']:
        if isinstance(r.get('skipped'), str) and r['skipped'].startswith('checked by hand'):
            r['skipped'] = 'checked by hand'
    out['markers'] = [{k: m.get(k) for k in _PUBLIC_MARKER} for m in result.get('markers', [])]
    out['ruleset'] = ruleset
    out['deck_hash'] = deck_hash(ruleset) if ruleset else None
    return out


# ---------------------------------------------------------------------- the checks
# Each check takes (regions, rule, dbu) and returns a list of findings. A finding is the marker geometry (an EdgePair
# or a Polygon in database units), or a (geometry, message) tuple for a check that words its own message.
def _dbu(um: float, dbu: float) -> int:
    """Convert um to database units, at least 1."""
    return max(1, int(round(um / dbu)))


def _need(regions: dict, key: str) -> db.Region:
    """Return the geometry of a layer key, of several ("1/0,1/4") taken together, or of "A-B" (A without B)."""
    if '-' in key:
        plus, minus = key.split('-', 1)
        return _need(regions, plus) - _need(regions, minus)
    if ',' not in key:
        return regions.get(key) or db.Region()
    union = db.Region()
    for part in key.split(','):
        union = union + (regions.get(part) or db.Region())
    return union.merged()


def _off(measured: float, target: float, op: str, tol: float = 0) -> bool:
    """Whether a measured number fails "measured <op> target" (== within `tol`)."""
    if op == '>=':
        return measured < target - tol
    if op == '<=':
        return measured > target + tol
    return abs(measured - target) > tol


def _word(measured: float, target: float) -> str:
    """Return "below" or "above" for a message."""
    return 'below' if measured < target else 'above'


# Curved and rotated outlines (circles drawn as polygons, bridges at an angle) only approximate what is meant. A
# polygon circle's flats lie inside the circle by R(1 - cos(pi/n)), and every vertex is snapped to the manufacturing
# grid. So a width, space or enclosure measured on an edge of a shape with angled edges, short of the limit by less
# than one grid step, is that approximation and not the design: it passes. Between edges of shapes drawn only along x
# and y it is measured exactly. The grid step is the coarsest grid the design is written on: 1 nm unless its GDS grid
# says otherwise (gds_grid.py).
GRID_UM = 0.001


def _manhattan(e: db.Edge) -> bool:
    """Whether an edge runs along x or y."""
    return e.p1.x == e.p2.x or e.p1.y == e.p2.y


def _rounding(pairs, limit: int, dbu: float, rule: dict, *regions: db.Region) -> list:
    """Return the edge pairs that fail by more than the approximation of curved and rotated outlines.

    A pair short of `limit` by less than one grid step (the rule's "grid_um") passes when one of its edges is angled
    or lies on a shape of `regions` that has angled edges.
    """
    tol = rule.get('grid_um', GRID_UM) / dbu
    curved = None
    failing = []
    for pair in pairs:
        if pair.distance() < limit - tol:
            failing.append(pair)
            continue
        if not (_manhattan(pair.first) and _manhattan(pair.second)):
            continue
        if curved is None:
            curved = db.Region()
            for region in regions:
                curved += region.non_rectilinear()
        touches_curved = any(not curved.interacting(db.Region(db.Box(e.p1, e.p2).enlarged(1, 1))).is_empty()
                             for e in (pair.first, pair.second))
        if not touches_curved:
            failing.append(pair)
    return failing


def _jj_zones(regions: dict, key: str, reach_um: float, dbu: float) -> db.Region:
    """Return where a rule with waive(D, d) is waived next to a junction.

    Around each shape of the device layer D (a finger junction's device polygon, or a gap of an array junction) the
    zone reaches d um (the rule's "waive_um", a deck value) past its ends, and above and below its end on the gap side
    (the finger, or the gap's own height).
    """
    reach = round(reach_um / dbu)
    zones = db.Region()
    for device in _need(regions, key).each():
        box = device.bbox()
        tip = drc_dolan._tip(device, 'right')
        bottom, top = (tip[1], tip[2]) if tip else (box.bottom, box.top)
        zones.insert(db.Box(box.left - reach, bottom - reach, box.right + reach, top + reach))
    return zones.merged()


def _waived(found: list, regions: dict, rule: dict, dbu: float) -> list:
    """Drop the findings that lie wholly inside the junction waiver zones of the rule's "waive" layer."""
    if not rule.get('waive') or not found:
        return found
    zones = _jj_zones(regions, rule['waive'], rule['waive_um'], dbu)
    kept = []
    for finding in found:
        geometry = finding[0] if isinstance(finding, tuple) else finding
        if not (db.Region(geometry.bbox()) - zones).is_empty():
            kept.append(finding)
    return kept


def _width(regions, rule, dbu):
    layer, value = _need(regions, rule['layer']), rule['value']
    limit = _dbu(value, dbu)
    found = []
    if rule['op'] in ('>=', '=='):
        found = _rounding(layer.width_check(limit).each(), limit, dbu, rule, layer)
    if rule['op'] in ('<=', '=='):
        half = (limit + 1) // 2  # a part wider than the limit survives shrinking by half of it
        found += [(p, f'Wider than {value:g} um') for p in layer.sized(-half).sized(half).each()]
    return _waived(found, regions, rule, dbu)


def _space(regions, rule, dbu):
    """Check the space between shapes and across notches (the sides of one shape facing each other).

    This is the "minimum space and notch". "no_notch" measures only between shapes, as for an air bridge, whose two
    feet face each other across its crossover, which is no space.
    """
    layer, limit = _need(regions, rule['layer']), _dbu(rule['value'], dbu)
    if rule.get('no_notch'):
        pairs = layer.isolated_check(limit)
    else:
        pairs = layer.space_check(limit)
    return _waived(_rounding(pairs.each(), limit, dbu, rule, layer), regions, rule, dbu)


def _need2(regions: dict, rule: dict) -> db.Region:
    """Return the geometry of the rule's second layer."""
    return _need(regions, rule['layer2'])


def _separation(regions, rule, dbu):
    limit = _dbu(rule['value'], dbu)
    first, second = _need(regions, rule['layer']), _need2(regions, rule)
    return _rounding(first.separation_check(second, limit).each(), limit, dbu, rule, first, second)


def _enclosure(regions, rule, dbu):
    if rule['op'] == '==':
        return _enclosure_exact(regions, rule, dbu)
    inner, outer = _need(regions, rule['layer']), _need2(regions, rule)
    if rule.get('interacting'):  # only what touches or overlaps the outer layer is meant to be inside it
        inner = inner.interacting(outer)
    limit = _dbu(rule['value'], dbu)
    found = []
    if rule['value'] > 0:
        found = _rounding(inner.enclosed_check(outer, limit).each(), limit, dbu, rule, inner, outer)
    found += list((inner - outer).each())  # the part not covered at all is the worst violation
    return found


def _enclosure_exact(regions, rule, dbu):
    """Check that B reaches exactly the value beyond A all around.

    A grown by the value must be covered by B, and no whole side of A grown by a little more may be inside B. Other
    shapes may join B beyond that margin (an air bridge: the landing pads are the feet grown by the margin, and the
    crossover joins them), but not along a whole side, which would be a wider margin. "A little" is the rounding of the
    corners to the grid: a few database units for shapes along x and y, one grid step (the rule's "grid_um") for
    rotated ones.
    """
    inner, outer = _need(regions, rule['layer']), _need2(regions, rule)
    v, b = _dbu(rule['value'], dbu), rule['layer2']
    found = []
    rotated_tol = max(int(drc_bridge.TOL), round(rule.get('grid_um', GRID_UM) / dbu))
    for part, t in ((inner.rectilinear(), int(drc_bridge.TOL)), (inner.non_rectilinear(), rotated_tol)):
        h = (t + 1) // 2  # a shortfall thinner than t is the rounding
        # The markers are the shapes of A that fail, never a zone sized by the rule's value: A grown by v (or the band
        # of it B leaves uncovered) would give the value away to anyone who sees the marker (the assistant, a saved
        # result), which the DRC service exists to prevent.
        for p in part.each():
            if not (db.Region(p).sized(v) - outer).sized(-h).sized(h).is_empty():
                found.append((p, f'Not enclosed by {b} with a margin of {rule["value"]:g} um all around'))
        for p in part.each():
            # A side just past the margin that B covers, apart from its ends. Short edges are a corner's sliver.
            for e in db.Region(p).sized(v + t).edges().each():
                if e.length() > 8 * t and db.Edges(e).inside_part(outer).length() >= e.length() - 4 * t:
                    found.append((p, f'{b} reaches more than {rule["value"]:g} um beyond a whole side'))
                    break
    return found


def _size(regions, rule, dbu):
    short_side, long_side = sorted((_dbu(rule['value'], dbu), _dbu(rule['value2'], dbu)))
    op, wrong = rule['op'], []
    for p in _need(regions, rule['layer']).each():
        box = p.bbox()
        dims = sorted((box.width(), box.height()))
        if op == '==':
            # Within a database unit.
            if not p.is_box() or abs(dims[0] - short_side) > 1 or abs(dims[1] - long_side) > 1:
                wrong.append(p)
        elif _off(dims[0], short_side, op) or _off(dims[1], long_side, op):
            v1, v2 = sorted((rule['value'], rule['value2']))
            wrong.append((p, f'Size {dims[0] * dbu:.3g} x {dims[1] * dbu:.3g} um is not {op} {v1:g} x {v2:g} um'))
    return wrong


def _by_area(region: db.Region, rule: dict, dbu: float, what: str) -> list:
    """Return the shapes whose area fails the rule's op. ">=" keeps KLayout's own filter (shapes below the limit)."""
    limit = rule['value'] / (dbu * dbu)
    if rule['op'] == '>=':
        return list(region.with_area(0, int(limit), False).each())
    low, high = int(limit), math.ceil(limit)
    found = []
    for p in region.each():
        if (p.area() > high) or (rule['op'] == '==' and p.area() < low):
            area_um2 = p.area() * dbu * dbu
            found.append((p, f'{what} {area_um2:.3g} um2 is {_word(p.area(), limit)} {rule["value"]:g} um2'))
    return found


def _hole_area(regions, rule, dbu):
    return _by_area(_need(regions, rule['layer']).holes(), rule, dbu, 'Hole area')


def _overlap(regions, rule):
    """Return where the rule's two layers overlap."""
    return _need(regions, rule['layer']) & _need2(regions, rule)


def _overlap_width(regions, rule, dbu):
    return list(_overlap(regions, rule).width_check(_dbu(rule['value'], dbu)).each())


def _overlap_area(regions, rule, dbu):
    return _by_area(_overlap(regions, rule), rule, dbu, 'Overlap area')


def _separation_free(regions, rule, dbu):
    v = _dbu(rule['value'], dbu)
    other = _need2(regions, rule)
    found = []
    for shape in _need(regions, rule['layer']).each():
        zone = db.Region(shape)
        near = other.interacting(zone.sized(v))
        if near.is_empty():
            continue
        unconnected = near - near.interacting(zone)  # what the shape touches is a connection
        found += list(zone.separation_check(unconnected, v).each())
    return found


def _overlap_past_edge(regions, rule, dbu):
    inner = _need2(regions, rule).sized(-_dbu(rule['value'], dbu))
    metal = _need2(regions, rule)
    found = []
    for shape in _need(regions, rule['layer']).each():
        zone = db.Region(shape)
        overlap = zone & metal
        if not overlap.is_empty() and (zone & inner).is_empty():
            found += list(overlap.each())
    return found


def _overlap_exact(regions, rule, dbu):
    v = _dbu(rule['value'], dbu)
    found = []
    for overlap in _overlap(regions, rule).each():
        box = overlap.bbox()
        if abs(box.width() - v) > 1 and abs(box.height() - v) > 1:
            found.append(overlap)
    return found


def _weighted_area(regions, rule, dbu):
    first, second = _need(regions, rule['layer']), _need2(regions, rule)
    um2 = dbu * dbu
    metric = first.area() * um2 / rule['divisors'][0] + second.area() * um2 / rule['divisors'][1]
    if metric <= rule['value']:
        return []
    return [(db.Polygon((first + second).bbox()), f'Weighted area {metric:.3g} is above {rule["value"]:g}')]


def _entirely_inside(regions, rule, dbu):
    other = _need2(regions, rule)
    return [s for s in _need(regions, rule['layer']).each() if (db.Region(s) - other).is_empty()]


def _distance(a: tuple, b: tuple) -> float:
    """Return the distance between two (x, y) points."""
    return math.hypot(a[0] - b[0], a[1] - b[1])


def _is_rectangle(p: db.Polygon, tol: float) -> bool:
    """Whether a polygon is a rectangle at any angle.

    It needs four corners, equal opposite sides and equal diagonals, within `tol` (the grid rounding of a rotated
    rectangle's corners).
    """
    if p.holes():
        return False
    pts = [(q.x, q.y) for q in p.each_point_hull()]
    if len(pts) != 4:
        return False
    sides = [_distance(pts[i], pts[(i + 1) % 4]) for i in range(4)]
    return (abs(sides[0] - sides[2]) <= tol and abs(sides[1] - sides[3]) <= tol
            and abs(_distance(pts[0], pts[2]) - _distance(pts[1], pts[3])) <= tol)


def _rectangle(regions, rule, dbu):
    shapes = _need(regions, rule['layer']).each()
    if rule.get('rotated'):
        return [(p, 'Not a rectangle') for p in shapes if not _is_rectangle(p, drc_bridge.TOL)]
    return [p for p in shapes if not p.is_box()]


def _centered(regions, rule, dbu):
    box = _need(regions, rule['layer']).bbox()
    if box.empty():
        return []
    if abs(box.left + box.right) <= 1 and abs(box.bottom + box.top) <= 1:  # within half a database unit
        return []
    return [db.Polygon(box)]


def _corner_box(ref: db.Region, rule: dict, dbu: float, corner: str) -> db.Box:
    """Return the value x value2 keep-out box in one corner of the reference layer's bounding box."""
    box = ref.bbox()
    width, height = _dbu(rule['value'], dbu), _dbu(rule['value2'], dbu)
    left = box.left if corner.endswith('left') else box.right - width
    bottom = box.top - height if corner.startswith('upper') else box.bottom
    return db.Box(left, bottom, left + width, bottom + height)


def _corner_keepout(regions, rule, dbu):
    ref = _need(regions, rule['layer'])
    corners = CORNERS if rule['corner'] == 'all' else (rule['corner'],)
    found = []
    for corner in corners:
        # The shapes that reach into the keep-out box, whole: the part inside it would draw the box's edge, whose
        # place is the rule's value.
        found += list(_need2(regions, rule).overlapping(db.Region(_corner_box(ref, rule, dbu, corner))).each())
    return found


def _min_angle(regions, rule, dbu):
    """Find corners whose angle inside the material is below the limit.

    KLayout keeps hulls clockwise and holes counter-clockwise, so the material is always on the right of an edge. A
    right turn is a convex corner of the material (interior angle = 180 - turn). A left turn is a concave one (over
    180 degrees, never acute).
    """
    found = []
    for poly in _need(regions, rule['layer']).each():
        for contour in range(poly.holes() + 1):
            pts = list(poly.each_point_hull() if contour == 0 else poly.each_point_hole(contour - 1))
            for i, b in enumerate(pts):
                a, c = pts[i - 1], pts[(i + 1) % len(pts)]
                ux, uy, vx, vy = b.x - a.x, b.y - a.y, c.x - b.x, c.y - b.y
                cross = ux * vy - uy * vx
                if cross >= 0:
                    continue
                angle = 180.0 - math.degrees(math.atan2(-cross, ux * vx + uy * vy))
                if angle < rule['value'] - ANGLE_TOL:
                    # A small wedge at the corner shows where it is.
                    reach = min(math.hypot(ux, uy), math.hypot(vx, vy), 2.0 / dbu)
                    tip_a = db.Point(round(b.x - ux / math.hypot(ux, uy) * reach),
                                     round(b.y - uy / math.hypot(ux, uy) * reach))
                    tip_c = db.Point(round(b.x + vx / math.hypot(vx, vy) * reach),
                                     round(b.y + vy / math.hypot(vx, vy) * reach))
                    found.append((db.Polygon([b, tip_a, tip_c]),
                                  f'Acute angle {angle:.3g} degrees (at least {rule["value"]:g} needed)'))
    return found


def _diameter(regions, rule, dbu):
    """Check each shape as a circle (or a polygon approximating one): its two farthest corners are this far apart."""
    target = rule['value'] / dbu
    found = []
    for p in _need(regions, rule['layer']).each():
        pts = [(q.x, q.y) for q in p.each_point_hull()]
        diameter = max((((x1 - x2) ** 2 + (y1 - y2) ** 2) ** 0.5 for x1, y1 in pts for x2, y2 in pts), default=0)
        if _off(diameter, target, rule['op'], 1):
            if rule['op'] == '==':
                relation = 'not'
            else:
                relation = _word(diameter, target)
            found.append((p, f'Diameter {diameter * dbu:.3g} um is {relation} {rule["value"]:g} um'))
    return found


def _length(regions, rule, dbu):
    """Compare the longer side of each shape's bounding box with the value (width is the 'width' kind)."""
    need = _dbu(rule['value'], dbu)
    tol = 1 if rule['op'] == '==' else 0
    found = []
    for p in _need(regions, rule['layer']).each():
        longer = max(p.bbox().width(), p.bbox().height())
        if _off(longer, need, rule['op'], tol):
            found.append((p, f'Length {longer * dbu:.3g} um is {_word(longer, need)} {rule["value"]:g} um'))
    return found


def _overlap_vertex_count(regions, rule, dbu):
    """Compare the corners of each overlap of the two layers with the value."""
    want = int(rule['value'])
    found = []
    for p in _overlap(regions, rule).each():
        corners = p.num_points_hull()
        if _off(corners, want, rule['op']):
            found.append((p, f'The overlap has {corners} corners ({rule["op"]} {want} expected)'))
    return found


def _total_area(regions, rule, dbu):
    """Compare the layer's area over the whole cell with the value (um2)."""
    region = _need(regions, rule['layer'])
    area_um2 = region.area() * dbu * dbu
    if not _off(area_um2, rule['value'], rule['op']):
        return []
    relation = 'above' if rule['op'] == '<=' else 'below'
    return [(db.Polygon(region.bbox()), f'Total area {area_um2:.6g} um2 is {relation} {rule["value"]:g} um2')]


def _empty(regions, rule, dbu):
    """Report every shape on a layer where nothing may be drawn."""
    return [(p, 'Nothing may be drawn on this layer') for p in _need(regions, rule['layer']).each()]


def _x_width(regions, rule, dbu):
    """Compare the extent along x of each shape's bounding box with the value, such as a Dolan junction gap."""
    need = _dbu(rule['value'], dbu)
    tol = 1 if rule['op'] == '==' else 0
    found = []
    for p in _need(regions, rule['layer']).each():
        extent = p.bbox().width()
        if _off(extent, need, rule['op'], tol):
            found.append((p, f'Width along x {extent * dbu:.3g} um is {_word(extent, need)} {rule["value"]:g} um'))
    return found


def _interact_inset(regions, rule, dbu):
    """Check that every shape touches or overlaps the second layer shrunk by the value.

    An example is a pad that must reach into the chip edge shrunk by the deck's value.
    """
    layer = _need(regions, rule['layer'])
    inner = _need2(regions, rule).sized(-_dbu(rule['value'], dbu))
    return list((layer - layer.interacting(inner)).each())


def _edge_clearance(regions, rule, dbu):
    """Check that no shape comes within the value of the boundary of the second layer, inside or outside it."""
    v = _dbu(rule['value'], dbu)
    other = _need2(regions, rule)
    # The shapes that come too near, whole: their part inside the band would draw the band, whose width is the value.
    return list(_need(regions, rule['layer']).overlapping(other.sized(v) - other.sized(-v)).each())


def _area(regions, rule, dbu):
    return _by_area(_need(regions, rule['layer']), rule, dbu, 'Area')


def _no_overlap(regions, rule, dbu):
    return list(_overlap(regions, rule).each())


def _grid(regions, rule, dbu):
    step = _dbu(rule['value'], dbu)
    return list(_need(regions, rule['layer']).grid_check(step, step).each())


_CHECKS: dict[str, Callable] = {
    'width': _width,
    'space': _space,
    'separation': _separation,
    'enclosure': _enclosure,
    'area': _area,
    'no_overlap': _no_overlap,
    'grid': _grid,
    'rectangle': _rectangle,
    'size': _size,
    'min_angle': _min_angle,
    'diameter': _diameter,
    'length': _length,
    'x_width': _x_width,
    'overlap_vertex_count': _overlap_vertex_count,
    'total_area': _total_area,
    'empty': _empty,
    'interact_inset': _interact_inset,
    'edge_clearance': _edge_clearance,
    'bridge': drc_bridge.bridge,
    'entirely_inside': _entirely_inside,
    'separation_free': _separation_free,
    'overlap_past_edge': _overlap_past_edge,
    'overlap_exact': _overlap_exact,
    'weighted_area': _weighted_area,
    'dolan_finger': drc_dolan.dolan_finger,
    'dolan_array': drc_dolan.dolan_array,
    'vertex_count': drc_dolan.vertex_count,
    'hole_area': _hole_area,
    'overlap_width': _overlap_width,
    'overlap_area': _overlap_area,
    'centered': _centered,
    'corner_keepout': _corner_keepout,
}

# What an edge-pair finding of each kind measured, for its message.
_EDGE_PAIR_LABELS = {'width': 'Width', 'space': 'Spacing', 'separation': 'Spacing', 'enclosure': 'Enclosure',
                     'separation_free': 'Spacing', 'overlap_width': 'Overlap width'}
_AREA_LABELS = {'area': 'Area', 'hole_area': 'Hole area', 'overlap_area': 'Overlap area'}


def _message(rule: dict, geom, dbu: float) -> str:
    """Return the message of a finding whose check did not word its own."""
    kind, v = rule['kind'], rule['value'] or 0
    if isinstance(geom, db.EdgePair):
        if kind == 'grid':
            return f'Corner is off the {v:g} um grid'
        if kind in _EDGE_PAIR_LABELS:
            measured = geom.distance() * dbu
            return f'{_EDGE_PAIR_LABELS[kind]} {measured:.3g} um is below {v:g} um'
        return rule['name']
    if kind == 'interact_inset':
        return f'Does not reach the area inside {rule["layer2"]} less {v:g} um'
    if kind == 'edge_clearance':
        return f'Within {v:g} um of the boundary of {rule["layer2"]}'
    if kind == 'entirely_inside':
        return f'Shape on {rule["layer"]} lies entirely inside {rule["layer2"]}: a bridge to nowhere?'
    if kind == 'overlap_past_edge':
        return f'Overlap reaches less than {v:g} um past the edge of {rule["layer2"]}'
    if kind == 'overlap_exact':
        return f'Overlap is not exactly {v:g} um'
    if kind == 'size':
        box = geom.bbox()
        return f'Size {box.width() * dbu:.3g} x {box.height() * dbu:.3g} um is not {v:g} x {rule["value2"]:g} um'
    if kind == 'rectangle':
        return f'A shape on {rule["layer"]} is not an orthogonal rectangle'
    if kind == 'centered':
        center = geom.bbox().center()
        return f'Centered at ({center.x * dbu:.3g}, {center.y * dbu:.3g}) um, not (0, 0)'
    if kind == 'corner_keepout':
        return f'Shape on {rule["layer2"]} inside the {v:g} x {rule["value2"]:g} um corner of {rule["layer"]}'
    if kind in _AREA_LABELS:
        return f'{_AREA_LABELS[kind]} {geom.area() * dbu * dbu:.3g} um2 is below {v:g} um2'
    if kind == 'enclosure':
        return f'Not covered by layer {rule["layer2"]}'
    if kind == 'no_overlap':
        return f'Layers {rule["layer"]} and {rule["layer2"]} overlap'
    return rule['name']


def _marker(rule: dict, geom, dbu: float, scale: float, offset=(0.0, 0.0)) -> dict:
    """Turn one finding into a marker in the caller's units: rule, message, outline, the pair's edges and the box."""
    text = None
    ox, oy = offset

    def at(x, y):
        """Convert database units to the caller's."""
        return [x * dbu * scale + ox, y * dbu * scale + oy]

    if isinstance(geom, tuple):  # a check that words its own message: (geometry, text)
        geom, text = geom
    if isinstance(geom, db.EdgePair):
        poly = geom.polygon(0)
        hull = [(p.x, p.y) for p in poly.each_point_hull()] if poly.num_points() >= 3 else []
        box = geom.bbox()
        if not hull:  # a degenerate pair (touching edges): show its box
            hull = [(box.left, box.bottom), (box.right, box.bottom), (box.right, box.top), (box.left, box.top)]
        edges = [[at(e.p1.x, e.p1.y), at(e.p2.x, e.p2.y)] for e in (geom.first, geom.second)]
    else:
        hull = [(p.x, p.y) for p in geom.each_point_hull()]
        box = geom.bbox()
        edges = []
    return {'rule': rule['id'], 'name': rule['name'], 'severity': rule['severity'], 'class': rule['class'],
            'kind': rule['kind'], 'message': text or _message(rule, geom, dbu), 'poly': [at(x, y) for x, y in hull],
            'edges': edges, 'bbox': [*at(box.left, box.bottom), *at(box.right, box.top)]}


def _named(key: str, names: dict[str, str]) -> str:
    """Return "Edge (900/0)" for "900/0" when the deck knows the layer, else the key."""
    return f'{names[key]} ({key})' if key in names else key


def _first_keys(layer: str) -> list[str]:
    """Return the layer keys of the part before any "-" of a layer expression."""
    return layer.split('-')[0].split(',')


def _without_excluded(regions: dict, rule: dict) -> tuple[dict, dict, str]:
    """Return regions, rule and key with the rule's "exclude" area taken out of its checked layer.

    The area of the "exclude" layers does not count for the rule. A rule that keeps metal back from the chip edge, for
    example, may leave out bondpads (on a pad purpose) and the ground plane (on a fill purpose). The checked layer less
    that area is checked under a key of its own, and the rule's other layer is not touched. It goes by area, not by
    whole shape: a layer's shapes are merged, so a pad and the line it feeds are one polygon, and leaving the polygon
    out would hide the line too. The key reads as words in a message and holds no "," or "-", which _need would split
    on.
    """
    layer_words = rule['layer'].replace(',', ' + ').replace('-', ' less ')
    key = f'{layer_words} without {rule["exclude"].replace(",", " + ")}'
    regions = {**regions, key: _need(regions, rule['layer']) - _need(regions, rule['exclude'])}
    return regions, {**rule, 'layer': key}, key


def check(regions: dict[str, db.Region], dbu: float, deck: Any, scale: float = 1.0,
          offset: tuple[float, float] = (0.0, 0.0), only: Callable[[dict], bool] | None = None,
          grid_um: float | None = None) -> dict:
    """Run every enabled rule of a deck on a set of regions.

    Parameters
    ----------
    regions : dict of str to klayout.db.Region
        Merged geometry per "layer/datatype" key, in database units.
    dbu : float
        The database unit, um.
    deck : Any
        A deck; it is validated here.
    scale : float
        Markers come back in `scale` x um: 1 for um, 1e-3 for a design in mm.
    offset : tuple of float
        Where the checked frame's origin sits in the caller's frame, in the markers' units.
    only : callable, optional
        Runs only the rules it accepts.
    grid_um : float, optional
        The coarsest grid step the geometry was snapped to, um: the allowance for curved and rotated outlines.
        ``GRID_UM`` (1 nm) when not given.

    Returns
    -------
    dict
        ``{'markers', 'rules': [{id, name, severity, class, count, skipped}], 'counts': {error, warning},
        'truncated', 'elapsed_s', 'deck', 'scale', 'offset'}``.
    """
    deck = validate_deck(deck)
    names = deck.get('layer_names', {})
    grid = grid_um or GRID_UM  # one grid step: the allowance for curved and rotated outlines
    started = time.perf_counter()
    markers: list[dict] = []
    summary = []
    counts = {'error': 0, 'warning': 0}
    truncated = False
    for rule in deck['rules']:
        if only is not None and not only(rule):
            continue
        entry = {'id': rule['id'], 'name': rule['name'], 'severity': rule['severity'], 'class': rule['class'],
                 'count': 0, 'skipped': None}
        summary.append(entry)
        if not rule['enabled']:
            entry['skipped'] = 'off'
            continue
        second = []
        if rule['layer2'] and rule['kind'] != 'corner_keepout':
            second = _first_keys(rule['layer2'])
        if rule['kind'] == 'manual':
            entry['skipped'] = 'checked by hand' + (f': {rule["note"]}' if rule['note'] else '')
            continue
        if rule['pending']:
            entry['skipped'] = 'value not entered yet'
            continue
        needs = rule['requires'].split(',') if rule['requires'] else []
        if needs and not any(regions.get(k) for k in needs):
            entry['skipped'] = f'only checked when there are shapes on {rule["requires"]}'
            continue
        first = _first_keys(rule['layer'])
        if rule.get('exclude'):
            # The extra region stays in `regions` for the later rules too; its key matches no real layer.
            regions, rule, key = _without_excluded(regions, rule)
            first = [key]
        absent = [] if any(regions.get(k) for k in first) else first
        if second and not any(regions.get(k) for k in second):
            absent += second
        if rule['kind'] in ('weighted_area', 'bridge') and (len(absent) < len(first) + len(second)):
            absent = []  # either layer alone is enough
        # An enclosure (>=) with its inner layer missing is a finding in itself unless the rule says to skip.
        if absent and (rule['kind'] != 'enclosure' or rule['op'] != '>=' or rule['if_absent'] == 'skip'):
            entry['skipped'] = f'no shapes on {", ".join(_named(k, names) for k in absent)}'
            continue
        found = _CHECKS[rule['kind']](regions, {**rule, 'grid_um': grid}, dbu)
        entry['count'] = len(found)
        counts[rule['severity']] += len(found)
        for geom in found:
            if len(markers) >= MAX_MARKERS:
                truncated = True
                break
            markers.append(_marker(rule, geom, dbu, scale, offset))
    return {'markers': markers, 'rules': summary, 'counts': counts, 'truncated': truncated,
            'elapsed_s': round(time.perf_counter() - started, 3), 'deck': deck['name'], 'scale': scale,
            'offset': list(offset)}


def check_submission(layout: db.Layout, cell: db.Cell, sub: dict, result: dict) -> None:
    """Run a deck's submission rules (see validate_submission) on a checked cell of a GDS and add them to `result`.

    A cell that places other cells is the submission's top: shapes drawn in it are reported (top_level), and the cells
    it places are the chips, whose names must match chip_name. A cell that places none is one chip, so its own name is
    checked. Every cell from the checked one down must match cell_name. Markers are in um.

    Parameters
    ----------
    layout, cell : klayout.db.Layout, klayout.db.Cell
        The layout and the checked cell.
    sub : dict
        The validated submission section.
    result : dict
        A result of `check`, changed in place.
    """
    dbu = layout.dbu

    def report(part: str, found: list) -> None:
        """Add one submission part as a rule with its findings."""
        spec = sub[part]
        rule = {'id': spec['code'], 'name': spec['code'], 'severity': spec['severity'], 'class': spec['class'],
                'kind': 'submission'}
        result['rules'].append({**{k: rule[k] for k in ('id', 'name', 'severity', 'class')}, 'count': len(found),
                                'skipped': None})
        result['counts'][spec['severity']] += len(found)
        result['markers'].extend(_marker(rule, item, dbu, 1.0) for item in found)

    insts = list(cell.each_inst())
    chips: dict[str, db.Box] = {}
    for inst in insts:
        chips[inst.cell.name] = chips.get(inst.cell.name, db.Box()) + inst.bbox()
    if 'top_level' in sub:
        found = []
        if insts:  # the submission's top: nothing but chip instances
            for layer_index in layout.layer_indexes():
                info = layout.get_info(layer_index)
                for shape in cell.shapes(layer_index).each():
                    if shape.is_polygon() or shape.is_box() or shape.is_path():
                        found.append((shape.polygon, f'A shape at the top level ({info.layer}/{info.datatype}): '
                                                     'the submission rules allow shapes only inside a chip; move it into a chip'))
        report('top_level', found)
    if 'chip_name' in sub:
        pattern = re.compile(sub['chip_name']['pattern'])
        named = chips if insts else {cell.name: cell.bbox()}
        report('chip_name', [(db.Polygon(box), f'Chip name "{name}" does not match the chip name pattern of the deck')
                             for name, box in named.items() if not pattern.fullmatch(name)])
    if 'cell_name' in sub:
        pattern = re.compile(sub['cell_name']['pattern'])
        cells = [cell] + [layout.cell(ci) for ci in cell.called_cells()]
        found = []
        for c in cells:
            if pattern.fullmatch(c.name):
                continue
            box = c.bbox() if not c.bbox().empty() else db.Box(0, 0, 1, 1)
            found.append((db.Polygon(box), f'Cell name "{c.name}" is not allowed'))
        report('cell_name', found)


def _moved(marker: dict, trans: db.DCplxTrans) -> dict:
    """Carry a marker (um) from a chip's own frame into the checked cell's."""

    def moved_point(point):
        q = trans * db.DPoint(*point)
        return [q.x, q.y]

    poly = [moved_point(p) for p in marker['poly']]
    edges = [[moved_point(a), moved_point(b)] for a, b in marker['edges']]
    box = trans * db.DBox(*marker['bbox'])
    return {**marker, 'poly': poly, 'edges': edges, 'bbox': [box.left, box.bottom, box.right, box.top]}


def _merge(results: list[dict], deck: dict, started: float) -> dict:
    """Combine several runs of `check` (chips, stacks) into one answer.

    Per rule the counts are added up. A rule is skipped only when it was skipped everywhere, with the first reason.
    """
    rules: dict[str, dict] = {}
    for res in results:
        for r in res['rules']:
            have = rules.get(r['id'])
            if have is None:
                rules[r['id']] = dict(r)
            elif r['skipped'] is None:
                have['count'] += r['count']
                have['skipped'] = None
    counts = {'error': 0, 'warning': 0}
    for r in rules.values():
        if r['skipped'] is None:
            counts[r['severity']] += r['count']
    markers = [m for res in results for m in res['markers']]
    truncated = len(markers) > MAX_MARKERS or any(res['truncated'] for res in results)
    order = {r['id']: n for n, r in enumerate(deck['rules'])}
    return {'markers': markers[:MAX_MARKERS], 'rules': sorted(rules.values(), key=lambda r: order.get(r['id'], 0)),
            'counts': counts, 'truncated': truncated, 'elapsed_s': round(time.perf_counter() - started, 3),
            'deck': deck['name'], 'scale': 1.0, 'offset': [0.0, 0.0]}


def _stacks(placed: list) -> list[list[int]]:
    """Group placed chips whose bounding boxes overlap (union-find), as lists of indexes into `placed`."""
    boxes = [chip.bbox().transformed(t) for t, chip in placed]
    group = list(range(len(placed)))

    def find(i):
        return i if group[i] == i else find(group[i])

    for i in range(len(placed)):
        for j in range(i):
            common = boxes[i] & boxes[j]
            if not common.empty() and common.area() > 0:
                group[find(i)] = find(j)
    stacks: dict[int, list[int]] = {}
    for i in range(len(placed)):
        stacks.setdefault(find(i), []).append(i)
    return list(stacks.values())


def check_cell(layout: db.Layout, cell: db.Cell, deck: Any) -> dict:
    """Check a cell of a GDS against a deck, including the deck's submission rules, with markers in um in its frame.

    With a "submission" section, a cell that places other cells is the submission's top and the cells it places are
    the chips (as check_submission reads it). When the deck has a submission section, the layer rules run on each chip
    in its own frame and chips do not see one another. Rules that read layers of both tiers (opposite(), or a layer of each tier) need the two chips of a
    flip-chip stack together, so they run on each group of placed chips that overlap, in the top's frame (a chip on its
    own is its own group). Shapes drawn in the top itself are not checked by the layer rules; the submission rules
    report them. Any other cell is checked as one piece, with everything below it flattened.
    """
    deck = validate_deck(deck)
    started = time.perf_counter()
    insts = list(cell.each_inst()) if deck.get('submission') else []
    layers: set[str] = set()
    if not insts:
        regions = regions_of_cell(layout, cell)
        result = check(regions, layout.dbu, deck)
        layers.update(regions)
    else:
        runs, per_cell = [], {}
        placed = []  # (transformation of one instance array member, cell)
        for inst in insts:
            for t in inst.cell_inst.each_cplx_trans():
                placed.append((t, inst.cell))
        for trans, chip in placed:
            if chip.cell_index() not in per_cell:
                regions = regions_of_cell(layout, chip)
                layers.update(regions)
                per_cell[chip.cell_index()] = (regions, check(regions, layout.dbu, deck, only=lambda r: not r['stack']))
            res = per_cell[chip.cell_index()][1]
            dtrans = db.DCplxTrans(trans.mag, trans.angle, trans.is_mirror(), trans.disp.x * layout.dbu,
                                   trans.disp.y * layout.dbu)
            runs.append({**res, 'markers': [_moved(m, dtrans) for m in res['markers']]})
        if any(r['stack'] for r in deck['rules']):
            for members in _stacks(placed):
                regions: dict[str, db.Region] = {}
                for i in members:
                    t, chip = placed[i]
                    for key, region in per_cell[chip.cell_index()][0].items():
                        regions[key] = (regions.get(key) or db.Region()) + region.transformed(t)
                regions = {k: r.merged() for k, r in regions.items()}
                runs.append(check(regions, layout.dbu, deck, only=lambda r: r['stack']))
        result = _merge(runs, deck, started)
    if deck.get('submission'):
        check_submission(layout, cell, deck['submission'], result)
    result['layers'] = sorted_layers(layers)
    result['cell'] = cell.name
    return result


# ---------------------------------------------------------------------- region sources
def regions_of_cell(layout: db.Layout, cell: db.Cell) -> dict[str, db.Region]:
    """Return the merged geometry per "layer/datatype" of a cell and everything below it."""
    regions: dict[str, db.Region] = {}
    for layer_index in layout.layer_indexes():
        info = layout.get_info(layer_index)
        region = db.Region(cell.begin_shapes_rec(layer_index)).merged()
        if not region.is_empty():
            regions[f'{info.layer}/{info.datatype}'] = region
    return regions


def _polygon_region(polygons: list, factor: float, dbu: float) -> db.Region:
    """Convert [polygon][ring][point] in design units to a Region in database units."""
    region = db.Region()
    k = factor / dbu
    for poly in polygons or []:
        if not poly or len(poly[0]) < 3:
            continue
        shape = db.Polygon([db.Point(int(round(x * k)), int(round(y * k))) for x, y in poly[0]])
        for ring in poly[1:]:
            if len(ring) >= 3:
                shape.insert_hole([db.Point(int(round(x * k)), int(round(y * k))) for x, y in ring])
        region.insert(shape)
    return region


def design_unit_um(design: dict) -> float:
    """Return the micrometers per unit of a design's coordinates, or raise DrcError for an unknown unit."""
    units = design.get('units') or 'mm'
    if units not in UNIT_UM:
        raise DrcError(f'The design is in "{units}" - expected one of {", ".join(UNIT_UM)}.')
    return UNIT_UM[units]


def sorted_layers(regions: dict) -> list[str]:
    """Return the "layer/datatype" keys in numeric order."""
    return sorted(regions, key=lambda k: tuple(int(x) for x in k.split('/')))


def regions_of_design(design: dict, dbu: float = 0.001) -> tuple[dict[str, db.Region], float]:
    """Read a built Design-tab layout (the design JSON of geometry_export) as regions.

    Helper shapes (junctions, airbridges...) are skipped.

    Returns
    -------
    regions : dict of str to klayout.db.Region
        "n/0" is the metal of design layer n (shapes and ground plane), "n/1" its cut-outs.
    scale : float
        The factor from um to the design's own units, so markers can be drawn where the design is.
    """
    factor = design_unit_um(design)
    metal: dict[int, db.Region] = {}
    cut: dict[int, db.Region] = {}
    for shape in design.get('shapes', []):
        if shape.get('helper') or not shape.get('polygons'):
            continue
        target = cut if shape.get('subtract') else metal
        target.setdefault(int(shape['layer']), db.Region()).insert(_polygon_region(shape['polygons'], factor, dbu))
    for ground in design.get('ground', []):
        metal.setdefault(int(ground['layer']), db.Region()).insert(_polygon_region(ground['polygons'], factor, dbu))
    regions = {f'{n}/0': r.merged() for n, r in metal.items() if not r.is_empty()}
    regions.update({f'{n}/1': r.merged() for n, r in cut.items() if not r.is_empty()})
    return regions, 1.0 / factor


def check_design(design: dict, deck: Any, work_dir: str | Path | None = None) -> dict:
    """Check a built Design-tab layout.

    A deck with a design_map (a foundry's: its layers) is checked through a GDS written on that
    foundry's layers (drc_design, in `work_dir`). Any other deck reads the generic n/0 metal and n/1 cut-outs.
    """
    deck = validate_deck(deck)
    if deck.get('design_map'):
        from backend.services import drc_design
        return drc_design.check_design(design, deck, work_dir)
    regions, scale = regions_of_design(design)
    result = check(regions, 0.001, deck, scale)
    result['layers'] = sorted_layers(regions)
    result['unit'] = design.get('units') or 'mm'
    return result
