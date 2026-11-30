"""The Component Builder's definition of a component, and its evaluation to geometry.

A definition is plain JSON, kept as ``<Name>.sketch.json``. Everything in it that is a number may also be a formula
over the parameters and over other points' coordinates (``p3x``, ``p3y``), so a side, a corner or a gap can be tied to
a parameter or to another feature::

    {
      "version": 1, "name": "MyLaunchpad", "description": "...",
      "settings": {"arc_resolution": 8, "circle_segments": 64},
      "params": [{"name": "pad_width", "value": 80, "unit": "um", "exposed": true, "label": "Pad width"}],
      "shapes": [
        {"id": "s1", "name": "launch_pad", "kind": "polygon", "layer": "metal",
         "points": [{"id": "p1", "x": "0", "y": "pad_width/2", "fillet": "5", "chamfer": "0"}, ...]},
        {"id": "s2", "name": "hole", "kind": "circle", "layer": "gap", "cx": "0", "cy": "0", "r": "10"},
        {"id": "s3", "name": "trace", "kind": "path", "layer": "metal", "width": "10", "points": [...]},
        {"id": "s4", "name": "neck", "kind": "bridge", "layer": "metal", "a": "s2", "b": "s5", "style": "arc", "curve": "concave",
         "radius": "30", "angle": "60", "angle_b": "60", "tension": "1"}
      ],
      "pins": [{"name": "tie", "x": "lead_length", "y": "0", "angle": "0", "width": "trace_width"}],
      "constraints": [{"id": "k1", "type": "horizontal", "a": "p1", "b": "p2"}]
    }

An attachment (``kind: "attach"``) is a part each placed copy of the component can have on any of several sides, such
as the claw of a cross qubit on one or more of its four arms. Its shapes (``of``) and pins are drawn once, where the
first side is. Every other side is that drawing flipped across the horizontal (``mirror: "x"``) or vertical (``"y"``)
line through (``cx``, ``cy``), turned by ``angle`` degrees about that point and moved by (``dx``, ``dy``). Which sides
have it is an option of the generated component (``option``, for example ``claw_sides = "east,north"``), defaulting to
the sides marked ``on``. Each copy's pins are named after its side, ``<pin>_<side>`` when the attachment has several
pins::

    {"id": "s5", "name": "claw", "kind": "attach", "of": ["s3", "s4"], "pins": ["a"], "option": "claw_sides",
     "own": ["claw_length"],
     "sites": [{"name": "east", "on": true},
               {"name": "north", "angle": "90", "cx": "0", "cy": "0", "dx": "0", "dy": "0", "mirror": "none", "on": false,
                "values": {"claw_length": 40}}]}

``own`` lists parameters each side has a value of its own for, such as the claw's length on each arm. The first side
uses the parameter itself, every other side its number in ``values``, or the parameter's value when it has none. Each
side's copy is the drawing made with its values, then turned. The generated component has an option
``<parameter>_<side>`` for each side instead of the parameter.

A boolean (``kind: "boolean"``) combines shapes drawn before it into one. ``op`` is ``union`` (all of ``a`` and
``b``), ``subtract`` (``a`` not ``b``), ``intersect`` (where ``a`` and ``b`` overlap) or ``xor`` (``a`` or ``b``, not
both), and each side is the union of its shapes. The operands stay in the definition, editable, but only the result is
drawn. It is on the layer of its first ``a`` shape, and may itself be an operand of a later boolean::

    {"id": "s6", "name": "etch", "kind": "boolean", "op": "subtract", "a": ["s1"], "b": ["s2", "s3"],
     "rounds": [{"at": "p5", "r": "10"}]}

``rounds`` round corners of the result, each at a corner of one of its shapes (``at``). A junction where two shapes meet
is filled in with radius ``r`` and a corner sticking out is rounded off. The shapes' own fillets cannot do that, since
they round each shape before it is combined.

Lengths are micrometers. A constraint does not add equations to solve: it replaces the formula of one coordinate of
the dependent point ``b`` with a formula of ``a``. For example horizontal gives ``b.y = a.y``, symmetric
``b.x = 2c - a.x``, distance ``b.x = a.x + d`` and length ``b = a + L(cos, sin)``. A point is therefore either free,
with its own formula, or driven, and dragging a driven point moves whatever drives it (see
frontend/src/sketch/solve.js). That keeps every sketch evaluable in one ordered pass and makes the generated class a
straight list of assignments.

A component sits on one chip, which one being the Design tab's business, or spans both chips of a flip-chip stack
(``"flip_chip": true``). Such a part, an alignment mark or a pad that couples across the gap, has shapes on both chips:
``metal`` and ``gap`` on the chip the component is placed on, ``facing_metal`` and ``facing_gap`` on the chip facing it
across the gap (the flip chip above a face-up chip, the chip below a flip chip). Everything is drawn in the frame of
the chip it is placed on, the facing shapes where they are opposite it as seen through the flip chip. The generated
component then has an option ``chip_face``: 'own' by default, for its own chip's shapes and pins, or 'facing', for the
facing chip's shapes mirrored into that chip's own frame. It also lists itself in ``QUDES_FACING``, and a stack in the
Design tab places the 'facing' copy on the facing chip itself (layout/facing.py).
"""
from __future__ import annotations

import builtins
import keyword
import math
import re
from dataclasses import dataclass, field
from typing import Any

from backend.services.sketch import corners
from backend.services.sketch.expr import POINT_VAR, RESERVED, Expr, ExprError, parse

SCHEMA_VERSION = 1
KINDS = ('polygon', 'circle', 'path', 'bridge', 'repeat', 'attach', 'boolean')
BOOLEAN_OPS = ('union', 'subtract', 'intersect', 'xor')  # a or b, a not b, a and b, a or b but not both
SITE_FIELDS = ('angle', 'cx', 'cy', 'dx', 'dy')  # the formulas of an attachment's side: turn (degrees) about (cx, cy), move
MIRRORS = ('none', 'x', 'y')
MAX_SITES = 64
REPEAT_FIELDS = ('count', 'dx', 'dy')  # the formulas of a repeat: how many (the shape itself is the first), the step (um)
MAX_COPIES = 1000
BRIDGE_STYLES = ('straight', 'arc', 'spline')
BRIDGE_FIELDS = ('radius', 'angle', 'angle_b', 'tension')  # the formulas of a bridge (units: um, degrees, degrees, plain)
LAYERS = ('metal', 'gap', 'helper', 'facing_metal', 'facing_gap')
FACING = 'facing_'  # the prefix of the layers of the chip facing the one the component is on
FACE_OPTION = 'chip_face'  # the generated component's option: 'own' (its chip's shapes and pins) or 'facing'
CONSTRAINTS = ('horizontal', 'vertical', 'coincident', 'symmetric', 'distance', 'length', 'fixed')
UNITS = ('um', '')
# the tool the component is generated for: a Qiskit Metal class (default), a gdsfactory or a gdswell cell
TARGETS = ('metal', 'gdsfactory', 'gdswell')
_IDENT = re.compile(r'^[A-Za-z_][A-Za-z0-9_]*$')
# names the generated class uses itself
GENERATED_NAMES = frozenset({'p', 'U', 'math', 'draw', 'self', 'Dict', 'affine_transform', 'QComponent', 'RES', 'SEGMENTS', 'geoms', 'pts',
                             '_src', '_i', 'poly', 'line', 'pin', 'pin_line', 'chip_face'})
