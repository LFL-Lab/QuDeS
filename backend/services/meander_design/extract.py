"""Read a meandered CPW resonator off a design and map it onto L. Chen's coupled-line profile.

The model itself is Chen's (``services/chen_meander.py``, thesis sections 3.4 and 3.5) and nothing here changes it. What
this module does is only to fill in its inputs from the metal of a design, and to say which parts of the drawn line
are the coupled meander and which are connecting line:

1. The CPW pieces of the design are measured from its polygons (``measure.py``): each strip of signal metal's centerline,
   its width w and its gap g to the ground plane. The resonator is the chosen route plus the pieces joined to it end
   to end, as one line from one free end to the other.
2. The line is cut into straight runs and the short chords of its bends. The meander is the longest sequence of
   neighboring straights that run anti-parallel, side by side, at one pitch s. They are Chen's N coupled lines.
3. Their common overlap along the axis is the coupled length d. Every straight's length beyond that overlap, and
   everything outside the meander, is not coupled in Chen's profile. It is carried as a lone-CPW connecting line of its
   measured length: the lead-in before the first straight, the tail after the last, and each bend.
4. The ends are read from the metal just past them: ground (or a patch tied to it) is a short, bare gap an open end,
   another component's metal an open end loaded by a capacitance that Chen's model does not have.

The result reports N, d, s, w and g, and for every bend the drawn length beside Chen's pi s, and the drawn total
length beside Chen's N d + (N - 1) pi s plus the connecting lines. Nothing is corrected silently: Chen's network uses
pi s for each bend and the drawn length for each connecting line, and the difference is shown.
"""
from __future__ import annotations

import math
from dataclasses import dataclass

import numpy as np
from shapely.geometry import LineString, Point, Polygon
from shapely.ops import substring, unary_union
from shapely.prepared import prep

UNIT_UM = {'mm': 1000.0, 'um': 1.0, 'nm': 1e-3, 'm': 1e6, 'cm': 1e4}
JOIN_TOL_UM = 0.5  # piece ends closer than this are joined
SEG_EPS_UM = 1e-9
COLLINEAR_SIN = 1e-6
PARALLEL_SIN = math.sin(math.radians(1.0))  # straights within a degree of anti-parallel are parallel
STRAIGHT_MIN_WIDTHS = 3.0  # a straight is at least this many (w + 2g) long; shorter segments are the chords of a bend
PITCH_TOL = 0.15  # neighboring straights' spacing may differ from the meander's pitch by this share
WG_MERGE_UM = 0.1  # collinear segments of pieces whose w and g differ by less than this are one segment
MIN_RESONATOR_UM = 1000.0  # a shorter line resonates far above any search range
MATCHED_NOTE = 'an end on metal inside the chip is read as open; its load capacitance is not in the model'
EDGE_END_NOTE = 'the line continues into a branch that is not modeled'


class ExtractError(ValueError):
    """The design cannot be mapped onto Chen's profile; the message says why."""


@dataclass
class Piece:
    """A measured CPW piece: its centerline, width and gap (um), and the component and element it is drawn as."""

    component: str
    element: str
    pts: np.ndarray  # (k, 2) um
    w: float
    g: float
    chip: str = ''


def _scale(design: dict) -> float:
    """Micrometers per design unit."""
    return UNIT_UM.get(str(design.get('units') or 'mm'), 1000.0)


def pieces_of(design: dict) -> list[Piece]:
    """Every CPW piece of the design, measured from its metal (measure.strips)."""
    from backend.services.meander_design import measure

    return [Piece(p['component'], p['element'], np.asarray(p['pts'], float), float(p['w']), float(p['g']), p['chip'])
            for p in measure.strips(design)]


# --- the line of a route ----------------------------------------------------------------------------------------

def _ends(p: Piece) -> tuple[np.ndarray, np.ndarray]:
    return p.pts[0], p.pts[-1]


