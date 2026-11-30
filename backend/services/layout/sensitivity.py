"""Drag handles for the parameters of any library component, found by measuring.

A library component (a transmon, a launchpad, a resonator) is a black box built from parameters, so nothing says which
edge a parameter moves. Instead the component is built, then built again with one numeric parameter nudged, and the
points of its outline that moved, and which way, are found. A run of neighboring points that moved together is an edge
(or a corner, or the whole shape). The displacement per unit of the parameter says how far the edge moves for each
unit, so dragging that edge by some distance means changing the parameter by distance / displacement. This works the
same for every tool, since it only needs the engine's ``build`` and ``library``.

A parameter gets no handle when nudging it changes the shape's structure (a count of meanders, a different number of
points), when it is not a number (cross-section specs, layers, text), or when it does not change the outline at all.
Metal's numbers are strings with units ('80um'), and the unit is kept.

The same nudging also finds which parameters change a distance measured with the ruler (ruler_params).
"""
from __future__ import annotations

import copy
import math
import os
import re
import time
from typing import Any

MOVED_MM = 1e-9  # a point that moved less than this (mm) did not move
NUMBER_UNIT = re.compile(r'^\s*([-+]?\d*\.?\d+(?:[eE][-+]?\d+)?)\s*([A-Za-z%]*)\s*$')
MAX_HANDLES_PER_PARAM = 4  # the four tips of a plus
KEEP_FRACTION = 0.25  # handles weaker than this fraction of the strongest are dropped
ONE_HANDLE_TOOLS = {'metal'}  # one handle per parameter, since several on the same element are confusing
SKIP_TOOLS = {'devicelayout'}  # each build is a Julia run of seconds, too slow to probe every parameter


def split_value(value: Any, ptype: str) -> tuple[float, str] | None:
    """Return ``(number, unit)`` of a parameter value, or None when it is not a plain number."""
    if isinstance(value, bool):
        return None
    if isinstance(value, (int, float)):
        return float(value), ''
    if isinstance(value, str) and ptype == 'string':
        m = NUMBER_UNIT.match(value)
        if m:
            return float(m.group(1)), m.group(2)
    return None


def nudge_size(v: float, integer: bool) -> float:
    """Return the step a parameter is nudged by: 1 for an integer or a zero value, else 5 % of the value."""
    if integer:
        return 1.0
    if v != 0:
        return abs(v) * 0.05
    return 1.0


def number_text(v: float) -> str:
    """Return a number as plain text for a Metal option ('80.5', not '8.05e1')."""
    text = f'{v:.9f}'.rstrip('0').rstrip('.')
    if text in ('', '-'):
        return '0'
    return text


def probes(entry: dict, current: dict) -> list[dict]:
    """Return the parameters worth nudging.

    Each is ``{name, index, type, value, unit, step, make}``, where ``make(new_number)`` returns the parameter value to
    write. A pair parameter gives one probe per coordinate (``index`` 0 or 1).
    """
    out = []
    for p in entry.get('params', []):
        name, ptype = p['name'], p['type']
        value = current.get(name, p['default'])
        if ptype == 'pair' and isinstance(value, (list, tuple)) and len(value) == 2:
            for i in (0, 1):
                base = float(value[i])
                pair = [float(value[0]), float(value[1])]

                def make(n, pair=pair, i=i):
                    q = list(pair)
                    q[i] = n
                    return q

                out.append({'name': name, 'index': i, 'type': ptype, 'value': base, 'unit': '', 'step': nudge_size(base, False), 'make': make})
            continue
        if ptype == 'json' and isinstance(value, dict) and isinstance(p.get('pad_defaults'), dict):
            out.extend(pad_probes(name, value, p['pad_defaults']))
            continue
        if ptype not in ('number', 'integer', 'string'):
            continue
        parts = split_value(value, ptype)
        if parts is None:
            continue
        base, unit = parts
        integer = ptype == 'integer'

        def make(n, ptype=ptype, unit=unit, integer=integer):
            if ptype == 'string':
                return f'{number_text(n)}{unit}'
            if integer:
                return int(round(n))
            return n

        out.append({'name': name, 'index': None, 'type': ptype, 'value': base, 'unit': unit, 'step': nudge_size(base, integer), 'make': make})
    return out


# Words in a pad option's name that mark a number which is not a length.
NOT_A_SIZE = ('location', 'type', 'rotation', 'angle', 'orientation', 'index')


def pad_probes(name: str, pads: dict, defaults: dict) -> list[dict]:
    """Return probes for the lengths inside each connection pad (the claw of a transmon cross: claw_length, ...).

    A pad lists only the options it changes and the others come from `defaults`, so the effective options are probed
    and a nudged one is written into the pad explicitly. Only values with a unit ('30um') are lengths.
    """
    out = []
    for pad, mine in pads.items():
        mine = mine if isinstance(mine, dict) else {}
        for key, value in {**defaults, **mine}.items():
            if any(w in key.lower() for w in NOT_A_SIZE) or not isinstance(value, str):
                continue
            parts = split_value(value, 'string')
            if parts is None or not parts[1]:
                continue
            base, unit = parts

            def make(n, pads=pads, pad=pad, key=key, unit=unit):
                new = copy.deepcopy(pads)
                new[pad] = {**(new[pad] if isinstance(new[pad], dict) else {}), key: f'{number_text(n)}{unit}'}
                return new

            out.append({'name': f'{name}.{pad}.{key}', 'path': [name, pad, key], 'label': f'{pad}: {key}', 'index': None, 'type': 'string',
                        'value': base, 'unit': unit, 'step': nudge_size(base, False), 'make': make})
    return out


def outline_of(design: dict, component: str) -> list[dict] | None:
    """Return the drawn shapes of one component, without helpers or empty shapes, in the design's order."""
    return [s for s in design['shapes'] if s['component'] == component and not s['helper'] and s['polygons']]


def rings(shape: dict) -> list[list[list[float]]]:
    """Return every ring of a shape's polygons as a list of points, without the repeated closing point."""
    all_rings = []
    for polygon in shape['polygons']:
        for ring in polygon:
            if len(ring) > 1 and ring[0] == ring[-1]:
                ring = ring[:-1]
            all_rings.append(ring)
    return all_rings


