"""Cut coplanar-waveguide traces free from the ground and from pads, by a fixed geometric rule.

A flat GDS file draws a shorted quarter-wave resonator as one polygon with the ground plane, and a line that ends on a
qubit pad as one polygon with the pad. The importer wants them as separate bodies. Morphological opening (``split_necks``)
can separate thin runs from wide bodies, but where it cuts depends on the opening radius, and it cannot tell a trace from
a thin strip of ground. This module finds the traces from the gaps that define them and cuts each one where those gaps
end. It never moves or reshapes metal: every body is a piece of the input, the bodies together are the input (to the
1 nm grid where a cut meets a slanted edge), and the only new boundaries are the recorded cut lines.

The rule, in the order it is applied:

1. *Gaps.* The gaps are the chip outline minus the metal (a positive-metal file such as a chip drawn as metal on one layer) or the drawn
   cut-outs (a negative file). A gap is *narrow* where two of its edges face each other, nearly parallel, closer than
   ``max_gap_um``. A CPW gap is narrow by construction; the pocket around a pad is not.
2. *Strips.* A *strip* is metal between two edges of narrow gaps that face each other, nearly parallel, closer than
   ``max_width_um``, with nothing but metal between them. This is the cross-section of a CPW (gap, center conductor,
   gap), and following the strips follows the line's centerline. Strips are measured with KLayout's projection metric,
   so a strip ends exactly where either of its bounding gap edges ends. Metal pieces smaller than a square of the widest
   trace (a tee, a sharp corner, the wedges between the cross-sections of a polygonal bend) join the strips they touch.
3. *Signal or ground.* A thin strip of ground (a few um wide) between a resonator
   and its feedline has the same cross-section as a trace. A CPW gap always separates a signal conductor from ground, so
   the strips are colored across the gaps: the ground plane (metal that touches the chip outline, or any very large
   body) is ground; a strip that faces ground across a narrow gap is signal; a strip that faces only signal is ground.
4. *Ends.* A signal strip that touches ground is a *short*: it is cut there, across the strip, on the line where its gaps
   end. A signal strip that runs into a body that is not ground and holds a square ``pad_min_um`` wide (a pad) is cut on
   the same kind of line, where its gaps widen into the pad's pocket. A body narrower than that (a claw) belongs to the
   trace.
5. *Checks.* A trace that would be cut from the ground in two or more places is not a trace but ground (a strip between
   two slots, for example), and a trace shorter than ``min_trace_um`` is left alone. Both keep the plain ground plane and
   small features from being cut.

The result lists the bodies, the cut lines (each with the two bodies it separates) and the CPW segments found, each with
its width, gap, length and centerline. All coordinates are on the importer's grid (1 nm, or the file's finer unit).
"""
from __future__ import annotations

import math
from dataclasses import dataclass, field
from typing import Iterable

import klayout.db as db

from backend.services.gds_import.regionio import unit_um

PROBE_NM = 2  # grid units: how far beyond an edge a probe point is placed to find what lies there


@dataclass
class Settings:
    """Tolerances of the rule, in micrometers and degrees.

    The defaults are wide on purpose: an etch-biased drawing (a CPW whose center conductor is drawn wider and whose
    gaps are drawn narrower than nominal) must be found as readily as the nominal one, and the rule needs only upper
    bounds, not a target width.
    """
    max_width_um: float = 30.0  # the widest center conductor that counts as a trace
    max_gap_um: float = 30.0  # the widest gap that counts as a CPW gap; a pocket is wider
    angle_tol_deg: float = 15.0  # how far from parallel the two sides of a strip or gap may be (arc segments, tapers)
    pad_min_um: float = 40.0  # a body that holds a square this wide is a pad, not part of the trace
    min_trace_um: float = 50.0  # a signal body shorter than this is not cut from the ground
    ground_min_area_um2: float = 2.5e5  # a body this large (0.25 mm2) is ground even away from the chip outline
    heal_um: float = 0.5  # closes the narrowest slivers between neighboring strip cross-sections

    @classmethod
    def from_dict(cls, data: dict | None) -> 'Settings':
        """Settings from a dict of overrides; unknown keys and None values are ignored."""
        settings = cls()
        for key, value in (data or {}).items():
            if hasattr(settings, key) and value is not None:
                setattr(settings, key, float(value))
        return settings

    def to_dict(self) -> dict:
        """The settings as a plain dict."""
        return dict(self.__dict__)


@dataclass
class Cut:
    """A line along which a trace was cut from the ground (a short) or from a pad."""

    id: str
    kind: str  # 'short' (trace to ground) or 'pad' (trace to a pad)
    points: list[tuple[int, int]]  # the cut line, in grid units, usually two points; the trace lies on its right
    width_nm: int  # the trace width at the cut, in grid units
    trace: str  # body id of the trace
    other: str  # body id of the ground or pad

    def length_nm(self) -> float:
        """The length of the cut line, in nm."""
        return sum(math.dist(a, b) for a, b in zip(self.points, self.points[1:]))


