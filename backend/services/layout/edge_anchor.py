"""A point on an edge of a component, found again from its geometry at every build. An *edge snap* holds a pin on it.

A snap connection whose first end is ``{"instance": "Q1", "port": "edge:<element>"}`` holds the second end's pin on an
edge of Q1's drawn ``<element>``, a polygon of its metal or of its gap. The edge is given in the connection's
``params.edge``:

    {"element": "metal2", "angle": 0, "level": 0, "piece": 0, "along": 0.0}

All of it is in Q1's own frame, as built at the origin, unrotated and unmirrored:

* ``angle`` is the way the edge faces, out of the polygon (degrees, 0 is +x).
* ``level`` picks one of the edges facing that way: 0 is the outermost (furthest that way), 1 the next line in, and so
  on.
* ``piece`` picks a stretch of edge on that line: 0 is the first along the edge's direction, which is the facing turned
  by +90 degrees.
* ``along`` is the distance (mm) from the middle of that stretch, along it.

So the end of a qubit's arm stays the arm's end when the arm gets longer, and the edge of its gap stays the gap's edge
when the gap widens. The UI (frontend utils/edgeAnchor.js) works out the same numbers from where the edge was clicked.

A snap can also hold the child by an edge of its own. This is an attachment, such as a pocket, a pad, or anything else
without a pin. Its second end is ``{"instance": "P1", "port": "edge:<element>"}``, with the same spec in
``params.child_edge`` in P1's own frame. Either way ``params`` may say how the child sits:

* ``gap`` is the distance (mm) off the parent's pin or edge, along the way it faces. The default 0 puts it on it.
* ``face`` is ``touch`` (the default) when the child's pin or edge faces the parent's, with shapes on either side and
  edges together. It is ``flush`` when it faces the same way, with edges in one line and shapes on one side, such as a
  pocket's edge flush with a cut-out's.

The child then follows the parent when it moves or changes size, as any snapped component does.
"""
from __future__ import annotations

import math

PREFIX = 'edge:'
ANGLE_TOL_DEG = 0.5  # an edge faces `angle` when its outward normal is this close to it
LINE_TOL = 1e-7  # mm: edges this close along the normal are on one line; stretches this close along it are one


def is_edge_port(port) -> bool:
    """Return whether a connection end's port names an edge (``edge:<element>``) rather than a pin."""
    return isinstance(port, str) and port.startswith(PREFIX)


def check(spec) -> dict:
    """Check an edge spec and return it tidied.

    Returns
    -------
    dict
        ``{element, angle, along, level, piece}`` with ``angle`` and ``along`` as floats and ``level`` and ``piece``
        as integers, defaulting to 0.

    Raises
    ------
    ValueError
        Saying what is wrong with the spec.
    """
    if not isinstance(spec, dict):
        raise ValueError('params.edge must be an object {element, angle, level, piece, along}')
    element = spec.get('element')
    if not isinstance(element, str) or not element:
        raise ValueError('params.edge.element must name the drawn element the edge is on')
    tidied = {'element': element}
    for key, default in (('angle', None), ('along', 0.0)):
        value = spec.get(key, default)
        if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(value):
            raise ValueError(f'params.edge.{key} must be a number')
        tidied[key] = float(value)
    for key in ('level', 'piece'):
        value = spec.get(key, 0)
        if isinstance(value, bool) or not isinstance(value, int) or value < 0:
            raise ValueError(f'params.edge.{key} must be a whole number of at least 0')
        tidied[key] = value
    return tidied


FACES = ('touch', 'flush')
MAX_GAP_MM = 10.0