def same_structure(a: list[dict], b: list[dict]) -> bool:
    """Return True when two outlines have the same shapes with the same numbers of rings and points.

    Only then can their points be matched one by one.
    """
    if len(a) != len(b):
        return False
    for sa, sb in zip(a, b):
        if (sa['element'], sa['layer'], sa['subtract']) != (sb['element'], sb['layer'], sb['subtract']):
            return False
        ra, rb = rings(sa), rings(sb)
        if len(ra) != len(rb) or any(len(x) != len(y) for x, y in zip(ra, rb)):
            return False
    return True


def _compatible(a: tuple[float, float], b: tuple[float, float]) -> bool:
    """Return True for two displacements that belong to the same handle: about the same direction and length."""
    la, lb = math.hypot(*a), math.hypot(*b)
    cos = (a[0] * b[0] + a[1] * b[1]) / (la * lb) if la and lb else 0
    return cos >= 0.9 and 0.6 <= lb / la <= 1 / 0.6


def _runs(moved: list[bool], vecs: list[tuple[float, float]]) -> list[list[int]]:
    """Return the cyclic runs of consecutive moved points whose displacements point the same way and are about as long."""
    n = len(moved)
    if n == 0 or not any(moved):
        return []
    start = next((i for i in range(n) if not moved[i]), None)
    order = list(range(n)) if start is None else [(start + 1 + k) % n for k in range(n)]
    runs: list[list[int]] = []
    cur: list[int] = []
    for i in order:
        if not moved[i]:
            if cur:
                runs.append(cur)
                cur = []
            continue
        if cur and not _compatible(vecs[cur[-1]], vecs[i]):
            runs.append(cur)
            cur = []
        cur.append(i)
    if cur:
        runs.append(cur)
    # When every point moved, the ring has no natural start, so the last run may continue into the first.
    if start is None and len(runs) > 1 and _compatible(vecs[runs[-1][-1]], vecs[runs[0][0]]):
        runs[0] = runs.pop() + runs[0]
    return runs


def one_handle(handles: list[dict], dimension: dict | None) -> list[dict]:
    """Return the single handle a parameter keeps.

    It is the handle nearest the end of the parameter's dimension line that moves, the end that grows the dimension.
    With no dimension it is the strongest, metal before the gap cut, since handles come sorted that way.
    """
    if len(handles) <= 1:
        return handles
    if dimension:
        end = dimension['b'] if math.hypot(*dimension['vb']) >= math.hypot(*dimension['va']) - 1e-12 else dimension['a']
        return [min(handles, key=lambda h: math.hypot(h['x'] - end[0], h['y'] - end[1]))]
    return handles[:1]


def midpoint_on(points: list[list[float]]) -> list[float]:
    """Return the point half way along the path through `points`.

    It is on the outline even when the run turns a corner, where the middle of the two end points of an L-shaped run
    would be in the air beside it.
    """
    lengths = [math.hypot(b[0] - a[0], b[1] - a[1]) for a, b in zip(points, points[1:])]
    half = sum(lengths) / 2
    for (a, b), seg in zip(zip(points, points[1:]), lengths):
        if seg and half <= seg:
            t = half / seg
            return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t]
        half -= seg
    return list(points[-1])


def handles_between(base: list[dict], nudged: list[dict], step: float) -> list[dict]:
    """Return the handles for one parameter: where the outline moved, and how far per unit of the parameter (mm per unit).

    At most MAX_HANDLES_PER_PARAM are kept, the strongest first, dropping those weaker than KEEP_FRACTION of the
    strongest and those at the same place as a stronger one.
    """
    found = []
    for sa, sb in zip(base, nudged):
        for ra, rb in zip(rings(sa), rings(sb)):
            vecs = [(q[0] - p[0], q[1] - p[1]) for p, q in zip(ra, rb)]
            moved = [math.hypot(*v) > MOVED_MM for v in vecs]
            for run in _runs(moved, vecs):
                mx = sum(vecs[i][0] for i in run) / len(run)
                my = sum(vecs[i][1] for i in run) / len(run)
                if len(run) == 1:
                    at = ra[run[0]]
                else:
                    at = midpoint_on([ra[i] for i in run])
                found.append({'x': at[0], 'y': at[1], 'vx': mx / step, 'vy': my / step, 'kind': _run_kind(len(run), len(ra)), 'points': len(run), 'shape': sa['element'], 'subtract': bool(sa['subtract'])})
    if not found:
        return []
    biggest = max(math.hypot(h['vx'], h['vy']) for h in found)
    found = [h for h in found if math.hypot(h['vx'], h['vy']) >= KEEP_FRACTION * biggest]
    # Strongest first. Equal strengths, to rounding, put the metal before the gap cut around it, then keep the order found.
    found.sort(key=lambda h: (-round(math.hypot(h['vx'], h['vy']) / biggest, 6), h['subtract']))
    unique: list[dict] = []
    for h in found:
        if not any(math.hypot(h['x'] - u['x'], h['y'] - u['y']) < 1e-6 for u in unique):
            unique.append(h)
    return [_rounded(h) for h in unique[:MAX_HANDLES_PER_PARAM]]


def _run_kind(run_length: int, ring_length: int) -> str:
    """Return 'move' for a run that is the whole ring, 'edge' for two points or more, else 'vertex'."""
    if run_length == ring_length:
        return 'move'
    if run_length >= 2:
        return 'edge'
    return 'vertex'


def _rounded(handle: dict) -> dict:
    """Return a handle with its float values rounded to 1e-9."""
    return {k: (round(v, 9) if isinstance(v, float) else v) for k, v in handle.items()}


def _round9(values) -> list[float]:
    """Return a point or vector with each value rounded to 1e-9."""
    return [round(v, 9) for v in values]


UNIT_MM = {'': 1e-3, 'um': 1e-3, 'mm': 1.0, 'nm': 1e-6, 'cm': 10.0, 'm': 1000.0}  # a unit as mm (no unit: micrometers)
STRETCH_EDGE_MM = 0.008  # an edge shorter than this (8 um) must move rigidly to count, since arcs are made of such pieces
MAX_DIMENSION_POINTS = 300  # beyond this only the sides of the outline are considered


