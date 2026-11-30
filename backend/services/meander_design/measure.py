"""The CPW pieces of a design, measured from its metal as it is simulated rather than from what the design tool stored.

The Simulate page's design is polygons: the ground plane (design['ground'], its cutouts already taken out) and every
component's metal on top (design['shapes']). It is the same metal the GDS and the Ansys and Palace models are built
from. On each chip and layer:

- The signal metal is the components' metal outside the ground plane. Where a trace runs into the plane (a shorted
  end), it ends at the plane's edge.
- Each signal strip's centerline is its medial axis: the ridges of the Voronoi diagram of its densified outline that
  lie inside it, with the short spurs into its corners pruned. Free ends are carried on to the metal's edge.
- Along that line w is twice the distance to the strip's own edge, and w / 2 + g the distance to the ground plane.
- A line is cut where the width jumps (a pad, a socket or a claw is not CPW), at branch points (the arms of a tee
  meet at one point and are joined there), and where the metal under it changes component. Each piece therefore keeps
  the name of the component and element it is drawn as (res1_route.trace, coupler2.second_cpw).

The pieces are what extract.py models. Only the names come from the shapes; the geometry is measured.
"""
from __future__ import annotations

import math

import numpy as np
import shapely
from scipy.spatial import Voronoi
from shapely.geometry import LineString, Polygon
from shapely.ops import unary_union

UNIT_UM = {'mm': 1000.0, 'um': 1.0, 'nm': 1e-3, 'm': 1e6, 'cm': 1e4}
WIDTH_TOL = 0.15  # a strip's width may wander this much (relative) before it counts as another feature (a pad)
MIN_LEN_W = 6.0  # a piece shorter than this many widths is not a line (a pad's inside, a stub of a junction)
MAX_G_W = 8.0  # a strip whose ground is farther than this many widths away is not CPW
# w and g are given on this grid (um). A discretized arc reads a few hundredths narrow, and the same CPW measured
# again must give the same cross-section, which is the cache's key.
GRID_UM = 0.05

AXIS_HUG_FRACTION = 0.3  # a Voronoi ridge closer to the outline than this many sample steps hugs it
CORNER_WIDTHS = 1.5  # a wide stretch shorter than this many widths is a corner without a fillet, still the line
SIMPLIFY_FRACTION = 0.002  # the centerline is simplified to this share of the width (or GRID_UM, if larger)
G_SAMPLE_RANGE = (0.05, 0.95)  # g is sampled along this normalized stretch of a piece, away from its ends
G_SAMPLES = 25
G_MIN_FRACTION = 0.05  # a distance to ground under this share of the width is a trace touching the plane
STRIP_CACHE_KEPT = 4  # designs whose strips are kept


def _grid(v: float) -> float:
    """`v` on the GRID_UM grid."""
    return round(round(v / GRID_UM) * GRID_UM, 6)


def _polys(geom) -> list[Polygon]:
    """The non-empty polygons of a geometry."""
    return [g for g in getattr(geom, 'geoms', [geom]) if isinstance(g, Polygon) and not g.is_empty and g.area > 0]


def _geom(polygons, scale: float):
    """[polygon][ring][point] in design units as one shapely geometry in um."""
    shapes = [Polygon(np.asarray(p[0], float) * scale, [np.asarray(r, float) * scale for r in p[1:]])
              for p in polygons or [] if p and len(p[0]) >= 4]
    if not shapes:
        return Polygon()
    return unary_union([g.buffer(0) for g in shapes])


