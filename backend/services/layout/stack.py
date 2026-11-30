"""Multi-chip stacks: flip chips, flip chips on an interposer, and so on.

A design may carry a ``stack``, the chips from the bottom of the assembly to the top::

    "stack": [
      {"id": "qubit", "name": "Qubit chip", "size_x": 5, "size_y": 3, "thickness": 0.5, "material": "silicon",
       "flipped": false, "dx": 0, "dy": 0, "gap": 0},
      {"id": "carrier", "size_x": 4, "size_y": 2, "thickness": 0.45, "flipped": true, "dx": 0, "dy": 0, "gap": 0.008}
    ]

and ``fixtures``, the bumps and hardstops that join one chip to the one above it::

    "fixtures": [{"id": "b1", "kind": "bump" | "hardstop", "shape": "round" | "square", "x": 0, "y": 0,
                  "size": 0.025, "chip": "qubit"}]

Every size is the user's: a chip's thickness, the gap of every chip above the bottom one (the bump height), each bump's and
hardstop's size and shape, the UBM square under the bumps (``bump_pads``) and the opening around the hardstops
(``hardstop_clearance``). There are no built-in ones: a document without them is refused (layout/document.py), unless the
IndiumBump / HardStop shapes the user drew in the Component Builder give them (layout/fixture_parts.py).

Every instance says which chip it is on (``chip``, the bottom chip when absent). It is built by the document's tool on
that chip alone, in the chip's own frame, looking at its patterned face. A chip that is ``flipped`` has that face
towards the chip below it, so its frame is the mirror image, about the y axis, of the shared frame in which the
fixtures and the offsets (dx, dy) are given. So ``x_shared = dx - x_chip`` for a flipped chip and
``x_shared = dx + x_chip`` for the others.

Heights are in mm with z up. The bottom chip's patterned face is at z = 0 when it faces up. Each chip above rests
``gap`` over the top of what is below it, the height of the bumps between them. The patterned face of a flipped chip is
its lower face.
"""
from __future__ import annotations

import copy
import json
import math
from typing import Any

FIXTURE_KINDS = ('bump', 'hardstop')
FIXTURE_SHAPES = ('round', 'square')
# The indium bumps, in mm. The bump rules (the least gap between two bumps, the corner zones no bump may reach into)
# are the design's foundry's (services/foundry.py, bump_rules); with no foundry there are none. Each bump's and
# hardstop's size is its own (doc['fixtures'][i]['size']); there is no built-in one.
# a round bump is a regular polygon of this many vertices (as in frontend/src/utils/bumpRules.js)
BUMP_VERTICES = 64
# Under each bump, centered on it, is its underbump square (the under-bump metallization, UBM). Its side is the
# design's doc['bump_pads']['middle'], in mm. Without it in the document, the IndiumBump shape drawn in the Component
# Builder gives it (fixture_parts).
UBM_MISSING = ('The bumps have no UBM square: set its side in the Chip stack panel (UBM square), or define the IndiumBump '
               'shape in the Component Builder')
# A hardstop stands on the substrate of the chip below, not on its metal, and touches the metal of the chip above. The
# metal of the chip below is etched away around it, in a square of the design's side centered on it
# (doc['hardstop_clearance'], mm; 0 for no opening). The chip above keeps its metal. Without the clearance in the
# document, the HardStop shape drawn in the Component Builder gives it (fixture_parts).
CLEARANCE_MISSING = ('The hardstops have no clearance (the opening in the metal around each): set it in the Chip stack panel '
                     '(Clearance), or define the HardStop shape in the Component Builder')
# The layer of each shape of a bump in the built design (element name -> layer number) when the IndiumBump component
# file names none (layout/fixture_parts.py). Set your foundry's layers in that file.
BUMP_LAYERS = {'bump': 71, 'underbump': 72}
_EPS = 1e-9


def _parts() -> dict:
    """Return the shapes of the bumps and hardstops from their Component Builder files (layout/fixture_parts.py).

    They give the UBM size and the hardstop clearance when a design gives none, and the GDS layers. Values are None
    where there is no file or it says nothing.
    """
    from backend.services.layout import fixture_parts

    return fixture_parts.spec()