def dimension_between(base: list[dict], nudged: list[dict], step: float, value: float, unit: str) -> dict | None:
    """Return the dimension a parameter stands for: the pair of outline points whose separation is exactly the parameter.

    Nudging the parameter by `step` moves every point. Two points are the parameter's dimension when the distance
    between them grows by exactly one unit per unit of the parameter, along the line joining them, so it is the
    parameter and not the parameter plus something. That distance must also equal value x that rate, so it is not the
    parameter plus an offset. Two ends of one side of the outline are preferred, as in a CAD dimension. A symmetric pair
    that grows by two per unit (the two tips of an arm measured from its center) gives half the span, from the middle
    to one end.

    Two points on edges that slide along one line count too, when they are not straight across from each other (the
    taper start and the lead of a launch pad). The dimension is then drawn along the line of travel, between the two
    edges. Parallel edges with no corners straight across from each other are tried by best_edge_pair.

    Returns
    -------
    dict or None
        ``{a, b, va, vb, end, cutpair}``: the end points (mm), how far each moves per unit of the parameter, the
        outline vertex ``(shape, ring, index)`` that moves (where the parameter's handle belongs), and whether both
        points are on gap cuts. None when no pair fits.
    """
    unit_mm = UNIT_MM.get(unit)
    if unit_mm is None or value == 0:
        return None
    # ids holds which outline vertex (shape, ring, index) each point is, None for a center.
    pts, vecs, adjacent, ids, owner = [], [], set(), [], []
    # Per shape: whether it is a gap cut, and how big it is.
    cut, area = [], []
    for sa in base:
        cut.append(bool(sa['subtract']))
        area.append(sum(abs(sum(a[0] * b[1] - b[0] * a[1] for a, b in zip(r, r[1:] + r[:1]))) / 2 for r in rings(sa)))
    biggest_metal = max((a for a, c in zip(area, cut) if not c), default=0.0)
    # A metal piece much smaller than the main metal is a helper drawn in a gap (a junction), so a dimension on it is not
    # the one to show.
    small = [(not c) and a < 0.2 * biggest_metal for a, c in zip(area, cut)]
    for si, (sa, sb) in enumerate(zip(base, nudged)):
        for ri, (ra, rb) in enumerate(zip(rings(sa), rings(sb))):
            first = len(pts)
            for vi, (p, q) in enumerate(zip(ra, rb)):
                pts.append((p[0], p[1]))
                vecs.append(((q[0] - p[0]) / step, (q[1] - p[1]) / step))
                ids.append((si, ri, vi))
                owner.append(si)
            for i in range(len(ra)):
                adjacent.add((first + i, first + (i + 1) % len(ra)))
                adjacent.add((first + (i + 1) % len(ra), first + i))
    n = len(pts)
    if n < 2:
        return None
    real = n
    if n <= MAX_DIMENSION_POINTS:
        # The center of every outline is a point too, since a radius is measured to it. It is used only when no real pair
        # fits.
        start = 0
        for si, (sa, sb) in enumerate(zip(base, nudged)):
            for ra, rb in zip(rings(sa), rings(sb)):
                if len(ra) >= 3:
                    m = len(ra)
                    pts.append((sum(p[0] for p in ra) / m, sum(p[1] for p in ra) / m))
                    ids.append(None)
                    owner.append(si)
                    vecs.append((sum(vecs[start + t][0] for t in range(m)) / m, sum(vecs[start + t][1] for t in range(m)) / m))
                start += len(ra)
        n = len(pts)
        pairs = [(i, j) for i in range(n) for j in range(i + 1, n)]
    else:
        pairs = sorted({(min(i, j), max(i, j)) for i, j in adjacent})
    cx = sum(p[0] for p in pts[:real]) / real
    cy = sum(p[1] for p in pts[:real]) / real
    best = None
    for i, j in pairs:
        dvx, dvy = vecs[j][0] - vecs[i][0], vecs[j][1] - vecs[i][1]
        # How fast the pair spreads apart (mm per unit of the parameter), and along which line. The two points are on
        # two edges that slide along it.
        rate = math.hypot(dvx, dvy)
        if rate < 1e-12:
            continue
        ux, uy = dvx / rate, dvy / rate
        dx, dy = pts[j][0] - pts[i][0], pts[j][1] - pts[i][1]
        along = dx * ux + dy * uy  # their separation measured along that line
        offset = abs(dx * uy - dy * ux)  # how far the points are from being straight across from each other
        if along <= 1e-9 or abs(along - rate * abs(value)) > 5e-6 + 1e-5 * along:
            continue  # not the parameter itself: an offset is left over
        k = _spread_factor(rate / unit_mm)
        if not k:
            continue
        if k == 2 and (abs(math.hypot(*vecs[i]) - math.hypot(*vecs[j])) > 1e-6 or math.hypot(vecs[i][0] + vecs[j][0], vecs[i][1] + vecs[j][1]) > 1e-6):
            continue  # not symmetric about its middle
        mid = ((pts[i][0] + pts[j][0]) / 2, (pts[i][1] + pts[j][1]) / 2)
        rank = (
            0 if max(i, j) < real else 1,  # real points beat an outline's center
            1 if (small[owner[i]] or small[owner[j]]) else 0,  # the main geometry beats a junction drawn in a gap
            0 if offset < 1e-9 else 1,  # points straight across from each other beat ones that are off to the side
            1 if (cut[owner[i]] and cut[owner[j]]) else 0,  # a trace (metal) beats the gap cut around it for a width or a length
            0 if (i, j) in adjacent else 1,  # two ends of one side of the outline beat any two points
            k,
            0 if min(abs(ux), abs(uy)) < 1e-9 else 1,
            math.hypot(mid[0] - cx, mid[1] - cy),
            0,
            i,
            j,
        )
        if best is None or rank < best[0]:
            best = (rank, i, j, k, (ux, uy), along)
    edge_best = best_edge_pair(base, nudged, step, value, unit_mm, cut, small, (cx, cy))
    if edge_best is not None and (best is None or edge_best[0] < best[0]):
        return edge_best[1]
    if best is None:
        return None
    _, i, j, k, (ux, uy), along = best
    if k == 2:
        a = ((pts[i][0] + pts[j][0]) / 2, (pts[i][1] + pts[j][1]) / 2)
        va = ((vecs[i][0] + vecs[j][0]) / 2, (vecs[i][1] + vecs[j][1]) / 2)
        b, vb = pts[j], vecs[j]
        along = math.hypot(b[0] - a[0], b[1] - a[1])
    else:
        a, va = pts[i], vecs[i]
        b = (a[0] + ux * along, a[1] + uy * along)
        vb = (va[0] + (vecs[j][0] - vecs[i][0]), va[1] + (vecs[j][1] - vecs[i][1]))
    # The outline vertex that moves, the one the dimension changes by, is where the parameter's handle belongs.
    real = [x for x in (i, j) if ids[x] is not None]
    end = None
    if real:
        mover = max(real, key=lambda x: (round(math.hypot(*vecs[x]), 9), not cut[owner[x]], x == j))
        end = ids[mover]
    return {'a': _round9(a), 'b': _round9(b), 'va': _round9(va), 'vb': _round9(vb), 'end': end,
            'cutpair': bool(cut[owner[i]] and cut[owner[j]])}


