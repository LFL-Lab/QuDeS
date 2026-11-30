"""Rounded corners in a chip's ground plane, where cut-outs meet or end, corner by corner.

A design may carry ``ground_fillets``, one entry per corner::

    "ground_fillets": [{"id": "GF1", "chip": "chip2", "radius": 0.005,   # radius in mm
                        "at": [x, y]}]                                   # the corner (mm, the stack's shared frame)

A single chip's entries have no ``chip``. Their points are in the chip's own frame, and the answers below key them by
``SINGLE_CHIP``. An entry may give a region instead of a corner, ``"within": [[[x, y], ...], ...]`` (polygons, mm,
shared frame), and then every corner inside it is rounded. Such a file builds, and the Design tab converts one into
an entry per corner it rounds (``corners`` in the build's report says which).

Rounding each cut-out on its own does not round the corner two of them make where they meet (a cut-out opposite a line
running into a qubit's pocket, say), nor the straight edge a cut-out is clipped at. So the corners are taken from the
chip's ground as built, with every cut-out of layer 1 united: the components' gaps, the flux holes and the cut-outs
opposite the facing chip.

* A corner where the ground juts out (two cut-outs meeting, an inner corner of a cut-out) is cut back to an arc of
  ``radius``. That is more cut-out, a small wedge.
* A corner where the ground goes in (a corner of a cut-out) is filled out to the arc. That is a small wedge of metal,
  drawn on the ground's layer.

Only corner-sized wedges are taken, smaller than ``AREA_MAX`` x radius². A gap or a slot narrower than twice the radius
(a CPW's gap, a junction's notch) would otherwise be closed or bridged by the rounding, so it is left as it is. The
metal round a junction's landing (its cut-outs through the metal, the junction's own shapes) is never touched,
within an entry's ``keep_um`` of it (`KEEP_UM` when the entry gives none).

The wedges go into the chip's build with its cut-outs (flux_holes.inject: ``cutouts_um`` for the cuts, ``fills_um`` for
the metal), so they are in its drawing, its script, the GDS and Simulate. A corner's radius can be edited by hand like
any other entry of the document. ``candidates_first_pass`` lists the corners of a chip that can be rounded, for the
Design tab to pick from.
"""
from __future__ import annotations

import math
from typing import Any

SINGLE_CHIP = ''  # a single chip's key where the answers go by chip id (it has none)
UNIT_TO_MM = {'mm': 1.0, 'um': 1e-3, 'nm': 1e-6, 'cm': 10.0, 'm': 1e3}
AREA_MAX = 1.3  # a wedge bigger than this x radius² is not a corner (a narrow gap closed, a strip bridged): left out
AREA_MIN = 0.02  # nor one smaller than this (a 90 degree corner's is 0.215): slivers along arcs drawn as polygons
TOUCH_UM = 0.05  # pieces of a wedge this close together are one wedge
# Default keep-out (um) round a junction's landing (its cut-outs and its pads), an arbitrary value: nothing is
# rounded this close. An entry's keep_um replaces it.
KEEP_UM = 4.0
RES = 16  # arc points per quarter turn
NEAR = 0.25  # a corner entry takes the wedge within this x radius of its point
WINDOW = 30.0  # looking this many radii round it, since a wedge's hairlines run along the edges past the corner
SHARP_DEG = 20.0  # a vertex of the cut-outs' outline turning more than this is a corner, not a point along an arc
HAIR_UM = 0.1  # a wedge reaches this far into what is open already (a cut) or metal already (a fill)
TIP_MIN_DEG = 15.0  # an acute tip down to this angle is rounded too, though its wedge is bigger than AREA_MAX x r²

# Largest fillet radius an entry may ask for (mm).
_MAX_RADIUS_MM = 0.1
# Pieces of a wedge smaller than this (um²) are numerical dust.
_MIN_PIECE_UM2 = 1e-9
# An acute tip's wedge may be this much larger than a fillet takes off a straight-sided corner of its angle.
_TIP_AREA_SLACK = 1.3


class FilletError(ValueError):
    """A ground fillet entry that is not valid. The message is shown to the user."""