DEFAULT_SETTINGS = {'arc_resolution': 8, 'circle_segments': 64}


def has_facing(defn: dict) -> bool:
    """Whether the (normalized) definition has shapes on the facing chip."""
    return any(str(s.get('layer', '')).startswith(FACING) for s in defn.get('shapes') or [])


class SketchError(ValueError):
    """The definition is malformed (as opposed to a formula that cannot be evaluated, which is reported per item)."""


def is_identifier(name: str) -> bool:
    """Whether `name` is a Python identifier made of ASCII letters, digits and underscores, and not a keyword."""
    return bool(_IDENT.match(name)) and not keyword.iskeyword(name)


def check_name(name: Any, what: str, *, forbidden: frozenset[str] = frozenset(), variable: bool = True) -> str:
    """Check a name of the definition and return it.

    Parameters
    ----------
    name : object
        The name to check.
    what : str
        What it names, for the error message.
    forbidden : frozenset of str
        More names a variable may not take.
    variable : bool
        Whether the name becomes a Python variable in the generated class, as parameters and the class itself do. It
        must then not clash with the formula language, Python's builtins or the generated code. Shape and pin names
        are only strings.

    Raises
    ------
    SketchError
        When the name is not an identifier, starts with an underscore, or is reserved.
    """
    if not isinstance(name, str) or not is_identifier(name) or name.startswith('_'):
        raise SketchError(f'{what} "{name}" must be a name: letters, digits and underscores, starting with a letter')
    if variable and (name in forbidden or name in RESERVED or POINT_VAR.match(name) or hasattr(builtins, name)):
        raise SketchError(f'{what} "{name}" is reserved; pick another name')
    return name


def _expr_text(value: Any, default: str) -> str:
    """A number or formula as the text the definition keeps; `default` when it is missing or empty."""
    if value is None or value == '':
        return default
    if isinstance(value, bool):
        raise SketchError('A number or formula is needed')
    return str(value) if not isinstance(value, float) else repr(value)


def _attach(raw: dict, sname: str) -> dict:
    """The fields of an attachment (kind 'attach'), defaulted and checked on their own."""
    of = raw.get('of') or []
    if not isinstance(of, list) or not of or not all(isinstance(x, str) for x in of):
        raise SketchError(f'Attachment {sname}: it needs the shapes it is made of')
    pins = raw.get('pins') or []
    if not isinstance(pins, list) or not all(isinstance(x, str) for x in pins):
        raise SketchError(f'Attachment {sname}: pins must be a list of pin names')
    option = check_name(raw.get('option') or f'{sname}_sides', f'Attachment {sname}: the option', forbidden=GENERATED_NAMES)
    sites_in = raw.get('sites') or []
    if not isinstance(sites_in, list) or not sites_in:
        raise SketchError(f'Attachment {sname}: it needs at least one side')
    if len(sites_in) > MAX_SITES:
        raise SketchError(f'Attachment {sname}: at most {MAX_SITES} sides')
    sites, names = [], set()
    for i, raw_site in enumerate(sites_in):
        n = check_name(raw_site.get('name'), f'Attachment {sname}: side', variable=False)
        if n in names:
            raise SketchError(f'Attachment {sname}: two sides are named "{n}"')
        names.add(n)
        mirror = raw_site.get('mirror') or 'none'
        if mirror not in MIRRORS:
            raise SketchError(f'Attachment {sname}: side {n}: mirror must be "none", "x" or "y"')
        site = {'name': n, 'on': bool(raw_site.get('on', i == 0))}
        if raw_site.get('blocked'):
            # A side the component cannot have it on, because another part is there: offered grayed out, never built,
            # no options.
            if i == 0:
                raise SketchError(f'Attachment {sname}: side {n} is the one it is drawn at: it cannot be marked not '
                                  f'possible')
            site.update(blocked=True, on=False)
        if i == 0:  # the side the attachment is drawn at: as drawn
            site.update(dict.fromkeys(SITE_FIELDS, '0'), mirror='none')
        else:
            site.update({f: _expr_text(raw_site.get(f), '0') for f in SITE_FIELDS}, mirror=mirror)
            values = raw_site.get('values') or {}
            if not isinstance(values, dict):
                raise SketchError(f'Attachment {sname}: side {n}: values must map parameter names to numbers')
            site['values'] = {}
            for k, v in values.items():
                if isinstance(v, bool) or not isinstance(v, (int, float)) or not math.isfinite(v):
                    raise SketchError(f'Attachment {sname}: side {n}: the value of {k} must be a number')
                site['values'][str(k)] = float(v)
        sites.append(site)
    own = raw.get('own') or []
    if not isinstance(own, list) or not all(isinstance(x, str) for x in own):
        raise SketchError(f'Attachment {sname}: own must be a list of parameter names')
    return {'of': list(dict.fromkeys(of)), 'pins': list(dict.fromkeys(pins)), 'option': option, 'own': list(dict.fromkeys(own)),
            'sites': sites}


def for_code(defn: dict) -> dict:
    """The (normalized) definition as code is made from it.

    Each attachment's sides that are not possible are taken out of its `sites`, so they get no options and no
    geometry, and are listed in its `blocked`.
    """
    shapes = []
    for s in defn['shapes']:
        if s.get('kind') == 'attach':
            s = {**s, 'sites': [x for x in s['sites'] if not x.get('blocked')],
                 'blocked': [x['name'] for x in s['sites'] if x.get('blocked')]}
        shapes.append(s)
    return {**defn, 'shapes': shapes}


ATTACHABLE = ('polygon', 'path', 'circle', 'bridge', 'repeat', 'boolean')


def _check_attach(s: dict, earlier: dict) -> None:
    """The shapes of an attachment: drawn before it, of a kind that can be copied, whole (a connection with both its
    circles, a repeat with its shape)."""
    for sid in s['of']:
        src = earlier.get(sid)
        if src is None:
            raise SketchError(f'Attachment {s["name"]}: "{sid}" is not a shape drawn before it')
        if src['kind'] not in ATTACHABLE:
            raise SketchError(f'Attachment {s["name"]}: {src["name"]} is an attachment itself')
        if src['kind'] == 'bridge' and not {src['a'], src['b']} <= set(s['of']):
            raise SketchError(f'Attachment {s["name"]}: the connection {src["name"]} needs both its circles in the '
                              f'attachment')
        if src['kind'] == 'repeat' and src['of'] not in s['of']:
            raise SketchError(f'Attachment {s["name"]}: the repeat {src["name"]} needs the shape it repeats in the '
                              f'attachment')
        if src['kind'] == 'boolean' and not set(src['a'] + src['b']) <= set(s['of']):
            raise SketchError(f'Attachment {s["name"]}: the boolean {src["name"]} needs the shapes it combines in the '
                              f'attachment')
    s['layer'] = earlier[s['of'][0]]['layer']


def _built_on(s: dict) -> list[str]:
    """The ids of the shapes a shape is built on: a bridge's circles, a repeat's shape, a boolean's operands."""
    if s['kind'] == 'bridge':
        candidates = (s.get('a'), s.get('b'))
    elif s['kind'] == 'repeat':
        candidates = (s.get('of'),)
    elif s['kind'] == 'boolean':
        candidates = (*s['a'], *s['b'])
    else:
        candidates = ()
    return [x for x in candidates if x]


