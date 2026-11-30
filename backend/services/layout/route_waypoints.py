"""A Qiskit Metal route that goes through waypoints with straight segments, and can be meandered to a length.

Metal's own routes either meander to a total length (RouteMeander), search a Manhattan path (RoutePathfinder), or run
straight (RouteStraight, which has nowhere to bend). This one is the straight connection that can be bent, and it can
reach a length. It starts as the straight line between two pins, and every waypoint in ``waypoints`` makes it pass
through that point. A waypoint is ``[x, y]`` in design units (mm), or ``[x, y, radius, angle, length]`` with each
extra part optional (None to skip): the radius (mm) of that corner, the direction (degrees) the route has to pass the
point in, and how long the piece that ends at the point has to be (mm). Every other corner takes the route's
``fillet``. Segments run at any angle. ``lead.start_straight`` and ``end_straight`` keep the route straight for that
long when it leaves a pin, so a corner is not sharp at the pin. ``total_length`` (with ``extra_length``) or
``last_piece_length`` makes the longest piece meander, and ``socket`` ends the route in a round socket (see
``RouteWaypoints`` for every option).

The Design tab uses it as its default route. The generated script carries this module's source from the marker below
to the end marker (see ``source()``), so the script runs in plain Qiskit Metal. That part must stay runnable on its own.
"""
# --- everything from here to the end marker below is copied into generated scripts ---
import math

import numpy as np
from qiskit_metal import Dict, draw
from qiskit_metal.qlibrary.core import QRoute


def _corner(pts, radii, i):
    """What the rounding does at inner corner `i` of `pts`: (t, r, theta) - the arc starts t back from the corner, has radius r, and
    the two segments meet at angle theta - or None when the corner stays as it is (no radius, folded back, or no corner at all)."""
    last = len(pts) - 1
    p0, p1, p2 = pts[i - 1], pts[i], pts[i + 1]
    r = float(radii[i])
    v1, v2 = p0 - p1, p2 - p1
    l1, l2 = np.linalg.norm(v1), np.linalg.norm(v2)
    if r <= 0 or l1 < 1e-12 or l2 < 1e-12:
        return None
    theta = math.acos(max(-1.0, min(1.0, float(np.dot(v1 / l1, v2 / l2)))))  # the angle between the two segments
    if theta < 1e-6 or abs(theta - math.pi) < 1e-6:  # folded back on itself, or no corner at all
        return None
    room1 = l1 if i - 1 == 0 else l1 / 2
    room2 = l2 if i + 1 == last else l2 / 2
    t = min(r / math.tan(theta / 2), room1, room2)  # how far back from the corner the arc starts
    return t, t * math.tan(theta / 2), theta


def piece_length(points, radii, j):
    """How long piece `j` (between points[j] and points[j + 1]) of the rounded route is: its straight length less half of what each
    end corner takes off the route (a rounded corner is shorter than the two segments it joins), so the pieces add up to the route."""
    pts = [np.asarray(p, dtype=float) for p in points]
    cut = 0.0
    for k in (j, j + 1):
        c = _corner(pts, radii, k) if 0 < k < len(pts) - 1 else None
        if c:
            t, r, theta = c
            cut += (2 * t - r * (math.pi - theta)) / 2
    return float(np.linalg.norm(pts[j + 1] - pts[j])) - cut


def round_polyline(points, radii, arc_step=math.radians(6)):
    """The polyline `points` ([[x, y], ...]) with each inner corner replaced by an arc of its own radius (`radii[i]`, 0 for none).

    A radius is cut back when the two segments at the corner are too short for it (a segment is shared with its neighbor
    corners, so each takes at most half of it; the segment next to an end point is all its own)."""
    pts = [np.asarray(p, dtype=float) for p in points]
    if len(pts) < 3:
        return np.array(pts)
    out = [pts[0]]
    last = len(pts) - 1
    for i in range(1, last):
        p0, p1, p2 = pts[i - 1], pts[i], pts[i + 1]
        c = _corner(pts, radii, i)
        if c is None:
            out.append(p1)
            continue
        t, r, theta = c
        u1, u2 = (p0 - p1) / np.linalg.norm(p0 - p1), (p2 - p1) / np.linalg.norm(p2 - p1)
        bis = u1 + u2
        center = p1 + bis / np.linalg.norm(bis) * (r / math.sin(theta / 2))
        a1 = math.atan2(*(p1 + u1 * t - center)[::-1])
        a2 = math.atan2(*(p1 + u2 * t - center)[::-1])
        sweep = (a2 - a1 + math.pi) % (2 * math.pi) - math.pi  # the short way round
        n = max(2, int(math.ceil(abs(sweep) / arc_step)))
        for k in range(n + 1):
            a = a1 + sweep * k / n
            out.append(center + r * np.array([math.cos(a), math.sin(a)]))
    out.append(pts[-1])
    return np.array(out)