def chip_ids(doc: dict) -> list[str]:
    """Return the ids of the stack's chips, bottom first."""
    return [c['id'] for c in doc.get('stack') or []]


def is_stacked(doc: dict) -> bool:
    """Return True when the design is a stack of more than one chip."""
    return len(doc.get('stack') or []) > 1


def z_layout(stack: list[dict]) -> list[dict]:
    """Return the heights of each chip from the bottom, ``{id, z_bottom, z_top, z_face}`` (mm).

    ``z_face`` is the height of the patterned face. The bottom chip's face is at z = 0.
    """
    levels: list[dict] = []
    top_below = 0.0
    for i, c in enumerate(stack):
        thickness = c['thickness']
        if i == 0 and c['flipped']:
            bottom = 0.0
        elif i == 0:
            bottom = -thickness
        else:
            bottom = top_below + c['gap']
        top = bottom + thickness
        if c['flipped']:
            face = bottom
        else:
            face = top
        levels.append({'id': c['id'], 'z_bottom': bottom, 'z_top': top, 'z_face': face})
        top_below = top
    return levels


# A chip's script carries the whole stack in one comment line, so that Simulate, which loads one chip, can see the chips
# above and below it (a Q2D cross-section cuts them all). The line gives every chip's level, where it is, which way it
# faces, its substrate, and the file of its own script beside this one.
STACK_MARK = '# qudes-stack: '


def stack_header(doc: dict, name: str, chip_id: str | None) -> str:
    """Return the stack comment line for the script of one chip.

    Parameters
    ----------
    doc : dict
        The normalized stacked document.
    name : str
        The name the design is saved as.
    chip_id : str or None
        The chip whose script gets the line. None gives the line of the stack script (stack_script), which also
        carries the bumps and hardstops.
    """
    stack = doc['stack']
    levels = {x['id']: x for x in z_layout(stack)}
    chips = []
    for i, c in enumerate(stack):
        level = levels[c['id']]
        chips.append({'id': c['id'], 'label': chip_label(stack, i), 'size': [c['size_x'], c['size_y']],
                      'thickness': c['thickness'], 'material': c['material'], 'flipped': bool(c['flipped']),
                      'dx': c['dx'], 'dy': c['dy'], 'z_bottom': round(level['z_bottom'], 9),
                      'z_top': round(level['z_top'], 9), 'z_face': round(level['z_face'], 9),
                      'script': f"{name}_{c['id']}.py"})
    info: dict[str, Any] = {'active': chip_id, 'chips': chips, 'stack_script': f'{name}.py'}
    if chip_id is None:
        # The stack script: the whole assembly, with its bumps and hardstops (shared frame, mm).
        info['whole'] = True
        info['fixtures'] = [{k: f[k] for k in ('id', 'kind', 'shape', 'x', 'y', 'size', 'chip') if k in f}
                            for f in doc.get('fixtures') or []]
        # The underbump sizes and merged groups, when the design has them, so Simulate can build the underbump metal.
        for key in ('bump_pads', 'bump_groups'):
            if doc.get(key):
                info[key] = doc[key]
    return STACK_MARK + json.dumps(info, separators=(',', ':'))


def stack_script(doc: dict, name: str) -> str:
    """Return the stack script ``<name>.py`` of the normalized stacked document.

    It has no geometry of its own, only the stack line (stack_header with no active chip, with the bumps and hardstops
    in it). Simulate loads it as the whole assembly, merging every chip's own script beside it into one simulation
    design (services/stack_sim.py).
    """
    n = len(doc['stack'])
    labels = ', '.join(chip_label(doc['stack'], i) for i in range(n))
    return (f'"""Chip stack {name}: {n} chips, bottom first - {labels}.\n\n'
            'Load this file on the Simulate page to simulate the whole stack as one design. It has no geometry of its\n'
            'own: each chip is built by its own script beside it (named in the line below), which also loads on its own.\n'
            '"""\n\n' + stack_header(doc, name, None) + '\n')


def read_stack_header(text: str) -> dict | None:
    """Return the stack a chip's script says it is part of (stack_header), or None."""
    for line in text.splitlines():
        if line.startswith(STACK_MARK):
            try:
                info = json.loads(line[len(STACK_MARK):])
            except ValueError:
                return None
            if isinstance(info, dict) and isinstance(info.get('chips'), list):
                return info
            return None
    return None