def _check_attach_names(out: dict, pin_names: set) -> None:
    """Across the definition: a shape or pin in one attachment at most, nothing outside an attachment built on its
    shapes, the options' names free, the copies' pin names free."""
    attaches = [s for s in out['shapes'] if s['kind'] == 'attach']
    if not attaches:
        return
    owner: dict[str, str] = {}
    pin_owner: dict[str, str] = {}
    for a in attaches:
        for sid in a['of']:
            if sid in owner:
                raise SketchError(f'Attachments {owner[sid]} and {a["name"]} share a shape')
            owner[sid] = a['name']
        for pn in a['pins']:
            if pn not in pin_names:
                raise SketchError(f'Attachment {a["name"]}: there is no pin "{pn}"')
            if pn in pin_owner:
                raise SketchError(f'Attachments {pin_owner[pn]} and {a["name"]} share the pin {pn}')
            pin_owner[pn] = a['name']
    for s in out['shapes']:
        if s['id'] in owner or s['kind'] == 'attach':
            continue
        used = _built_on(s)
        if any(u in owner for u in used):
            first = next(u for u in used if u in owner)
            raise SketchError(f'Shape {s["name"]} is built on a shape of the attachment {owner[first]}; '
                              'put it in the attachment too')
    params = {p['name'] for p in out['params']}
    options = set()
    taken = set(pin_names) - set(pin_owner)
    own_by: dict[str, str] = {}
    for a in attaches:
        if a['option'] in params or a['option'] in options:
            raise SketchError(f'Attachment {a["name"]}: the option {a["option"]} has the name of a parameter or '
                              f'another option')
        options.add(a['option'])
        # parameters of its own on each side: real parameters, in one attachment at most, their options' names free
        for q in a['own']:
            if q not in params:
                raise SketchError(f'Attachment {a["name"]}: there is no parameter "{q}" to have on each side')
            if q in own_by:
                raise SketchError(f'Attachments {own_by[q]} and {a["name"]} both have {q} on each side')
            own_by[q] = a['name']
        for site in a['sites']:
            for k in site.get('values', {}):
                if k not in a['own']:
                    raise SketchError(f'Attachment {a["name"]}: side {site["name"]} has a value for {k}, which is not '
                                      f'one of its own')
            for q in a['own']:
                opt = f'{q}_{site["name"]}'
                if opt in params or opt in options:
                    raise SketchError(f'Attachment {a["name"]}: the option {opt} (its {q} on side {site["name"]}) has '
                                      f'the name of a parameter or another option')
                options.add(opt)
        for name in attach_pin_names(a):
            if name in taken:
                raise SketchError(f'Attachment {a["name"]}: its pin {name} has the name of another pin')
            taken.add(name)


def _boolean(raw: dict, sname: str) -> dict:
    """The fields of a boolean (kind 'boolean'), defaulted and checked on their own."""
    op = raw.get('op') or 'union'
    if op not in BOOLEAN_OPS:
        raise SketchError(f'Boolean {sname}: op must be one of {", ".join(BOOLEAN_OPS)}')
    groups = {}
    for side in ('a', 'b'):
        ids = raw.get(side) or []
        if not isinstance(ids, list) or not all(isinstance(x, str) for x in ids):
            raise SketchError(f'Boolean {sname}: {side} must be a list of shape ids')
        groups[side] = list(dict.fromkeys(ids))
    if not groups['a']:
        raise SketchError(f'Boolean {sname}: it needs at least one shape in A')
    if set(groups['a']) & set(groups['b']):
        raise SketchError(f'Boolean {sname}: a shape is in both A and B')
    rounds, seen = [], set()
    for r in raw.get('rounds') or []:
        at = r.get('at') if isinstance(r, dict) else None
        if not isinstance(at, str) or at in seen:
            raise SketchError(f'Boolean {sname}: each rounded corner names a different corner (a point id)')
        seen.add(at)
        rounds.append({'at': at, 'r': _expr_text(r.get('r'), '10')})
    return {'op': op, **groups, 'rounds': rounds}


def boolean_points(s: dict, by_id: dict) -> set[str]:
    """The corners (point ids) of every shape a boolean combines, through the booleans inside it."""
    out: set[str] = set()
    for sid in s['a'] + s['b']:
        o = by_id[sid]
        out |= boolean_points(o, by_id) if o['kind'] == 'boolean' else {p['id'] for p in o.get('points') or []}
    return out


def _check_boolean(s: dict, earlier: dict) -> None:
    """The shapes a boolean combines: drawn before it, not attachments, a repeat with the shape it repeats."""
    ids = s['a'] + s['b']
    for sid in ids:
        src = earlier.get(sid)
        if src is None:
            raise SketchError(f'Boolean {s["name"]}: "{sid}" is not a shape drawn before it')
        if src['kind'] == 'attach':
            raise SketchError(f'Boolean {s["name"]}: {src["name"]} is an attachment; put the boolean in the attachment '
                              f'instead')
        if src['kind'] == 'repeat' and src['of'] not in ids:
            raise SketchError(f'Boolean {s["name"]}: the repeat {src["name"]} needs the shape it repeats in the '
                              f'boolean')
    s['layer'] = earlier[s['a'][0]]['layer']
    inside = boolean_points(s, earlier)
    for r in s['rounds']:
        if r['at'] not in inside:
            raise SketchError(f'Boolean {s["name"]}: {r["at"]} is not a corner of a shape it combines, so it cannot '
                              f'round its result there')


def _check_boolean_users(out: dict) -> None:
    """Across the definition: a shape in one boolean at most, and a repeat of one of its shapes in it too (the shape is
    gone once combined)."""
    owner: dict[str, str] = {}
    for b in out['shapes']:
        if b['kind'] != 'boolean':
            continue
        for sid in b['a'] + b['b']:
            if sid in owner:
                raise SketchError(f'Booleans {owner[sid]} and {b["name"]} share a shape')
            owner[sid] = b['name']
    if not owner:
        return
    by_id = {s['id']: s for s in out['shapes']}
    for s in out['shapes']:
        if s['kind'] == 'repeat' and s['of'] in owner and owner.get(s['id']) != owner[s['of']]:
            raise SketchError(f'Shape {s["name"]} repeats {by_id[s["of"]]["name"]}, which the boolean {owner[s["of"]]} combines; '
                              'put the repeat in that boolean too')


def boolean_operands(defn: dict) -> dict[str, str]:
    """{shape id: id of the boolean that combines it}."""
    return {sid: s['id'] for s in defn['shapes'] if s['kind'] == 'boolean' for sid in s['a'] + s['b']}


def attach_pin_names(a: dict, site: str | None = None) -> list[str]:
    """The names of an attachment's pins on its sides (one side, or all): the side's name for a single pin,
    <pin>_<side> for several."""
    sites = [site] if site else [x['name'] for x in a['sites']]
    return [n if len(a['pins']) == 1 else f'{p}_{n}' for n in sites for p in a['pins']]