def _near(a: np.ndarray, b: np.ndarray) -> bool:
    return float(np.hypot(*(a - b))) < JOIN_TOL_UM


def chain(pieces: list[Piece], route: str) -> tuple[list[Piece], list[str]]:
    """The pieces of a route and those joined to them end to end, ordered along one line and oriented the same way.

    A piece joined to a route's end is added when it is the only piece there; where several meet (a tee) the line stops
    and the note says so. The returned pieces' points run along the line.

    Raises
    ------
    ExtractError
        When the route has no CPW or the pieces do not make one open line.
    """
    chosen = [i for i, p in enumerate(pieces) if p.component == route]
    if not chosen:
        raise ExtractError(f'{route!r} has no CPW in the design (no strip of its metal with a gap to ground on both '
                           'sides)')
    notes: list[str] = []
    taken = list(chosen)
    grew = True
    while grew:
        grew = False
        for i in list(taken):
            for e in _ends(pieces[i]):
                found = [j for j, q in enumerate(pieces)
                         if j not in taken and q.chip == pieces[i].chip and any(_near(e, f) for f in _ends(q))]
                if len(found) == 1:
                    taken.append(found[0])
                    grew = True
                elif len(found) > 1 and EDGE_END_NOTE not in notes:
                    notes.append(EDGE_END_NOTE)
    # Neighbors of each end among the taken pieces.
    def joined(i, e):
        return [j for j in taken if j != i and any(_near(e, f) for f in _ends(pieces[j]))]

    for i in taken:
        for e in _ends(pieces[i]):
            if len(joined(i, e)) > 1:
                raise ExtractError(f'{route!r} branches (three or more of its pieces meet at one point): the resonator '
                                   'must be one line')
    free = [(i, k) for i in taken for k, e in enumerate(_ends(pieces[i])) if not joined(i, e)]
    if len(free) != 2:
        raise ExtractError(f'{route!r} is not one open line with two free ends')
    order, seen = [], set()
    i, k = free[0]
    while i is not None:
        p = pieces[i]
        pts = p.pts if k == 0 else p.pts[::-1]
        seen.add(i)
        order.append(Piece(p.component, p.element, pts.copy(), p.w, p.g, p.chip))
        nxt = [j for j in joined(i, pts[-1]) if j not in seen]
        if not nxt:
            break
        i = nxt[0]
        k = 0 if _near(pieces[i].pts[0], pts[-1]) else 1
    if len(order) != len(taken):
        raise ExtractError(f'{route!r} is not one open line')
    return order, notes


@dataclass
class Seg:
    """A straight segment of the line, in order along it."""

    a: np.ndarray
    b: np.ndarray
    w: float
    g: float
    s0: float = 0.0  # arc length at a, from the start of the line (um)

    @property
    def length(self) -> float:
        return float(np.hypot(*(self.b - self.a)))

    @property
    def dir(self) -> np.ndarray:
        return (self.b - self.a) / max(self.length, 1e-12)


def segments(line: list[Piece]) -> list[Seg]:
    """The line's straight segments in order, zero-length ones dropped and collinear ones merged."""
    segs: list[Seg] = []
    for p in line:
        for a, b in zip(p.pts[:-1], p.pts[1:]):
            if float(np.hypot(*(b - a))) <= SEG_EPS_UM:
                continue
            if segs:
                last = segs[-1]
                d0, d1 = last.dir, (b - a) / np.hypot(*(b - a))
                same_wg = abs(last.w - p.w) < WG_MERGE_UM and abs(last.g - p.g) < WG_MERGE_UM
                if same_wg and abs(d0[0] * d1[1] - d0[1] * d1[0]) < COLLINEAR_SIN and d0 @ d1 > 0 and _near(last.b, a):
                    last.b = b.copy()
                    continue
            segs.append(Seg(a.copy(), b.copy(), p.w, p.g))
    s = 0.0
    for sg in segs:
        sg.s0 = s
        s += sg.length
    return segs


# --- the meander in the line --------------------------------------------------------------------------------------