def normalize(raw: Any, chip_ids: list[str]) -> list[dict]:
    """Return the checked entries: corner entries ``{id, chip, radius, at}`` and region entries
    ``{id, chip, radius, within}``.

    Radii are in mm. A single chip's entries have no ``chip``. An entry may add ``keep_um``, its keep-out round a
    junction in um (`KEEP_UM` when not given). Returns ``[]`` when there are none.

    Raises
    ------
    FilletError
        When an entry is not valid.
    """
    if raw in (None, []):
        return []
    if not isinstance(raw, list):
        raise FilletError('ground_fillets must be a list of {id, chip, radius, at}')
    entries, seen = [], set()
    for n, f in enumerate(raw):
        if not isinstance(f, dict):
            raise FilletError('each ground fillet must be {id, chip, radius, at}')
        fid = str(f.get('id') or f'GF{n + 1}')
        if fid in seen:
            raise FilletError(f'Ground fillet {fid} is given twice')
        seen.add(fid)
        if chip_ids and f.get('chip') not in chip_ids:
            raise FilletError(f'Ground fillet {fid}: chip must be one of {", ".join(chip_ids)}')
        chip = {}
        if chip_ids:
            chip = {'chip': f['chip']}
        try:
            radius = float(f.get('radius'))
        except (TypeError, ValueError):
            raise FilletError(f'Ground fillet {fid}: radius must be a number (mm)') from None
        if not 0 < radius <= _MAX_RADIUS_MM:
            raise FilletError(f'Ground fillet {fid}: radius must be above 0 and at most 0.1 mm')
        if f.get('at') is not None:
            entry = {'id': fid, **chip, 'radius': radius, 'at': _corner_point(fid, f['at'])}
        else:
            entry = {'id': fid, **chip, 'radius': radius, 'within': _region(fid, f.get('within'))}
        if f.get('keep_um') is not None:
            entry['keep_um'] = _keep_um(fid, f['keep_um'])
        entries.append(entry)
    return entries


def _keep_um(fid: str, keep: Any) -> float:
    """Return an entry's junction keep-out (um), checking it is a finite number of 0 or more."""
    try:
        keep_um = float(keep)
    except (TypeError, ValueError):
        raise FilletError(f'Ground fillet {fid}: keep_um must be a number (um)') from None
    if not (math.isfinite(keep_um) and keep_um >= 0):
        raise FilletError(f'Ground fillet {fid}: keep_um must be 0 or more (um)')
    return keep_um


def keep_um_of(entries: list | None) -> float:
    """Return the junction keep-out (um) a set of fillet entries asks for.

    Parameters
    ----------
    entries : list or None
        Fillet entries, each with an optional ``keep_um``.

    Returns
    -------
    float
        The largest keep-out of the entries, so nothing is checked closer to a junction than an entry rounds. Each
        entry's is its ``keep_um``, or `KEEP_UM` when it gives none or an unreadable one. `KEEP_UM` without entries.
    """
    values = []
    for entry in entries or []:
        keep = entry.get('keep_um') if isinstance(entry, dict) else None
        try:
            values.append(KEEP_UM if keep is None else float(keep))
        except (TypeError, ValueError):
            values.append(KEEP_UM)
    if not values:
        return KEEP_UM
    return max(values)


def _corner_point(fid: str, at: Any) -> list[float]:
    """Return a corner entry's point as ``[x, y]`` (mm), checking it is two finite numbers."""
    try:
        x, y = (float(v) for v in at)
    except (TypeError, ValueError):
        raise FilletError(f'Ground fillet {fid}: at must be the corner, [x, y] (mm)') from None
    if not (math.isfinite(x) and math.isfinite(y)):
        raise FilletError(f'Ground fillet {fid}: at must be the corner, [x, y] (mm)')
    return [x, y]


def _region(fid: str, within: Any) -> list:
    """Return an entry's region as polygons of float points, checking each has three points or more."""
    try:
        polygons = [[[float(x), float(y)] for x, y in ring] for ring in within]
    except (TypeError, ValueError):
        raise FilletError(f'Ground fillet {fid}: give the corner (at: [x, y], mm) or a region (within: polygons)') from None
    if not polygons or any(len(r) < 3 for r in polygons):
        raise FilletError(f'Ground fillet {fid}: within needs at least one polygon of three points or more')
    return polygons


def _um_per_unit(design: dict) -> float:
    """Return how many um one of the build's units is."""
    return UNIT_TO_MM.get(design.get('units') or 'mm', 1.0) * 1000.0


def _valid(polygon):
    """Return a shapely polygon as it is when valid, else repaired with a zero buffer."""
    if polygon.is_valid:
        return polygon
    return polygon.buffer(0)