def polyline_length(points):
    pts = np.asarray(points, dtype=float)
    return float(np.sum(np.linalg.norm(np.diff(pts, axis=0), axis=1))) if len(pts) > 1 else 0.0


def squared_up(points, tol=1e-6, keep=(), flip=False):
    """The polyline with a corner put into every slanted piece, so it runs only horizontally and vertically: each slanted piece
    keeps going the way the piece before it was going (the first one the way the piece after it goes) and then turns. The
    pieces numbered in `keep` stay as they are (the leads out of the pins, which go the way their pin points)."""
    pts = [np.asarray(p, dtype=float) for p in points]
    if len(pts) < 2:
        return np.array(pts)
    out = [pts[0]]
    for i in range(len(pts) - 1):
        a, b = pts[i], pts[i + 1]
        dx, dy = abs(b[0] - a[0]), abs(b[1] - a[1])
        if dx > tol and dy > tol and i not in keep:
            if len(out) >= 2:
                horizontal_first = abs(out[-1][0] - out[-2][0]) >= abs(out[-1][1] - out[-2][1])
            elif i + 2 < len(pts):
                horizontal_first = abs(pts[i + 2][0] - b[0]) < abs(pts[i + 2][1] - b[1])
            else:
                horizontal_first = dx >= dy
            if flip:  # the other way round (a route that would cross itself the first way)
                horizontal_first = not horizontal_first
            out.append(np.array([b[0], a[1]]) if horizontal_first else np.array([a[0], b[1]]))
        out.append(b)
    return np.array(out)


def _serpentine(pts, radii, i, teeth, h, pitch, asymmetry, r, start, flip=1, side=0):
    """`pts` with the serpentine put into piece `i`: `teeth` - 1 runs one `pitch` long, alternating `h` above and below the piece
    (shifted sideways by `asymmetry`), the first one `start` along the piece. `flip` -1: the first run below instead; `side` +1 / -1:
    every run on that side of the piece (shifted by h). Returns (points, radii)."""
    a, b = pts[i], pts[i + 1]
    u = (b - a) / float(np.linalg.norm(b - a))
    v = np.array([-u[1], u[0]])
    levels = [flip * (h if k % 2 == 0 else -h) + float(asymmetry) + side * h for k in range(teeth - 1)]
    out = [a + u * start]
    for k, lv in enumerate(levels):
        x = a + u * (start + k * pitch)
        out += [x + v * lv, x + u * pitch + v * lv]
    out.append(a + u * (start + (teeth - 1) * pitch))
    return pts[: i + 1] + out + pts[i + 1:], radii[: i + 1] + [r] * len(out) + radii[i + 1:]


def _room(length, spacing, fillet):
    """(r, pitch, room) of a piece `length` long: the corner radius, the distance between teeth (never under two radii) and the
    length the serpentine may use (a corner at each end of the piece and one at each end of the serpentine)."""
    r = max(float(fillet), 1e-6)
    pitch = max(float(spacing), 2.0 * r)
    return r, pitch, length - 4.0 * r


