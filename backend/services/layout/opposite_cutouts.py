"""Cut-outs in the facing chip: the metal of the chip across the gap, cleared opposite a component or a route.

A stack may carry ``opposite_cutouts``:

    "opposite_cutouts": [{"id": "LP1", "spacing": 0.003}]

``id`` names an instance, or a connection for its route, and ``spacing`` is in mm. Optional keys:

* ``parts``, such as ``["prime_cpw"]``, clears only those parts of the component, with their gaps.
* ``within``, ``[[[x, y], ...], ...]``, clears only inside these polygons (mm, the stack's shared frame), so part of a
  line.
* ``exact: true`` clears the ``within`` polygons themselves, grown by the spacing, instead of the component's footprint
  inside them.
* ``fillet``, a radius in mm, rounds every corner of the cut-out, including the straight ends a ``within`` clip leaves.

``within`` is how a cut-out limited to polygons drawn by hand clears the ground over only a stretch of a resonator.
The footprint is cut to the polygons before it is grown by the spacing, and the polygons can be edited by hand like any
other. A component may have one cut-out without ``within`` and one with it, such as a coupler with its feedline part
cleared whole and a stretch of its resonator arm cleared inside its ``within`` polygons. With ``exact`` the polygons
are the cut-out as they are: a strip narrower than the line's gaps, or a block over a meander that also clears the
ground between its arms.

For each entry, the footprint of the component on its chip (every shape of it, the metal and the gaps it cuts, united)
is grown by ``spacing`` on every side with sharp corners kept. It is cut out of the ground of the chip facing it across
the gap: the flip chip above a face-up chip, or the face-up chip below a flip chip. The cut-outs go into that chip's
build like its flux holes (``cutouts_um``, see flux_holes.inject), so they are in its drawing, its script, the GDS and
Simulate.

The footprint comes from the build of the component's own chip, so a stack with cut-outs is built in two passes
(manager.build): every chip, then again each chip that gets cut-outs.
"""
from __future__ import annotations

import math
from typing import Any

UNIT_TO_MM = {'mm': 1.0, 'um': 1e-3, 'nm': 1e-6, 'cm': 10.0, 'm': 1000.0}


MAX_FILLET_MM = 0.1  # largest corner radius a cut-out may ask for


class CutoutError(ValueError):
    """A malformed ``opposite_cutouts`` entry."""


def _checked_parts(cid: str, parts: Any) -> None:
    """Raise CutoutError unless `parts` is empty or a list of non-empty part names."""
    if parts in (None, []):
        return
    if isinstance(parts, list) and all(isinstance(x, str) and x for x in parts):
        return
    raise CutoutError(f'Cut-out of {cid}: parts must be a list of the names of its parts')


def _checked_fillet(cid: str, raw: Any) -> float:
    """Return a cut-out's fillet radius (mm, 0 for none). Raises CutoutError when it is not a number in range."""
    try:
        fillet = float(raw or 0)
    except (TypeError, ValueError):
        raise CutoutError(f'Cut-out of {cid}: the fillet must be a number (mm)') from None
    if not math.isfinite(fillet) or not 0 <= fillet <= MAX_FILLET_MM:
        raise CutoutError(f'Cut-out of {cid}: the fillet must be between 0 and 0.1 mm')
    return fillet