# The sides of an attachment, as functions the generated components carry too (copied from this text), so the builder
# and every tool place the copies the same way.
SITE_SOURCE = '''
def _cos_sin(deg):
    """cos and sin of an angle in degrees, exact at quarter turns."""
    q = deg / 90.0
    if q == round(q):
        return ((1.0, 0.0), (0.0, 1.0), (-1.0, 0.0), (0.0, -1.0))[int(round(q)) % 4]
    r = math.radians(deg)
    return math.cos(r), math.sin(r)


def _site_matrix(angle, cx, cy, dx, dy, mirror='none'):
    """[a, b, c, d, e, f], (x, y) -> (a x + b y + e, c x + d y + f): a flip across the line through (cx, cy) (mirror 'x':
    the horizontal one, 'y': the vertical one), a turn by `angle` degrees about (cx, cy), a move by (dx, dy)."""
    sx, sy = (1.0, -1.0) if mirror == 'x' else (-1.0, 1.0) if mirror == 'y' else (1.0, 1.0)
    tx, ty = (0.0, 2 * cy) if mirror == 'x' else (2 * cx, 0.0) if mirror == 'y' else (0.0, 0.0)
    co, si = _cos_sin(angle)
    e = co * tx - si * ty + cx - (co * cx - si * cy) + dx
    f = si * tx + co * ty + cy - (si * cx + co * cy) + dy
    return [v + 0.0 for v in (co * sx, -si * sy, si * sx, co * sy, e, f)]  # + 0.0: no -0.0


def _site_point(m, x, y):
    return (m[0] * x + m[1] * y + m[4], m[2] * x + m[3] * y + m[5])


def _site_angle(angle_in, angle, mirror='none'):
    """A pin's direction after the flip and the turn of a side."""
    a = -angle_in if mirror == 'x' else 180.0 - angle_in if mirror == 'y' else angle_in
    return (a + angle) % 360.0


def _chosen(value, sides, option):
    """The sides an option names: 'east,north' (or a list), 'all', or '' / 'none' for none."""
    if isinstance(value, str):
        names = [v.strip() for v in value.replace(';', ',').split(',') if v.strip()]
    else:
        names = [str(v).strip() for v in (value or [])]
    if names == ['all']:
        return set(sides)
    if names in ([], ['none']):
        return set()
    bad = [n for n in names if n not in sides]
    if bad:
        raise ValueError(f'{option}: there is no side named {bad[0]!r}; the sides are {", ".join(sides)}')
    return set(names)
'''
_site_ns: dict = {'math': math}
exec(SITE_SOURCE, _site_ns)  # noqa: S102 - our own constant
# The functions of SITE_SOURCE, run here exactly as the generated components run them.
site_matrix = _site_ns['_site_matrix']
site_point = _site_ns['_site_point']
site_angle = _site_ns['_site_angle']
chosen_sides = _site_ns['_chosen']


def _whole_setting(settings: dict, key: str, default: int) -> int:
    """A whole-number setting of the component, or a SketchError when a hand-edited value is not one."""
    try:
        return int(settings.get(key, default))
    except (TypeError, ValueError):
        raise SketchError(f'The setting {key} must be a whole number, not {settings.get(key)!r}') from None


def _params(defn: dict) -> list[dict]:
    """The parameters, checked and defaulted."""
    params, seen = [], set()
    for raw in defn.get('params') or []:
        pname = check_name(raw.get('name'), 'Parameter', forbidden=GENERATED_NAMES)
        if pname in seen:
            raise SketchError(f'Duplicate parameter "{pname}"')
        seen.add(pname)
        unit = raw.get('unit', 'um')
        if unit not in UNITS:
            raise SketchError(f'Parameter {pname}: unit must be "um" or "" (a plain number)')
        exposed = bool(raw.get('exposed', False))
        value = raw.get('value', 0)
        if exposed and (isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(value)):
            raise SketchError(f'Parameter {pname} is shown in the component\'s options, so its value must be a plain number')
        md = raw.get('metal_default')
        if md is not None and not isinstance(md, str):
            raise SketchError(f'Parameter {pname}: the Metal default must be text such as "cpw_width"')
        p = {'name': pname, 'value': value, 'unit': unit,
             'exposed': exposed, 'label': str(raw.get('label') or ''), 'metal_default': md or None}
        choices = _choices(raw.get('choices'), pname, exposed, value)
        if choices:
            p['choices'] = choices
        params.append(p)
    return params


def _choices(raw: Any, pname: str, exposed: bool, value: Any) -> list[float] | None:
    """An option's allowed values (the values it may have): a placed copy picks one from a drop-down. None: any."""
    if raw in (None, []):
        return None
    if not exposed:
        raise SketchError(f'Parameter {pname}: only an option of the component can be limited to a list of values')
    if not isinstance(raw, list) or not all(isinstance(v, (int, float)) and not isinstance(v, bool) and math.isfinite(v) for v in raw):
        raise SketchError(f'Parameter {pname}: its values must be a list of numbers')
    out = list(dict.fromkeys(float(v) if not float(v).is_integer() else int(v) for v in raw))
    if len(out) < 2:
        raise SketchError(f'Parameter {pname}: a list of values needs at least two')
    if value not in out:
        raise SketchError(f'Parameter {pname}: its value {value} must be one of its values '
                          f'({", ".join(map(str, out))})')
    return out


def gds_of(raw: Any, sname: str = '') -> str | None:
    """A shape's own GDS layer, 'layer' or 'layer/datatype' (whole numbers 0..65535), or None for the standard one of its
    layer. A shape written on a GDS layer of its own for fabrication (an alignment mark on layer 7 rather than the metal's)
    keeps its design layer - metal or gap - for everything else: the drawing, the ground, DRC, the simulation."""
    text = str(raw).strip() if raw is not None else ''
    if not text:
        return None
    m = re.fullmatch(r'(\d+)\s*(?:/\s*(\d+))?', text)
    if not m or int(m.group(1)) > 65535 or int(m.group(2) or 0) > 65535:
        raise SketchError(f'Shape {sname}: GDS layer must be a layer number, or layer/datatype (7 or 7/0)')
    return f'{int(m.group(1))}/{int(m.group(2) or 0)}'


def gds_layers(defn: dict) -> dict[str, list[int]]:
    """{shape name: [layer, datatype]} of the (normalized) definition's shapes that have a GDS layer of their own."""
    return {s['name']: [int(x) for x in s['gds'].split('/')] for s in defn.get('shapes') or [] if s.get('gds')}