def layers(design: dict) -> dict:
    """The metal as the GDS is written (gds_export._bodies), split into ground and signal per chip and layer.

    Returns
    -------
    dict
        {(chip, layer): {'ground': plane (um), 'shapes': [(component, element, geometry um)], 'signal': metal off
        the plane (um)}}.
    """
    scale = UNIT_UM.get(str(design.get('units') or 'mm'), 1000.0)
    out: dict = {}
    for plane in design.get('ground') or []:
        key = (str(plane.get('chip') or ''), int(plane.get('layer') or 1))
        out.setdefault(key, {'ground': [], 'shapes': []})['ground'].append(_geom(plane.get('polygons'), scale))
    for shape in design.get('shapes') or []:
        if shape.get('helper') or shape.get('subtract') or shape.get('kind') == 'junction' or not shape.get('polygons'):
            continue
        key = (str(shape.get('chip') or ''), int(shape.get('layer') or 1))
        geometry = _geom(shape['polygons'], scale)
        entry = out.setdefault(key, {'ground': [], 'shapes': []})
        if shape.get('ground'):
            entry['ground'].append(geometry)  # merged into the plane on the Simulate page
        else:
            entry['shapes'].append((str(shape['component']), str(shape.get('element') or ''), geometry))
    for entry in out.values():
        entry['ground'] = unary_union(entry['ground']) if entry['ground'] else Polygon()
        metal = unary_union([g for _, _, g in entry['shapes']]) if entry['shapes'] else Polygon()
        entry['signal'] = metal.difference(entry['ground']) if not entry['ground'].is_empty else metal
    return out


# --- the medial axis of one strip -----------------------------------------------------------------------------------

def _densify(coords, step: float) -> list:
    """Points along a ring at most `step` apart (the closing point left out)."""
    pts = []
    c = np.asarray(coords, float)
    for a, b in zip(c[:-1], c[1:]):
        n = max(1, int(math.ceil(float(np.hypot(*(b - a))) / step)))
        pts.extend(a + (b - a) * (k / n) for k in range(n))
    return pts


def _axis_graph(poly: Polygon, step: float):
    """The medial axis of a polygon as a graph.

    Returns
    -------
    vertices : numpy.ndarray
        Voronoi vertices (um), shape (n, 2).
    radius : numpy.ndarray
        Each vertex's distance to the outline; -1 outside the polygon.
    adjacency : dict
        {i: set(j)} over the vertices on the axis.
    """
    pts = _densify(poly.exterior.coords, step)
    for ring in poly.interiors:
        pts += _densify(ring.coords, step)
    pts = np.unique(np.round(np.asarray(pts), 6), axis=0)
    if len(pts) < 4:
        return np.zeros((0, 2)), np.zeros(0), {}
    vor = Voronoi(pts)
    vertices = vor.vertices
    inside = shapely.contains_xy(poly, vertices[:, 0], vertices[:, 1])
    radius = np.full(len(vertices), -1.0)
    idx = np.flatnonzero(inside)
    radius[idx] = shapely.distance(poly.boundary, shapely.points(vertices[idx]))
    adjacency: dict[int, set] = {}
    for i, j in vor.ridge_vertices:
        if i < 0 or j < 0 or not (inside[i] and inside[j]):
            continue
        # A ridge hugging the outline (between neighboring samples, at a concave corner) is not the axis.
        if min(radius[i], radius[j]) < AXIS_HUG_FRACTION * step:
            continue
        adjacency.setdefault(i, set()).add(j)
        adjacency.setdefault(j, set()).add(i)
    return vertices, radius, adjacency


def _walk_spur(v, adj, leaf) -> tuple[list, int, float]:
    """Walk from a leaf of the axis to the first vertex that is not a plain link: (path, that vertex, length)."""
    path, prev, cur, length = [leaf], None, leaf, 0.0
    while True:
        nxt = [n for n in adj[cur] if n != prev]
        if (len(adj[cur]) != 2 and cur != leaf) or not nxt:
            break
        length += float(np.hypot(*(v[nxt[0]] - v[cur])))
        prev, cur = cur, nxt[0]
        path.append(cur)
    return path, cur, length