def _polys(polygons, k: float):
    """Return a shape's polygons, ``[[hull, hole, ...], ...]`` in the design's units, as one shapely geometry in um.

    `k` is um per design unit. Returns None when there are no polygons.
    """
    from shapely.geometry import Polygon
    from shapely.ops import unary_union

    parts = []
    for poly in polygons or []:
        if not poly or len(poly[0]) < 3:
            continue
        hull = [(x * k, y * k) for x, y in poly[0]]
        holes = [[(x * k, y * k) for x, y in h] for h in poly[1:] if len(h) >= 3]
        parts.append(_valid(Polygon(hull, holes)))
    if not parts:
        return None
    return unary_union(parts)


def _outline(polygon) -> list[list[float]]:
    """Return a polygon's outline as a ring of points rounded to 1e-6 um, without the closing point."""
    return [[round(x, 6), round(y, 6)] for x, y in list(polygon.exterior.coords)[:-1]]


def _rings(geom) -> list:
    """Return the polygons of a geometry as ``[[ring]]`` (um, rounded), outlines only since a wedge has no hole.

    An outline that is not a valid polygon as it is written, one touching itself at a point where a wedge's hair of
    overlap meets the corner, is written as the valid pieces it is made of. The layout tools refuse a self-touching
    outline.
    """
    from shapely.geometry import Polygon
    from shapely.validation import make_valid

    rings = []
    for part in getattr(geom, 'geoms', [geom]):
        if not isinstance(part, Polygon) or part.is_empty:
            continue
        ring = _outline(part)
        written = Polygon(ring)
        if written.is_valid:
            rings.append([ring])
            continue
        fixed = make_valid(written)
        for piece in getattr(fixed, 'geoms', [fixed]):
            if isinstance(piece, Polygon) and not piece.is_empty and piece.area > _MIN_PIECE_UM2:
                rings.append([_outline(piece)])
    return rings


def _junction_zone(design: dict, k: float, keep_um: float = KEEP_UM):
    """Return where nothing is rounded, keep_um round a junction's landing (its cut-outs and pads), in um, or None."""
    from shapely.ops import unary_union

    keep = []
    for shape in design.get('shapes') or []:
        # The junction metal is on a layer of its own. A junction connection's cut-outs go through the metal.
        if shape.get('kind') == 'junction' or shape.get('cuts_metal'):
            geom = _polys(shape.get('polygons'), k)
            if geom is not None and not geom.is_empty:
                keep.append(geom)
    if not keep:
        return None
    return unary_union(keep).buffer(keep_um)


def _holes(design: dict, extra_cuts_um: list):
    """Return every cut-out of layer 1 of a chip's build united, in um, or None when there are none.

    `design` is the chip's first build, and `extra_cuts_um` what goes into its second besides (the cut-outs opposite
    the facing chip).
    """
    from shapely.geometry import Polygon
    from shapely.ops import unary_union

    k = _um_per_unit(design)
    cut = []
    for shape in design.get('shapes') or []:
        if shape.get('helper') or not shape.get('subtract') or int(shape.get('layer', 1)) != 1:
            continue
        geom = _polys(shape.get('polygons'), k)
        if geom is not None and not geom.is_empty:
            cut.append(geom)
    for poly in extra_cuts_um or []:
        cut.append(_valid(Polygon(poly[0], poly[1:])))
    if not cut:
        return None
    return unary_union(cut)


def _chip_geometry(cache: dict, design: dict, extra_cuts_um: list, keep_um: float = KEEP_UM):
    """Return the chip's united cut-outs and its junctions' keep-out, worked out once per `cache` and keep_um."""
    if 'holes' not in cache:
        cache['holes'] = _holes(design, extra_cuts_um)
    zones = cache.setdefault('zones', {})
    if keep_um not in zones:
        zones[keep_um] = _junction_zone(design, _um_per_unit(design), keep_um)
    return cache['holes'], zones[keep_um]