def check_attachment(params: dict) -> dict:
    """Check the attachment part of a snap's params and return it tidied.

    Returns
    -------
    dict
        ``gap``, ``face`` and ``child_edge``, each only when given and not its default.

    Raises
    ------
    ValueError
        Saying what is wrong.
    """
    tidied = {}
    if params.get('gap') not in (None, 0, 0.0):
        gap = params['gap']
        if isinstance(gap, bool) or not isinstance(gap, (int, float)) or not math.isfinite(gap) or abs(gap) > MAX_GAP_MM:
            raise ValueError(f'params.gap must be a number of mm (at most {MAX_GAP_MM:g} either way)')
        tidied['gap'] = float(gap)
    if params.get('face') not in (None, 'touch'):
        if params['face'] not in FACES:
            raise ValueError('params.face must be "touch" or "flush"')
        tidied['face'] = params['face']
    if params.get('child_edge') is not None:
        try:
            tidied['child_edge'] = check(params['child_edge'])
        except ValueError as exc:
            raise ValueError(str(exc).replace('params.edge', 'params.child_edge')) from None
    return tidied


def _signed_area(ring) -> float:
    """Return the shoelace area of a ring, positive when it runs counterclockwise."""
    return sum(ring[i][0] * ring[(i + 1) % len(ring)][1] - ring[(i + 1) % len(ring)][0] * ring[i][1] for i in range(len(ring))) / 2


def _open_ring(ring) -> list[tuple[float, float]]:
    """Return a ring's points as float pairs, without a closing point that repeats the first."""
    points = [tuple(map(float, p[:2])) for p in ring]
    if len(points) > 1 and points[0] == points[-1]:
        points = points[:-1]
    return points


def _facing_edges(polygons, angle: float):
    """Find the edges of `polygons` that face `angle`.

    Returns ``(edges, corners)``. Each edge is ``(offset, lo, hi)``: its middle's distance along the facing and its
    extent along the edge direction. Each corner is ``(offset, position along the edge direction)``.
    """
    nx, ny = math.cos(math.radians(angle)), math.sin(math.radians(angle))
    tx, ty = -ny, nx
    cos_tol = math.cos(math.radians(ANGLE_TOL_DEG))
    edges: list[tuple[float, float, float]] = []
    corners: list[tuple[float, float]] = []
    for poly in polygons:
        for k, ring in enumerate(poly):
            pts = _open_ring(ring)
            if len(pts) < 3:
                continue
            ccw = _signed_area(pts) > 0
            # A hole's edges face into the hole, which is out of the material.
            outward = ccw if k == 0 else not ccw
            for i, p in enumerate(pts):
                q = pts[(i + 1) % len(pts)]
                corners.append((p[0] * nx + p[1] * ny, p[0] * tx + p[1] * ty))
                dx, dy = q[0] - p[0], q[1] - p[1]
                length = math.hypot(dx, dy)
                if length < 1e-12:
                    continue
                if outward:
                    ox, oy = dy / length, -dx / length
                else:
                    ox, oy = -dy / length, dx / length
                if ox * nx + oy * ny < cos_tol:
                    continue
                a, b = p[0] * tx + p[1] * ty, q[0] * tx + q[1] * ty
                edges.append((((p[0] + q[0]) * nx + (p[1] + q[1]) * ny) / 2, min(a, b), max(a, b)))
    return edges, corners


def _merged(spans) -> list[tuple[float, float]]:
    """Return the spans ``(lo, hi)`` sorted, with those that overlap or touch within LINE_TOL joined."""
    pieces: list[list[float]] = []
    for lo, hi in sorted(spans):
        if pieces and lo <= pieces[-1][1] + LINE_TOL:
            pieces[-1][1] = max(pieces[-1][1], hi)
        else:
            pieces.append([lo, hi])
    return [tuple(p) for p in pieces]