def fixture_span(doc: dict, fixture: dict) -> tuple[float, float]:
    """Return ``(z_bottom, z_top)`` of a fixture (mm). It stands on the top of its chip and reaches up to the chip above."""
    stack = doc['stack']
    ids = [c['id'] for c in stack]
    i = ids.index(fixture['chip'])
    z = z_layout(stack)
    return z[i]['z_top'], z[i + 1]['z_bottom']


def bump_polygon(x: float, y: float, size: float) -> list[tuple[float, float]]:
    """Return a round bump's outline, the regular BUMP_VERTICES-gon with its vertices on the circle of diameter `size`."""
    r = size / 2.0
    return [(x + r * math.cos(2 * math.pi * k / BUMP_VERTICES), y + r * math.sin(2 * math.pi * k / BUMP_VERTICES))
            for k in range(BUMP_VERTICES)]


def bump_rules(doc: dict | None) -> dict:
    """Return the bump rules of the design's foundry, ``{'min_gap', 'corner_zone'}`` in mm.

    A rule of 0 is not checked. With no foundry, neither is.
    """
    from backend.services import foundry

    return foundry.bump_rules((doc or {}).get('foundry'))


def corner_zones(stack: list[dict], zone: float) -> list[dict]:
    """Return the squares no bump may reach into, ``{chip, rect: (x0, y0, x1, y1)}`` in the shared frame.

    Each is `zone` (mm, the foundry's corner_zone) on a side, in each corner of every chip. A bump touches two chips,
    and the chips can differ in size, so all of them count. There are none when `zone` is 0.
    """
    zones = []
    if not zone > 0:
        return zones
    for c in stack:
        x0, x1 = c['dx'] - c['size_x'] / 2, c['dx'] + c['size_x'] / 2
        y0, y1 = c['dy'] - c['size_y'] / 2, c['dy'] + c['size_y'] / 2
        side = zone
        for rect in ((x0, y0, x0 + side, y0 + side), (x1 - side, y0, x1, y0 + side), (x1 - side, y1 - side, x1, y1),
                     (x0, y1 - side, x0 + side, y1)):
            zones.append({'chip': c['id'], 'rect': rect})
    return zones


def _to_rect(f: dict, rect) -> float:
    """Return how far the footprint of bump `f` is from the rectangle. 0 or less means they overlap or touch."""
    half = f['size'] / 2
    ex = max(rect[0] - f['x'], 0.0, f['x'] - rect[2])
    ey = max(rect[1] - f['y'], 0.0, f['y'] - rect[3])
    if (f.get('shape') or 'round') != 'square':
        return math.hypot(ex, ey) - half
    if ex > half or ey > half:
        return math.hypot(max(ex - half, 0.0), max(ey - half, 0.0))
    return max(ex, ey) - half


def bump_gap(a: dict, b: dict) -> float:
    """Return the space between two bumps, edge to edge, negative when they overlap."""
    dx, dy = abs(a['x'] - b['x']), abs(a['y'] - b['y'])
    ha, hb = a['size'] / 2, b['size'] / 2
    sa, sb = (a.get('shape') or 'round') == 'square', (b.get('shape') or 'round') == 'square'
    if not sa and not sb:
        return math.hypot(dx, dy) - ha - hb
    if sa and sb:
        ex, ey = dx - ha - hb, dy - ha - hb
        if ex > 0 or ey > 0:
            return math.hypot(max(ex, 0.0), max(ey, 0.0))
        return max(ex, ey)
    if sa:
        square, round_bump = a, b
    else:
        square, round_bump = b, a
    return _to_rect(round_bump, _square_rect(square['x'], square['y'], square['size']))


def pads_of(doc: dict) -> dict:
    """Return the underbump size of the design, ``{'middle', 'outer'}`` (mm).

    ``middle`` is the UBM square's side. ``outer`` is the outermost underbump shape, which the corner zones are measured
    on, and is the UBM square itself. Both are None when neither the design nor the IndiumBump shape gives a size.
    """
    pads = normalize_pads(doc.get('bump_pads'))
    return {**pads, 'outer': pads['middle']}


