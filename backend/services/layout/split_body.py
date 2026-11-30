"""Split an imported body along a line the user draws (the Design tab's Split body tool).

The GDS import keeps geometry the library does not have as ``imported_polygons`` instances (imported_polygons.py). One
such body can hold what should be several components, for example a resonator that is shorted to the ground plane. The
user draws a polyline across it, and every instance the line separates becomes two or more instances of the same
component, at the same pose, with its shapes shared out among them. No coordinate of an uncut polygon changes, so the
built geometry stays as it was.

How a split is worked out, per ``imported_polygons`` instance:

1. The line is brought into the instance's own frame (micrometers, relative to the instance). Every engine places the
   component by reflecting it across its own x axis when mirrored, then turning it by ``rotation`` and moving it to
   (x, y) mm (engine_metal.py with metal_mirror.py, and the gdswell / gdsfactory references), so
   ``p_local = M R(-rotation) (p_world - (x, y)) * 1000`` with ``M = diag(1, -1)`` when mirrored.
2. Every polygon the line crosses is cut with ``shapely.ops.split``. With a gap, a strip of that width around the line
   is taken out instead (``difference`` with a flat-capped buffer); this is the only case where metal is removed.
3. The metal pieces (any role that is not a cut-out ``n/1`` or a ``helper:``) are grouped into bodies. Two pieces are
   joined where they overlap or where they share boundary that is not on the cut line. Two pieces of the same polygon
   only ever meet on the cut, so they are never joined directly.
4. Only bodies the cut actually separated count. When no connected body of the instance's metal falls apart, the line
   changes nothing. Metal the line did not separate stays with the largest new body.
5. Cut-out and helper pieces go to the body they share the most boundary with, then the one they overlap most, then the
   nearest one. A tie goes to the smaller body, so the gap of a CPW goes with its center trace and not with the ground.
6. A polygon whose pieces all end up in one body is written back exactly as it was, not as its pieces. New vertices on
   the cut are rounded to 1e-6 um (the precision the importer writes), the same way on both sides of the cut.

The largest body keeps the instance's id, so connections, terminations and other references to it still resolve. The
other bodies get new ids made from the old one (``ground_2``, ``ground_3``, ...).
"""
from __future__ import annotations

import copy
import json
import math
from typing import Any

from shapely import STRtree
from shapely.geometry import LineString, MultiPolygon, Polygon
from shapely.geometry.base import BaseGeometry
from shapely.ops import split as shapely_split, unary_union

from . import document as docmod
from . import imported_polygons

COMPONENTS = (imported_polygons.NAME, imported_polygons.METAL_NAME)
TOL = 1e-6  # um: how close boundaries must be to count as shared
MIN_SHARED = 1e-4  # um: shared boundary shorter than this is a touch at a point, not a join
DECIMALS = 6  # new vertices are written to this many decimals of a micrometer


class SplitError(docmod.LayoutDocError):
    """A split that cannot be made. The message is shown to the user."""


# --- geometry helpers -------------------------------------------------------------------------------------------------

def to_local(points_mm: list[list[float]], inst: dict) -> list[tuple[float, float]]:
    """Return points of the chip's frame (mm) in the instance's own frame (um), undoing its pose."""
    a = math.radians(float(inst.get('rotation') or 0.0))
    c, s = math.cos(a), math.sin(a)
    x0, y0 = float(inst.get('x') or 0.0), float(inst.get('y') or 0.0)
    sign = -1.0 if inst.get('mirror') else 1.0
    local = []
    for px, py in points_mm:
        dx, dy = px - x0, py - y0
        lx, ly = c * dx + s * dy, -s * dx + c * dy  # R(-rotation)
        local.append((lx * 1000.0, sign * ly * 1000.0))
    return local


def to_world(point_um: tuple[float, float], inst: dict) -> tuple[float, float]:
    """Return a point of the instance's own frame (um) in the chip's frame (mm), the inverse of to_local."""
    a = math.radians(float(inst.get('rotation') or 0.0))
    c, s = math.cos(a), math.sin(a)
    lx, ly = point_um[0] / 1000.0, point_um[1] / 1000.0
    if inst.get('mirror'):
        ly = -ly
    return float(inst.get('x') or 0.0) + c * lx - s * ly, float(inst.get('y') or 0.0) + s * lx + c * ly


def _polygon(rings: list) -> Polygon:
    """Return ``[shell, hole, ...]`` rings as a shapely polygon, dropping holes of fewer than three points."""
    shell = [(float(x), float(y)) for x, y in rings[0]]
    holes = [[(float(x), float(y)) for x, y in r] for r in rings[1:] if len(r) >= 3]
    return Polygon(shell, holes)