def _prune(v, r, adj, factor: float = 1.6, rounds: int = 6):
    """Drop the spurs of the medial axis.

    A branch from a leaf to the first fork shorter than `factor` times the local half-width reaches into a corner of
    the outline, not along the strip. Each round finds every short spur first and then removes them together: a
    square end has two (one into each corner), and the second no longer ends at a fork once the first is gone.
    """
    for _ in range(rounds):
        spurs = []
        for leaf in [n for n, nb in adj.items() if len(nb) == 1]:
            path, end, length = _walk_spur(v, adj, leaf)
            if len(adj.get(end, ())) >= 3 and length < factor * r[end]:
                spurs.append(path)
        if not spurs:
            break
        for path in spurs:
            for a, b in zip(path[:-1], path[1:]):
                adj.get(a, set()).discard(b)
                adj.get(b, set()).discard(a)
            for n in path[:-1]:
                if not adj.get(n):
                    adj.pop(n, None)
    return adj


def _paths(adj) -> list[list[int]]:
    """The axis cut at its ends and forks: lists of vertices from one end or fork to the next."""
    nodes = {n for n, nb in adj.items() if len(nb) != 2}
    seen, out = set(), []
    for n in nodes:
        for m in adj[n]:
            if (n, m) in seen:
                continue
            path, prev, cur = [n], n, m
            seen.add((n, m))
            while True:
                path.append(cur)
                if cur in nodes:
                    seen.add((cur, prev))
                    break
                nxt = [k for k in adj[cur] if k != prev]
                if not nxt:
                    break
                prev, cur = cur, nxt[0]
            out.append(path)
    return out


def _extend_to_edge(pts: np.ndarray, poly: Polygon, reach: float) -> np.ndarray:
    """Carry a free end on along its direction to the outline; pruning stops the axis about w / 2 short."""
    a, b = pts[-2], pts[-1]
    d = b - a
    n = float(np.hypot(*d))
    if n < 1e-9:
        return pts
    ray = LineString([b, b + d / n * reach])
    hit = ray.intersection(poly.boundary)
    candidates = [np.asarray(p.coords[0]) for p in getattr(hit, 'geoms', [hit])
                  if not p.is_empty and p.geom_type == 'Point']
    if not candidates:
        return pts
    end = min(candidates, key=lambda p: float(np.hypot(*(p - b))))
    return np.vstack([pts, end])


def _owners(seg: np.ndarray, shapes) -> list:
    """For each point, the (component, element) whose metal is under it, or None.

    Where shapes overlap the smallest one wins, as the most specific. `shapes` is (names [(component, element)],
    STRtree of their geometries, their areas).
    """
    names, tree, areas = shapes
    pts = shapely.points(seg)
    hit_pt, hit_shape = tree.query(pts, predicate='intersects')
    best: dict[int, int] = {}
    for p, sidx in zip(hit_pt.tolist(), hit_shape.tolist()):
        if p not in best or areas[sidx] < areas[best[p]]:
            best[p] = sidx
    return [names[best[k]] if k in best else None for k in range(len(seg))]


def _split_runs(flags: list[bool]) -> list[tuple[int, int]]:
    """The (first, last) index of every run of True in `flags`."""
    out, start = [], None
    for k, f in enumerate(flags + [False]):
        if f and start is None:
            start = k
        elif not f and start is not None:
            out.append((start, k - 1))
            start = None
    return out


_CACHE: dict[str, list] = {}  # the metal's fingerprint -> its strips (a whole chip takes seconds; the page asks often)


def _fingerprint(design: dict) -> str:
    """A hash of everything the measurement reads: units, shapes and ground."""
    import hashlib
    import json

    keys = ('units', 'shapes', 'ground')
    return hashlib.sha1(json.dumps([design.get(k) for k in keys], sort_keys=True, default=str).encode()).hexdigest()