def corner_wedges(holes, region, r: float) -> list:
    """Return the corner wedges inside `region` for radius `r` (um), as ``[(kind, wedge)]``, kind 'cut' or 'fill'.

    A wedge can come in pieces, because the arc drawn as a polygon leaves hairlines along the straight edges beside it.
    So pieces within TOUCH_UM are judged together and taken together, since a hairline left behind would stand as a
    needle of ground.
    """
    from shapely import STRtree
    from shapely.geometry import JOIN_STYLE, Polygon
    from shapely.ops import unary_union

    rnd = dict(quad_segs=RES, join_style=JOIN_STYLE.round)
    limit, least = AREA_MAX * r * r, AREA_MIN * r * r
    jutting_ground = holes.buffer(r, **rnd).buffer(-r, **rnd).difference(holes)
    cut_out_corners = holes.difference(holes.buffer(-r, **rnd).buffer(r, **rnd))
    found = []
    for kind, geom in (('cut', jutting_ground), ('fill', cut_out_corners)):
        geom = geom.intersection(region)
        pieces = [g for g in getattr(geom, 'geoms', [geom]) if isinstance(g, Polygon) and g.area > _MIN_PIECE_UM2]
        if not pieces:
            continue
        groups = unary_union([g.buffer(TOUCH_UM) for g in pieces])
        # Arcs drawn as polygons leave thousands of slivers, so every piece against every group would be slow.
        tree = STRtree(pieces)
        for group in getattr(groups, 'geoms', [groups]):
            members = [pieces[i] for i in tree.query(group, predicate='intersects')]
            area = sum(g.area for g in members)
            if least < area < limit:
                found.append((kind, unary_union(members)))
            elif area >= limit:
                wedge = unary_union(members)
                if _is_tip(holes, wedge, r, area):
                    found.append((kind, wedge))
    return found


def tip_area(angle_deg: float, r: float) -> float:
    """Return the area a fillet of radius `r` takes off a straight-sided corner of `angle_deg`.

    The angle is the one between the two edges it rounds.
    """
    t = math.radians(angle_deg)
    return r * r * (1.0 / math.tan(t / 2) - (math.pi - t) / 2)


def _is_tip(holes, wedge, r: float, area: float) -> bool:
    """Return True when a wedge bigger than a corner's usual is an acute tip being rounded.

    The alternative is a strip of ground, or a slot, narrower than 2r that the rounding would take away. A tip's corner
    angle is TIP_MIN_DEG or more, and it takes about what a fillet takes off a corner of that angle.
    """
    found = corner_turn(holes, wedge)
    if found is None:
        return False
    # The angle between the two edges, on the side being rounded.
    angle = 180.0 - found[1]
    return TIP_MIN_DEG <= angle < 90.0 and area <= _TIP_AREA_SLACK * tip_area(angle, r)


def overlapping(kind: str, wedge, holes):
    """Return the wedge grown HAIR_UM past its straight edges into what is already as it makes it.

    A cut grows into the cut-outs and a fill into the ground. Without that, a cut's edge lies exactly on the cut-out's,
    because the arc ends on it. The ground left between the two has no width, two edges meeting at a point of the arc,
    and its outline runs out along the edge and back: a needle in the drawing. Physically nothing changes, because what
    the hair covers is open, or metal, already.
    """
    from shapely.geometry import JOIN_STYLE

    grown = wedge.buffer(HAIR_UM, join_style=JOIN_STYLE.mitre, mitre_limit=10.0)
    if kind == 'cut':
        return wedge.union(grown.intersection(holes))
    return wedge.union(grown.difference(holes))


def corner_of(holes, wedge):
    """Return the corner a wedge rounds (um), which is what a corner entry needs to find it again.

    It is the vertex of the cut-outs' outline on the wedge's edge that turns most. Where none turns sharply (two curved
    cut-outs meeting), it is a point of the wedge itself. None for an empty wedge.
    """
    found = corner_turn(holes, wedge)
    if found is not None:
        return found[0]
    if wedge.is_empty:
        return None
    point = wedge.representative_point()
    return (point.x, point.y)


def _turn_deg(a, b, c) -> float | None:
    """Return how far an outline turns at `b`, coming from `a` and going to `c` (degrees), or None at a repeated point."""
    u, v = (b[0] - a[0], b[1] - a[1]), (c[0] - b[0], c[1] - b[1])
    if math.hypot(*u) < 1e-9 or math.hypot(*v) < 1e-9:
        return None
    return abs(math.degrees(math.atan2(u[0] * v[1] - u[1] * v[0], u[0] * v[0] + u[1] * v[1])))