def _parts(geom: BaseGeometry) -> list[Polygon]:
    """Return the polygons of a geometry, leaving out lines, points and empty parts."""
    if geom.is_empty:
        return []
    if isinstance(geom, Polygon):
        return [geom]
    if isinstance(geom, MultiPolygon):
        return list(geom.geoms)
    return [g for g in getattr(geom, 'geoms', []) if isinstance(g, Polygon) and not g.is_empty]


def _ring_out(coords, original: set[tuple[float, float]]) -> list[list[float]]:
    """Return a ring as the shapes text writes it, rounding only the vertices that are not in `original`."""
    points = list(coords)
    if len(points) > 1 and points[0] == points[-1]:
        # The shapes text, like the GDS, does not repeat the first point.
        points = points[:-1]
    ring = []
    for x, y in points:
        if (x, y) not in original:
            x, y = round(x, DECIMALS), round(y, DECIMALS)
        ring.append([x, y])
    return ring


def _rings_out(poly: Polygon, original: set[tuple[float, float]]) -> list:
    """Return a polygon's outline and holes as the shapes text writes them (see _ring_out)."""
    return [_ring_out(poly.exterior.coords, original)] + [_ring_out(r.coords, original) for r in poly.interiors]


def _kind(role: str) -> str:
    """Return 'helper', 'cut' (datatype 1) or 'metal' for a shape's role."""
    if role.startswith('helper:'):
        return 'helper'
    if role.partition('/')[2] == '1':
        return 'cut'
    return 'metal'


def _grown(a: BaseGeometry) -> BaseGeometry:
    """Return a geometry grown by TOL with mitered corners, for finding shared boundary."""
    return a.buffer(TOL, join_style='mitre')


def _shared_length(a_grown: BaseGeometry, b: Polygon, exclude: BaseGeometry | None) -> float:
    """Return how much of b's boundary lies on a's, leaving out what is on the cut. `a_grown` is a grown by TOL."""
    shared = b.boundary.intersection(a_grown)
    if exclude is not None and not shared.is_empty:
        shared = shared.difference(exclude)
    return shared.length


def _components(geoms: list[Polygon], same: list[Any], exclude: BaseGeometry | None) -> list[int]:
    """Return the connected-component label of every geometry.

    Two geometries are joined where they overlap or share boundary off the cut. Two with the same `same` key (pieces of
    one polygon) are never joined directly.
    """
    parent = list(range(len(geoms)))
    grown: dict[int, BaseGeometry] = {}

    def find(i):
        while parent[i] != i:
            parent[i] = parent[parent[i]]
            i = parent[i]
        return i

    def joined(i, j):
        if geoms[i].intersection(geoms[j]).area > TOL * TOL:
            return True
        if i not in grown:
            grown[i] = _grown(geoms[i])
        return _shared_length(grown[i], geoms[j], exclude) > MIN_SHARED

    if geoms:
        tree = STRtree(geoms)
        left, right = tree.query(geoms, predicate='dwithin', distance=TOL)
        for i, j in zip(left.tolist(), right.tolist()):
            if i >= j or (same[i] is not None and same[i] == same[j]):
                continue
            ri, rj = find(i), find(j)
            if ri != rj and joined(i, j):
                parent[ri] = rj
    roots: dict[int, int] = {}
    return [roots.setdefault(find(i), len(roots)) for i in range(len(geoms))]


# --- splitting one instance ---------------------------------------------------------------------------------------------