def _shape(raw: dict, shape_ids: set, shape_names: set, point_ids: set) -> dict:
    """One shape, checked and defaulted on its own; its id, name and points are added to the sets of those taken."""
    sid = raw.get('id')
    if not isinstance(sid, str) or not re.match(r'^s\d+$', sid) or sid in shape_ids:
        raise SketchError(f'Shape id "{sid}" must be s<number> and unique')
    shape_ids.add(sid)
    sname = raw.get('name') or sid
    check_name(sname, 'Shape name', variable=False)
    if sname in shape_names:
        raise SketchError(f'Duplicate shape name "{sname}"')
    shape_names.add(sname)
    kind, layer = raw.get('kind'), raw.get('layer', 'metal')
    if kind not in KINDS:
        raise SketchError(f'Shape {sname}: kind must be one of {", ".join(KINDS)}')
    if layer not in LAYERS:
        raise SketchError(f'Shape {sname}: layer must be one of {", ".join(LAYERS)}')
    shape: dict[str, Any] = {'id': sid, 'name': sname, 'kind': kind, 'layer': layer}
    gds = gds_of(raw.get('gds'), sname)
    if gds:
        shape['gds'] = gds
    if kind == 'bridge':
        # a tangent connection between two circles (named by shape id): the region between them, bounded by two curves
        style, curve = raw.get('style', 'straight'), raw.get('curve', 'concave')
        if style not in BRIDGE_STYLES:
            raise SketchError(f'Shape {sname}: style must be one of {", ".join(BRIDGE_STYLES)}')
        if curve not in ('concave', 'convex'):
            raise SketchError(f'Shape {sname}: curve must be "concave" or "convex"')
        shape.update(a=raw.get('a'), b=raw.get('b'), style=style, curve=curve, radius=_expr_text(raw.get('radius'), '30'),
                     angle=_expr_text(raw.get('angle'), '60'), angle_b=_expr_text(raw.get('angle_b'), '60'),
                     tension=_expr_text(raw.get('tension'), '1'))
    elif kind == 'circle':
        shape.update(cx=_expr_text(raw.get('cx'), '0'), cy=_expr_text(raw.get('cy'), '0'), r=_expr_text(raw.get('r'), '10'))
    elif kind == 'repeat':
        # copies of another shape, `count` in all (the shape itself is the first), each one step (dx, dy) on from the last:
        # the fingers of an interdigital capacitor, say, with their number a parameter
        shape.update(of=raw.get('of'), count=_expr_text(raw.get('count'), '3'), dx=_expr_text(raw.get('dx'), '20'),
                     dy=_expr_text(raw.get('dy'), '0'))
    elif kind == 'attach':
        shape.update(_attach(raw, sname))
    elif kind == 'boolean':
        shape.update(_boolean(raw, sname))
    else:
        pts = raw.get('points') or []
        minimum = 3 if kind == 'polygon' else 2
        if len(pts) < minimum:
            raise SketchError(f'Shape {sname}: a {kind} needs at least {minimum} points')
        shape['points'] = []
        for pt in pts:
            pid = pt.get('id')
            if not isinstance(pid, str) or not re.match(r'^p\d+$', pid) or pid in point_ids:
                raise SketchError(f'Point id "{pid}" must be p<number> and unique across the component')
            point_ids.add(pid)
            shape['points'].append({'id': pid, 'x': _expr_text(pt.get('x'), '0'), 'y': _expr_text(pt.get('y'), '0'),
                                    'fillet': _expr_text(pt.get('fillet'), '0'), 'chamfer': _expr_text(pt.get('chamfer'), '0')})
        if kind == 'path':
            shape['width'] = _expr_text(raw.get('width'), '10')
    return shape


def _check_shape_refs(shapes: list[dict]) -> None:
    """The shapes a shape is built on: circles for a connection, drawn before it for the others. An attachment,
    a boolean and a repeat take the layer of their (first) shape."""
    circle_ids = {s['id'] for s in shapes if s['kind'] == 'circle'}
    for s in shapes:
        if s['kind'] == 'bridge':
            for end in (s['a'], s['b']):
                if end not in circle_ids:
                    raise SketchError(f'Shape {s["name"]}: it joins circles, and "{end}" is not a circle of this '
                                      f'component')
            if s['a'] == s['b']:
                raise SketchError(f'Shape {s["name"]}: it needs two different circles')
    earlier: dict[str, dict] = {}
    for s in shapes:
        if s['kind'] == 'attach':
            _check_attach(s, earlier)
        if s['kind'] == 'boolean':
            _check_boolean(s, earlier)
        if s['kind'] == 'repeat':
            src = earlier.get(s['of'])
            if src is None:
                raise SketchError(f'Shape {s["name"]}: it repeats "{s["of"]}", which is not a shape drawn before it')
            if src['kind'] == 'repeat':
                raise SketchError(f'Shape {s["name"]}: a repeat repeats a shape, not another repeat')
            s['layer'] = src['layer']  # the copies are on the shape's layer
        earlier[s['id']] = s


def _pins(defn: dict) -> tuple[list[dict], set[str]]:
    """The pins, checked and defaulted, and their names."""
    pins, pin_names = [], set()
    for raw in defn.get('pins') or []:
        pn = check_name(raw.get('name'), 'Pin', variable=False)
        if pn in pin_names:
            raise SketchError(f'Duplicate pin "{pn}"')
        pin_names.add(pn)
        pins.append({'name': pn, 'x': _expr_text(raw.get('x'), '0'), 'y': _expr_text(raw.get('y'), '0'),
                     'angle': _expr_text(raw.get('angle'), '0'), 'width': _expr_text(raw.get('width'), '10')})
    return pins, pin_names


# A route taper sits between a route and a pin of another CPW size (the Design tab's Smooth connect puts one there).
# These are the exposed parameters it names, and its two pins: the start has the pin's own size, the end the route's.
TAPER_ROLES = ('trace_width_start', 'trace_gap_start', 'trace_width_end', 'trace_gap_end', 'length')
TAPER_PINS = ('pin_start', 'pin_end')
TAPER_LABELS = {'trace_width_start': 'the trace width at the start', 'trace_gap_start': 'the gap at the start',
                'trace_width_end': 'the trace width at the end', 'trace_gap_end': 'the gap at the end', 'length': 'the length',
                'pin_start': 'the pin at the start', 'pin_end': 'the pin at the end'}


def _taper(defn: dict, out: dict, pin_names: set) -> dict | None:
    """Return the component's route-taper roles, checked.

    Returns
    -------
    dict or None
        ``{role: parameter or pin name}``, or None when the component is not a taper.

    Raises
    ------
    SketchError
        When a role is missing, names no exposed parameter or pin, or two roles share one.
    """
    raw = defn.get('taper')
    if not raw:
        return None
    if not isinstance(raw, dict):
        raise SketchError('Route taper: must say which parameters and pins it uses')
    if out['target'] != 'metal':
        raise SketchError('Route taper: a taper is a Qiskit Metal component (Smooth connect joins Metal routes); set Code for to Qiskit Metal')
    exposed = {p['name'] for p in out['params'] if p['exposed']}
    taper = {}
    for role in TAPER_ROLES:
        name = str(raw.get(role) or '')
        if not name:
            raise SketchError(f'Route taper: choose the parameter that holds {TAPER_LABELS[role]}')
        if name not in exposed:
            raise SketchError(f'Route taper: {TAPER_LABELS[role]} must be an exposed parameter, not "{name}"')
        taper[role] = name
    if len(set(taper.values())) < len(TAPER_ROLES):
        raise SketchError('Route taper: each of the widths, gaps and the length needs a parameter of its own')
    for role in TAPER_PINS:
        name = str(raw.get(role) or '')
        if name not in pin_names:
            reason = f' ("{name}" is not a pin)' if name else ''
            raise SketchError(f'Route taper: choose {TAPER_LABELS[role]}' + reason)
        taper[role] = name
    if taper['pin_start'] == taper['pin_end']:
        raise SketchError('Route taper: the start and the end need a pin each')
    return taper