@dataclass
class Segment:
    """One CPW strip found in the metal: its body, width, gap and centerline (nm)."""

    id: str
    body: str
    width_nm: float
    gap_nm: float | None
    length_nm: float
    centerline: list[list[tuple[int, int]]]  # one or more polylines, in grid units


@dataclass
class Body:
    """One connected piece of metal after the cuts."""

    id: str
    kind: str  # 'ground', 'trace', 'pad' or 'other'
    region: db.Region


@dataclass
class Split:
    """The result of split: the metal and gaps it worked on, and the bodies, cuts and segments it found."""

    metal: db.Region
    gaps: db.Region
    bodies: list[Body] = field(default_factory=list)
    cuts: list[Cut] = field(default_factory=list)
    segments: list[Segment] = field(default_factory=list)
    settings: Settings = field(default_factory=Settings)

    def traces_cut(self) -> list[str]:
        """Ids of the trace bodies that were cut from something."""
        return sorted({c.trace for c in self.cuts})

    def body(self, bid: str) -> Body:
        """The body with id `bid`."""
        return next(b for b in self.bodies if b.id == bid)

    def to_dict(self, offset_nm: tuple[int, int] = (0, 0)) -> dict:
        """A JSON-ready summary in micrometers, shifted by `offset_nm` (the import's recentring)."""
        ox, oy = offset_nm

        def pt(p):
            return [round((p[0] + ox) * unit_um(), 4), round((p[1] + oy) * unit_um(), 4)]

        return {
            'settings': self.settings.to_dict(),
            'bodies': [{'id': b.id, 'kind': b.kind, 'area_um2': round(b.region.area() * unit_um() ** 2, 3)}
                       for b in self.bodies],
            'cuts': [{'id': c.id, 'kind': c.kind, 'points': [pt(p) for p in c.points],
                      'width_um': round(c.width_nm * unit_um(), 4), 'trace': c.trace, 'other': c.other}
                     for c in self.cuts],
            'segments': [{'id': s.id, 'body': s.body, 'width_um': round(s.width_nm * unit_um(), 4),
                          'gap_um': None if s.gap_nm is None else round(s.gap_nm * unit_um(), 4),
                          'length_um': round(s.length_nm * unit_um(), 2),
                          'centerline': [[pt(p) for p in line] for line in s.centerline]} for s in self.segments],
            'traces_cut': len(self.traces_cut()),
        }


# ---- small geometry helpers ---------------------------------------------------------------------------------------


def _nm(um: float) -> int:
    """A length in micrometers as whole grid units (grid units (1 nm, or the file's finer unit); at least 1)."""
    return max(1, int(round(um / unit_um())))


def _pure(pairs: db.EdgePairs, within: db.Region) -> list[db.EdgePair]:
    """The edge pairs whose quadrilateral (the area between the two edges) lies inside `within`, give or take the grid."""
    quads = db.Region()
    quads.merged_semantics = False
    for ep in pairs.each():
        poly = ep.polygon(0)
        if poly.area() > 0:
            quads.insert(poly)
    kept = set(quads.inside(within.sized(PROBE_NM)).each())
    return [ep for ep in pairs.each() if ep.polygon(0) in kept]


def _left_probe(edge: db.Edge, at: float = 0.5, dist: int = PROBE_NM, short_ok: bool = False) -> db.Point | None:
    """A point `dist` nm to the left of `edge`, at fraction `at` along it.

    KLayout keeps a polygon's interior on the right of its edges, so the left is outside. Returns None for an edge
    shorter than four probe distances, unless `short_ok`.
    """
    dx, dy = edge.p2.x - edge.p1.x, edge.p2.y - edge.p1.y
    n = math.hypot(dx, dy)
    if n == 0 or (n < 4 * dist and not short_ok):
        return None
    x = edge.p1.x + at * dx - dist * dy / n
    y = edge.p1.y + at * dy + dist * dx / n
    return db.Point(int(round(x)), int(round(y)))