def normalize(raw: Any, instance_ids: set[str], connection_ids: set[str]) -> list[dict]:
    """Check a stack's ``opposite_cutouts`` and return them in canonical form.

    An entry for a component or connection that is not in the design is dropped. So is a second entry for the same
    component: one with ``within`` and one without are kept.

    Parameters
    ----------
    raw : Any
        The document's ``opposite_cutouts`` value, or None.
    instance_ids, connection_ids : set of str
        The ids of the design's components and routes.

    Returns
    -------
    list of dict
        ``{id, spacing, parts?, within?, exact?, fillet?}`` per entry, lengths in mm.

    Raises
    ------
    CutoutError
        For a malformed entry, a negative spacing, bad parts or ``within`` polygons, or a fillet out of range.
    """
    if raw in (None, []):
        return []
    if not isinstance(raw, list):
        raise CutoutError('opposite_cutouts must be a list')
    cutouts, seen = [], set()
    for i, item in enumerate(raw, 1):
        if not isinstance(item, dict):
            raise CutoutError(f'Cut-out {i} must be an object')
        cid = str(item.get('id') or '')
        key = (cid, item.get('within') not in (None, []))
        if key in seen or not (cid in instance_ids or cid in connection_ids):
            continue
        try:
            spacing = float(item.get('spacing', 0))
        except (TypeError, ValueError):
            raise CutoutError(f'Cut-out of {cid}: the spacing must be a number') from None
        if not math.isfinite(spacing) or spacing < 0:
            raise CutoutError(f'Cut-out of {cid}: the spacing cannot be negative')
        seen.add(key)
        parts = item.get('parts')
        _checked_parts(cid, parts)
        within = _within(cid, item.get('within'))
        exact = bool(item.get('exact')) and bool(within)
        fillet = _checked_fillet(cid, item.get('fillet'))
        entry = {'id': cid, 'spacing': spacing}
        if parts:
            entry['parts'] = list(dict.fromkeys(parts))
        if within:
            entry['within'] = within
        if exact:
            entry['exact'] = True
        if fillet > 0:
            entry['fillet'] = fillet
        cutouts.append(entry)
    return cutouts


def _within(cid: str, raw: Any) -> list:
    """Return the checked ``within`` polygons, ``[[[x, y], ...], ...]``, each with at least three points."""
    if raw in (None, []):
        return []
    try:
        polys = [[[float(p[0]), float(p[1])] for p in ring] for ring in raw]
    except (TypeError, ValueError, IndexError):
        raise CutoutError(f'Cut-out of {cid}: within must be a list of polygons of [x, y] points') from None
    if any(len(r) < 3 or not all(math.isfinite(v) for p in r for v in p) for r in polys):
        raise CutoutError(f'Cut-out of {cid}: each polygon of within needs at least three points')
    return polys


def facing(doc: dict, chip_id: str) -> str | None:
    """Return the chip whose patterned face looks at `chip_id`'s across the gap, or None.

    A face-up chip faces a flipped chip directly above it, and a flipped chip faces a face-up chip directly below it.
    """
    stack = doc.get('stack') or []
    ids = [c['id'] for c in stack]
    if chip_id not in ids:
        return None
    i = ids.index(chip_id)
    if not stack[i]['flipped']:
        return stack[i + 1]['id'] if i + 1 < len(stack) and stack[i + 1]['flipped'] else None
    return stack[i - 1]['id'] if i > 0 and not stack[i - 1]['flipped'] else None


def chip_of(doc: dict, item_id: str) -> str | None:
    """Return the chip an instance is on, or a connection by its first instance. None for an unknown id."""
    first = (doc.get('stack') or [{}])[0].get('id')
    for inst in doc.get('instances') or []:
        if inst['id'] == item_id:
            return inst.get('chip') or first
    for c in doc.get('connections') or []:
        if c['id'] == item_id:
            return chip_of(doc, c['a']['instance'])
    return None


def _to_shared(chip: dict, x: float, y: float) -> tuple[float, float]:
    """Return a point of `chip`'s own frame (mm) in the stack's shared frame. A flipped chip sees x mirrored."""
    return (chip['dx'] - x if chip['flipped'] else chip['dx'] + x, chip['dy'] + y)


def _to_chip(chip: dict, x: float, y: float) -> tuple[float, float]:
    """Return a point of the stack's shared frame (mm) in `chip`'s own frame, the inverse of :func:`_to_shared`."""
    return (chip['dx'] - x if chip['flipped'] else x - chip['dx'], y - chip['dy'])


def in_parts(element: str, parts: list[str] | None) -> bool:
    """Return whether a shape, by its element name, is one of the parts asked for.

    A shape matches a part when it is the part itself or a gap named after it: a coupled line tee's ``'prime_cpw_sub'``
    goes with ``'prime_cpw'``. With no parts, every shape matches.
    """
    return not parts or any(element == p or element.startswith(f'{p}_') for p in parts)