def strips(design: dict) -> list[dict]:
    """Every CPW piece of the design.

    Returns
    -------
    list of dict
        {'component', 'element', 'pts' (um, shape (k, 2)), 'w', 'g', 'chip', 'layer'}, each a fresh copy.
    """
    key = _fingerprint(design)
    if key not in _CACHE:
        if len(_CACHE) >= STRIP_CACHE_KEPT:
            _CACHE.pop(next(iter(_CACHE)))
        _CACHE[key] = _measure(design)
    return [{**p, 'pts': p['pts'].copy()} for p in _CACHE[key]]


_POLY_CACHE: dict = {}  # a piece of signal metal (and the ground and shapes around it) -> its strips
POLY_CACHE_KEPT = 4000


def _measure(design: dict) -> list[dict]:
    """Every connected piece of signal metal, measured.

    A piece is taken from before when it, the ground around it and the shapes it is drawn in are unchanged, so editing
    one route does not measure the rest of the chip again.
    """
    import hashlib

    out = []
    for (chip, layer), entry in layers(design).items():
        ground = entry['ground']
        if ground.is_empty:
            continue
        geoms = [g for _, _, g in entry['shapes']]
        shapes = ([(c, e) for c, e, _ in entry['shapes']], shapely.STRtree(geoms), [g.area for g in geoms])
        for poly in _polys(entry['signal']):
            w_est = 2 * poly.area / max(poly.length, 1e-9)
            near = ground.intersection(poly.buffer((MAX_G_W + 1) * max(w_est, 1.0)))
            own = sorted((shapes[0][i], round(shapes[2][i], 3)) for i in shapes[1].query(poly, predicate='intersects'))
            key = hashlib.sha1(b'|'.join([chip.encode(), str(layer).encode(), poly.wkb, near.wkb,
                                          repr(own).encode()])).hexdigest()
            if key not in _POLY_CACHE:
                if len(_POLY_CACHE) >= POLY_CACHE_KEPT:
                    _POLY_CACHE.pop(next(iter(_POLY_CACHE)))
                _POLY_CACHE[key] = _measure_poly(poly, ground, shapes, chip, layer)
            out += [{**p, 'pts': p['pts'].copy()} for p in _POLY_CACHE[key]]
    return out


def _width_ok_flags(path: list, pts: np.ndarray, rad: np.ndarray, w_ref: float, degree: dict) -> list[bool]:
    """Which points of an axis path are on the line itself, by width.

    A corner without a fillet widens the metal for about a width and is still the line; a pad, socket or claw stays
    wide much longer. At a fork the arms meet, so the run to it is kept even where the junction widens the metal.
    """
    ok = [abs(2 * x - w_ref) <= WIDTH_TOL * w_ref for x in rad]
    along = np.concatenate([[0.0], np.cumsum(np.hypot(*np.diff(pts, axis=0).T))])
    for i0, i1 in _split_runs([not f for f in ok]):
        if 0 < i0 and i1 < len(ok) - 1 and along[i1 + 1] - along[i0 - 1] < CORNER_WIDTHS * w_ref:
            ok[i0:i1 + 1] = [True] * (i1 - i0 + 1)
    for end in (0, len(path) - 1):
        if degree.get(path[end], 0) >= 3:
            k = end
            direction = 1 if end == 0 else -1
            while 0 <= k < len(ok) and not ok[k]:
                ok[k] = True
                k += direction
    return ok


def _measure_poly(poly, ground, shapes, chip: str, layer: int) -> list[dict]:
    """The CPW pieces of one connected piece of signal metal."""
    out = []
    w_est = 2 * poly.area / max(poly.length, 1e-9)  # a long strip: area / (perimeter / 2) = w
    if w_est <= 0:
        return out
    step = max(min(w_est / 6.0, 1.0), 0.05)
    v, r, adj = _axis_graph(poly, step)
    if not adj:
        return out
    adj = _prune(v, r, adj)
    degree = {n: len(nb) for n, nb in adj.items()}
    for path in _paths(adj):
        pts = v[path]
        rad = r[path]
        if len(pts) < 2:
            continue
        w_ref = 2 * float(np.median(rad))
        ok = _width_ok_flags(path, pts, rad, w_ref, degree)
        for i0, i1 in _split_runs(ok):
            seg = pts[i0:i1 + 1]
            if len(seg) < 2:
                continue
            # Free ends (a leaf of the axis) are carried on to the metal's edge.
            if i0 == 0 and degree.get(path[0], 0) == 1:
                seg = _extend_to_edge(seg[::-1], poly, 2 * w_ref)[::-1]
            if i1 == len(path) - 1 and degree.get(path[-1], 0) == 1:
                seg = _extend_to_edge(seg, poly, 2 * w_ref)
            out.extend(_pieces_of_run(seg, w_ref, ground, shapes, chip, layer))
    return out