@dataclass
class Meander:
    """Chen's profile read from a line: the straights and how the drawn line maps onto it."""

    first: int  # index of the first straight in `segs`
    straights: list  # indices of the straights in `segs`, in order along the line
    axis: np.ndarray
    origin: np.ndarray
    n: int
    d_um: float
    s_um: float
    w_um: float
    g_um: float
    low: list  # each straight's extent along the axis (um): start of the straight (low side)
    high: list
    u0: float
    u1: float
    offsets: list  # each straight's offset across the axis (um)


def _is_straight(sg: Seg) -> bool:
    return sg.length >= STRAIGHT_MIN_WIDTHS * (sg.w + 2 * sg.g)


def find_meander(segs: list[Seg]) -> Meander:
    """The longest meander of consecutive straights, or the longest straight when there is none (N = 1).

    Neighboring straights belong together when they run anti-parallel and overlap along their direction, lie on the same
    side of the one before at one pitch (within PITCH_TOL of the meander's), so that they are rows of one serpentine.

    Raises
    ------
    ExtractError
        When the line has no straight at all.
    """
    straights = [i for i, sg in enumerate(segs) if _is_straight(sg)]
    if not straights:
        raise ExtractError('the line has no straight stretch long enough to be a CPW run')
    best: list[int] = [max(straights, key=lambda i: segs[i].length)]
    for start in range(len(straights)):
        members = [straights[start]]
        origin, axis = segs[members[0]].a, segs[members[0]].dir
        normal = np.array([-axis[1], axis[0]])
        offs = [0.0]
        sign = 0.0
        for idx in straights[start + 1:]:
            prev, cur = segs[members[-1]], segs[idx]
            cross = prev.dir[0] * cur.dir[1] - prev.dir[1] * cur.dir[0]
            if abs(cross) > PARALLEL_SIN or prev.dir @ cur.dir > 0:
                break
            off = float((0.5 * (cur.a + cur.b) - origin) @ normal)
            step = off - offs[-1]
            if sign == 0.0:
                sign = math.copysign(1.0, step)
            pitches = np.diff(offs) if len(offs) > 1 else np.array([step * sign])
            ref = float(np.median(np.abs(pitches)))
            if step * sign <= 0 or abs(abs(step) - ref) > PITCH_TOL * ref:
                break
            lo_p, hi_p = sorted((float((prev.a - origin) @ axis), float((prev.b - origin) @ axis)))
            lo_c, hi_c = sorted((float((cur.a - origin) @ axis), float((cur.b - origin) @ axis)))
            if min(hi_p, hi_c) - max(lo_p, lo_c) <= 0:
                break
            members.append(idx)
            offs.append(off)
        if len(members) > len(best) or (len(members) == len(best) and sum(segs[i].length for i in members)
                                        > sum(segs[i].length for i in best)):
            best = members
    members = best
    first = segs[members[0]]
    origin, axis = first.a.copy(), first.dir
    normal = np.array([-axis[1], axis[0]])
    low, high, offsets = [], [], []
    for i in members:
        ua, ub = float((segs[i].a - origin) @ axis), float((segs[i].b - origin) @ axis)
        low.append(min(ua, ub))
        high.append(max(ua, ub))
        offsets.append(float((0.5 * (segs[i].a + segs[i].b) - origin) @ normal))
    u0, u1 = max(low), min(high)
    if u1 - u0 <= 0:
        raise ExtractError('the straights of the meander do not overlap along their length')
    n = len(members)
    s = abs(offsets[-1] - offsets[0]) / (n - 1) if n > 1 else first.w + 2 * first.g
    w = float(np.median([segs[i].w for i in members]))
    g = float(np.median([segs[i].g for i in members]))
    return Meander(members[0], members, axis, origin, n, u1 - u0, s, w, g, low, high, u0, u1, offsets)


# --- mapping onto Chen's profile ----------------------------------------------------------------------------------