def split_shapes(shapes_text: str, line_um: list[tuple[float, float]], gap_um: float = 0.0) -> tuple[list[str], str]:
    """Split one instance's shapes along a line.

    Parameters
    ----------
    shapes_text : str
        The instance's ``shapes`` param (imported_polygons.py).
    line_um : list of (float, float)
        The line in the instance's own frame (um).
    gap_um : float
        Width of the strip taken out along the line (um). 0 cuts without removing metal.

    Returns
    -------
    texts, why
        The ``shapes`` texts of the bodies the line separates, largest body first, and ''. ``([], why not)`` when it
        separates none. The steps are numbered as in the module docstring.
    """
    try:
        data = json.loads(shapes_text or '{}')
    except ValueError as exc:
        raise SplitError(f'shapes is not valid JSON: {exc}') from None
    items = data.get('shapes') or []
    line = LineString(line_um)
    cutter = line.buffer(gap_um / 2.0, cap_style='flat') if gap_um > 0 else None
    exclude = (cutter if cutter is not None else line).buffer(TOL)

    # Every polygon of the instance, with its role and where it sits in the shapes text.
    polys: list[dict] = []
    for si, item in enumerate(items):
        role = str(item.get('role', ''))
        for pi, rings in enumerate(item.get('polygons') or []):
            if not rings or len(rings[0]) < 3:
                continue
            geom = _polygon(rings)
            if not geom.is_valid:
                geom = geom.buffer(0)
            polys.append({'shape': si, 'index': pi, 'role': role, 'kind': _kind(role), 'rings': rings, 'geom': geom,
                          'original': {(float(x), float(y)) for ring in rings for x, y in ring}})
    metal = [p for p in polys if p['kind'] == 'metal']
    if not metal:
        return [], 'it has no metal, only cut-outs or helper shapes'
    if not any(line.intersects(p['geom']) for p in polys):
        return [], 'the line does not cross it'

    # 2. Cut every polygon the line crosses.
    pieces: list[dict] = []
    for n, p in enumerate(polys):
        g = p['geom']
        if cutter is not None:
            parts = _parts(g.difference(cutter)) if cutter.intersects(g) else [g]
        else:
            parts = _parts(shapely_split(g, line)) if line.intersects(g) else [g]
        for part in parts:
            if part.area > TOL * TOL:
                pieces.append({'poly': n, 'geom': part, 'kind': p['kind']})

    # 3. The bodies of the metal before and after the cut.
    metal_index = [n for n, p in enumerate(polys) if p['kind'] == 'metal']
    before = _components([polys[n]['geom'] for n in metal_index], [None] * len(metal_index), None)
    body_before = dict(zip(metal_index, before))
    metal_pieces = [q for q in pieces if q['kind'] == 'metal']
    after = _components([q['geom'] for q in metal_pieces], [q['poly'] for q in metal_pieces], exclude)

    # 4. Only bodies the cut separated count.
    new_of_old: dict[int, set[int]] = {}
    for q, label in zip(metal_pieces, after):
        new_of_old.setdefault(body_before[q['poly']], set()).add(label)
    separated = {old for old, news in new_of_old.items() if len(news) > 1}
    if not separated:
        return [], 'the line does not separate any of its metal'
    groups = sorted({label for q, label in zip(metal_pieces, after) if body_before[q['poly']] in separated})
    area = {g: 0.0 for g in groups}
    for q, label in zip(metal_pieces, after):
        if label in area:
            area[label] += q['geom'].area
    keeper = max(groups, key=lambda g: (area[g], -g))
    for q, label in zip(metal_pieces, after):
        q['group'] = label if label in area else keeper
        if label not in area:
            area[keeper] += q['geom'].area

    # 5. Cut-out and helper pieces go to the body they share the most boundary with, a tie to the smaller body.
    by_group: dict[int, list[Polygon]] = {g: [] for g in groups}
    for q in metal_pieces:
        by_group[q['group']].append(q['geom'])
    unions = {g: unary_union(gs) for g, gs in by_group.items()}
    grown = {g: _grown(u) for g, u in unions.items()} if any(q['kind'] != 'metal' for q in pieces) else {}
    for q in pieces:
        if q['kind'] == 'metal':
            continue
        q['group'] = min(groups, key=lambda g: (-round(_shared_length(grown[g], q['geom'], exclude), DECIMALS),
                                                -round(unions[g].intersection(q['geom']).area, DECIMALS),
                                                round(unions[g].distance(q['geom']), DECIMALS), area[g], g))

    # 6. Write each body's shapes, keeping a polygon whole where all its pieces are in one body.
    pieces_of: dict[int, list[dict]] = {}
    for q in pieces:
        pieces_of.setdefault(q['poly'], []).append(q)
    order = sorted(groups, key=lambda g: (g != keeper, -area[g], g))
    out_items: dict[int, dict[int, list]] = {g: {} for g in groups}  # group -> shape index -> polygons
    for n, p in enumerate(polys):
        qs = pieces_of.get(n, [])
        if not qs:
            continue
        targets = {q['group'] for q in qs}
        if len(targets) == 1:
            out_items[targets.pop()].setdefault(p['shape'], []).append(p['rings'])
        else:
            for q in qs:
                out_items[q['group']].setdefault(p['shape'], []).append(_rings_out(q['geom'], p['original']))
    texts = []
    for g in order:
        shapes = [{**{k: v for k, v in items[si].items() if k != 'polygons'}, 'polygons': out_items[g][si]}
                  for si in sorted(out_items[g])]
        texts.append(json.dumps({**{k: v for k, v in data.items() if k != 'shapes'}, 'shapes': shapes},
                                separators=(',', ':')))
    return texts, ''