def _constraints(defn: dict, point_ids: set) -> list[dict]:
    """The constraints, checked (between existing points, no coordinate driven twice) and defaulted."""
    constraints, cids, bound = [], set(), set()
    for raw in defn.get('constraints') or []:
        cid, ctype = raw.get('id'), raw.get('type')
        if not isinstance(cid, str) or not re.match(r'^k\d+$', cid) or cid in cids:
            raise SketchError(f'Constraint id "{cid}" must be k<number> and unique')
        cids.add(cid)
        if ctype not in CONSTRAINTS:
            raise SketchError(f'Constraint {cid}: type must be one of {", ".join(CONSTRAINTS)}')
        c: dict[str, Any] = {'id': cid, 'type': ctype, 'a': raw.get('a')}
        needs_b = ctype != 'fixed'
        refs = [c['a']] + ([raw.get('b')] if needs_b else [])
        for ref in refs:
            if ref not in point_ids:
                raise SketchError(f'Constraint {cid} refers to unknown point "{ref}"')
        if needs_b:
            c['b'] = raw.get('b')
            if c['a'] == c['b']:
                raise SketchError(f'Constraint {cid}: needs two different points')
        if ctype == 'symmetric':
            axis = raw.get('axis', 'y')
            if axis not in ('x', 'y'):
                raise SketchError(f'Constraint {cid}: symmetric axis must be "x" or "y"')
            c.update(axis=axis, about=_expr_text(raw.get('about'), '0'))
        elif ctype == 'distance':
            axis = raw.get('axis', 'x')
            if axis not in ('x', 'y'):
                raise SketchError(f'Constraint {cid}: distance axis must be "x" or "y"')
            c.update(axis=axis, value=_expr_text(raw.get('value'), '0'))
            if raw.get('mid') is not None:  # the middle stays where it is: both ends move
                c['mid'] = _expr_text(raw.get('mid'), '0')
        elif ctype == 'length':
            c.update(value=_expr_text(raw.get('value'), '0'), angle=_expr_text(raw.get('angle'), '0'))
            if raw.get('axis') is not None:  # only this coordinate of b: the other one is placed by something else
                if raw['axis'] not in ('x', 'y'):
                    raise SketchError(f'Constraint {cid}: length axis must be "x" or "y"')
                if str(raw.get('dir', '1')) not in ('1', '-1'):
                    raise SketchError(f'Constraint {cid}: length dir must be 1 or -1')
                c.update(axis=raw['axis'], dir=str(raw.get('dir', '1')))
        for target in binding_targets(c):
            if target in bound:
                raise SketchError(f'Constraint {cid}: {target[0]}.{target[1]} is already driven by another constraint')
            bound.add(target)
        constraints.append(c)
    return constraints


def normalize(defn: Any) -> dict:
    """A validated, fully defaulted copy of a definition.

    Parameters
    ----------
    defn : object
        The definition as stored or sent by the builder.

    Returns
    -------
    dict
        The normalized definition.

    Raises
    ------
    SketchError
        When the definition is malformed. Formulas are checked later, by evaluate.
    """
    if not isinstance(defn, dict):
        raise SketchError('A component definition must be an object')
    out: dict[str, Any] = {'version': SCHEMA_VERSION}
    name = defn.get('name')
    check_name(name, 'Component name', forbidden=GENERATED_NAMES | {'QComponent'})
    out['name'] = name
    out['description'] = str(defn.get('description') or '')
    target = defn.get('target') or 'metal'
    if target not in TARGETS:
        raise SketchError(f'The component is generated for Qiskit Metal, gdsfactory or gdswell, not {target!r}')
    out['target'] = target
    s_in = defn.get('settings') or {}
    out['settings'] = {
        'arc_resolution': int(min(max(_whole_setting(s_in, 'arc_resolution', 8), 1), 64)),
        'circle_segments': int(min(max(_whole_setting(s_in, 'circle_segments', 64), 8), 720)),
    }

    out['params'] = _params(defn)

    shapes, shape_ids, shape_names, point_ids = [], set(), set(), set()
    for raw in defn.get('shapes') or []:
        shapes.append(_shape(raw, shape_ids, shape_names, point_ids))
    _check_shape_refs(shapes)
    out['shapes'] = shapes
    _check_boolean_users(out)

    pins, pin_names = _pins(defn)
    out['pins'] = pins
    _check_attach_names(out, pin_names)

    out['constraints'] = _constraints(defn, point_ids)
    taper = _taper(defn, out, pin_names)
    if taper:
        out['taper'] = taper
    # A component that spans both chips of a flip-chip stack: it has, or is meant to get, shapes on the facing chip.
    if defn.get('flip_chip') or has_facing(out):
        out['flip_chip'] = True
    return out


def binding_targets(c: dict) -> list[tuple[str, str]]:
    """The (point, axis) coordinates a constraint drives."""
    t = c['type']
    if t == 'fixed':
        return []
    if t == 'horizontal':
        return [(c['b'], 'y')]
    if t == 'vertical':
        return [(c['b'], 'x')]
    if t == 'symmetric':
        return [(c['b'], 'x'), (c['b'], 'y')]
    if t == 'distance':
        return [(c['a'], c['axis']), (c['b'], c['axis'])] if c.get('mid') is not None else [(c['b'], c['axis'])]
    if t == 'length' and c.get('axis'):
        return [(c['b'], c['axis'])]
    return [(c['b'], 'x'), (c['b'], 'y')]  # coincident, length


def binding_formulas(c: dict) -> dict[tuple[str, str], str]:
    """The formula each driven coordinate gets (text in the expression language)."""
    a, b, t = c['a'], c.get('b'), c['type']
    if t == 'horizontal':
        return {(b, 'y'): f'{a}y'}
    if t == 'vertical':
        return {(b, 'x'): f'{a}x'}
    if t == 'coincident':
        return {(b, 'x'): f'{a}x', (b, 'y'): f'{a}y'}
    if t == 'symmetric':
        if c['axis'] == 'y':  # mirror about the vertical line x = about
            return {(b, 'x'): f'2*({c["about"]}) - {a}x', (b, 'y'): f'{a}y'}
        return {(b, 'x'): f'{a}x', (b, 'y'): f'2*({c["about"]}) - {a}y'}
    if t == 'distance':
        # b is value past a; or, keeping the middle where it is, each end half of it from there
        if c.get('mid') is not None:
            return {(a, c['axis']): f'({c["mid"]}) - ({c["value"]})/2', (b, c['axis']): f'({c["mid"]}) + ({c["value"]})/2'}
        return {(b, c['axis']): f'{a}{c["axis"]} + ({c["value"]})'}
    if t == 'length' and c.get('axis'):
        # the other coordinate of b placed by something else (b upright above a, say): this one is what is left of the length
        ax, o = c['axis'], 'y' if c['axis'] == 'x' else 'x'
        return {(b, ax): f'{a}{ax} + ({c.get("dir", "1")})*sqrt(max(0, ({c["value"]})**2 - ({b}{o} - {a}{o})**2))'}
    if t == 'length':
        return {(b, 'x'): f'{a}x + ({c["value"]})*cos(radians({c["angle"]}))',
                (b, 'y'): f'{a}y + ({c["value"]})*sin(radians({c["angle"]}))'}
    return {}


@dataclass
class Graph:
    """Every formula of a definition as a node, with its dependencies."""
    defn: dict
    exprs: dict[str, Expr] = field(default_factory=dict)  # node key -> parsed formula
    errors: list[dict] = field(default_factory=list)
    owners: dict[str, tuple[str, str]] = field(default_factory=dict)  # node key -> (kind, id) for messages

    def add(self, key: str, text: str, owner: tuple[str, str]) -> None:
        """Parse one formula into node `key`; a parse error is recorded against `owner` instead."""
        self.owners[key] = owner
        try:
            self.exprs[key] = parse(text)
        except ExprError as exc:
            self.errors.append({'kind': owner[0], 'id': owner[1], 'message': str(exc)})