def _spread_factor(ratio: float) -> int:
    """Return 1 or 2 when a pair spreads by one or two units per unit of the parameter, else 0."""
    if abs(ratio - 1) < 1e-3:
        return 1
    if abs(ratio - 2) < 1e-3:
        return 2
    return 0


def best_edge_pair(base, nudged, step, value, unit_mm, cut, small, center):
    """Return the best pair of parallel straight edges whose distance is exactly the parameter, as (rank, dimension).

    A gap is often between two edges (the tip of a trace and the tip of the cut around it) with no pair of corners
    straight across from each other. Only edges that move as a whole across themselves count. The dimension is drawn
    across them where they overlap, and the edge that moves is the one the handle belongs to. The rank compares with
    dimension_between's. Returns None when no pair fits.
    """
    edges = []
    for si, (sa, sb) in enumerate(zip(base, nudged)):
        for ri, (ra, rb) in enumerate(zip(rings(sa), rings(sb))):
            m = len(ra)
            for i in range(m):
                j = (i + 1) % m
                vi = ((rb[i][0] - ra[i][0]) / step, (rb[i][1] - ra[i][1]) / step)
                vj = ((rb[j][0] - ra[j][0]) / step, (rb[j][1] - ra[j][1]) / step)
                dx, dy = ra[j][0] - ra[i][0], ra[j][1] - ra[i][1]
                length = math.hypot(dx, dy)
                if length < 1e-9:
                    continue
                # An edge may stretch along itself (the corners of a cut move apart) but must move uniformly across itself.
                # The short segments of an arc are not edges of that kind.
                if abs((vi[0] - vj[0]) * (-dy / length) + (vi[1] - vj[1]) * (dx / length)) > 1e-7:
                    continue
                if math.hypot(vi[0] - vj[0], vi[1] - vj[1]) > 1e-7 and length < STRETCH_EDGE_MM:
                    continue
                edges.append({'si': si, 'ri': ri, 'i': i, 'p': ra[i], 'd': (dx / length, dy / length), 'len': length, 'v': vi})
    if len(edges) > 400:  # a very long outline has too many pairs to try
        return None
    best = None
    for x in range(len(edges)):
        for y in range(x + 1, len(edges)):
            e1, e2 = edges[x], edges[y]
            if abs(e1['d'][0] * e2['d'][1] - e1['d'][1] * e2['d'][0]) > 1e-6:  # not parallel
                continue
            n = (-e1['d'][1], e1['d'][0])
            along = (e2['p'][0] - e1['p'][0]) * n[0] + (e2['p'][1] - e1['p'][1]) * n[1]
            if along < 0:
                n, along = (-n[0], -n[1]), -along
            if along < 1e-9:
                continue
            s1, s2 = e1['v'][0] * n[0] + e1['v'][1] * n[1], e2['v'][0] * n[0] + e2['v'][1] * n[1]
            rate = s2 - s1
            if rate <= 1e-12 or abs(along - rate * abs(value)) > 5e-6 + 1e-5 * along:
                continue
            k = _spread_factor(rate / unit_mm)
            if not k or (k == 2 and abs(s1 + s2) > 1e-6):
                continue
            d = e1['d']
            t1 = sorted(((e1['p'][0] * d[0] + e1['p'][1] * d[1]), (e1['p'][0] + e1['len'] * d[0]) * d[0] + (e1['p'][1] + e1['len'] * d[1]) * d[1]))
            t2 = sorted(((e2['p'][0] * d[0] + e2['p'][1] * d[1]), (e2['p'][0] + e2['len'] * e2['d'][0]) * d[0] + (e2['p'][1] + e2['len'] * e2['d'][1]) * d[1]))
            lo, hi = max(t1[0], t2[0]), min(t1[1], t2[1])
            overlap = hi - lo
            at = (lo + hi) / 2 if overlap > 1e-9 else (min(max(t2[0], t1[0]), t1[1]) if t2[0] > t1[1] else t1[0])
            base_t = e1['p'][0] * d[0] + e1['p'][1] * d[1]
            a = (e1['p'][0] + d[0] * (at - base_t), e1['p'][1] + d[1] * (at - base_t))
            if k == 2:
                a = (a[0] + n[0] * along / 2, a[1] + n[1] * along / 2)  # from the middle between the two edges
            b = (e1['p'][0] + d[0] * (at - base_t) + n[0] * along, e1['p'][1] + d[1] * (at - base_t) + n[1] * along)
            mover = max((e1, e2), key=lambda e: (round(abs(e['v'][0] * n[0] + e['v'][1] * n[1]), 9), not cut[e['si']], e is e2))
            mid = ((a[0] + b[0]) / 2, (a[1] + b[1]) / 2)
            rank = (
                0,
                1 if (small[e1['si']] or small[e2['si']]) else 0,
                0 if overlap > 1e-9 else 1,
                1 if (cut[e1['si']] and cut[e2['si']]) else 0,
                1,  # an edge pair is across a gap, not along a side
                k,
                0 if min(abs(n[0]), abs(n[1])) < 1e-9 else 1,
                math.hypot(mid[0] - center[0], mid[1] - center[1]),
                1,
                x,
                y,
            )
            if best is None or rank < best[0]:
                if k == 1:
                    va = e1['v']
                else:
                    va = ((e1['v'][0] + e2['v'][0]) / 2, (e1['v'][1] + e2['v'][1]) / 2)
                best = (rank, {'a': _round9(a), 'b': _round9(b), 'va': _round9(va), 'vb': _round9(e2['v']),
                               'end': (mover['si'], mover['ri'], mover['i']),
                               'cutpair': bool(cut[e1['si']] and cut[e2['si']])})
    return best