def meander_piece(points, radii, total, spacing, asymmetry, fillet, index=None, flip=1, side=0):
    """The polyline `points` with a meander (a serpentine of right-angled teeth) put into piece `index` (default: the longest
    piece) so that the rounded route is `total` long. Returns (points, radii); unchanged when the route is already that long or
    the piece is too short for two teeth. `spacing` is the distance between neighboring teeth, `asymmetry` shifts the teeth
    sideways."""
    pts = [np.asarray(p, dtype=float) for p in points]
    radii = list(radii)
    base = polyline_length(round_polyline(pts, radii))
    excess = total - base
    if len(pts) < 2 or excess <= 1e-9:
        return np.array(pts), radii
    lens = [float(np.linalg.norm(pts[i + 1] - pts[i])) for i in range(len(pts) - 1)]
    i = int(np.argmax(lens)) if index is None else index
    r, pitch, room = _room(lens[i], spacing, fillet)
    if room < pitch:
        return np.array(pts), radii
    most = int(room // pitch) + 1
    teeth = 2
    for n in range(most, 1, -1):
        if excess / (2 * n - 2) >= 2.0 * r or n == 2:
            teeth = n
            break
    start = 2.0 * r + (room - (teeth - 1) * pitch) / 2.0

    def length_of(h):
        new, new_r = _serpentine(pts, radii, i, teeth, h, pitch, asymmetry, r, start, flip, side)
        return polyline_length(round_polyline(new, new_r))

    h = excess / (2 * teeth - 2)
    for _ in range(12):  # the corners shorten the route a little: refine until the length is met
        err = total - length_of(h)
        if abs(err) < 1e-7:
            break
        h = max(h + err / (2 * teeth - 2), 1e-6)
    new, new_r = _serpentine(pts, radii, i, teeth, h, pitch, asymmetry, r, start, flip, side)
    return np.array(new), new_r


def meander_free(points, radii, spacing, asymmetry, fillet, count, height, index=None, flip=1, side=0):
    """The polyline `points` with a meander of `count` runs, `height` from one side to the other, in piece `index` (default: the
    longest one): its shape is asked for, the route comes out as long as it comes out. Fewer runs when the piece is too short for
    `count` of them; unchanged when it cannot take two."""
    pts = [np.asarray(p, dtype=float) for p in points]
    radii = list(radii)
    if len(pts) < 2:
        return np.array(pts), radii
    lens = [float(np.linalg.norm(pts[j + 1] - pts[j])) for j in range(len(pts) - 1)]
    i = int(np.argmax(lens)) if index is None else index
    r, pitch, room = _room(lens[i], spacing, fillet)
    if room < pitch:
        return np.array(pts), radii
    teeth = max(2, min(int(count) + 1, int(room // pitch) + 1))
    start = 2.0 * r + (room - (teeth - 1) * pitch) / 2.0
    new, new_r = _serpentine(pts, radii, i, teeth, max(float(height) / 2.0, 1e-6), pitch, asymmetry, r, start, flip, side)
    return np.array(new), new_r


def _segment_gap(p, q, a, b):
    """The least distance between segments p-q and a-b."""
    def to_seg(x, s0, s1):
        d = s1 - s0
        n = float(d @ d)
        t = 0.0 if n == 0 else max(0.0, min(1.0, float((x - s0) @ d) / n))
        return float(np.linalg.norm(x - (s0 + t * d)))

    def crosses(p1, p2, p3, p4):
        def side(o, a_, b_):
            return (a_[0] - o[0]) * (b_[1] - o[1]) - (a_[1] - o[1]) * (b_[0] - o[0])
        d1, d2, d3, d4 = side(p3, p4, p1), side(p3, p4, p2), side(p1, p2, p3), side(p1, p2, p4)
        return (d1 * d2 < 0) and (d3 * d4 < 0)

    if crosses(p, q, a, b):
        return 0.0
    return min(to_seg(p, a, b), to_seg(q, a, b), to_seg(a, p, q), to_seg(b, p, q))


def clear_of_itself(points, clearance):
    """Whether a route (its corner points) keeps `clearance` from itself: every two of its pieces that do not meet at a corner
    are at least that far apart (a trace and its gaps do not run into another part of the same route). Two pieces less than
    `clearance` apart along the route (a short piece between them, or pieces in line) are next to each other, not in the way."""
    pts = [np.asarray(q, dtype=float) for q in points]
    segs = [(pts[i], pts[i + 1]) for i in range(len(pts) - 1) if np.linalg.norm(pts[i + 1] - pts[i]) > 1e-12]
    lens = [float(np.linalg.norm(q - p)) for p, q in segs]
    for i in range(len(segs)):
        between = 0.0  # along the route from the end of piece i to the start of piece j
        for j in range(i + 2, len(segs)):
            between += lens[j - 1]
            if between < clearance - 1e-9:
                continue
            if _segment_gap(*segs[i], *segs[j]) < clearance - 1e-9:
                return False
    return True


class RouteWaypoints(QRoute):
    """Straight route through waypoints, optionally meandered to a total length.

    Default Options:
        * waypoints: [] -- Points the route passes through, [[x, y], ...] in mm, in order from the start pin to the end pin;
          [x, y, radius, angle, length] adds, each optional (None to skip): the radius (mm) of that corner, the direction (degrees)
          the route has to pass the point in, and how long the piece that ends at the point has to be (mm: a meander is put
          into it)
        * slanted: False -- a route with no waypoints (and no length to reach) is the straight, possibly slanted, line between the
          two leads; otherwise it runs at right angles, with a corner put into every slanted piece
        * last_piece_length: '0mm' -- the same for the piece that ends at the end pin's lead (0: none)
        * total_length: '0mm' -- when more than 0 the longest piece of the route gets a meander so the route is that long: the
          whole route, both leads included, plus `extra_length`
        * extra_length: '0mm' -- length that belongs to the same line but is not drawn by this route (the secondary trace of a
          coupled line tee it starts at); it counts towards `total_length`
        * meander: Dict(spacing, asymmetry, free, count, height, asymmetry_locked) -- the distance between neighboring meander teeth,
          and a sideways shift of them; with `free` the longest piece gets `count` runs `height` apart instead, and no length is
          asked for. A route that would run into itself is laid out another way - the meander in another piece, its first tooth
          the other way, its teeth all on one side (unless `asymmetry_locked`), the route turned the other way round
        * socket: Dict(end, radius, fillet) -- a round socket at an end of the route ('start', 'end', 'both' or 'none'): a disc of
          `radius` centered on that end's pin, its gap to the ground the route's (`trace_gap`) all round, joined to the trace
          with a fillet of `fillet` (no sharp corner) - the gap following it at the same distance
    """

    component_metadata = Dict(short_name="cpw")
    default_options = Dict(waypoints=[], slanted=False, last_piece_length="0mm", total_length="0mm", extra_length="0mm",
                           meander=Dict(spacing="200um", asymmetry="0um", free=False, count=4, height="1mm", asymmetry_locked=False),
                           socket=Dict(end="none", radius="50um", fillet="10um"))
    TOOLTIP = """Straight route through waypoints."""

    def make(self):
        """Pins and leads like every route, then the waypoints between them, then the corners rounded."""
        p = self.parse_options()
        self.set_pin("start")
        self.set_pin("end")
        self.set_lead("start")
        self.set_lead("end")
        waypoints = [list(w) for w in (p.waypoints or [])]
        self.intermediate_pts = np.array([[float(w[0]), float(w[1])] for w in waypoints], dtype=float).reshape(-1, 2)
        # a pin and its lead (a lead the pin points along, so collinear points are not dropped here: the chain below needs every tip)
        head = [np.asarray(q, dtype=float) for q in self.head.pts]
        tail = [np.asarray(q, dtype=float) for q in self.tail.pts[::-1]]
        fillet = float(p.fillet)

        def given(w, k):
            return float(w[k]) if len(w) > k and w[k] is not None else None

        # a length to reach for every piece of the chain "lead tip, waypoints, lead tip": the piece ending at waypoint k, then the last one
        targets = [given(w, 4) for w in waypoints] + [float(p.last_piece_length or 0) or None]
        free = bool(p.meander.free)
        total = 0.0 if free else float(p.total_length or 0) - float(p.extra_length or 0)  # the rest of the line is drawn elsewhere
        # nothing was placed: the route (a meander included) runs along right-angled pieces, not along a slanted line between the
        # leads - unless a slanted line is asked for, which a route that has to reach a length cannot be
        if not waypoints and not (p.slanted and not (total > 0 or free or targets[-1])):
            # squared up between the lead tips: a lead goes the way its pin points, slanted or not
            keep = set(range(len(head) - 1)) | set(range(len(head), len(head) + len(tail) - 1))
            starts = []
            for flip in (False, True):  # squared up one way, and the other (when the first way crosses itself)
                q = list(squared_up(head + tail, keep=keep, flip=flip))
                def at(m_, q=q):
                    return next(k for k, m in enumerate(q) if np.allclose(m, m_))
                # a chain piece is a run of pieces of the route: here everything between the lead tips
                starts.append((q, [fillet] * len(q), [(at(head[-1]), at(tail[0]) - 1)]))
            pts, radii, groups = starts[0]
        else:
            pts, radii, groups = list(head), [fillet] * len(head), []
            start = len(pts) - 1
            for w in waypoints:
                at = np.array([float(w[0]), float(w[1])])
                own, angle = given(w, 2), given(w, 3)
                r = fillet if own is None else own
                groups.append((start, len(pts) - 1))
                if angle is None:
                    pts.append(at)
                    radii.append(r)
                else:  # straight through the point: a bit of line along the direction on both sides of it
                    u = np.array([math.cos(math.radians(angle)), math.sin(math.radians(angle))])
                    reach = max(r, fillet, 1e-3)
                    pts += [at - u * reach, at, at + u * reach]
                    radii += [r, 0.0, r]
                start = len(pts) - 1
            groups.append((start, len(pts) - 1))
            pts += tail
            radii += [fillet] * len(tail)
            starts = [(pts, radii, groups)]
        clearance = float(p.trace_width) + 2 * float(p.trace_gap)
        best = None
        for pts, radii, groups in starts:
            for choice in self.meander_choices(len(groups), bool(p.meander.asymmetry_locked)):
                out = self.lay_out(pts, radii, groups, targets, total, free, p, fillet, choice)
                if best is None:
                    best = out
                if clear_of_itself(out[0], clearance):
                    best = out
                    break
            else:
                continue
            break
        pts, radii = best
        self.clear = clear_of_itself(pts, clearance)  # the Design tab says when no way round could keep the route off itself
        # the route as drawn, corner to corner between the two lead tips (before the corners are rounded): what a user edits piece by piece
        tip_a = next(k for k, q in enumerate(pts) if np.allclose(q, head[-1]))
        tip_b = max(k for k, q in enumerate(pts) if np.allclose(q, tail[0]))
        guide = [pts[tip_a]]
        for q in pts[tip_a + 1: tip_b + 1]:
            if not np.allclose(q, guide[-1], atol=1e-9):
                guide.append(q)
        self.guide_points = [[float(q[0]), float(q[1])] for q in guide]
        self.make_elements(round_polyline(pts, radii))

    @staticmethod
    def meander_choices(pieces, asymmetry_locked=False):
        """The ways to lay out a meander, the usual one first: (which of the free pieces, longest first; the first tooth up or down;
        the teeth on both sides of the piece, or all on one - a change of its asymmetry, not made when that is locked)."""
        out = [(0, 1, 0)]
        for rank in range(min(max(pieces, 1), 3)):
            for flip in (1, -1):
                for side in ((0,) if asymmetry_locked else (0, 1, -1)):
                    if (rank, flip, side) != (0, 1, 0):
                        out.append((rank, flip, side))
        return out

    def lay_out(self, pts, radii, groups, targets, total, free, p, fillet, choice):
        """The route's corner points and radii with the lengths asked of its pieces met and the meander put in (`choice`: which
        free piece, ranked longest first, which way the first tooth goes, the teeth on one side or both)."""
        rank, flip, side = choice
        pts = [np.asarray(q, dtype=float) for q in pts]
        radii = list(radii)
        inserted = []
        for c in range(len(groups) - 1, -1, -1):  # the last piece first, so the earlier ones keep their places
            j0, j1 = groups[c]
            if targets[c] is None:
                inserted.append((j0, 0))
                continue
            have = sum(piece_length(pts, radii, j) for j in range(j0, j1 + 1))
            j = max(range(j0, j1 + 1), key=lambda m: float(np.linalg.norm(pts[m + 1] - pts[m])))
            before = len(pts)
            want = polyline_length(round_polyline(pts, radii)) + targets[c] - have
            pts, radii = meander_piece(pts, radii, want, p.meander.spacing, p.meander.asymmetry, fillet, index=j, flip=flip, side=side)
            pts = [np.asarray(q, dtype=float) for q in pts]
            inserted.append((j0, len(pts) - before))
        if total > 0 or free:  # the longest of the pieces that have no length of their own (or the next, `rank`)
            pieces = []
            for c, (j0, j1) in enumerate(groups):
                if targets[c] is not None:
                    continue
                shift = sum(n for at, n in inserted if at < j0)
                for j in range(j0, j1 + 1):
                    pieces.append((float(np.linalg.norm(pts[j + 1 + shift] - pts[j + shift])), j + shift))
            pieces.sort(key=lambda x: -x[0])
            best = pieces[min(rank, len(pieces) - 1)] if pieces else None
            if best is not None and free:
                pts, radii = meander_free(pts, radii, p.meander.spacing, p.meander.asymmetry, fillet, p.meander.count, p.meander.height,
                                          index=best[1], flip=flip, side=side)
            elif best is not None:
                pts, radii = meander_piece(pts, radii, total, p.meander.spacing, p.meander.asymmetry, fillet, index=best[1], flip=flip, side=side)
        return [np.asarray(q, dtype=float) for q in pts], radii

    def make_elements(self, pts):
        """Like QRoute's, but the corners are already rounded (each with its own radius), so the trace itself takes no fillet."""
        line = draw.LineString(pts)
        p = self.p
        self.options._actual_length = str(line.length) + " " + self.design.get_units()
        line = self.trimmed_for_sockets(line)
        self.add_qgeometry("path", {"trace": line}, width=p.trace_width, fillet=0, layer=p.layer)
        if self.type == "CPW":
            self.add_qgeometry("path", {"cut": line}, width=p.trace_width + 2 * p.trace_gap, fillet=0, layer=p.layer, subtract=True)
        self.make_sockets(pts)

    def socket_reach(self):
        """How far along the route, from a socket's center, the socket's own shape reaches (its disc, its fillet, its gap)."""
        p = self.p
        return float(p.socket.radius) + 2 * max(float(p.socket.fillet), 0.0) + float(p.trace_gap)

    def trimmed_for_sockets(self, line):
        """The route's own trace without the stretch a socket draws (so the two are one shape, not one on top of the other)."""
        from shapely.ops import substring

        end = str(self.p.socket.end or "none").lower()
        if end == "none":
            return line
        reach = self.socket_reach()
        lo = reach if end in ("start", "both") else 0.0
        hi = line.length - (reach if end in ("end", "both") else 0.0)
        return substring(line, lo, hi) if hi - lo > 1e-9 else line

    def make_sockets(self, pts):
        """The round sockets the `socket` option asks for: a disc centered on the end's pin, joined to the trace by a fillet, and
        its gap - the metal grown by the trace gap, so the gap is the same all round."""
        p = self.p
        end = str(p.socket.end or "none").lower()
        if end == "none" or len(pts) < 2:
            return
        radius, fillet = float(p.socket.radius), max(float(p.socket.fillet), 0.0)
        width, gap = float(p.trace_width), float(p.trace_gap)
        from shapely.ops import substring

        line = draw.LineString([[float(q[0]), float(q[1])] for q in pts])
        for which in (["start", "end"] if end == "both" else [end]):
            if which not in ("start", "end"):
                continue
            # the bit of the trace the fillet joins to, along the route from the pin (the trace itself is drawn already)
            reach = min(self.socket_reach() + width, line.length)  # a little over where the trace stops: one shape with it
            piece = substring(line, 0, reach) if which == "start" else substring(line, line.length - reach, line.length)
            center = pts[0] if which == "start" else pts[-1]
            arm = piece.buffer(width / 2, 32, cap_style=2)
            metal = draw.Point(float(center[0]), float(center[1])).buffer(radius, 64).union(arm)
            if fillet > 0:  # closing the shape rounds its inside corners (where the trace meets the disc): no sharp corner
                metal = metal.buffer(fillet, 32).buffer(-fillet, 32)
            # where the closing's arc meets the disc's polygon all but tangent, a notch some nm deep can be left (a sliver
            # of ground with an acute corner, at some radii): closed again by a few nm, nothing else changes
            sliver = float(self.design.parse_value("0.01um"))
            metal = metal.buffer(sliver, 4).buffer(-sliver, 4)
            self.add_qgeometry("poly", {f"socket_{which}": metal}, layer=p.layer)
            if self.type == "CPW":
                # the gap: the metal grown by the trace gap - which would tighten the fillet's curve by the gap (a sharp corner
                # where the fillet is smaller than the gap) - with its inside corners rounded again, by the fillet too
                cut = metal.buffer(gap, 32)
                if fillet > 0:
                    cut = cut.buffer(fillet, 32).buffer(-fillet, 32)
                cut = cut.buffer(sliver, 4).buffer(-sliver, 4)
                self.add_qgeometry("poly", {f"socket_{which}_gap": cut}, layer=p.layer, subtract=True)


class RouterMeanderSocket(RouteWaypoints):
    """The route (through waypoints, meandered to a total length when one is asked for) with a round socket at its end pin:
    a disc of `socket.radius` centered on the pin, joined to the trace with a fillet, its gap the route's all round.

    Default Options:
        * socket: Dict(end='end', radius='50um', fillet='10um') -- which end has the socket ('start', 'end' or 'both'), the disc's
          radius (independent of the trace width) and the fillet where the trace meets it
    """

    default_options = Dict(socket=Dict(end="end", radius="50um", fillet="10um"))
    TOOLTIP = """Route ending in a round socket centered on its pin."""
# --- end of the part that is copied ---


def source() -> str:
    """Return the copied part of this module, the route classes with the imports they need, as text for a script."""
    import inspect

    text = inspect.getsource(__import__(__name__, fromlist=['_']))
    start = text.index('# --- everything from here')
    start = text.index('\n', start) + 1
    return text[start:text.index('# --- end of the part that is copied ---')].rstrip('\n') + '\n'