def _groups(segs: list[Seg], lo: float, hi: float) -> list[dict]:
    """The stretch of the line from arc length `lo` to `hi`, as lone-CPW lines: [{length_um, w_um, g_um}].

    A new line starts wherever the measured w or g changes.
    """
    out: list[dict] = []
    for sg in segs:
        a, b = max(sg.s0, lo), min(sg.s0 + sg.length, hi)
        if b - a <= 1e-9:
            continue
        if out and abs(out[-1]['w_um'] - sg.w) < WG_MERGE_UM and abs(out[-1]['g_um'] - sg.g) < WG_MERGE_UM:
            out[-1]['length_um'] += b - a
        else:
            out.append({'length_um': b - a, 'w_um': sg.w, 'g_um': sg.g})
    return out


def _encode(shape, scale: float) -> list:
    """Shapely polygons (um) as [[ring]] polygons in design units, the form the viewer draws."""
    polys = [g for g in getattr(shape, 'geoms', [shape]) if isinstance(g, Polygon) and not g.is_empty]
    return [[[[round(x / scale, 7), round(y / scale, 7)] for x, y in p.exterior.coords]] for p in polys]


def map_profile(segs: list[Seg], m: Meander, scale: float = 1.0) -> dict:
    """How the drawn line maps onto Chen's profile.

    Parameters
    ----------
    segs : list of Seg
        The line, oriented from the probe end to the other end.
    m : Meander
        The meander found in it.
    scale : float, optional
        Micrometers per design unit, for the outlines.

    Returns
    -------
    dict
        'n', 'd_um', 's_um', 'w_um', 'g_um'; 'straights' (each one's length and what lies beyond the coupled overlap);
        'bends' (drawn length, Chen's pi s); 'lead_in' and 'tail' (lone lines, each {length_um, w_um, g_um}); 'drawn_um',
        'chen_um' (N d + (N - 1) pi s plus the connecting lines), 'difference_um'; and 'parts', the outlines of the
        coupled block and of the connecting lines in design units for drawing.
    """
    n = m.n
    total = segs[-1].s0 + segs[-1].length
    low_x = [m.u0 - lo for lo in m.low]  # beyond the overlap on the low side
    high_x = [hi - m.u1 for hi in m.high]
    straights = []
    for k, i in enumerate(m.straights):
        straights.append({'length_um': segs[i].length, 'beyond_low_um': low_x[k], 'beyond_high_um': high_x[k]})
    # Where the coupled overlap starts and ends along the line, for each straight.
    cstart, cend = [], []
    for k, i in enumerate(m.straights):
        sg = segs[i]
        forward = (sg.b - sg.a) @ m.axis > 0
        a = sg.s0 + (low_x[k] if forward else high_x[k])
        cstart.append(a)
        cend.append(a + m.d_um)
    bends = []
    for k in range(n - 1):
        chord = max(cstart[k + 1] - cend[k], 0.0)
        bends.append({'drawn_um': chord, 'chen_um': math.pi * m.s_um,
                      'side': 'far' if k % 2 == 0 else 'near'})
    lead_in = _groups(segs, 0.0, cstart[0])
    tail = _groups(segs, cend[-1], total)
    meander_chen = n * m.d_um + (n - 1) * math.pi * m.s_um
    chen_total = meander_chen + sum(x['length_um'] for x in lead_in + tail)
    path = LineString([segs[0].a] + [sg.b for sg in segs])

    def outline(lo, hi, w, g):
        if hi - lo <= 1e-6:
            return []
        return _encode(substring(path, lo, hi).buffer(w / 2 + g, cap_style='flat'), scale)

    coupled = [p for k in range(n) for p in outline(cstart[k], cend[k], m.w_um, m.g_um)]
    bend_polys = [p for k in range(n - 1) for p in outline(cend[k], cstart[k + 1], m.w_um, m.g_um)]
    lead_polys = []
    at = 0.0
    for x in lead_in:
        lead_polys += outline(at, at + x['length_um'], x['w_um'], x['g_um'])
        at += x['length_um']
    at = cend[-1]
    for x in tail:
        lead_polys += outline(at, at + x['length_um'], x['w_um'], x['g_um'])
        at += x['length_um']
    normal = np.array([-m.axis[1], m.axis[0]])
    mid_u = 0.5 * (m.u0 + m.u1)
    pad = 2 * (m.w_um + 2 * m.g_um)
    o_lo, o_hi = min(m.offsets) - pad, max(m.offsets) + pad
    center = m.origin + m.axis * mid_u
    cut = [*(center + normal * o_lo), *(center + normal * o_hi)]
    first = m.offsets[0]
    single = [*(center + normal * (first - pad)), *(center + normal * (first + pad))]
    return {
        'n': n, 'd_um': m.d_um, 's_um': m.s_um, 'w_um': m.w_um, 'g_um': m.g_um,
        'pitch_spread': (max(abs(np.diff(m.offsets))) - min(abs(np.diff(m.offsets)))) / m.s_um if n > 2 else 0.0,
        'straights': straights, 'bends': bends, 'lead_in': lead_in, 'tail': tail,
        'meander_drawn_um': cend[-1] - cstart[0],
        'meander_chen_um': meander_chen,
        'drawn_um': total, 'chen_um': chen_total, 'difference_um': chen_total - total,
        'parts': {'coupled': coupled, 'bends': bend_polys, 'connecting': lead_polys},
        'cut_lines': {'meander': [round(float(v) / scale, 7) for v in cut],
                      'single': [round(float(v) / scale, 7) for v in single]},
    }