def corner_turn(holes, wedge):
    """Return ``(vertex, turn in degrees)`` for the vertex of the cut-outs' outline on the wedge's edge that turns most.

    Only turns over SHARP_DEG count. Returns None when there is none.
    """
    from shapely.geometry import Point, Polygon

    best, turn_best = None, SHARP_DEG
    near = wedge.buffer(TOUCH_UM)
    for part in getattr(holes, 'geoms', [holes]):
        if not isinstance(part, Polygon) or not part.intersects(near):
            continue
        for ring in [part.exterior, *part.interiors]:
            points = list(ring.coords)[:-1]
            n = len(points)
            for i, b in enumerate(points):
                if not near.contains(Point(b)):
                    continue
                turn = _turn_deg(points[i - 1], b, points[(i + 1) % n])
                if turn is not None and turn > turn_best:
                    best, turn_best = b, turn
    if best is None:
        return None
    return (best, turn_best)


def wedges(design: dict, extra_cuts_um: list, entry: dict, chip: dict, cache: dict | None = None) -> tuple[list, list, list]:
    """Return the wedges one entry adds to one chip's build.

    Parameters
    ----------
    design : dict
        The chip's first build.
    extra_cuts_um : list
        The cut-outs going into the build besides its own (the ones opposite the facing chip), ``[[ring, ...]]`` in um.
    entry : dict
        A normalized fillet entry. A corner entry rounds the corner at its point only, a region entry every corner
        inside.
    chip : dict
        The chip of a stack, or None for a single chip.
    cache : dict, optional
        A dict kept for the entries of one chip, so its cut-outs united and its junctions' keep-out are worked out once.

    Returns
    -------
    cuts, fills, corners
        Cuts and fills as ``[[ring]]`` in um, and the corners rounded as ``(point, kind)`` with the point in um, all in
        the chip's own frame.
    """
    from shapely.geometry import Point, Polygon
    from shapely.ops import unary_union

    from backend.services.layout.opposite_cutouts import _to_chip

    cache = {} if cache is None else cache
    holes, zone = _chip_geometry(cache, design, extra_cuts_um, entry.get('keep_um', KEEP_UM))
    if holes is None:
        return [], [], []

    def to_um(x, y):
        """Map a point of the shared frame (mm) to the chip's frame (um)."""
        if chip:
            x, y = _to_chip(chip, x, y)
        return tuple(v * 1000.0 for v in (x, y))

    r = entry['radius'] * 1000.0
    # Only the cut-outs near the entry are looked at: the same wedges, found far faster.
    if entry.get('at') is not None:
        at = Point(to_um(*entry['at']))
        region = at.buffer(WINDOW * r)
        holes = holes.intersection(at.buffer((WINDOW + 3) * r))
    else:
        at = None
        region = unary_union([Polygon([to_um(x, y) for x, y in ring]).buffer(0) for ring in entry['within']])
        holes = holes.intersection(region.envelope.buffer(4 * r))
    if zone is not None:
        region = region.difference(zone)
    found = corner_wedges(holes, region, r)
    if at is not None:
        # The one wedge at the corner.
        near = [w for w in found if w[1].distance(at) < NEAR * r]
        found = sorted(near, key=lambda w: w[1].distance(at))[:1]
    corners = []
    for kind, wedge in found:
        point = corner_of(holes, wedge)
        if point is not None:
            corners.append((point, kind))
    # Grown into what is already as they make it, so there is no needle where they meet the edges.
    found = [(kind, overlapping(kind, w, holes)) for kind, w in found]
    return _rings_of_kind(found, 'cut'), _rings_of_kind(found, 'fill'), corners


def _rings_of_kind(found: list, kind: str) -> list:
    """Return the wedges of one kind united, as ``[[ring]]``, or ``[]`` when there are none."""
    from shapely.ops import unary_union

    if not any(k == kind for k, _ in found):
        return []
    return _rings(unary_union([w for k, w in found if k == kind]))