def normalize_pads(raw) -> dict:
    """Return ``{'middle'}`` (mm) of a design's bump_pads as saved.

    Without one, ``middle`` is the IndiumBump shape's UBM square, else None. Any 'outer' or 'enclosure' is
    ignored. Values are taken as they are, since document.normalize checks them.
    """
    if not isinstance(raw, dict):
        raw = {}
    if raw.get('middle') is not None:
        return {'middle': float(raw['middle'])}
    return {'middle': _parts()['bump']['ubm']}


def clearance_of(doc: dict) -> float | None:
    """Return the side of the opening in the metal around every hardstop (mm).

    It is the design's hardstop_clearance, else the HardStop shape's, else None.
    """
    clearance = doc.get('hardstop_clearance')
    if clearance is not None:
        return float(clearance)
    return _parts()['hardstop']['clearance']


def group_margins(g: dict) -> dict:
    """Return a merged group's own margins above 0 (mm), as ``margin_x`` and ``margin_y``.

    A margin is how far the group's rectangle reaches past its members' squares on each side. None or 0 keeps it tight
    around the squares.
    """
    margins = {}
    for key in ('margin_x', 'margin_y'):
        try:
            value = float(g.get(key) or 0)
        except (TypeError, ValueError):
            continue
        if value > 0:
            margins[key] = value
    return margins


def tidy_groups(groups: list | None, fixtures: list | None) -> list[dict]:
    """Return the merged underbump groups that still mean something, ``[{id, members, margin_x?, margin_y?}]``.

    A group keeps the members that are bumps of the design on the chip of its first one, in their order, and a bump
    is in one group at most. A group left with fewer than two members is no group.
    """
    bumps = {f['id']: f for f in fixtures or [] if f.get('kind') == 'bump'}
    tidy, taken = [], set()
    for g in groups or []:
        members = [m for m in dict.fromkeys(g.get('members') or []) if m in bumps and m not in taken]
        if members:
            first_chip = bumps[members[0]].get('chip')
            members = [m for m in members if bumps[m].get('chip') == first_chip]
        if len(members) >= 2:
            taken.update(members)
            tidy.append({'id': g['id'], 'members': members, **group_margins(g)})
    return tidy


def _bbox(rects) -> tuple[float, float, float, float]:
    """Return the bounding rectangle of rectangles ``(x0, y0, x1, y1)``."""
    rects = list(rects)
    return (min(r[0] for r in rects), min(r[1] for r in rects), max(r[2] for r in rects), max(r[3] for r in rects))


def _square_rect(x: float, y: float, side: float) -> tuple[float, float, float, float]:
    """Return the square of `side` centered on (x, y) as ``(x0, y0, x1, y1)``."""
    return (x - side / 2, y - side / 2, x + side / 2, y + side / 2)


def _facing(doc: dict, chip_id: str) -> str | None:
    """Return the chip above `chip_id` when its patterned face looks down at it, else None.

    That is a flip chip, and the bumps' other end lands on its metal.
    """
    ids = [c['id'] for c in doc.get('stack') or []]
    if chip_id not in ids or ids.index(chip_id) + 1 >= len(ids):
        return None
    above = doc['stack'][ids.index(chip_id) + 1]
    if above.get('flipped'):
        return above['id']
    return None