def levels(polygons, angle: float) -> list[dict]:
    """Group the edges of `polygons` that face `angle` by line.

    Parameters
    ----------
    polygons : list
        Each polygon is ``[outer ring, hole rings...]``, with points ``(x, y)``.
    angle : float
        The facing (degrees, 0 is +x).

    Returns
    -------
    list of dict
        ``{'offset': distance along the facing, 'pieces': [(lo, hi) along the edge]}`` per line, the outermost line
        first. With no edge facing that way (a rounded end), the furthest corner that way, as one line of one point.
    """
    edges, corners = _facing_edges(polygons, angle)
    if not edges:
        if not corners:
            return []
        furthest = max(c[0] for c in corners)
        at = [c[1] for c in corners if c[0] > furthest - LINE_TOL]
        return [{'offset': furthest, 'pieces': [(min(at), max(at))]}]
    edges.sort(key=lambda e: -e[0])
    lines: list[dict] = []
    for offset, lo, hi in edges:
        if lines and lines[-1]['offset'] - offset < LINE_TOL:
            lines[-1]['spans'].append((lo, hi))
        else:
            lines.append({'offset': offset, 'spans': [(lo, hi)]})
    return [{'offset': line['offset'], 'pieces': _merged(line['spans'])} for line in lines]


def point(polygons, spec: dict) -> tuple[tuple[float, float], tuple[float, float], float]:
    """Find where an edge spec is on a component's polygons, both in the component's own frame.

    Returns
    -------
    tuple
        ``((x, y), outward normal, the stretch's length)``.

    Raises
    ------
    ValueError
        When no edge faces the spec's angle, or the line it names is gone.
    """
    lines = levels(polygons, spec['angle'])
    if not lines:
        raise ValueError(f"{spec['element']} has no edge facing {spec['angle']:g} degrees")
    if spec['level'] >= len(lines):
        plural = 's' if len(lines) != 1 else ''
        raise ValueError(f"{spec['element']} has {len(lines)} line{plural} of edges facing {spec['angle']:g} degrees, "
                         f"not {spec['level'] + 1}: the edge it was snapped to is gone")
    line = lines[spec['level']]
    lo, hi = line['pieces'][min(spec['piece'], len(line['pieces']) - 1)]
    nx, ny = math.cos(math.radians(spec['angle'])), math.sin(math.radians(spec['angle']))
    t = (lo + hi) / 2 + spec['along']
    return (line['offset'] * nx - t * ny, line['offset'] * ny + t * nx), (nx, ny), hi - lo


def to_local(pose: dict, xy) -> tuple[float, float]:
    """Return a point of the design (mm) in the component's own frame.

    `pose` is the component's ``{x, y, rotation, mirror}``. A mirrored component is reflected across its own x axis,
    then turned.
    """
    r = math.radians(pose['rotation'])
    dx, dy = xy[0] - pose['x'], xy[1] - pose['y']
    lx, ly = dx * math.cos(r) + dy * math.sin(r), -dx * math.sin(r) + dy * math.cos(r)
    return (lx, -ly) if pose.get('mirror') else (lx, ly)


def to_world(pose: dict, xy, direction: bool = False) -> tuple[float, float]:
    """Return a point of the component's own frame in the design (mm), the inverse of :func:`to_local`.

    With `direction`, `xy` is a direction and is only turned, not moved.
    """
    lx, ly = (xy[0], -xy[1]) if pose.get('mirror') else (xy[0], xy[1])
    r = math.radians(pose['rotation'])
    x, y = lx * math.cos(r) - ly * math.sin(r), lx * math.sin(r) + ly * math.cos(r)
    return (x, y) if direction else (x + pose['x'], y + pose['y'])


def anchor(polygons_world, pose: dict, spec: dict) -> dict:
    """Find the point an edge spec names on a component as built.

    Parameters
    ----------
    polygons_world : list
        The element's polygons in the design (mm).
    pose : dict
        Where the component is: ``{x, y, rotation, mirror}``.
    spec : dict
        The edge spec, see :func:`check`.

    Returns
    -------
    dict
        ``{'middle': (x, y), 'normal': (nx, ny), 'width': the stretch's length}`` in the design (mm), with the normal
        pointing out of the polygon.
    """
    local = [[[to_local(pose, p) for p in ring] for ring in poly] for poly in polygons_world]
    xy, normal, width = point(local, spec)
    return {'middle': to_world(pose, xy), 'normal': to_world(pose, normal, direction=True), 'width': width}