def _new_id(base: str, used: set[str]) -> str:
    """Return the first free id ``<base>_2``, ``<base>_3``, ... and add it to `used`."""
    n = 2
    while True:
        candidate = f'{base}_{n}'
        if docmod._ID.match(candidate) and candidate not in docmod.RESERVED and candidate not in used:
            used.add(candidate)
            return candidate
        n += 1


def split_body(doc: dict, points: list[list[float]], chip: str | None = None, gap_um: float = 0.0) -> dict:
    """Split every imported body that a polyline separates.

    Parameters
    ----------
    doc : dict
        The layout document.
    points : list of [x, y]
        The polyline in mm, in the chip's frame.
    chip : str, optional
        The chip of a stack the line is drawn on. Bodies on other chips are left alone.
    gap_um : float
        Width of the strip taken out along the line (um).

    Returns
    -------
    dict
        ``{doc, split, new, message}``. `split` holds the ids of the instances that were split, each keeping its id
        on its largest body, and `new` the added ids. When nothing is separated the document comes back unchanged and
        `message` says why.

    Raises
    ------
    SplitError
        When the line or the gap is not valid.
    """
    if not isinstance(points, list) or len(points) < 2:
        raise SplitError('Draw a line of at least two points across the body')
    pts = []
    for p in points:
        if not (isinstance(p, (list, tuple)) and len(p) == 2):
            raise SplitError('Each point must be [x, y] in mm')
        x, y = float(p[0]), float(p[1])
        if not (math.isfinite(x) and math.isfinite(y)):
            raise SplitError('The points must be finite numbers')
        if not pts or (x, y) != pts[-1]:
            pts.append((x, y))
    if len(pts) < 2:
        raise SplitError('The line has no length')
    if not math.isfinite(gap_um) or gap_um < 0:
        raise SplitError('The gap cannot be negative')

    norm = docmod.normalize(doc)
    moved = {s['child'] for s in docmod.placement_order(norm)}
    used = {i['id'] for i in norm['instances']}
    stacked = bool(norm.get('stack'))
    raw_instances = copy.deepcopy(doc.get('instances') or [])
    out_instances: list[dict] = []
    split_ids, new_ids, reasons = [], [], []
    new_of: dict[str, list[str]] = {}
    for raw, inst in zip(raw_instances, norm['instances']):
        out_instances.append(raw)
        if inst['component'] not in COMPONENTS or (stacked and chip is not None and inst.get('chip') != chip):
            continue
        local = to_local([list(p) for p in pts], inst)
        texts, why = split_shapes(str(inst['params'].get('shapes') or '{}'), local, gap_um)
        if not texts:
            if why != 'the line does not cross it':
                reasons.append(f'{inst["id"]}: {why}')
            continue
        if inst['id'] in moved:
            reasons.append(f'{inst["id"]}: it is placed by a snap connection, so its pieces could not keep their place')
            continue
        raw['params'] = {**(raw.get('params') or {}), 'shapes': texts[0]}
        for text in texts[1:]:
            twin = copy.deepcopy(raw)
            twin['id'] = _new_id(inst['id'], used)
            twin['params'] = {**twin['params'], 'shapes': text}
            out_instances.append(twin)
            new_ids.append(twin['id'])
            new_of.setdefault(inst['id'], []).append(twin['id'])
        split_ids.append(inst['id'])

    if not split_ids:
        msg = 'The line does not separate any imported body'
        if reasons:
            msg += ' (' + '; '.join(reasons) + ')'
        else:
            msg += ' (it crosses none; only imported polygons can be split)'
        return {'doc': doc, 'split': [], 'new': [], 'message': msg + '. Nothing was changed.'}
    out = {**doc, 'instances': out_instances}
    # A GDS layer or a facing cut-out of the body holds for every piece.
    for key in ('gds_layers', 'opposite_cutouts'):
        entries = doc.get(key)
        if isinstance(entries, list):
            extra = [{**copy.deepcopy(e), 'id': nid} for e in entries if isinstance(e, dict)
                     for nid in new_of.get(str(e.get('id')), [])]
            if extra:
                out[key] = copy.deepcopy(entries) + extra
    docmod.normalize(out)  # the new ids and shapes must still make a valid design
    parts = len(split_ids) + len(new_ids)
    msg = f"Split {', '.join(split_ids)} into {parts} components ({', '.join(split_ids + new_ids)})."
    if reasons:
        msg += ' Not split: ' + '; '.join(reasons) + '.'
    return {'doc': out, 'split': split_ids, 'new': new_ids, 'message': msg}