def underbump_rects(doc: dict, frame=None, both: bool = False) -> list[dict]:
    """Return the underbump rectangles of the design, one per bump or one per merged group.

    A group's rectangle is the bounding rectangle of its members' squares, grown by its margins.

    Parameters
    ----------
    doc : dict
        The normalized stacked document.
    frame : callable, optional
        ``(chip, x, y) -> (x, y)``. When given, each rectangle is in its chip's frame, else in the shared frame.
    both : bool
        Also give the same rectangle on the flip chip above (side 'down', on its metal facing down), where the bumps'
        other end lands.

    Returns
    -------
    list of dict
        ``[{owner, members, chip, side, middle, outer}]``. ``owner`` is the bump or group id, ``chip`` the chip the
        rectangle is on, side 'up' the chip the bumps stand on. ``middle`` is the UBM metal and ``outer`` the same
        rectangle, which the corner zones are measured on, both ``(x0, y0, x1, y1)`` in mm.

    Raises
    ------
    ValueError
        For a design with bumps and no UBM size (pads_of).
    """
    chips = {c['id']: c for c in doc.get('stack') or []}
    bumps = {f['id']: f for f in doc.get('fixtures') or [] if f.get('kind') == 'bump' and f.get('chip') in chips}
    if not bumps:
        return []
    pads = pads_of(doc)
    if pads['middle'] is None:
        raise ValueError(UBM_MISSING)
    groups = tidy_groups(doc.get('bump_groups'), list(bumps.values()))
    grouped = {m for g in groups for m in g['members']}
    units = [({'owner': g['id'], 'members': g['members']}, group_margins(g)) for g in groups]
    units += [({'owner': b, 'members': [b]}, {}) for b in bumps if b not in grouped]
    rects = []
    for u, margins in units:
        chip = bumps[u['members'][0]]['chip']
        mx, my = margins.get('margin_x', 0.0), margins.get('margin_y', 0.0)
        sides = [(chip, 'up')]
        if both:
            above = _facing(doc, chip)
            if above:
                sides.append((above, 'down'))
        for on, side in sides:
            at = [(bumps[m]['x'], bumps[m]['y']) for m in u['members']]
            if frame:
                at = [frame(chips[on], x, y) for x, y in at]

            def rect(size, at=at):
                box = _bbox(_square_rect(x, y, size) for x, y in at)
                if margins:
                    return (box[0] - mx, box[1] - my, box[2] + mx, box[3] + my)
                return box

            rects.append({**u, 'chip': on, 'side': side, 'middle': rect(pads['middle']), 'outer': rect(pads['outer'])})
    return rects


def _chip_frame(chip: dict, x: float, y: float) -> tuple[float, float]:
    """Return a point of the shared frame in the chip's own: x_chip = dx - x (flipped) or x - dx, y_chip = y - dy."""
    if chip['flipped']:
        return (chip['dx'] - x, y - chip['dy'])
    return (x - chip['dx'], y - chip['dy'])


def _rect_ring(r) -> list[list[float]]:
    """Return a rectangle ``(x0, y0, x1, y1)`` as a ring of four points rounded to 1e-9 mm."""
    return [[round(r[0], 9), round(r[1], 9)], [round(r[2], 9), round(r[1], 9)], [round(r[2], 9), round(r[3], 9)], [round(r[0], 9), round(r[3], 9)]]


def bump_shapes(doc: dict) -> list[dict]:
    """Return the bumps as shapes, each in the frame of its chip (mm).

    Every bump has its own 'bump' shape (a BUMP_VERTICES-gon of its diameter, or its square), and under it the UBM
    square ('underbump'), one rectangle for a merged group around all its members' squares. The underbump is on the chip
    the bump stands on and on the flip chip above it, where the bump lands. Each shape is on its layer of the IndiumBump
    file (BUMP_LAYERS without it), and ``fixture`` says which bump or merged group it belongs to.
    """
    chips = {c['id']: c for c in doc.get('stack') or []}
    layers = _parts()['bump']['layers']
    out = []

    def shape(owner, element, chip, ring):
        out.append({'id': f'{owner}:{element}' + ('' if chip == owner_chip.get(owner, chip) else f':{chip}'),
                    'component': owner, 'element': element, 'layer': layers[element],
                    'subtract': False, 'helper': False, 'chip': chip, 'fixture': owner, 'polygons': [[ring]]})

    rects = underbump_rects(doc, _chip_frame, both=True)
    owner_chip = {u['owner']: u['chip'] for u in rects if u['side'] == 'up'}
    for u in rects:
        shape(u['owner'], 'underbump', u['chip'], _rect_ring(u['middle']))
    for f in doc.get('fixtures') or []:
        chip = chips.get(f.get('chip'))
        if f.get('kind') != 'bump' or not chip:
            continue
        x, y = _chip_frame(chip, f['x'], f['y'])
        if (f.get('shape') or 'round') == 'round':
            ring = bump_polygon(x, y, f['size'])
        else:
            ring = _rect_ring(_square_rect(x, y, f['size']))
        shape(f['id'], 'bump', chip['id'], [[round(a, 9), round(b, 9)] for a, b in ring])
    return out