def metal_twin(base: list[dict], nudged: list[dict], step: float, run_points: list, v: tuple, reach: float = 0.06):
    """Return the straight metal edge beside a straight edge of a cut that moves exactly the same way, or None.

    The metal edge must be parallel, within `reach` mm and overlapping. Returns ``(middle of the stretch they share, its
    shape, 'edge')``.
    """
    a, b = run_points[0], run_points[-1]
    length = math.hypot(b[0] - a[0], b[1] - a[1])
    if length < 1e-9:
        return None
    d = ((b[0] - a[0]) / length, (b[1] - a[1]) / length)
    n = (-d[1], d[0])
    tol = 1e-7 * max(step, 1e-3) + 1e-12
    lo, hi = sorted((a[0] * d[0] + a[1] * d[1], b[0] * d[0] + b[1] * d[1]))
    best = None
    for sa, sb in zip(base, nudged):
        if sa['subtract']:
            continue
        for ra, rb in zip(rings(sa), rings(sb)):
            m = len(ra)
            for i in range(m):
                j = (i + 1) % m
                vi = (rb[i][0] - ra[i][0], rb[i][1] - ra[i][1])
                vj = (rb[j][0] - ra[j][0], rb[j][1] - ra[j][1])
                if math.hypot(vi[0] - v[0], vi[1] - v[1]) > tol or math.hypot(vj[0] - v[0], vj[1] - v[1]) > tol:
                    continue
                ex, ey = ra[j][0] - ra[i][0], ra[j][1] - ra[i][1]
                el = math.hypot(ex, ey)
                if el < 1e-9 or abs((ex * d[1] - ey * d[0]) / el) > 1e-6:
                    continue
                gap = abs((ra[i][0] - a[0]) * n[0] + (ra[i][1] - a[1]) * n[1])
                t0, t1 = sorted((ra[i][0] * d[0] + ra[i][1] * d[1], ra[j][0] * d[0] + ra[j][1] * d[1]))
                share = (max(lo, t0), min(hi, t1))
                if 1e-9 < gap <= reach and share[1] - share[0] > 1e-9 and (best is None or gap < best[0]):
                    t = (share[0] + share[1]) / 2
                    foot = ((ra[i][0] * n[0] + ra[i][1] * n[1]))
                    best = (gap, (d[0] * t + n[0] * foot, d[1] * t + n[1] * foot), sa)
    return (best[1], best[2], 'edge') if best else None


def handle_at_vertex(base: list[dict], nudged: list[dict], step: float, shape: int, ring: int, index: int, direction: tuple | None = None, twin: bool = False) -> dict | None:
    """Return the handle of the side of the outline that holds vertex `index` of ring `ring` of shape `shape`.

    It sits half way along the straight edge through that vertex that moves with it. When there is a choice that is the
    edge square to `direction`, the way the parameter's dimension is measured, since that edge slides along the
    dimension. The handle moves along `direction` by as much as the vertex does in that direction, so dragging it by
    some distance changes the parameter by that distance over the vertex's movement per unit. Without an edge (a
    corner, an arc) the handle is the vertex itself. With `twin`, a length between two edges of a cut is held by the
    metal edge beside it, which it moves too.
    """
    ra, rb = rings(base[shape])[ring], rings(nudged[shape])[ring]
    vecs = [(q[0] - p[0], q[1] - p[1]) for p, q in zip(ra, rb)]
    n = len(ra)
    if math.hypot(*vecs[index]) <= MOVED_MM:
        return None
    tol = 1e-7 * max(step, 1e-3) + 1e-12

    def same_move(i, j):
        return math.hypot(vecs[i][0] - vecs[j][0], vecs[i][1] - vecs[j][1]) < tol

    def unit(i, j):
        dx, dy = ra[j][0] - ra[i][0], ra[j][1] - ra[i][1]
        length = math.hypot(dx, dy)
        return (dx / length, dy / length) if length > 1e-12 else None

    def straight(sign):
        """Return the vertices from `index` going `sign` ways round the ring while the edge keeps its direction and movement."""
        run = [index]
        first = None
        k = index
        while len(run) < n:
            nxt = (k + sign) % n
            e = unit(k, nxt)
            if nxt in run or e is None or not same_move(nxt, index) or (first is not None and abs(e[0] * first[1] - e[1] * first[0]) > 1e-6):
                break
            first = first or e
            run.append(nxt)
            k = nxt
        return run, first

    options = [straight(1), straight(-1)]
    options = [(run, e) for run, e in options if len(run) > 1]
    if options:
        d = direction
        # Square to the measured direction first, since that edge slides along it, then the longer one.
        run, _ = min(options, key=lambda o: ((abs(o[1][0] * d[0] + o[1][1] * d[1]) if d else 0), -len(o[0])))
    else:
        run = [index]
    vx, vy = vecs[index]
    if direction:
        along = vx * direction[0] + vy * direction[1]
        if abs(along) > MOVED_MM:
            vx, vy = along * direction[0], along * direction[1]
    if len(run) == 1:
        at = ra[index]
    else:
        at = midpoint_on([ra[i] for i in run])
    kind = _run_kind(len(run), n)
    sa = base[shape]
    if twin and sa['subtract'] and len(run) >= 2:
        # A length between two edges of the cut, not a gap to the metal, moves the metal beside it too: hold the metal edge.
        beside = metal_twin(base, nudged, step, [ra[i] for i in run], vecs[index])
        if beside:
            at, sa, kind = beside
            run = [0, 1]
    return _rounded({'x': at[0], 'y': at[1], 'vx': vx / step, 'vy': vy / step, 'kind': kind, 'points': len(run),
                     'shape': sa['element'], 'subtract': bool(sa['subtract'])})