def polygons(doc: dict, designs: dict[str, dict], cutouts: dict[str, list], caches: dict | None = None) -> dict[str, dict]:
    """Return the document's ground fillets, chip by chip.

    Parameters
    ----------
    doc : dict
        The normalized document.
    designs : dict
        Each chip's first build, by chip id.
    cutouts : dict
        The cut-outs opposite the facing chip that go into each chip's second build, by chip id.
    caches : dict, optional
        What wedges() keeps for each chip, by chip id.

    Returns
    -------
    dict
        chip id -> ``{'cut': [[ring]], 'fill': [[ring]], 'corners': [{entry, kind, at}]}``. Rings are in um in the
        chip's own frame, and ``at`` is in mm in the shared frame.
    """
    from backend.services.layout.opposite_cutouts import _to_shared

    chips = {c['id']: c for c in doc.get('stack') or []}
    if not chips:
        # A single chip: its entries carry no chip, and its frame is the shared one.
        chips = {SINGLE_CHIP: None}
    by_chip: dict[str, dict] = {}
    caches = {} if caches is None else caches
    for entry in doc.get('ground_fillets') or []:
        cid = entry.get('chip', SINGLE_CHIP)
        if cid not in designs or cid not in chips:
            continue
        cuts, fills, corners = wedges(designs[cid], cutouts.get(cid) or [], entry, chips[cid], caches.setdefault(cid, {}))
        if not (cuts or fills):
            continue
        got = by_chip.setdefault(cid, {'cut': [], 'fill': [], 'corners': []})
        got['cut'] += cuts
        got['fill'] += fills
        got['corners'] += [{'entry': entry['id'], 'kind': kind, 'at': _shared_mm(chips[cid], point, _to_shared)}
                           for point, kind in corners]
    return by_chip


def _shared_mm(chip: dict | None, point_um, to_shared) -> list[float]:
    """Return a point of a chip's frame (um) in the shared frame (mm), rounded to 1e-7 mm."""
    x, y = point_um[0] / 1000.0, point_um[1] / 1000.0
    if chip:
        x, y = to_shared(chip, x, y)
    return [round(v, 7) for v in (x, y)]


def candidates_first_pass(design: dict, extra_cuts_um: list, radius_mm: float, done: dict | None = None,
                          within_mm: list | None = None, cache: dict | None = None,
                          keep_um: float = KEEP_UM) -> list[dict]:
    """Return the corners a fillet of `radius_mm` would round on a chip, found as the second pass finds them.

    Parameters
    ----------
    design : dict
        The chip's first build.
    extra_cuts_um : list
        The cut-outs opposite the facing chip, ``[[ring, ...]]`` in um.
    radius_mm : float
        The fillet radius (mm).
    done : dict, optional
        The build's report for the chip, ``{cut, fill}`` rings in um. Corners already rounded are left out.
    within_mm : list, optional
        ``[x0, y0, x1, y1]`` in mm in the chip's frame. Only the corners in that box (what is in view) are looked for,
        because a whole chip of meanders takes long.
    cache : dict, optional
        As wedges() keeps it for the chip.
    keep_um : float
        No corner within this distance (um) of a junction's landing is listed.

    Returns
    -------
    list of dict
        ``[{at: [x, y], kind, wedge: [[x, y], ...]}]`` in mm, in the chip's own frame.
    """
    from shapely.geometry import Polygon, box
    from shapely.ops import unary_union

    cache = {} if cache is None else cache
    holes, zone = _chip_geometry(cache, design, extra_cuts_um, keep_um)
    if holes is None:
        return []
    r = radius_mm * 1000.0
    if within_mm:
        x0, y0, x1, y1 = (v * 1000.0 for v in within_mm)
        region = box(min(x0, x1), min(y0, y1), max(x0, x1), max(y0, y1))
        holes = holes.intersection(region.buffer(4 * r))
    else:
        region = holes.envelope.buffer(10 * r)
    if zone is not None:
        region = region.difference(zone)
    rounded = [Polygon(ring[0]) for kind in ('cut', 'fill') for ring in (done or {}).get(kind, [])]
    rounded = unary_union(rounded).buffer(TOUCH_UM) if rounded else None
    candidates = []
    for kind, wedge in corner_wedges(holes, region, r):
        if rounded is not None and wedge.intersects(rounded):
            continue
        point = corner_of(holes, wedge)
        if point is None:
            continue
        largest = max(getattr(wedge, 'geoms', [wedge]), key=lambda g: g.area)
        ring = list(largest.exterior.coords)[:-1]
        candidates.append({'at': [round(point[0] / 1000.0, 9), round(point[1] / 1000.0, 9)], 'kind': kind,
                           'wedge': [[round(x / 1000.0, 9), round(y / 1000.0, 9)] for x, y in ring]})
    return candidates


def area_um2(rings: list) -> float:
    """Return the area (um²) of ``[[ring]]`` polygons, for notes and tests."""
    from shapely.geometry import Polygon

    return float(sum(Polygon(r[0]).area for r in rings))