def fixture_extra_shapes(doc: dict) -> list[dict]:
    """Return the extra parts of the bumps and hardstops as shapes, each in its chip's own frame (mm).

    The extras are the shapes of the IndiumBump and HardStop files (fixture_parts) with a GDS layer of their own that the
    stack does not draw itself, such as a hardstop's post and a keep-out area around it. Each goes around its
    fixture as the file has it, on its layer, on the chip the fixture stands on or, for a shape on a facing layer, on
    the flip chip above. ``fixture`` says whose part it is.
    """
    parts = _parts()
    chips = {c['id']: c for c in doc.get('stack') or []}
    out = []
    for f in doc.get('fixtures') or []:
        extras = (parts.get(f.get('kind')) or {}).get('extras') or []
        if not extras or f.get('chip') not in chips:
            continue
        for e in extras:
            on = f['chip'] if e['face'] == 'own' else _facing(doc, f['chip'])
            if on not in chips:
                continue
            ring = [[round(v, 9) for v in _chip_frame(chips[on], f['x'] + x / 1000, f['y'] + y / 1000)] for x, y in e['ring']]
            out.append({'id': f"{f['id']}:{e['name']}", 'component': f['id'], 'element': e['name'], 'layer': e['layer'],
                        'subtract': False, 'helper': False, 'chip': on, 'fixture': f['id'], 'extra': True, 'polygons': [[ring]]})
    return out


def _zone_outline(f: dict, rect_of: dict) -> dict:
    """Return the outline of bump `f` that must keep out of the corner zones.

    That is the UBM rectangle it is in: its own UBM square or its merged group's rectangle.
    """
    r = rect_of[f['id']]
    return {'x': (r[0] + r[2]) / 2, 'y': (r[1] + r[3]) / 2, 'shape': 'rect', 'w': r[2] - r[0], 'h': r[3] - r[1]}


def _rect_overlaps(o: dict, rect) -> bool:
    """Return True when the centered rectangle `o` (x, y, w, h) overlaps `rect` by more than _EPS in both axes."""
    return (min(o['x'] + o['w'] / 2, rect[2]) - max(o['x'] - o['w'] / 2, rect[0]) > _EPS
            and min(o['y'] + o['h'] / 2, rect[3]) - max(o['y'] - o['h'] / 2, rect[1]) > _EPS)


def bump_problems(doc: dict) -> list[dict]:
    """Return the bumps of the normalized document that break the bump rules, ``[{id, problems: [text]}]``.

    The bump rules are advisory: a design that breaks them is reported in the build notes, never changed or refused. The gap is
    measured between the bump circles, so the UBM squares of neighbors may overlap; the corner zones are measured on the
    UBM rectangles. A rule of 0 is not checked.
    """
    stack = doc.get('stack') or []
    bumps = [f for f in doc.get('fixtures') or [] if f.get('kind') == 'bump']
    if len(stack) < 2 or not bumps:
        return []
    try:
        rect_of = {m: u['outer'] for u in underbump_rects(doc) for m in u['members']}
    except ValueError:  # the bumps have no UBM size (UBM_MISSING): there are no rectangles to measure
        return []
    def in_zone(outline, rect):
        if outline.get('shape') == 'rect':
            return _rect_overlaps(outline, rect)
        return _to_rect(outline, rect) < -_EPS

    rules = bump_rules(doc)
    zones = corner_zones(stack, rules['corner_zone'])
    labels = {c['id']: chip_label(stack, i) for i, c in enumerate(stack)}
    broken = []
    for f in bumps:
        problems = []
        if f['id'] in rect_of:
            outline = _zone_outline(f, rect_of)
        else:
            outline = f
        hit = sorted({labels[z['chip']] for z in zones if in_zone(outline, z['rect'])})
        if hit:
            problems.append(f"in a {rules['corner_zone'] * 1000:g} um corner zone of {', '.join(hit)}")
        near = [g['id'] for g in bumps
                if rules['min_gap'] > 0 and g is not f and g['chip'] == f['chip']
                and bump_gap(f, g) < rules['min_gap'] - _EPS]
        if near:
            problems.append(f"less than {rules['min_gap'] * 1000:g} um from {', '.join(near)}")
        if problems:
            broken.append({'id': f['id'], 'problems': problems})
    return broken