def single_instance_doc(doc: dict, instance_id: str, pose: dict | None) -> dict:
    """Return the document with only one instance and no connections, the instance placed at `pose` when given."""
    inst = next(i for i in doc['instances'] if i['id'] == instance_id)
    inst = copy.deepcopy(inst)
    if pose:
        inst.update({k: pose[k] for k in ('x', 'y', 'rotation', 'mirror') if k in pose})
    return {**{k: copy.deepcopy(v) for k, v in doc.items() if k not in ('instances', 'connections')}, 'instances': [inst], 'connections': []}


def outlines_of(design: dict, components: set[str]) -> list[dict]:
    """Return outline_of for several components (a component and its routes), in the design's order."""
    return [s for s in design['shapes'] if s['component'] in components and not s['helper'] and s['polygons']]


def nudged_scene(base_doc: dict, target: tuple[str, str], probe: dict) -> dict:
    """Return `base_doc` with the probed parameter of `target` one step on.

    `target` is ``('instance', id)`` or ``('route', connection id)``.
    """
    out = copy.deepcopy(base_doc)
    kind, tid = target
    if kind == 'instance':
        holders = out['instances']
    else:
        holders = out['connections']
    holder = next(x for x in holders if x['id'] == tid)
    holder.setdefault('params', {})[probe.get('path', [probe['name']])[0]] = probe['make'](probe['value'] + probe['step'])
    return out


def nudged_doc(base_doc: dict, probe: dict) -> dict:
    """Return the single-instance document with the probed parameter moved on by one step."""
    out = copy.deepcopy(base_doc)
    out['instances'][0]['params'][probe.get('path', [probe['name']])[0]] = probe['make'](probe['value'] + probe['step'])
    return out


def budget() -> float:
    """Return how many seconds a component's handles may take, 20 s unless QUDES_HANDLE_BUDGET_S says otherwise.

    What is not probed by then is left out, and the result says it is partial. The engine host is a process of its own,
    so the setting is read from its environment.
    """
    try:
        return float(os.environ.get('QUDES_HANDLE_BUDGET_S') or 20.0)
    except ValueError:
        return 20.0


def compute(engine, doc: dict, instance_id: str, pose: dict | None = None, budget_s: float | None = None) -> dict:
    """Return the drag handles of one placed component.

    Parameters
    ----------
    engine : module
        An engine module, with ``NAME``, ``library()`` and ``build(doc)``.
    doc : dict
        The layout document.
    instance_id : str
        The component.
    pose : dict, optional
        Where the instance really is (x, y in mm, rotation, mirror), for example after a snap moved it, since the
        probe builds it alone.
    budget_s : float, optional
        Seconds the probing may take (budget()).

    Returns
    -------
    dict
        ``{instance, params: [{name, index, value, unit, step, handles, dimension, reason}], seconds, partial, note}``.
    """
    t0 = time.perf_counter()
    budget_s = budget() if budget_s is None else budget_s
    if engine.NAME in SKIP_TOOLS:
        return {'instance': instance_id, 'params': [], 'seconds': 0.0, 'partial': False,
                'note': 'Drag handles are not available for DeviceLayout.jl (each build is a Julia run).'}
    base_doc = single_instance_doc(doc, instance_id, pose)
    inst = base_doc['instances'][0]
    entry = next((e for e in engine.library() if e['name'] == inst['component']), None)
    if entry is None:
        return {'instance': instance_id, 'params': [], 'seconds': 0.0, 'partial': False, 'note': f'Unknown component {inst["component"]}'}
    base = outline_of(engine.build(base_doc)['design'], instance_id)
    results, partial = [], False
    if base:
        for probe in probes(entry, inst['params']):
            if time.perf_counter() - t0 > budget_s:
                partial = True
                break
            entry_out = {'name': probe['name'], 'index': probe['index'], 'value': probe['value'], 'unit': probe['unit'],
                         'step': probe['step'], 'handles': [], 'dimension': None, 'reason': None}
            if 'path' in probe:
                # A value inside a nested option (a pad's claw): where it lives, and what to call it.
                entry_out.update({'path': probe['path'], 'label': probe['label']})
            nudged_in = nudged_doc(base_doc, probe)
            try:
                nudged = outline_of(engine.build(nudged_in)['design'], instance_id)
            except Exception as exc:  # noqa: BLE001 - a nudge the component rejects is just not a handle
                entry_out['reason'] = f'{type(exc).__name__}: {exc}'[:120]
                results.append(entry_out)
                continue
            if not nudged or not same_structure(base, nudged):
                entry_out['reason'] = 'changes the shape of the component'
            else:
                entry_out['handles'] = handles_between(base, nudged, probe['step'])
                entry_out['dimension'] = dimension_between(base, nudged, probe['step'], probe['value'], probe['unit'])
                end = (entry_out['dimension'] or {}).pop('end', None)
                cutpair = bool((entry_out['dimension'] or {}).pop('cutpair', False))
                if engine.NAME in ONE_HANDLE_TOOLS:
                    # The handle sits on the outline element that the parameter's dimension moves (a gap's on the
                    # gap's edge, a width's on the trace's), else it is the strongest one.
                    at_end = None
                    if end:
                        direction = _dimension_direction(entry_out['dimension'])
                        at_end = handle_at_vertex(base, nudged, probe['step'], *end, direction=direction, twin=cutpair)
                    if at_end:
                        entry_out['handles'] = [at_end]
                    else:
                        entry_out['handles'] = one_handle(entry_out['handles'], entry_out['dimension'])
                if not entry_out['handles']:
                    entry_out['reason'] = 'does not move the outline'
            results.append(entry_out)
    return {'instance': instance_id, 'params': results, 'seconds': round(time.perf_counter() - t0, 2), 'partial': partial, 'note': None}


def _dimension_direction(dimension: dict | None) -> tuple[float, float] | None:
    """Return the unit vector from a dimension's start to its end, or None without a dimension of length."""
    if dimension:
        ux, uy = (dimension['b'][0] - dimension['a'][0], dimension['b'][1] - dimension['a'][1])
    else:
        ux, uy = (0, 0)
    length = math.hypot(ux, uy)
    if length > 1e-12:
        return (ux / length, uy / length)
    return None


# --- which parameters change a measured distance -----------------------------------------------------------------------------------

LOCATE_MM = 2e-4  # a measured point this close to the outline is on it (0.2 um)