class _Locator:
    """Which of a set of disjoint polygons holds a point.

    The polygons' bounding boxes are binned on a coarse grid and tested smallest first. Polygons with many points, such
    as the ground plane, are broken into small parts first, so a point test stays cheap.
    """

    MAX_POINTS = 64

    def __init__(self, polygons: list[db.Polygon], cell_nm: int = 50_000):
        self.cell = cell_nm
        self.parts: list[tuple[db.Polygon, db.Box, int]] = []
        for i, poly in enumerate(polygons):
            if poly.num_points() > self.MAX_POINTS:
                for part in db.Region(poly).break_polygons(self.MAX_POINTS, 4.0).each():
                    self.parts.append((part, part.bbox(), i))
            else:
                self.parts.append((poly, poly.bbox(), i))
        self.grid: dict[tuple[int, int], list[int]] = {}
        for n in sorted(range(len(self.parts)), key=lambda n: self.parts[n][0].area()):
            b = self.parts[n][1]
            for gx in range(b.left // cell_nm, b.right // cell_nm + 1):
                for gy in range(b.bottom // cell_nm, b.top // cell_nm + 1):
                    self.grid.setdefault((gx, gy), []).append(n)

    def find(self, p: db.Point) -> int | None:
        """The index of the polygon that holds `p`, or None."""
        for n in self.grid.get((p.x // self.cell, p.y // self.cell), ()):
            poly, box, i = self.parts[n]
            if box.contains(p) and poly.inside(p):
                return i
        return None


class _Union:
    """Union-find over the integers 0 to n - 1; a joined set is named by its smallest member."""

    def __init__(self, n: int):
        self.parent = list(range(n))

    def find(self, a: int) -> int:
        while self.parent[a] != a:
            self.parent[a] = self.parent[self.parent[a]]
            a = self.parent[a]
        return a

    def join(self, a: int, b: int) -> None:
        ra, rb = self.find(a), self.find(b)
        if ra != rb:
            self.parent[max(ra, rb)] = min(ra, rb)


def _median(values: list[tuple[float, float]]) -> float | None:
    """The length-weighted median of (value, weight) pairs."""
    vals = sorted(v for v in values if v[1] > 0)
    if not vals:
        return None
    half, acc = sum(w for _, w in vals) / 2.0, 0.0
    for v, w in vals:
        acc += w
        if acc >= half:
            return v
    return vals[-1][0]


def _chain(segments: list[tuple[tuple[float, float], tuple[float, float]]], tol: float) -> list[list[tuple[int, int]]]:
    """Midline pieces joined end to end into polylines (an end joins the nearest free end within `tol`)."""
    cell: dict[tuple[int, int], list[tuple[int, int]]] = {}  # grid cell -> [(segment, which end)]

    def key(p):
        return int(p[0] // tol), int(p[1] // tol)

    for j, seg in enumerate(segments):
        for end in (0, 1):
            cell.setdefault(key(seg[end]), []).append((j, end))
    used = [False] * len(segments)

    def nearest(p):
        best, best_d = None, tol
        kx, ky = key(p)
        for gx in (kx - 1, kx, kx + 1):
            for gy in (ky - 1, ky, ky + 1):
                for j, end in cell.get((gx, gy), ()):
                    if not used[j]:
                        d = math.dist(p, segments[j][end])
                        if d < best_d:
                            best, best_d = (j, end), d
        return best

    lines = []
    for start in range(len(segments)):
        if used[start]:
            continue
        used[start] = True
        line = [segments[start][0], segments[start][1]]
        for front in (False, True):
            while True:
                hit = nearest(line[0] if front else line[-1])
                if hit is None:
                    break
                j, end = hit
                used[j] = True
                far = segments[j][1 - end]  # the other end of the joined piece
                if front:
                    line.insert(0, far)
                else:
                    line.append(far)
        lines.append(_simplify(line, tol / 20.0))
    return [[(int(round(x)), int(round(y))) for x, y in line] for line in lines]


def _simplify(line: list[tuple[float, float]], eps: float) -> list[tuple[float, float]]:
    """Drop points that lie within `eps` of the straight line through their neighbors."""
    if len(line) < 3:
        return line
    out = [line[0]]
    for i in range(1, len(line) - 1):
        a, b, c = out[-1], line[i], line[i + 1]
        ab = (b[0] - a[0], b[1] - a[1])
        ac = (c[0] - a[0], c[1] - a[1])
        n = math.hypot(*ac)
        if n == 0 or abs(ab[0] * ac[1] - ab[1] * ac[0]) / n > eps:
            out.append(b)
    out.append(line[-1])
    return out


def _join_edges(edges: list[db.Edge]) -> list[tuple[int, int]]:
    """Touching edges of one polygon as one polyline, the cut line, in the polygon's direction (its inside on the
    right)."""
    if not edges:
        return []
    pts = [(edges[0].p1.x, edges[0].p1.y), (edges[0].p2.x, edges[0].p2.y)]
    rest = edges[1:]
    progressed = True
    while rest and progressed:
        progressed = False
        for e in list(rest):
            a, b = (e.p1.x, e.p1.y), (e.p2.x, e.p2.y)
            if b == pts[0]:  # the edges of a polygon run one way round: joining keeps their direction
                pts.insert(0, a)
            elif a == pts[-1]:
                pts.append(b)
            else:
                continue
            rest.remove(e)
            progressed = True
    return [(int(x), int(y)) for x, y in _simplify([(float(x), float(y)) for x, y in pts], 1.0)]


# ---- the rule ------------------------------------------------------------------------------------------------------


def split(region: db.Region, outline: db.Region | db.Box, settings: Settings | None = None, *,
          negative: bool = False) -> Split:
    """Split metal into bodies at CPW shorts and pad ends.

    Parameters
    ----------
    region : klayout.db.Region
        The metal of a positive file or, with ``negative=True``, the drawn cut-outs.
    outline : klayout.db.Region or klayout.db.Box
        The chip outline.
    settings : Settings, optional
        The tolerances of the rule; the defaults when omitted.
    negative : bool
        Whether `region` is cut-outs rather than metal.

    Returns
    -------
    Split
        Everything on the importer's grid (1 nm, or the file's finer unit).
    """
    s = settings or Settings()
    out_r = (outline if isinstance(outline, db.Region) else db.Region(outline)).merged()
    if negative:
        gaps = (region & out_r).merged()
        metal = (out_r - gaps).merged()
    else:
        metal = (region & out_r).merged()
        gaps = (out_r - metal).merged()
    result = Split(metal=metal, gaps=gaps, settings=s)
    if metal.is_empty():
        return result
    edge_of = _OutlineTest(out_r)

    strips, gap_pairs, strip_pairs = _strips(metal, gaps, s)
    big = s.ground_min_area_um2 / (unit_um() * unit_um())
    pad_r = _nm(s.pad_min_um) // 2

    def plain_kind(p: db.Polygon) -> str:
        """The kind of a body when no strip was found at all."""
        if p.area() >= big or edge_of(p):
            return 'ground'
        return 'pad' if pad_r > 0 and not db.Region(p).sized(-pad_r).is_empty() else 'other'

    if strips.is_empty():
        for i, p in enumerate(metal.each()):
            result.bodies.append(Body(f'b{i + 1}', plain_kind(p), db.Region(p)))
        return result

    # The nodes are the strips first, then the rest of the metal; together they are the metal, without overlap. A
    # piece of metal smaller than a square of the widest trace is not a body of its own. It is a wedge where the
    # cross-sections of a polygonal bend do not meet, a tee, a sharp corner or a crumb. It touches nothing but strips,
    # since two pieces of the rest never touch, so it goes to the strips it joins.
    rest = (metal - strips).merged()
    small = _nm(s.max_width_um) ** 2
    bits = rest.with_area(0, small, False)
    if not bits.is_empty():
        strips = (strips + bits).merged()
        rest = rest.with_area(small, None, False)
    c_polys = list(strips.each())
    w_polys = list(rest.each())
    nodes = c_polys + w_polys
    nc = len(c_polys)
    loc = _Locator(nodes)

    widths, mids = _cross_sections(strip_pairs, loc, nc)
    facing, gaps_of = _facing(gap_pairs, loc, nc, 2 * _nm(s.max_width_um))
    anchors = {i for i in range(nc, len(nodes)) if nodes[i].area() >= big or edge_of(nodes[i])}
    touching = _touching(nodes, nc, anchors, loc)
    is_pad = [i >= nc and i not in anchors and pad_r > 0 and not db.Region(nodes[i]).sized(-pad_r).is_empty()
              for i in range(len(nodes))]

    demoted: set[int] = set()  # strips found to be ground after all (a 'trace' cut from the ground twice)
    whole: set[int] = set()  # strips of signal bodies too short to cut
    # Coloring and grouping are repeated until no body turns out to be a false trace; each round only adds strips to
    # `demoted` or `whole`, so this settles quickly. The cap is a safeguard.
    for _round in range(50):
        state: list[str | None] = ['ground' if i in anchors else None for i in range(len(nodes))]
        _color(state, nc, facing, touching, demoted)
        groups, cuts, grounded = _bodies(len(nodes), nc, state, is_pad, touching, anchors, whole)
        to_ground, too_short = _false_traces(groups, cuts, nodes, nc, widths, s)
        if not to_ground and not too_short:
            break
        demoted |= {i for g in to_ground for i in groups[g] if i < nc}
        whole |= {i for g in too_short for i in groups[g] if i < nc}

    _finish(result, nodes, nc, state, is_pad, groups, cuts, grounded, widths, mids, gaps_of)
    return result


class _OutlineTest:
    """Whether a polygon reaches the chip outline's boundary (the ground plane does; a pad or a trace does not)."""

    def __init__(self, out_r: db.Region):
        self.box = out_r.bbox() if out_r.count() == 1 and out_r.bbox().area() == out_r.area() else None
        self.edges = out_r.edges()

    def __call__(self, poly: db.Polygon) -> bool:
        b = poly.bbox()
        if self.box is not None:
            o = self.box
            return b.left <= o.left or b.bottom <= o.bottom or b.right >= o.right or b.top >= o.top
        return not self.edges.interacting(db.Region(poly).sized(PROBE_NM)).is_empty()


def _strips(metal: db.Region, gaps: db.Region, s: Settings):
    """The CPW cross-sections: metal between two facing edges of narrow gaps.

    Returns the merged strips, the narrow-gap edge pairs and the strip edge pairs.

    Notes
    -----
    A CPW is a center conductor between two gaps of constant width, so its cross-section is two nearly parallel metal
    edges, each bordering a narrow gap, with only metal between them. The gap test comes first, then the metal test on
    the gap-bordering edges only, so the edge of a wide pocket or a slot never makes a strip.

    A pair of gap edges or metal edges whose quadrilateral is not all gap or all metal spans another conductor or
    another gap, and is dropped. KLayout's shielding does not see an island inside a gap, such as a feedline between
    its two gaps. With the projection metric a cross-section ends where either of its two edges ends, which is where a
    gap ends, and that end is where a trace is cut.
    """
    wmax, gmax, angle = _nm(s.max_width_um), _nm(s.max_gap_um), s.angle_tol_deg
    gap_pairs = _pure(gaps.width_check(gmax, False, db.Metrics.Projection, angle, None, None, True), gaps)
    # the metal edges along narrow gaps are the gap pairs' own edges, turned round (the metal is on the other side)
    gap_edges = db.Edges()
    for ep in gap_pairs:
        gap_edges.insert(db.Edge(ep.first.p2, ep.first.p1))
        gap_edges.insert(db.Edge(ep.second.p2, ep.second.p1))
    gap_edges = gap_edges.merged()
    strip_pairs = _pure(gap_edges.width_check(wmax, False, db.Metrics.Projection, angle, None, None), metal)
    strips = db.Region([ep.polygon(0) for ep in strip_pairs]).merged()
    heal = _nm(s.heal_um)
    if heal > 1:  # polygonal arcs leave thin wedges between neighboring cross-sections; heal is far below a gap
        strips = strips.sized(heal).sized(-heal)
    return (strips & metal).merged(), gap_pairs, strip_pairs


def _cross_sections(strip_pairs, loc: '_Locator', nc: int):
    """Per strip: its cross-section widths (with the length each holds) and the midline piece of each cross-section."""
    widths: dict[int, list[tuple[float, float]]] = {}
    mids: dict[int, list] = {}
    for ep in strip_pairs:
        e1, e2 = ep.first, ep.second
        a = ((e1.p1.x + e2.p2.x) / 2.0, (e1.p1.y + e2.p2.y) / 2.0)
        b = ((e1.p2.x + e2.p1.x) / 2.0, (e1.p2.y + e2.p1.y) / 2.0)
        k = loc.find(db.Point(int(round((a[0] + b[0]) / 2)), int(round((a[1] + b[1]) / 2))))
        if k is None or k >= nc:
            continue
        widths.setdefault(k, []).append((float(ep.distance()), (e1.length() + e2.length()) / 2.0))
        mids.setdefault(k, []).append((a, b))
    return widths, mids


def _facing(gap_pairs, loc: '_Locator', nc: int, step_nm: int):
    """What faces what across each narrow gap (with the facing length), and the gap widths beside each strip.

    A gap edge can run past several conductors (the edge of a feedline's gap borders the ground plane, a thin ground
    strip and the plane again), so each pair is sampled every `step_nm` (at least three times): at each sample, the
    conductor beyond one edge faces the conductor beyond the other edge at the matching place."""
    facing: dict[int, dict[int, float]] = {}
    gaps_of: dict[int, list[tuple[float, float]]] = {}
    for ep in gap_pairs:
        e1, e2 = ep.first, ep.second
        length = float(min(e1.length(), e2.length()))
        n = max(3, int(length // step_nm))
        w = length / n
        for i in range(n):
            t = (i + 0.5) / n
            # the two edges of a width pair run in opposite directions: fraction t on one is 1 - t on the other
            p1, p2 = _left_probe(e1, t), _left_probe(e2, 1.0 - t)
            if p1 is None or p2 is None:
                continue
            a, b = loc.find(p1), loc.find(p2)
            if a is None or b is None or a == b:
                continue
            facing.setdefault(a, {})[b] = facing.get(a, {}).get(b, 0.0) + w
            facing.setdefault(b, {})[a] = facing.get(b, {}).get(a, 0.0) + w
            for k in (a, b):
                if k < nc:
                    gaps_of.setdefault(k, []).append((float(ep.distance()), w))
    return facing, gaps_of


def _touching(nodes: list[db.Polygon], nc: int, anchors: set[int],
              loc: '_Locator') -> dict[int, dict[int, list[db.Edge]]]:
    """For every node, the nodes it shares an edge with, and for a strip also the edges it shares with each.

    Probes are placed just outside each edge; a probe that lands in a gap finds nothing. The ground plane is probed
    from the strips only: the rest of the metal touches nothing but strips, so a strip's probes find every contact
    with it.
    """
    touching: dict[int, dict[int, list[db.Edge]]] = {}
    for k, poly in enumerate(nodes):
        if k in anchors:
            continue
        for e in poly.each_edge():
            hits = {loc.find(p) for p in (_left_probe(e, f) for f in (0.25, 0.5, 0.75)) if p is not None}
            if e.length() < 8 * PROBE_NM:  # too short for three probes: one in the middle
                p = _left_probe(e, 0.5, short_ok=True)
                if p is not None:
                    hits.add(loc.find(p))
            hits.discard(None)
            hits.discard(k)
            for h in hits:
                mine = touching.setdefault(k, {}).setdefault(h, [])
                if k < nc:
                    mine.append(e)
                touching.setdefault(h, {}).setdefault(k, [])
    return touching


def _color(state: list, nc: int, facing: dict, touching: dict, demoted: set[int]) -> None:
    """Signal or ground for every strip, and ground for the metal that joins the ground plane through ground strips.

    A CPW gap separates a signal conductor from ground, so across a narrow gap one side is signal and the other
    ground. Starting from the ground plane, a strip that faces ground is signal and a strip that faces only signal is
    ground (the thin ground strip between two parallel lines). Strips that face nothing decided (an island of fingers)
    are signal: they are not ground plane, so they are never cut from it.
    """
    for i in demoted:
        state[i] = 'ground'
    changed = True
    while changed:
        changed = False
        for k in range(nc):
            if state[k] is not None:
                continue
            f = facing.get(k, {})
            if any(state[j] == 'ground' for j in f):
                state[k] = 'signal'
                changed = True
            elif any(state[j] == 'signal' for j in f):
                state[k] = 'ground'
                changed = True
        for i in range(nc, len(state)):
            if state[i] is None and any(j < nc and state[j] == 'ground' for j in touching.get(i, {})):
                state[i] = 'ground'
                changed = True
    for k in range(nc):
        if state[k] is None:
            state[k] = 'signal'


def _bodies(n: int, nc: int, state: list, is_pad: list, touching: dict, anchors: set[int], whole: set[int]):
    """Join touching nodes into bodies, except across a short (a signal strip that touches the ground plane) or a pad
    end (a signal strip that runs into a pad).

    These are the two places where the bounding gaps of a trace end against metal that is not the trace: the ground at
    a short, the pocket of a pad at a pad end. Anything else a signal strip touches (another strip of the same line, a
    tee, a sharp corner, a claw narrower than a pad) is part of the line. Ground here means joined to the ground plane
    without passing through a signal strip. A stub of an island that sits between two of its own fingers can look like
    a ground strip, but it is not ground, so touching it is not a short.

    Strips in `whole` belong to signal bodies too short to cut and are joined to everything they touch.

    Returns the groups ``{root: [node, ...]}``, the cuts ``[(trace root, other root, strip, other node, edges, kind)]``
    and the grounded nodes.
    """
    def signal(i: int) -> bool:
        return i < nc and state[i] == 'signal'

    grounded = set(anchors)
    stack = list(anchors)
    while stack:
        i = stack.pop()
        for j in touching.get(i, {}):
            if j not in grounded and not signal(j):
                grounded.add(j)
                stack.append(j)
    uf = _Union(n)
    contacts = []
    for i in range(n):
        for j in touching.get(i, {}):
            if j <= i:
                continue  # each touching pair once
            if signal(i) == signal(j):
                uf.join(i, j)
                continue
            sig, other = (i, j) if signal(i) else (j, i)
            edges = touching[sig].get(other) or []
            if other in grounded:
                contacts.append((sig, other, edges, 'short'))
            elif is_pad[other]:
                contacts.append((sig, other, edges, 'pad'))
            else:
                uf.join(sig, other)
    for sig, other, _e, _k in contacts:
        if sig in whole:
            uf.join(sig, other)
    groups: dict[int, list[int]] = {}
    for i in range(n):
        groups.setdefault(uf.find(i), []).append(i)
    cuts = []
    for a, b, edges, kind in contacts:
        ra, rb = uf.find(a), uf.find(b)
        if ra == rb:
            continue
        for cluster in _edge_clusters(edges):
            cuts.append((ra, rb, a, b, cluster, kind))
    return groups, cuts, grounded


def _edge_clusters(edges: list[db.Edge]) -> list[list[db.Edge]]:
    """Edges grouped by shared end points: one group per place where two nodes touch."""
    uf = _Union(len(edges))
    seen: dict[tuple[int, int], int] = {}
    for i, e in enumerate(edges):
        for p in ((e.p1.x, e.p1.y), (e.p2.x, e.p2.y)):
            if p in seen:
                uf.join(i, seen[p])
            else:
                seen[p] = i
    out: dict[int, list[db.Edge]] = {}
    for i, e in enumerate(edges):
        out.setdefault(uf.find(i), []).append(e)
    return list(out.values())


def _false_traces(groups, cuts, nodes, nc, widths, s: Settings) -> tuple[list[int], list[int]]:
    """Roots of signal bodies that must not be cut: (those that are ground after all, those too short to cut).

    A line that is cut from the ground in two or more places is not a trace but part of the ground, such as a strip
    between two slots or a ground finger that reaches the plane at both ends. A signal body shorter than
    ``min_trace_um`` is a finger or a small feature of a pad, not a line. Both stay joined, so the plain ground plane
    and pads with fingers are never cut up.
    """
    to_ground, too_short = [], []
    for root, members in groups.items():
        mine = [c for c in cuts if c[0] == root]
        if not mine:
            continue
        if _length_nm(members, nodes, nc, widths) < s.min_trace_um / unit_um():
            too_short.append(root)
        elif sum(1 for c in mine if c[5] == 'short') >= 2:
            to_ground.append(root)
    return to_ground, too_short


def _length_nm(members, nodes, nc, widths) -> float:
    """The centerline length of a body's strips: each strip's area over its width."""
    total = 0.0
    for i in members:
        if i < nc:
            w = _median(widths.get(i, [])) or 0.0
            if w > 0:
                total += nodes[i].area() / w
    return total


def _finish(result: Split, nodes, nc, state, is_pad, groups, cuts, grounded, widths, mids, gaps_of) -> None:
    """Bodies, cut lines and segments from the groups.

    The bodies are made by cutting the metal along the cut lines, not by joining the nodes: the nodes come from
    quadrilaterals clipped to the metal, which rounds to the grid along slanted edges, while a cut changes nothing but
    the cut itself. So the bodies are the input metal exactly, divided only where a line was cut.
    """
    root_of = {i: r for r, members in groups.items() for i in members}
    lines = []
    for ra, rb, a, _b, edges, kind in cuts:
        line = _join_edges(edges)
        if len(line) >= 2:
            lines.append((ra, rb, a, kind, line))
    parts = cut_region(result.metal, [ln[4] for ln in lines])
    loc = _Locator(nodes)

    def root_at(p: db.Point | None):
        k = loc.find(p) if p is not None else None
        return root_of.get(k) if k is not None else None

    by_root: dict[int, db.Region] = {}
    part_root = []
    for part in parts:
        r = None
        for poly in part.each():
            r = root_at(_inside_point(poly))
            if r is not None:
                break
        r = r if r is not None else -1 - len(part_root)
        part_root.append(r)
        by_root.setdefault(r, db.Region()).insert(part)
    traces = {ln[0] for ln in lines}

    def kind_of(r: int) -> str:
        members = groups.get(r, [])
        if any(i in grounded for i in members):
            return 'ground'
        if r in traces:
            return 'trace'
        return 'pad' if any(is_pad[i] for i in members) else 'other'

    kinds = {r: kind_of(r) for r in by_root}
    regions = {r: by_root[r].merged() for r in by_root}
    rank = {'ground': 0, 'trace': 1, 'pad': 2, 'other': 3}

    def place(r):
        """The sort key that puts bodies in a fixed order: by kind, then left to right, bottom to top."""
        b = regions[r].bbox()
        return rank[kinds[r]], b.left, b.bottom, b.right, b.top

    order = sorted(by_root, key=place)
    bid = {r: f'b{n + 1}' for n, r in enumerate(order)}
    for r in order:
        result.bodies.append(Body(bid[r], kinds[r], regions[r]))
    pos = {r: n for n, r in enumerate(order)}
    lines.sort(key=lambda ln: (pos.get(ln[0], len(pos)), min(ln[4])))
    n = 0
    for ra, rb, a, kind, line in lines:
        if ra not in bid or rb not in bid:
            continue  # the line did not separate anything (the two sides are still joined elsewhere)
        n += 1
        w = _median(widths.get(a, [])) or 0.0
        result.cuts.append(Cut(f'c{n}', kind, line, int(round(w)), bid[ra], bid[rb]))
    n = 0
    for k in range(nc):
        # a signal strip that ended up in the ground (too short to cut, such as a junction lead) is not a line
        if state[k] != 'signal' or k not in widths or kinds.get(root_of[k]) == 'ground':
            continue
        n += 1
        w = _median(widths[k]) or 0.0
        length = nodes[k].area() / w if w else 0.0
        body = bid.get(root_of[k], '')
        result.segments.append(Segment(f's{n}', body, w, _median(gaps_of.get(k, [])), length,
                                       _chain(mids.get(k, []), max(w * 0.75, 1.0 / unit_um()))))


def _inside_point(poly: db.Polygon) -> db.Point | None:
    """A point inside a polygon: the center of its largest trapezoid (a trapezoid is convex)."""
    best = None
    for t in poly.decompose_trapezoids():
        if best is None or t.area() > best.area():
            best = t
    if best is None:
        return None
    pts = list(best.each_point())
    return db.Point(int(round(sum(p.x for p in pts) / len(pts))), int(round(sum(p.y for p in pts) / len(pts))))


# ---- applying the split -------------------------------------------------------------------------------------------


def cut_region(region: db.Region, lines: Iterable[list[tuple[int, int]]], band_nm: int = 5) -> list[db.Region]:
    """`region` cut along polylines into its parts, as a list of regions (one per part).

    Parameters
    ----------
    region : klayout.db.Region
        The geometry to cut, in nm.
    lines : iterable of list of (int, int)
        The cut lines, in nm.
    band_nm : int
        Width of the band taken out along each line to separate the parts.

    Notes
    -----
    A thin band on the left of each line, walking from its first point, is taken out to find the parts, then given
    back to the part on its left. So the part on the right ends exactly on the line (to the grid, on a slanted line),
    the part on the left begins on it, and the parts together are exactly `region`. The band is a few nanometers wide,
    so it still separates the two sides after rounding to the grid.

    The band reaches past both ends of the line, on both sides. A cut that ends on a corner of the region, where a gap
    ends in line with the cut, then does not leave the two sides touching at that corner. What lies past an end is
    never the right side's own metal.
    """
    pieces = []  # (polygon taken out, the step from it to the side it goes back to)
    b = band_nm
    for line in lines:
        for (x1, y1), (x2, y2) in zip(line, line[1:]):
            n = math.hypot(x2 - x1, y2 - y1)
            if n == 0:
                continue
            ux, uy = (x2 - x1) / n, (y2 - y1) / n
            nx, ny = -uy, ux  # left

            def at(s, t):
                """The point `s` along the segment and `t` to its left."""
                return (x1 + ux * s + nx * t, y1 + uy * s + ny * t)

            # The band on the left, past both ends, with a cap on the right beyond each end, never the right side itself.
            ring = [at(-b, -b), at(0, -b), at(0, 0), at(n, 0), at(n, -b), at(n + b, -b), at(n + b, b), at(-b, b)]
            pieces.append((_poly(ring), (nx * 3 * b, ny * 3 * b)))
    if not pieces:
        return [db.Region(p) for p in region.merged().each()]
    cut = db.Region([p for p, _ in pieces]).merged()
    parts = [db.Region(p) for p in (region - cut).merged().each()]
    plocs = _Locator([next(iter(part.each())) for part in parts])
    extra: dict[int, db.Region] = {}
    taken = db.Region()
    for poly, (dx, dy) in pieces:
        piece = (region & db.Region(poly)) - taken
        if piece.is_empty():
            continue
        taken = (taken + piece).merged()
        for bit in piece.merged().each():  # each bit goes to the part just beyond it on the left
            c = bit.bbox().center()
            k = plocs.find(_pt(c.x + dx, c.y + dy))
            if k is None:  # nothing there (a gap): give it to a part it touches
                br = db.Region(bit).sized(1)
                k = next((i for i, part in enumerate(parts) if not part.interacting(br).is_empty()), None)
            if k is None:
                parts.append(db.Region(bit))
            else:
                extra.setdefault(k, db.Region()).insert(bit)
    for k, piece in extra.items():
        parts[k] = (parts[k] + piece).merged()
    return parts


def _pt(x: float, y: float) -> db.Point:
    """A point on the import's grid (1 nm, or the file's finer unit)."""
    return db.Point(int(round(x)), int(round(y)))


def _poly(ring) -> db.Polygon:
    """A polygon on the import's grid (1 nm, or the file's finer unit) from a ring of (x, y) floats."""
    return db.Polygon([_pt(x, y) for x, y in ring])


def across_gaps(result: Split, cut: Cut) -> list[tuple[int, int]]:
    """A pad-end cut line extended across the gaps on both sides of the trace.

    In a file drawn as cut-outs, the extended line also separates the trace's gaps from the pad's pocket. The line
    reaches the segment's gap width, or ``max_gap_um`` when the trace has no segment, plus 0.5 um past each end.
    """
    if len(cut.points) < 2:
        return cut.points
    (x1, y1), (x2, y2) = cut.points[0], cut.points[-1]
    n = math.hypot(x2 - x1, y2 - y1)
    if n == 0:
        return cut.points
    seg = next((g for g in result.segments if g.body == cut.trace), None)
    ext = (seg.gap_nm if seg and seg.gap_nm else _nm(result.settings.max_gap_um)) + _nm(0.5)
    ux, uy = (x2 - x1) / n, (y2 - y1) / n
    return [(int(round(x1 - ux * ext)), int(round(y1 - uy * ext))), (int(round(x2 + ux * ext)), int(round(y2 + uy * ext)))]