def bump_note(doc: dict) -> str | None:
    """Return one line for the build's notes about the bumps that break the bump rules, or None."""
    bad = bump_problems(doc)
    if not bad:
        return None
    shown = '; '.join(f"{b['id']} {' and '.join(b['problems'])}" for b in bad[:5])
    more = f'; and {len(bad) - 5} more' if len(bad) > 5 else ''
    return f'{len(bad)} bump(s) break the bump rules: {shown}{more}'


def hardstop_clearances(doc: dict, chip_id: str) -> list[dict]:
    """Return the openings in the metal of a chip around the hardstops standing on it, as flux holes.

    A hardstop rests on the substrate, so the chip's ground is cut away around it in a square of the design's
    clearance (clearance_of), in the chip's own frame, the same way as a flux hole. Only a chip facing up gets them.
    The flip chip above keeps its metal, which the hardstop touches. A clearance of 0 makes no opening.

    Raises
    ------
    ValueError
        When the chip has hardstops and no clearance is given.
    """
    chip = next((c for c in doc.get('stack') or [] if c['id'] == chip_id), None)
    if not chip or chip['flipped']:
        return []
    mine = [f for f in doc.get('fixtures') or [] if f.get('kind') == 'hardstop' and f.get('chip') == chip_id]
    if not mine:
        return []
    side = clearance_of(doc)
    if side is None:
        raise ValueError(CLEARANCE_MISSING)
    if not side > 0:
        return []
    out = []
    for f in mine:
        x, y = _chip_frame(chip, f['x'], f['y'])
        out.append({'id': f"{f['id']}_clearance", 'chip': chip_id, 'x': round(x, 9), 'y': round(y, 9),
                    'size': side, 'shape': 'square', 'hardstop': f['id']})
    return out


def sub_doc(doc: dict, chip_id: str) -> dict:
    """Return the document of one chip of the stack: its instances, the connections among them and its own size."""
    chip = next(c for c in doc['stack'] if c['id'] == chip_id)
    mine = {i['id'] for i in doc['instances'] if i['chip'] == chip_id}
    out = {
        'tool': doc['tool'], 'name': doc['name'], 'chip': {'size_x': chip['size_x'], 'size_y': chip['size_y']},
        'instances': [{k: copy.deepcopy(v) for k, v in i.items() if k != 'chip'} for i in doc['instances'] if i['id'] in mine],
        'connections': [copy.deepcopy(c) for c in doc['connections'] if c['a']['instance'] in mine],
        **({'etch_bias': doc['etch_bias']} if doc.get('etch_bias') else {}),
        **({'foundry': doc['foundry']} if doc.get('foundry') else {}),
        **({'gds_grid_um': list(doc['gds_grid_um'])} if doc.get('gds_grid_um') else {}),
    }
    terms = [t for t in doc.get('terminations') or [] if t['instance'] in mine]
    if terms:
        out['terminations'] = copy.deepcopy(terms)
    # Flux holes are in the chip's own frame already.
    holes = [h for h in doc.get('flux_holes') or [] if h['chip'] == chip_id]
    holes += hardstop_clearances(doc, chip_id)
    if holes:
        out['flux_holes'] = copy.deepcopy(holes)
    # Every chip of a stack has its ground plane, even one with nothing cut out of it (flux_holes.inject).
    out['ground_plane'] = True
    return out