def locate(base: list[dict], p: tuple[float, float]) -> tuple | None:
    """Return where on the outline a point lies, or None when it is not within LOCATE_MM of it.

    The answer is ``(shape, ring, i, j, t)``: between vertices i and j of the ring, t of the way.
    """
    best = None
    for si, sa in enumerate(base):
        for ri, ra in enumerate(rings(sa)):
            n = len(ra)
            for i in range(n):
                j = (i + 1) % n
                dx, dy = ra[j][0] - ra[i][0], ra[j][1] - ra[i][1]
                len2 = dx * dx + dy * dy
                t = 0.0 if len2 == 0 else max(0.0, min(1.0, ((p[0] - ra[i][0]) * dx + (p[1] - ra[i][1]) * dy) / len2))
                d = math.hypot(p[0] - (ra[i][0] + t * dx), p[1] - (ra[i][1] + t * dy))
                if best is None or d < best[0]:
                    best = (d, si, ri, i, j, t)
    if best and best[0] <= LOCATE_MM:
        return best[1:]
    return None


ROUTE_SUFFIX = '_route'  # a route's drawn name: '<connection id>_route'
# A route parameter is probed only as a length with its unit, not a count or a choice.
ROUTE_LENGTH_UNITS = ('um', 'mm', 'nm')


def attached_routes(doc: dict, owner: str) -> list[dict]:
    """Return the routes a ruler end on `owner` can be on.

    That is the route itself when `owner` is ``<connection id>_route``, or the routes that leave one of the component's
    pins.
    """
    return [c for c in doc.get('connections') or [] if c.get('kind') == 'route'
            and (c['id'] + ROUTE_SUFFIX == owner or owner in (c['a']['instance'], c['b']['instance']))]


def scene_doc(doc: dict, owner: str, poses: dict | None) -> dict:
    """Return a document of `owner` with its routes (attached_routes) and the components at their ends.

    Each component is where the design has it (`poses`). That is what moves when a parameter of the component or of a
    route changes: a route follows the pin it leaves and re-lays its meander, while the components at the far ends stay
    put.
    """
    routes = attached_routes(doc, owner)
    ids = {owner} | {c[e]['instance'] for c in routes for e in ('a', 'b')}
    insts = []
    for inst in doc['instances']:
        if inst['id'] in ids:
            inst = copy.deepcopy(inst)
            where = (poses or {}).get(inst['id'])
            if where:
                inst.update({k: where[k] for k in ('x', 'y', 'rotation', 'mirror') if k in where})
            insts.append(inst)
    return {**{k: copy.deepcopy(v) for k, v in doc.items() if k not in ('instances', 'connections')},
            'instances': insts, 'connections': copy.deepcopy(routes)}


def route_probes(engine, conn: dict) -> list[dict]:
    """Return a route's lengths worth nudging (its leads, meander spacing, total length, trace width, ...).

    They are given as probes() gives a component's. A length counts when it is set on the connection or has a default,
    written with a length unit.
    """
    listed = getattr(engine, 'route_params', lambda: [])()
    defaults = {p['name']: p.get('default') for p in listed if p.get('type') == 'string'}
    values = {**{k: v for k, v in defaults.items() if v}, **{k: v for k, v in (conn.get('params') or {}).items() if isinstance(v, str)}}
    entry = {'params': [{'name': k, 'type': 'string', 'default': v} for k, v in values.items()
                        if (parts := split_value(v, 'string')) and parts[1] in ROUTE_LENGTH_UNITS]}
    return probes(entry, values)