def build_graph(defn: dict) -> Graph:
    """Every formula of a normalized definition as a node of a Graph.

    A coordinate a constraint drives gets the constraint's formula instead of its own.
    """
    g = Graph(defn)
    for p in defn['params']:
        g.add(f'param:{p["name"]}', p['value'], ('param', p['name']))
    driven = {t: f for c in defn['constraints'] for t, f in binding_formulas(c).items()}
    for s in defn['shapes']:
        if s['kind'] == 'circle':
            for f in ('cx', 'cy', 'r'):
                g.add(f'circle:{s["id"]}:{f}', s[f], ('shape', s['id']))
            continue
        if s['kind'] == 'bridge':
            for f in BRIDGE_FIELDS:
                g.add(f'bridge:{s["id"]}:{f}', s[f], ('shape', s['id']))
            continue
        if s['kind'] == 'repeat':
            for f in REPEAT_FIELDS:
                g.add(f'repeat:{s["id"]}:{f}', s[f], ('shape', s['id']))
            continue
        if s['kind'] == 'attach':
            for i, site in enumerate(s['sites'][1:], 1):
                for f in SITE_FIELDS:
                    g.add(f'site:{s["id"]}:{i}:{f}', site[f], ('shape', s['id']))
            continue
        if s['kind'] == 'boolean':
            for i, r in enumerate(s['rounds']):
                g.add(f'round:{s["id"]}:{i}', r['r'], ('shape', s['id']))
            continue
        if s['kind'] == 'path':
            g.add(f'width:{s["id"]}', s['width'], ('shape', s['id']))
        for pt in s['points']:
            pid = pt['id']
            g.add(f'pt:{pid}:x', driven.get((pid, 'x'), pt['x']), ('point', pid))
            g.add(f'pt:{pid}:y', driven.get((pid, 'y'), pt['y']), ('point', pid))
            g.add(f'pt:{pid}:f', pt['fillet'], ('point', pid))
            g.add(f'pt:{pid}:c', pt['chamfer'], ('point', pid))
    for pin in defn['pins']:
        for f in ('x', 'y', 'angle', 'width'):
            g.add(f'pin:{pin["name"]}:{f}', pin[f], ('pin', pin['name']))
    return g


def resolve_name(name: str, defn_params: set[str]) -> str | None:
    """The node key a name in a formula refers to, or None if it is unknown."""
    if name in defn_params:
        return f'param:{name}'
    m = POINT_VAR.match(name)
    if m:
        return f'pt:p{m.group(1)}:{m.group(2)}'
    return None


def order(g: Graph) -> tuple[list[str], dict[str, str]]:
    """Node keys in an evaluation order (dependencies first) and the error of every node that cannot be ordered."""
    param_names = {p['name'] for p in g.defn['params']}
    deps: dict[str, list[str]] = {}
    bad: dict[str, str] = {}
    for key, e in g.exprs.items():
        ds = []
        for n in sorted(e.names):
            target = resolve_name(n, param_names)
            if target is None or target not in g.exprs:
                bad[key] = f'Unknown name "{n}"'
            else:
                ds.append(target)
        deps[key] = ds
    result: list[str] = []
    state: dict[str, int] = {}  # depth-first search marks: 1 while on the stack, 2 when done

    def visit(key: str, stack: list[str]) -> None:
        if state.get(key) == 2:
            return
        if state.get(key) == 1:
            for k in stack[stack.index(key):]:
                bad.setdefault(k, 'This formula depends on itself (through ' + ' -> '.join(
                    _label(x) for x in stack[stack.index(key):] + [key]) + ')')
            return
        state[key] = 1
        for d in deps.get(key, []):
            visit(d, stack + [key])
        state[key] = 2
        result.append(key)

    for key in g.exprs:
        visit(key, [])
    return result, bad


def _label(key: str) -> str:
    """A node key as messages name it: 'p3.x' for a point coordinate, else the key without its kind."""
    kind, _, rest = key.partition(':')
    return rest.replace(':', '.') if kind == 'pt' else rest


def evaluate(defn: dict, overrides: dict[str, float] | None = None, _sides: bool = True) -> dict:
    """Geometry of a normalized definition, in micrometers.

    Parameters
    ----------
    defn : dict
        A normalized definition.
    overrides : dict of str to float, optional
        Parameter values that replace the definition's, such as an instance's own parameters.
    _sides : bool
        Whether to draw each attachment side with its own parameter values; False for that inner evaluation.

    Returns
    -------
    dict
        ``ok``, ``errors`` (kind, id and message of each problem), ``params`` (the parameter values), ``points``
        (point id to [x, y]), ``shapes`` and ``pins``.

    Notes
    -----
    This never raises. Problems are listed in ``errors`` and the items they affect are left out.
    """
    g = build_graph(defn)
    param_names = {p['name'] for p in defn['params']}
    values, errors = _formula_values(defn, g, overrides)

    res = defn['settings']['arc_resolution']
    points: dict[str, list[float]] = {}
    shapes_out: list[dict] = []
    template = {sid: s['id'] for s in defn['shapes'] if s['kind'] == 'attach' for sid in s['of']}
    operand = boolean_operands(defn)
    for s in defn['shapes']:
        entry = {'id': s['id'], 'name': s['name'], 'kind': s['kind'], 'layer': s['layer']}
        if s['id'] in template:
            entry['template'] = template[s['id']]  # drawn through its attachment's sides
        if s['id'] in operand:
            entry['operand'] = operand[s['id']]  # drawn only as part of its boolean
        kind = s['kind']
        if kind == 'boolean':
            entry = _boolean_entry(s, entry, values, points, shapes_out, errors)
        elif kind == 'attach':
            entry = _attach_entry(defn, s, entry, values, overrides, _sides)
        elif kind == 'repeat':
            entry = _repeat_entry(s, entry, values, shapes_out, errors)
        elif kind == 'circle':
            entry = _circle_entry(defn, s, entry, values, errors)
        elif kind == 'bridge':
            entry = _bridge_entry(s, entry, values, errors, res)
        else:
            entry = _outline_entry(s, entry, values, points, errors, res)
        if entry is not None:
            shapes_out.append(entry)

    return {'ok': not errors, 'errors': errors,
            'params': {n: values.get(f'param:{n}') for n in sorted(param_names)},
            'points': points, 'shapes': shapes_out, 'pins': _pin_entries(defn, values)}


def _formula_values(defn: dict, g: Graph, overrides: dict[str, float] | None) -> tuple[dict[str, float], list[dict]]:
    """Every formula's value, in dependency order, and the errors of the formulas that have none.

    A formula that depends on one with an error fails too. Each failure is reported once per owner and message.
    """
    errors = list(g.errors)
    seq, bad = order(g)
    param_names = {p['name'] for p in defn['params']}
    values: dict[str, float] = {}
    failed: dict[str, str] = dict(bad)

    def env_for(key: str) -> dict[str, float] | None:
        env: dict[str, float] = {}
        for n in g.exprs[key].names:
            target = resolve_name(n, param_names)
            if target in failed or target not in values:
                return None
            env[n] = values[target]
        return env

    for key in seq:
        if key in failed or key not in g.exprs:
            continue
        if overrides and key.startswith('param:') and key[6:] in overrides:
            values[key] = float(overrides[key[6:]])
            continue
        env = env_for(key)
        if env is None:
            failed[key] = 'Depends on something that has an error'
            continue
        try:
            v = g.exprs[key].evaluate(env)
            if not math.isfinite(v):
                raise ExprError('Not a finite number')
            values[key] = float(v)
        except (ExprError, OverflowError, ValueError) as exc:
            failed[key] = str(exc)
    for key, message in failed.items():
        owner = g.owners.get(key)
        if owner and not any(e['id'] == owner[1] and e['message'] == message for e in errors):
            errors.append({'kind': owner[0], 'id': owner[1], 'message': message})
    return values, errors


def _shape_error(s: dict, message: str) -> dict:
    """An error reported against shape `s`."""
    return {'kind': 'shape', 'id': s['id'], 'message': message}


