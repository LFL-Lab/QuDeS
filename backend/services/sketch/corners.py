"""Corner geometry of the Component Builder.

Fillets (true arcs, sampled) and chamfers on polygons and polylines, circle outlines, and the tangent connection
("bridge") between two circles. These are pure functions on lists of (x, y).

frontend/src/sketch/corners.js is the same algorithm line for line, so the preview in the builder and the polygons the
generated Metal class draws agree; backend/tests/fixtures/sketch_golden.json holds the shared answers. The generated class
embeds ``ROUND_CORNERS_SOURCE`` below, so it needs nothing from QuDeS.

A fillet of radius r at a corner with interior angle theta touches both edges at distance t = r / tan(theta / 2) from
the corner. Two neighboring corners share the edge between them, so t, and with it the radius, is reduced when the two
tangent lengths do not fit on the edge. A corner whose edges are collinear is left alone.
"""
from __future__ import annotations

import math

# The algorithm as source, for the code generator to paste into a component file. It is the one definition: the
# functions below are exec'd from it, so the generated class and the builder cannot drift apart.
ROUND_CORNERS_SOURCE = '''
def _round_corners(points, fillets, chamfers, closed=True, res=8):
    """Polygon / polyline with its corners rounded (fillets: radius) or cut (chamfers: distance), in the points' units."""
    n = len(points)
    info = []
    for i, (x, y) in enumerate(points):
        if (not closed and (i == 0 or i == n - 1)) or n < 3:
            info.append(None)
            continue
        px, py = points[(i - 1) % n]
        qx, qy = points[(i + 1) % n]
        ax, ay, bx, by = px - x, py - y, qx - x, qy - y
        la, lb = math.hypot(ax, ay), math.hypot(bx, by)
        if la < 1e-12 or lb < 1e-12:
            info.append(None)
            continue
        ax, ay, bx, by = ax / la, ay / la, bx / lb, by / lb
        theta = math.acos(max(-1.0, min(1.0, ax * bx + ay * by)))
        r, d = max(fillets[i], 0.0), max(chamfers[i], 0.0)
        if theta < 1e-9 or theta > math.pi - 1e-9 or (r <= 0 and d <= 0):
            info.append(None)
            continue
        t = r / math.tan(theta / 2) if r > 0 else d
        info.append([ax, ay, bx, by, theta, t, r > 0])
    scale = [1.0] * n
    for i in range(n):
        j = (i + 1) % n
        if j == 0 and not closed:
            continue
        if info[i] is None or info[j] is None:
            # a corner next to an end (or an uncut corner) may use up to the whole edge
            for k in (i, j):
                if info[k] is not None:
                    length = math.hypot(points[j][0] - points[i][0], points[j][1] - points[i][1])
                    if info[k][5] > length and length > 0:
                        scale[k] = min(scale[k], length / info[k][5])
            continue
        length = math.hypot(points[j][0] - points[i][0], points[j][1] - points[i][1])
        total = info[i][5] + info[j][5]
        if total > length > 0:
            f = length / total
            scale[i], scale[j] = min(scale[i], f), min(scale[j], f)
    out = []
    for i, (x, y) in enumerate(points):
        c = info[i]
        if c is None:
            out.append((x, y))
            continue
        ax, ay, bx, by, theta, t, is_fillet = c
        t *= scale[i]
        p1 = (x + ax * t, y + ay * t)
        p2 = (x + bx * t, y + by * t)
        if not is_fillet:
            out += [p1, p2]
            continue
        r = t * math.tan(theta / 2)
        mx, my = ax + bx, ay + by
        ml = math.hypot(mx, my)
        cx, cy = x + mx / ml * (r / math.sin(theta / 2)), y + my / ml * (r / math.sin(theta / 2))
        a1, a2 = math.atan2(p1[1] - cy, p1[0] - cx), math.atan2(p2[1] - cy, p2[0] - cx)
        delta = (a2 - a1 + math.pi) % (2 * math.pi) - math.pi
        steps = max(1, math.ceil(abs(delta) / (math.pi / 2) * res - 1e-9))
        for k in range(steps + 1):
            a = a1 + delta * k / steps
            out.append((cx + r * math.cos(a), cy + r * math.sin(a)))
    return out


def _circle_points(cx, cy, r, segments=64):
    return [(cx + r * math.cos(2 * math.pi * k / segments), cy + r * math.sin(2 * math.pi * k / segments))
            for k in range(segments)]

def _arc_points(cx, cy, r, p1, p2, res=8):
    """The shorter arc of the circle (cx, cy, r) from p1 to p2, both ends included."""
    a1, a2 = math.atan2(p1[1] - cy, p1[0] - cx), math.atan2(p2[1] - cy, p2[0] - cx)
    delta = (a2 - a1 + math.pi) % (2 * math.pi) - math.pi
    steps = max(2, math.ceil(abs(delta) / (math.pi / 2) * res - 1e-9))
    return [(cx + r * math.cos(a1 + delta * k / steps), cy + r * math.sin(a1 + delta * k / steps)) for k in range(steps + 1)]


def _bridge_points(a, b, style='straight', radius=50.0, convex=False, angle_a=60.0, angle_b=60.0, tension=1.0, res=8):
    """The region that joins circle a = (x, y, r) to circle b by two curves, each tangent to both circles, as a polygon
    (its two ends run inside the circles). style: 'straight' (the outer common tangents), 'arc' (a circular arc of
    `radius` tangent to both: concave, or convex when `convex`) or 'spline' (a cubic curve that leaves each circle
    tangentially at angle_a / angle_b degrees from the line of centers; `tension` scales its handles).
    Raises ValueError, with the reason, when the circles cannot be joined that way."""
    (ax, ay, ar), (bx, by, br) = a, b
    d = math.hypot(bx - ax, by - ay)
    if d < 1e-9:
        raise ValueError('The two circles have the same center')
    if d <= abs(ar - br) + 1e-9:
        raise ValueError('One circle lies inside the other, so there is no tangent between them')
    ux, uy = (bx - ax) / d, (by - ay) / d
    if style == 'straight':
        c = (ar - br) / d
        s = math.sqrt(max(0.0, 1 - c * c))
        curve = [(ar * c, ar * s), (d + br * c, br * s)]
    elif style == 'arc':
        if radius <= 0:
            raise ValueError('The arc radius must be positive')
        if convex:
            ra, rb = radius - ar, radius - br
            if ra <= 1e-9 or rb <= 1e-9:
                raise ValueError('A convex arc needs a radius larger than both circles')
        else:
            ra, rb = radius + ar, radius + br
        x = (d * d + ra * ra - rb * rb) / (2 * d)
        y2 = ra * ra - x * x
        if y2 < 0:
            raise ValueError('The arc radius is too small to reach both circles' if not convex else 'The arc radius is too small to enclose both circles')
        y = math.sqrt(y2)
        if convex:
            f = (x, -y)
            ta = (f[0] + (0 - f[0]) * radius / ra, f[1] + (0 - f[1]) * radius / ra)
            tb = (f[0] + (d - f[0]) * radius / rb, f[1] + (0 - f[1]) * radius / rb)
        else:
            f = (x, y)
            ta = (x * ar / ra, y * ar / ra)
            tb = (d + (x - d) * br / rb, y * br / rb)
        curve = _arc_points(f[0], f[1], radius, ta, tb, res)
    elif style == 'spline':
        if not (0 < angle_a < 180 and 0 < angle_b < 180):
            raise ValueError('A spline leaves a circle at an angle between 0 and 180 degrees')
        if tension <= 0:
            raise ValueError('The spline tension must be positive')
        qa, qb = math.radians(angle_a), math.radians(angle_b)
        pa = (ar * math.cos(qa), ar * math.sin(qa))
        pb = (d - br * math.cos(qb), br * math.sin(qb))
        h = tension * math.hypot(pb[0] - pa[0], pb[1] - pa[1]) / 3
        c1 = (pa[0] + math.sin(qa) * h, pa[1] - math.cos(qa) * h)
        c2 = (pb[0] - math.sin(qb) * h, pb[1] - math.cos(qb) * h)
        n = max(8, res * 4)
        curve = []
        for k in range(n + 1):
            t = k / n
            w0, w1, w2, w3 = (1 - t) ** 3, 3 * (1 - t) ** 2 * t, 3 * (1 - t) * t * t, t ** 3
            curve.append((w0 * pa[0] + w1 * c1[0] + w2 * c2[0] + w3 * pb[0], w0 * pa[1] + w1 * c1[1] + w2 * c2[1] + w3 * pb[1]))
    else:
        raise ValueError('The connection style must be straight, arc or spline')
    if min(p[1] for p in curve) <= 1e-9:
        raise ValueError('The two sides of the connection would cross: use a larger arc radius or a smaller spline angle / tension')
    place = lambda p, side: (ax + ux * p[0] - uy * side * p[1], ay + uy * p[0] + ux * side * p[1])  # noqa: E731
    return [place(p, 1) for p in curve] + [place(p, -1) for p in reversed(curve)]
'''

_ns: dict = {'math': math}
exec(ROUND_CORNERS_SOURCE, _ns)  # noqa: S102 - our own constant
# round_corners(points, fillets, chamfers, closed=True, res=8): the outline with its corners rounded or cut.
round_corners = _ns['_round_corners']
# circle_points(cx, cy, r, segments=64): a circle as a polygon.
circle_points = _ns['_circle_points']
# bridge_points(a, b, style, radius, convex, angle_a, angle_b, tension, res): the region joining two circles.
bridge_points = _ns['_bridge_points']