def ruler_params(engine, doc: dict, instance_id: str, points: list, pose: dict | None = None, budget_s: float | None = None,
                 axis: str | None = None, poses: dict | None = None) -> dict:
    """Return the parameters that change a distance measured between two points (mm), and how fast.

    The ends of a ruler lie on the outline of one component, or one of them does while the other is fixed (a chip edge,
    another component). Each numeric parameter is nudged to see how far each end moves, and the distance changes by the
    difference of the two movements along the ruler. Setting the distance to a chosen length then means setting that
    parameter to value + (length - distance) / rate.

    An end on a route that leaves the component, or `instance_id` naming a route (``<connection id>_route``) for its own
    leads and meander, is measured on the component built with its routes and the components at their far ends
    (scene_doc, placed by `poses`). A length that moves a pin moves the route on it.

    Parameters
    ----------
    axis : str, optional
        'x' or 'y' when the distance is only the ruler's x or y part (Cross measure), so the rate is along that axis.

    Returns
    -------
    dict
        ``{instance, params: [{name, index, path, label, value, unit, rate, d0, d1}]}``, best candidates first. ``d0``
        and ``d1`` are the movement of each end per unit, so a ruler can follow the change.
    """
    t0 = time.perf_counter()
    budget_s = budget() if budget_s is None else budget_s
    if engine.NAME in SKIP_TOOLS:
        return {'instance': instance_id, 'params': [], 'note': 'Not available for DeviceLayout.jl (each build is a Julia run).'}
    p0, p1 = (float(points[0][0]), float(points[0][1])), (float(points[1][0]), float(points[1][1]))
    length = math.hypot(p1[0] - p0[0], p1[1] - p0[1])
    if length < 1e-9:
        return {'instance': instance_id, 'params': []}
    u = ((p1[0] - p0[0]) / length, (p1[1] - p0[1]) / length)
    if axis in ('x', 'y'):
        # The x or y part only, which grows when the ends move apart along that axis.
        k = 0 if axis == 'x' else 1
        part = p1[k] - p0[k]
        if abs(part) < 1e-9:
            return {'instance': instance_id, 'params': []}
        u = (math.copysign(1.0, part), 0.0) if axis == 'x' else (0.0, math.copysign(1.0, part))
    poses = {**(poses or {}), **({instance_id: pose} if pose else {})}
    route = next((c for c in attached_routes(doc, instance_id) if c['id'] + ROUTE_SUFFIX == instance_id), None)
    names = {instance_id}
    if route is not None:
        # A route's own lengths, built with the components it joins.
        base_doc = scene_doc(doc, instance_id, poses)
        params = route_probes(engine, route)
        target = ('route', route['id'])
        base = outline_of(engine.build(base_doc)['design'], instance_id)
    else:
        base_doc = single_instance_doc(doc, instance_id, pose)
        inst = base_doc['instances'][0]
        entry = next((e for e in engine.library() if e['name'] == inst['component']), None)
        if entry is None:
            return {'instance': instance_id, 'params': []}
        params = probes(entry, inst['params'])
        target = ('instance', instance_id)
        base = outline_of(engine.build(base_doc)['design'], instance_id)
        if base and (locate(base, p0) is None or locate(base, p1) is None) and attached_routes(doc, instance_id):
            # An end off the component may be on a route that leaves it. Then measure with the routes there.
            names |= {c['id'] + ROUTE_SUFFIX for c in attached_routes(doc, instance_id)}
            scene = scene_doc(doc, instance_id, poses)
            whole = outlines_of(engine.build(scene)['design'], names)
            if whole and any(locate(base, p) is None and locate(whole, p) is not None for p in (p0, p1)):
                base_doc, base = scene, whole
            else:
                names = {instance_id}
    if not base:
        return {'instance': instance_id, 'params': []}
    where = [locate(base, p0), locate(base, p1)]
    if where[0] is None and where[1] is None:
        return {'instance': instance_id, 'params': [], 'note': 'Neither end of the ruler is on this component.'}

    def moved(nudged, w, step):
        """Return how far a point on the outline moves per unit, a point on an edge in proportion to its ends."""
        if w is None:
            # Not on this component, so it does not move.
            return (0.0, 0.0)
        si, ri, i, j, t = w
        ra, rb = rings(base[si])[ri], rings(nudged[si])[ri]
        dx = ((1 - t) * (rb[i][0] - ra[i][0]) + t * (rb[j][0] - ra[j][0])) / step
        dy = ((1 - t) * (rb[i][1] - ra[i][1]) + t * (rb[j][1] - ra[j][1])) / step
        return (dx, dy)

    def moved_edge(nudged, w, step):
        """Return how far, per unit, the edge a point is on moves across itself, or None when it cannot be told.

        It is used when the outline's points cannot be matched one by one, as for a shape merged from several, whose
        union gains or loses points as the parameter changes. The edge is matched to the nearest edge of the nudged shape
        that runs the same way. `probe` is the loop's current probe.
        """
        if w is None:
            return (0.0, 0.0)
        si, ri, i, j, t = w
        ra = rings(base[si])[ri]
        a, b = ra[i], ra[j]
        ex, ey = b[0] - a[0], b[1] - a[1]
        el = math.hypot(ex, ey)
        if el < 1e-12:
            return None
        ux_, uy_ = ex / el, ey / el
        nx, ny = -uy_, ux_
        px, py = a[0] + t * ex, a[1] + t * ey  # the point
        best = None
        for rb in rings(nudged[si]):
            m = len(rb)
            for k in range(m):
                c, d = rb[k], rb[(k + 1) % m]
                fx, fy = d[0] - c[0], d[1] - c[1]
                fl = math.hypot(fx, fy)
                if fl < 1e-12 or (fx * ux_ + fy * uy_) / fl < 0.9999:
                    continue
                off = (c[0] - px) * nx + (c[1] - py) * ny  # how far across the edge the nudged one is
                s_ = ((px - c[0]) * fx + (py - c[1]) * fy) / (fl * fl)  # how far along it the point falls
                gap = max(0.0, -s_, s_ - 1) * fl  # beyond its ends
                score = abs(off) + gap
                if best is None or score < best[0]:
                    best = (score, off)
        if best is None or best[0] > 20 * step * UNIT_MM.get(probe['unit'], 1e-3) + 1e-9:
            return None
        return (nx * best[1] / step, ny * best[1] / step)

    out = []
    for probe in params:
        if time.perf_counter() - t0 > budget_s:
            break
        nudged_in = nudged_scene(base_doc, target, probe)
        try:
            nudged = outlines_of(engine.build(nudged_in)['design'], names)
        except Exception:  # noqa: BLE001 - a nudge the component rejects just changes nothing
            continue
        if not nudged:
            continue
        if same_structure(base, nudged):
            d0, d1 = moved(nudged, where[0], probe['step']), moved(nudged, where[1], probe['step'])
        elif len(base) == len(nudged) and all((sa['element'], sa['layer'], sa['subtract']) == (sb['element'], sb['layer'], sb['subtract'])
                                              and len(rings(sa)) == len(rings(sb)) for sa, sb in zip(base, nudged)):
            # The same shapes with other numbers of points: follow the edges the ends are on.
            d0, d1 = moved_edge(nudged, where[0], probe['step']), moved_edge(nudged, where[1], probe['step'])
            if d0 is None or d1 is None:
                continue
            # An edge matched that way is only about right, so a parameter that hardly moves it (an arc's pieces
            # shifting) does not count.
            if abs((d1[0] - d0[0]) * u[0] + (d1[1] - d0[1]) * u[1]) < 0.05 * UNIT_MM.get(probe['unit'], 1e-3):
                continue
        else:
            continue
        rate = (d1[0] - d0[0]) * u[0] + (d1[1] - d0[1]) * u[1]
        if abs(rate) < 1e-9:
            continue
        if probe['unit'] in UNIT_MM and abs(rate) < 0.02 * UNIT_MM[probe['unit']]:
            continue  # moves the ruler by under 2 % of its own change (an arc's pieces shifting): not one to set
        item = {'name': probe['name'], 'index': probe['index'], 'value': probe['value'], 'unit': probe['unit'], 'rate': round(rate, 9),
                'd0': [round(d0[0], 9), round(d0[1], 9)], 'd1': [round(d1[0], 9), round(d1[1], 9)]}
        if 'path' in probe:
            item.update({'path': probe['path'], 'label': probe['label']})
        out.append(item)
    def unit_mm(item):
        return UNIT_MM.get(item['unit'], 1e-3)

    # The cleanest first: a parameter that moves the ruler one for one (a gap or a width), and moves only one end of it.
    out.sort(key=lambda it: (abs(abs(it['rate']) / unit_mm(it) - 1) > 1e-3, math.hypot(*it['d0']) > 1e-9 and math.hypot(*it['d1']) > 1e-9, -abs(it['rate'])))
    return {'instance': instance_id, 'params': out}