def _fill_unowned(owners: list) -> None:
    """Give each point with no owner the next owner along (wrapping back), in place; ('', '') when there is none."""
    for k in range(len(owners)):
        if owners[k] is not None:
            continue
        owners[k] = next((o for o in owners[k:] + owners[:k][::-1] if o is not None), ('', ''))


def _owner_runs(seg: np.ndarray, owners: list, w_ref: float) -> list[list]:
    """Stretches of a segment by owner, as [first index, last index, owner].

    A stretch shorter than a width (a sliver of a launch pad or a socket where the line enters it) takes its longer
    neighbor's name.
    """
    runs = []
    for k in range(len(seg)):
        if runs and owners[k] == runs[-1][2]:
            runs[-1][1] = k
        else:
            runs.append([max(k - 1, 0), k, owners[k]])

    def run_length(run):
        if run[1] <= run[0]:
            return 0.0
        return float(np.sum(np.hypot(*np.diff(seg[run[0]:run[1] + 1], axis=0).T)))

    while len(runs) > 1:
        k = min(range(len(runs)), key=lambda i: run_length(runs[i]))
        if run_length(runs[k]) >= w_ref:
            break
        neighbors = [i for i in (k - 1, k + 1) if 0 <= i < len(runs)]
        j = max(neighbors, key=lambda i: run_length(runs[i]))
        lo, hi = sorted((j, k))
        runs[lo:hi + 1] = [[runs[lo][0], runs[hi][1], runs[j][2]]]
    return runs


def _pieces_of_run(seg: np.ndarray, w_ref: float, ground, shapes, chip: str, layer: int) -> list[dict]:
    """The CPW pieces of one run of constant width, cut where the component under it changes."""
    line = LineString(seg)
    if line.length < MIN_LEN_W * w_ref:
        return []
    owners = _owners(seg, shapes)
    _fill_unowned(owners)
    out = []
    for a, b, owner in _owner_runs(seg, owners, w_ref):
        part = seg[a:b + 1]
        if len(part) < 2:
            continue
        part_line = LineString(part)
        if part_line.length < 1e-6:
            continue
        # Simplified to the grid: the medial axis zig-zags by a few hundredths of a um, which would read as kinks
        # along a straight, and a straight in bits is not a coupled section.
        simple = np.asarray(part_line.simplify(max(SIMPLIFY_FRACTION * w_ref, GRID_UM),
                                               preserve_topology=False).coords)
        # g is the ground edge's distance beyond the strip's own edge. Where the trace touches the plane (a shorted
        # end) it is 0 and left out.
        samples = [part_line.interpolate(t, normalized=True) for t in np.linspace(*G_SAMPLE_RANGE, G_SAMPLES)]
        to_ground = np.array([ground.boundary.distance(p) for p in samples])
        g_vals = to_ground - w_ref / 2
        g_vals = g_vals[g_vals > G_MIN_FRACTION * w_ref]
        if not len(g_vals):
            continue
        g = float(np.median(g_vals))
        if g > MAX_G_W * w_ref:
            continue
        comp, elem = owner
        out.append({'component': comp, 'element': elem, 'pts': simple, 'w': _grid(w_ref), 'g': _grid(g),
                    'chip': chip, 'layer': layer})
    return out