# --- ends ---------------------------------------------------------------------------------------------------------

def classify_end(design: dict, point_um: np.ndarray, outward: np.ndarray, g_um: float, cache: dict,
                 chip: str = '') -> tuple[str, str]:
    """How a free CPW end is terminated, read from the metal just past it.

    Parameters
    ----------
    design : dict
        The Simulate page's design.
    point_um, outward : numpy.ndarray
        The end (um) and the unit direction out of it.
    g_um : float
        The CPW gap; the metal is probed half a gap past the end.
    cache : dict
        The ground and metal per chip, kept between calls.
    chip : str, optional
        The end's chip. Only its metal counts.

    Returns
    -------
    tuple of str
        ('short' | 'open' | 'load', the component whose metal it meets for 'load', else '').
    """
    scale = _scale(design)
    if chip not in cache:
        def same(c):
            return not chip or not c or c == chip

        polys = []
        for gr in design.get('ground') or []:
            if not same(gr.get('chip')):
                continue
            for poly in gr.get('polygons') or []:
                if poly and len(poly[0]) >= 3:
                    polys.append(Polygon(poly[0], poly[1:]))
        ground = unary_union(polys).buffer(0) if polys else None
        metal = []
        for s in design.get('shapes') or []:
            if s.get('subtract') or s.get('helper') or s.get('ground') or not same(s.get('chip')):
                continue
            for poly in s.get('polygons') or []:
                if poly and len(poly[0]) >= 3:
                    metal.append((s['component'], Polygon(poly[0], poly[1:])))
        cache[chip] = (prep(ground) if ground is not None else None, ground, metal)
    ground_p, ground, metal = cache[chip]
    q = Point(*((point_um + outward * max(g_um / 2, 0.5)) / scale))
    if ground_p is not None and ground_p.contains(q):
        return 'short', ''
    for comp, poly in metal:
        if poly.contains(q):
            if ground is not None and poly.intersects(ground):  # a patch tied to the ground plane
                return 'short', ''
            return 'load', comp
    return 'open', ''