def merge(doc: dict, parts: dict[str, dict]) -> dict:
    """Return one build result for the whole stack from the results of the chips.

    `parts` maps chip id to that chip's build result. In the merged design every shape, ground polygon and component
    is tagged with its chip, and each chip says where it is in the assembly.
    """
    ids = [c['id'] for c in doc['stack']]
    out: dict[str, Any] = {'ok': True, 'instances': {}, 'errors': {}, 'connections': [], 'terminations': []}
    for cid, part in parts.items():
        out['instances'].update({iid: {**inst, 'chip': cid} for iid, inst in (part.get('instances') or {}).items()})
        out['errors'].update(part.get('errors') or {})
        out['connections'] += [{**c, 'chip': cid} for c in part.get('connections') or []]
        out['terminations'] += part.get('terminations') or []
        notes = part.get('notes') or []
        out.setdefault('notes', []).extend(f'{chip_label(doc["stack"], ids.index(cid))}: {n}' for n in notes)
    out['design'] = merge_design(doc, {cid: part['design'] for cid, part in parts.items()})
    # The bump rules are advisory: a design that breaks them is reported in the build notes, never changed.
    note = bump_note(doc)
    if note:
        out.setdefault('notes', []).append(note)
    return out


# A chip is called by its level in the stack (Level 1 at the bottom), with a name of its own after it; its id counts as
# no name, as in frontend/src/utils/stackDoc.js chipLabel.
def chip_label(stack: list[dict], i: int) -> str:
    """Return the label of chip `i` of the stack: 'Level n', with the chip's own name after it when it has one."""
    name = str(stack[i].get('name') or '').strip()
    if name and name != stack[i]['id']:
        return f'Level {i + 1} · {name}'
    return f'Level {i + 1}'


def merge_design(doc: dict, designs: dict[str, dict]) -> dict:
    """Return the design of the whole stack from the chips' designs, by chip id.

    It adds the bumps and their extra parts as shapes, each fixture's heights, the underbump plates for the 3D view
    and the bounds of the assembly in the shared frame.
    """
    stack = doc['stack']
    layout = {z['id']: z for z in z_layout(stack)}
    first = next(iter(designs.values()))
    out: dict[str, Any] = {k: copy.deepcopy(v) for k, v in first.items() if k not in ('chips', 'shapes', 'ground', 'components', 'layers', 'bounds', 'variables')}
    out.update({'chips': [], 'shapes': [], 'ground': [], 'components': [], 'variables': {}})
    layers: set[int] = set()
    for i, c in enumerate(stack):
        part = designs[c['id']]
        z = layout[c['id']]
        info = (part.get('chips') or [{}])[0]
        out['chips'].append({
            **{k: v for k, v in info.items() if k != 'name'},
            'name': c['id'], 'label': chip_label(stack, i),
            'size': [c['size_x'], c['size_y']], 'material': c['material'], 'thickness': c['thickness'],
            'flipped': c['flipped'], 'offset': [c['dx'], c['dy']],
            'z_bottom': z['z_bottom'], 'z_top': z['z_top'], 'z_face': z['z_face'],
        })
        out['shapes'] += [{**s, 'chip': c['id']} for s in part.get('shapes') or []]
        out['ground'] += [{**g, 'chip': c['id']} for g in part.get('ground') or []]
        out['components'] += [{**k, 'chip': c['id']} for k in part.get('components') or []]
        out['variables'].update(part.get('variables') or {})
        layers.update(part.get('layers') or [])
    # The bumps and the squares under them, and the extra parts, each on its layer.
    bumps = bump_shapes(doc) + fixture_extra_shapes(doc)
    out['shapes'] += bumps
    layers.update(s['layer'] for s in bumps)
    out['layers'] = sorted(layers)
    out['fixtures'] = []
    for f in doc.get('fixtures') or []:
        lo, hi = fixture_span(doc, f)
        out['fixtures'].append({**f, 'z_bottom': lo, 'z_top': hi})
    # The underbump squares and merged rectangles in the shared frame, for the 3D view. They are on the face of the chip
    # the bumps stand on and on the face of the flip chip above, each on its metal. z is the face, and dir the way the
    # plate grows from it.
    out['underbumps'] = [{**u, 'z': layout[u['chip']]['z_face'], 'dir': 1 if u['side'] == 'up' else -1}
                         for u in underbump_rects(doc, both=True)]
    xs, ys = [], []
    for c in stack:
        hx, hy = c['size_x'] / 2, c['size_y'] / 2
        xs += [c['dx'] - hx, c['dx'] + hx]
        ys += [c['dy'] - hy, c['dy'] + hy]
    out['bounds'] = [min(xs), min(ys), max(xs), max(ys)]
    return out