def footprint(design: dict, item_id: str, parts: list[str] | None = None):
    """Return the united outline of a component's shapes in a chip's build, or None.

    Parameters
    ----------
    design : dict
        The chip's built design.
    item_id : str
        An instance id, or a connection id for its route.
    parts : list of str, optional
        Only these parts (see :func:`in_parts`).

    Returns
    -------
    shapely geometry or None
        The outlines (holes ignored) united, in mm in that chip's frame. None when nothing matches.
    """
    from shapely.geometry import Polygon
    from shapely.ops import unary_union

    to_mm = UNIT_TO_MM.get(design.get('units') or 'mm', 1.0)
    names = {item_id, f'{item_id}_route'}
    outlines = []
    for shape in design.get('shapes') or []:
        if shape.get('component') not in names or shape.get('helper'):
            continue
        if not in_parts(str(shape.get('element') or ''), parts):
            continue
        for poly in shape.get('polygons') or []:
            if not poly or len(poly[0]) < 3:
                continue
            outline = Polygon([(x * to_mm, y * to_mm) for x, y in poly[0]])
            if not outline.is_valid:
                outline = outline.buffer(0)
            if not outline.is_empty:
                outlines.append(outline)
    return unary_union(outlines) if outlines else None


def rounded(shape, r: float):
    """Return `shape` (shapely, mm) with every corner rounded to radius `r` (mm).

    The inner corners are filled to an arc by a closing, then the outer ones are cut back by an opening. A piece
    narrower than 2r would vanish in the opening, so a piece that loses half its area or more is kept as it was.
    """
    from shapely.geometry import JOIN_STYLE, Polygon
    from shapely.ops import unary_union

    round_join = dict(quad_segs=16, join_style=JOIN_STYLE.round)
    pieces = []
    for piece in getattr(shape, 'geoms', [shape]):
        if not isinstance(piece, Polygon) or piece.is_empty:
            continue
        smoothed = piece.buffer(r, **round_join).buffer(-r, **round_join).buffer(-r, **round_join).buffer(r, **round_join)
        if not smoothed.is_empty and smoothed.area > 0.5 * piece.area:
            pieces.append(smoothed)
        else:
            pieces.append(piece)
    return unary_union(pieces) if pieces else shape


def polygons(doc: dict, designs: dict[str, dict]) -> dict[str, list]:
    """Return the cut-outs to make in each chip's ground, from the chips' builds.

    Parameters
    ----------
    doc : dict
        The stack document.
    designs : dict
        Chip id -> that chip's built design.

    Returns
    -------
    dict
        Chip id -> the cut-outs as ``[[ring]]`` polygons, in um in that chip's own frame.
    """
    from shapely.geometry import JOIN_STYLE, Polygon
    from shapely.ops import transform, unary_union

    chips = {c['id']: c for c in doc.get('stack') or []}
    by_chip: dict[str, list] = {}
    for cut in doc.get('opposite_cutouts') or []:
        src = chip_of(doc, cut['id'])
        tgt = facing(doc, src) if src else None
        if not tgt or src not in designs:
            continue
        if cut.get('exact'):
            # The polygons as they are, already in the stack's shared frame.
            shape = unary_union([Polygon(r).buffer(0) for r in cut['within']])
        else:
            shape = footprint(designs[src], cut['id'], cut.get('parts'))
            if shape is None:
                continue
            # A mirror is a rigid move, so growing the shape afterwards gives the same result.
            shape = transform(lambda x, y, c=chips[src]: _to_shared(c, x, y), shape)
        if cut.get('within') and not cut.get('exact'):
            shape = shape.intersection(unary_union([Polygon(r).buffer(0) for r in cut['within']]))
            if shape.is_empty:
                continue
        grown = shape.buffer(cut['spacing'], join_style=JOIN_STYLE.mitre, mitre_limit=10) if cut['spacing'] > 0 else shape
        if cut.get('fillet'):
            grown = rounded(grown, cut['fillet'])
        pieces = [g for g in getattr(grown, 'geoms', [grown]) if isinstance(g, Polygon)]
        for piece in pieces:
            if piece.is_empty:
                continue
            # The outline only: everything opposite the component is cleared whole.
            ring = [list(_to_chip(chips[tgt], x, y)) for x, y in list(piece.exterior.coords)[:-1]]
            by_chip.setdefault(tgt, []).append([[[round(x * 1000, 6), round(y * 1000, 6)] for x, y in ring]])
    return by_chip