def read_ends(design: dict, line: list[Piece], cache: dict | None = None) -> list[dict]:
    """The two free ends of a line, start first: {'which', 'kind', 'meets', 'point_um'}."""
    cache = {} if cache is None else cache
    out = []
    for which, p, pt, nxt in (('start', line[0], line[0].pts[0], line[0].pts[1]),
                              ('end', line[-1], line[-1].pts[-1], line[-1].pts[-2])):
        d = pt - nxt
        d = d / max(float(np.hypot(*d)), 1e-12)
        kind, comp = classify_end(design, pt, d, p.g, cache, chip=p.chip)
        out.append({'which': which, 'kind': kind, 'meets': comp, 'point_um': [round(float(v), 3) for v in pt]})
    return out


def orient(line: list[Piece], ends: list[dict]) -> tuple[list[Piece], list[dict], str]:
    """Turn the line round when needed so that it starts at an open end, and say how the far end is closed.

    Chen's network is probed at an open start of line 0 and closed at the far end by a short or an open.

    Returns
    -------
    line, ends, far : the line (reversed when its start was the short), its ends, and 'short' or 'open'.

    Raises
    ------
    ExtractError
        When both ends are shorted.
    """
    kinds = [e['kind'] for e in ends]
    if kinds == ['short', 'short']:
        raise ExtractError('both ends of the line are shorted to ground: there is no open end to read it from')
    if kinds[0] == 'short':
        line = [Piece(p.component, p.element, p.pts[::-1].copy(), p.w, p.g, p.chip) for p in line[::-1]]
        ends = [{**ends[1], 'which': 'start'}, {**ends[0], 'which': 'end'}]
        kinds = kinds[::-1]
    return line, ends, 'short' if kinds[1] == 'short' else 'open'


# --- the whole read ----------------------------------------------------------------------------------------------

def read(design: dict, route: str, pieces: list[Piece] | None = None, cache: dict | None = None) -> dict:
    """Read `route` of the design and map it onto Chen's profile, without any field solve.

    Returns
    -------
    dict
        'route', 'line' (its pieces), 'ends', 'far' ('short' or 'open'), 'notes', 'segs', 'meander' (find_meander) and
        'profile' (map_profile).
    """
    pieces = pieces if pieces is not None else pieces_of(design)
    if not pieces:
        raise ExtractError('the design has no CPW (no strip of signal metal with a gap to ground on both sides)')
    line, notes = chain(pieces, route)
    ends = read_ends(design, line, cache)
    line, ends, far = orient(line, ends)
    if any(e['kind'] == 'load' for e in ends):
        notes.append(MATCHED_NOTE)
    segs = segments(line)
    m = find_meander(segs)
    profile = map_profile(segs, m, _scale(design))
    return {'route': route, 'line': line, 'ends': ends, 'far': far, 'notes': notes, 'segs': segs, 'meander': m,
            'profile': profile}


def candidates(design: dict) -> list[dict]:
    """Every component with CPW in the design, with what the read finds in it.

    Each row has the component, the length and w, g of its own pieces, its free ends, N (the straights of the meander
    found) and 'resonator': a line with two free ends that are not both shorted, at least MIN_RESONATOR_UM long.
    A row that cannot be read has 'error' instead.
    """
    pieces = pieces_of(design)
    cache: dict = {}
    out = []
    for comp in sorted({p.component for p in pieces}):
        own = [p for p in pieces if p.component == comp]
        row = {'component': comp, 'w_um': round(own[0].w, 3), 'g_um': round(own[0].g, 3),
               'length_um': round(sum(LineString(p.pts).length for p in own), 3)}
        try:
            line, notes = chain(pieces, comp)
            ends = read_ends(design, line, cache)
            length = sum(LineString(p.pts).length for p in line)
            kinds = sorted(e['kind'] for e in ends)
            try:
                n = find_meander(segments(line)).n
            except ExtractError:
                n = 0
            row.update(ends=ends, line_um=round(length, 3), n=n,
                       resonator=kinds != ['short', 'short'] and length >= MIN_RESONATOR_UM and n >= 2)
        except ExtractError as exc:
            row.update(error=str(exc), resonator=False)
        out.append(row)
    return out