def _boolean_entry(s: dict, entry: dict, values: dict, points: dict, shapes_out: list,
                   errors: list) -> dict | None:
    """The evaluated entry of a boolean, or None when one of its shapes or rounding radii has an error."""
    done = {o['id'] for o in shapes_out}
    if not all(sid in done for sid in s['a'] + s['b']):
        return None  # a shape of it has an error (reported there)
    rounds = []
    for i, r in enumerate(s['rounds']):
        radius, at = values.get(f'round:{s["id"]}:{i}'), points.get(r['at'])
        if radius is None or at is None:
            return None
        if radius < 0:
            errors.append(_shape_error(s, f'The rounding at {r["at"]} needs a radius of 0 or more'))
            return None
        rounds.append({'at': r['at'], 'x': at[0], 'y': at[1], 'r': radius})
    entry.update(op=s['op'], a=list(s['a']), b=list(s['b']), rounds=rounds)
    return entry


def _attach_entry(defn: dict, s: dict, entry: dict, values: dict, overrides: dict | None,
                  sides: bool) -> dict | None:
    """The evaluated entry of an attachment, or None when a formula of one of its sides has an error.

    A side with parameter values of its own also gets the drawing made with those values (its shapes and pins,
    before the turn), unless `sides` is False, as it is for that inner evaluation.
    """
    sites = []
    for i, site in enumerate(s['sites']):
        if i == 0:
            nums = dict.fromkeys(SITE_FIELDS, 0.0)
        else:
            try:
                nums = {f: values[f'site:{s["id"]}:{i}:{f}'] for f in SITE_FIELDS}
            except KeyError:
                return None
        matrix = site_matrix(nums['angle'], nums['cx'], nums['cy'], nums['dx'], nums['dy'], site['mirror'])
        sites.append({'name': site['name'], 'on': site['on'], 'mirror': site['mirror'], **nums, 'matrix': matrix})
    entry.update(of=list(s['of']), pins=list(s['pins']), option=s['option'], own=list(s['own']), sites=sites)
    if not (s['own'] and sides):
        return entry
    for i, site in enumerate(sites[1:], 1):
        side_overrides = dict(overrides or {})
        for q in s['own']:
            value = s['sites'][i]['values'].get(q, values.get(f'param:{q}'))
            if value is not None:
                side_overrides[q] = value
        drawn = evaluate(defn, side_overrides, _sides=False)
        site['values'] = {q: side_overrides.get(q) for q in s['own']}
        site['shapes'] = [e for e in drawn['shapes'] if e['id'] in s['of']]
        site['pins'] = [q for q in drawn['pins'] if q['name'] in s['pins']]
    return entry


def _repeat_entry(s: dict, entry: dict, values: dict, shapes_out: list, errors: list) -> dict | None:
    """The evaluated entry of a repeat: its count and the offset (um) of every copy after the first."""
    try:
        count, dx, dy = (values[f'repeat:{s["id"]}:{f}'] for f in REPEAT_FIELDS)
    except KeyError:
        return None
    n = round(count)
    if abs(count - n) > 1e-9 or n < 1 or n > MAX_COPIES:
        errors.append(_shape_error(
            s, f'The number of copies must be a whole number from 1 to {MAX_COPIES} (it is {count:g})'))
        return None
    if not any(o['id'] == s['of'] for o in shapes_out):
        return None  # the shape it repeats has an error (reported there)
    entry.update(of=s['of'], count=n, offsets=[[i * dx, i * dy] for i in range(1, n)])
    return entry


def _circle_entry(defn: dict, s: dict, entry: dict, values: dict, errors: list) -> dict | None:
    """The evaluated entry of a circle: center, radius and its polygon."""
    try:
        cx, cy, r = (values[f'circle:{s["id"]}:{f}'] for f in ('cx', 'cy', 'r'))
    except KeyError:
        return None
    if r <= 0:
        errors.append(_shape_error(s, 'A circle needs a positive radius'))
        return None
    polygon = corners.circle_points(cx, cy, r, defn['settings']['circle_segments'])
    entry.update(cx=cx, cy=cy, r=r, polygon=[list(p) for p in polygon])
    return entry


def _bridge_entry(s: dict, entry: dict, values: dict, errors: list, res: int) -> dict | None:
    """The evaluated entry of a connection between two circles: its polygon."""
    try:
        ends = [tuple(values[f'circle:{c}:{f}'] for f in ('cx', 'cy', 'r')) for c in (s['a'], s['b'])]
        radius, angle, angle_b, tension = (values[f'bridge:{s["id"]}:{f}'] for f in BRIDGE_FIELDS)
    except KeyError:
        return None  # a circle or a formula it depends on has an error (reported there)
    if any(r <= 0 for *_, r in ends):
        return None
    try:
        poly = corners.bridge_points(ends[0], ends[1], s['style'], radius, s['curve'] == 'convex', angle, angle_b,
                                     tension, res)
    except ValueError as exc:
        errors.append(_shape_error(s, str(exc)))
        return None
    entry['polygon'] = [list(p) for p in poly]
    return entry


def _outline_entry(s: dict, entry: dict, values: dict, points: dict, errors: list, res: int) -> dict | None:
    """The evaluated entry of a polygon or path: its rounded outline, and its width for a path.

    The shape's corner points are recorded in `points` as soon as they evaluate, even when the path's width does not.
    """
    try:
        pts = [(values[f'pt:{pt["id"]}:x'], values[f'pt:{pt["id"]}:y']) for pt in s['points']]
        fillets = [values[f'pt:{pt["id"]}:f'] for pt in s['points']]
        chamfers = [values[f'pt:{pt["id"]}:c'] for pt in s['points']]
    except KeyError:
        return None
    for pt, xy in zip(s['points'], pts):
        points[pt['id']] = list(xy)
    rounded = corners.round_corners(pts, fillets, chamfers, s['kind'] == 'polygon', res)
    entry['outline'] = [list(p) for p in rounded]
    if s['kind'] != 'path':
        entry['polygon'] = entry['outline']
        return entry
    width = values.get(f'width:{s["id"]}')
    if width is None:
        return None
    if width <= 0:
        errors.append(_shape_error(s, 'A path needs a positive width'))
        return None
    entry['width'] = width
    return entry


def _pin_entries(defn: dict, values: dict) -> list[dict]:
    """The evaluated pins; a pin of an attachment is tagged with the attachment's id as its ``template``."""
    pins_out = []
    for pin in defn['pins']:
        try:
            x, y, a, w = (values[f'pin:{pin["name"]}:{f}'] for f in ('x', 'y', 'angle', 'width'))
        except KeyError:
            continue
        pins_out.append({'name': pin['name'], 'x': x, 'y': y, 'angle': a, 'width': w})
    pin_template = {pn: s['id'] for s in defn['shapes'] if s['kind'] == 'attach' for pn in s['pins']}
    for pin in pins_out:
        if pin['name'] in pin_template:
            pin['template'] = pin_template[pin['name']]
    return pins_out


def evaluation_order(defn: dict) -> list[str]:
    """Node keys in the order the generated class assigns them. Raises SketchError if a formula is bad."""
    g = build_graph(defn)
    if g.errors:
        raise SketchError(f'{g.errors[0]["kind"]} {g.errors[0]["id"]}: {g.errors[0]["message"]}')
    seq, bad = order(g)
    if bad:
        key, message = next(iter(bad.items()))
        raise SketchError(f'{_label(key)}: {message}')
    return seq
