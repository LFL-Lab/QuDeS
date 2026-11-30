"""Driven-modal ports drawn on the design: lumped ports and wave ports.

Ports are stored in the design payload, in design units like junction wires, as
``ports: [{id, name, kind, layer, impedance_ohm, renormalize, deembed, ...}]`` with ``kind`` either ``'lumped'`` or
``'wave'``.

A lumped port drawn with method ``'line'`` is a line from ``a`` to ``b``, the integration line, for example from a
trace across its gap to ground. It is made into a rectangle ``width_um`` wide. A lumped port drawn with method
``'edge'`` starts at a metal edge, such as the end of a launch pad, and extends ``length_um`` in the plane,
perpendicular to the edge and out of the metal. By default it reaches the ground plane (``propose()``). Its
integration line runs from the middle of the edge straight across.

A wave port sits on an edge picked on the boundary of the chip or region. The port is a vertical rectangle on that
boundary face around ``center``, ``width_um`` along the edge and ``height_um`` in z. It is centered on the metal in z,
or starts at ``z0_um`` when that is set (um, with the substrate top at 0, so -t starts it at the bottom of a substrate
t um thick). A wave port must sit on the outer boundary of the model, so one that is not on the edge of the chip
region, for example after a cut, gets an ``error``.

Every port is renormalized to ``impedance_ohm`` (default 50) when ``renormalize`` is set, and de-embedded when
``deembed`` is set. Wave ports are de-embedded by ``deembed_um``, with HFSS's sign.

A wave port has ``line_user``, an integration line drawn by the user in the x-y plane (design units), or None for
the default. A drawn line is used projected onto the port, along its edge at the height of the metal. The default
line (``cpw_at()``) lies on the CPW nearest the port's center. It crosses the CPW's right-hand gap, as seen looking
at the port from outside the chip, from the edge of the center trace to the edge of the ground.

A lumped port has ``line_user`` (None or ``[[x, y], [x, y]]`` in design units) and ``line_flip`` (default off) as
well. The integration line as built (``line``) is ``line_user`` when set, else the default line. For method
``'edge'`` the default runs from the metal edge across to the ground. For method ``'line'`` it is the drawn a -> b,
turned to start on the body (signal metal) and end on the ground plane, or kept as drawn when that cannot be told.
``line_flip`` reverses the line. A drawn line must lie on the port's sheet, or ``validate()`` sets ``error``.

A port has no mesh settings of its own. Its fine mesh (the length, and for a wave port the window around the CPW)
is a ``'port'`` rule in the Fine mesh list (``mesh_rules.py``, ``port_mesh.py``). ``mesh_window()`` and
``auto_mesh_um()`` below are what that module sizes the rule with.

The viewer also gets derived fields: ``polygon`` (the footprint), ``line`` (the integration line as built, None if
unknown) and ``error`` (set by ``validate()``).
"""
from __future__ import annotations

import math

from shapely.geometry import LineString, Point, Polygon
from shapely.ops import unary_union

from backend.services.geometry_export import um_per_unit

DEFAULT_IMPEDANCE = 50.0
DEFAULT_LINE_WIDTH_UM = 10.0
MAX_REACH_UM = 1000.0
# Wave port size: a multiple of the CPW's span (trace + both gaps).
WAVE_SPAN_FACTOR = 8.0
DEFAULT_WAVE_UM = 200.0
# Wave port local mesh window around the CPW (um): plain starting values, not tuned to any one line.
MESH_WINDOW_DEFAULTS = {'mesh_left_um': 6.0, 'mesh_right_um': 6.0, 'mesh_above_um': 2.0, 'mesh_below_um': 2.0}

# Probe offset (um) off an edge, so a probe point or ray does not start on the edge it tests.
_EDGE_PROBE_UM = 0.05
# Smallest wave port proposed from a CPW (um).
_MIN_WAVE_UM = 10.0
# Thickness (um) of a wave port's footprint strip, drawn just inside the chip.
_WAVE_STRIP_UM = 2.0
# Smallest default mesh length (um) of a wave port.
_MIN_AUTO_MESH_UM = 0.1
# Digits that port polygons and lines are rounded to (design units).
_COORD_DIGITS = 9

_NOT_ON_CHIP_EDGE = ('Not on the edge of the chip region: a wave port must sit on the outer boundary of the '
                     'model. Place it on the region edge (or remove the cut that moved the edge).')
_WAVE_TOO_WIDE = 'The wave port is wider than that side of the chip region - make it narrower.'
_WAVE_LINE_ACROSS = ('The integration line runs across the chip edge, not along it: draw it along the '
                     'edge the port stands on (it is used projected onto the port).')
_WAVE_LINE_TOO_LONG = 'The integration line reaches past the port - draw it inside the port width.'
_LUMPED_OUTSIDE = 'Outside the simulated region - move it, or change the region.'
_LUMPED_LINE_OFF_SHEET = ('The integration line reaches outside the port sheet - draw it with both ends on the port '
                          '(or go back to the automatic line).')


class PortError(ValueError):
    """A port spec or a picked edge that cannot make a port; the message is shown to the user."""


_um = um_per_unit  # the name other modules and tests know it by


def _geom(polygons):
    """A shapely geometry from a shape's polygon list."""
    from backend.services.geometry_export import geom_from_polygons

    return geom_from_polygons(polygons)


def _metal(design: dict, layer: int):
    """Signal metal on a layer (not the ground plane)."""
    return unary_union([_geom(s['polygons']) for s in design['shapes']
                        if not s['subtract'] and not s['helper'] and s['kind'] != 'junction' and s['polygons']
                        and s['layer'] == layer and not s.get('ground')])


def _ground(design: dict, layer: int):
    """The ground plane on a layer."""
    return unary_union([_geom(g['polygons']) for g in design.get('ground') or [] if g['layer'] == layer])


def _all_metal(design: dict, layer: int):
    """Signal metal and ground plane together on a layer."""
    return unary_union([_metal(design, layer), _ground(design, layer)])


def _chip(design: dict):
    """The chip bounds ``(x0, y0, x1, y1)`` in design units: the first chip's, else the design's."""
    chips = design.get('chips') or []
    if chips:
        return chips[0]['bounds']
    return design['bounds']


def _layer(design: dict, layer) -> int:
    """The given layer as an int, else the lowest layer with shapes (1 for an empty design)."""
    layers = sorted({s['layer'] for s in design['shapes']}) or [1]
    if layer is not None:
        return int(layer)
    return layers[0]


def _unit(p, q):
    """The unit vector from `p` to `q` and the distance, as ``(ux, uy, length)``; PortError for a zero length."""
    dx, dy = q[0] - p[0], q[1] - p[1]
    length = math.hypot(dx, dy)
    if length <= 0:
        raise PortError('The edge or line has no length.')
    return dx / length, dy / length, length


def _ray(geom, start, direction, reach, eps):
    """Distance from `start` along `direction` to the first point of `geom`, or None if not within `reach`.

    The ray starts `eps` out, so an edge it starts on is not the hit.
    """
    if geom is None or geom.is_empty:
        return None
    sx, sy = start[0] + direction[0] * eps, start[1] + direction[1] * eps
    ray = LineString([(sx, sy), (sx + direction[0] * reach, sy + direction[1] * reach)])
    hit = ray.intersection(geom)
    if hit.is_empty:
        return None
    points = []
    for part in getattr(hit, 'geoms', [hit]):
        points.extend(part.coords if hasattr(part, 'coords') else [])
    if not points:
        return None
    return eps + min(math.hypot(x - sx, y - sy) for x, y in points)


def _outward(design, layer, edge):
    """Unit normal of an edge pointing out of the metal it bounds."""
    (x0, y0), (x1, y1) = edge
    ux, uy, _ = _unit(edge[0], edge[1])
    nx, ny = -uy, ux
    mx, my = (x0 + x1) / 2, (y0 + y1) / 2
    eps = _EDGE_PROBE_UM / um_per_unit(design)
    if _all_metal(design, layer).contains(Point(mx + nx * eps, my + ny * eps)):
        nx, ny = -nx, -ny
    return nx, ny


# --- proposals from a picked edge ---------------------------------------------

def propose(design: dict, kind: str, edge, at=None, layer=None, source: str = 'metal') -> dict:
    """Propose a port from an edge the user picked.

    Parameters
    ----------
    design : dict
        The design payload.
    kind : str
        ``'edge'`` for a lumped port from a metal edge, extended out of the metal to the ground plane. ``'wave'`` for
        a wave port on the chip boundary at the picked edge, centered on a trace end on the boundary.
    edge : sequence
        The edge's two end points (design units).
    at : sequence, optional
        Where on the chip outline the user clicked, for a wave port picked from the outline.
    layer : int, optional
        The metal layer; the lowest layer with shapes when not given.
    source : str
        ``'metal'`` when the edge is a metal edge, else an edge of the chip outline.

    Returns
    -------
    dict
        The proposed port spec.

    Raises
    ------
    PortError
        For an unknown kind, an edge with no length, or no ground plane within reach of a metal edge.
    """
    edge = [[float(v) for v in p] for p in edge]
    layer = _layer(design, layer)
    um = um_per_unit(design)
    if kind == 'edge':
        nx, ny = _outward(design, layer, edge)
        mid = ((edge[0][0] + edge[1][0]) / 2, (edge[0][1] + edge[1][1]) / 2)
        distance = _ray(_ground(design, layer), mid, (nx, ny), MAX_REACH_UM / um, _EDGE_PROBE_UM / um)
        if distance is None:
            raise PortError(f'No ground plane within {MAX_REACH_UM:g} um of that edge - pick an edge that faces ground.')
        return {'kind': 'lumped', 'method': 'edge', 'layer': layer, 'edge': edge, 'normal': [nx, ny],
                'length_um': round(distance * um, 3)}
    if kind != 'wave':
        raise PortError(f'Unknown port kind {kind!r}.')
    return _propose_wave(design, edge, at, layer, source)


def _line_spans(geom, px: float, py: float, rx: float, ry: float) -> list[tuple[float, float]]:
    """The ``(start, end)`` positions along ``r = (rx, ry)`` from ``(px, py)`` of each line piece in `geom`."""
    spans = []
    if geom is None or geom.is_empty:
        return spans
    for part in getattr(geom, 'geoms', [geom]):
        if part.geom_type != 'LineString' or part.length <= 0:
            continue
        positions = [(x - px) * rx + (y - py) * ry for x, y in part.coords]
        spans.append((min(positions), max(positions)))
    return spans


def _distance_from_center(span: tuple[float, float]) -> float:
    """How far a span is from position 0: zero when it covers 0, else the distance to its nearer end."""
    if span[0] <= 0 <= span[1]:
        return 0.0
    return min(abs(span[0]), abs(span[1]))


def cpw_at(design: dict, layer: int, center, normal, half_span: float):
    """Find the CPW crossing a wave port's edge near `center`.

    Parameters
    ----------
    design : dict
        The design payload.
    layer : int
        The metal layer.
    center : sequence
        The port's center (design units).
    normal : sequence
        The port's unit normal, pointing into the chip.
    half_span : float
        How far along the edge from `center` to look for the trace (design units).

    Returns
    -------
    dict or None
        ``{'lo', 'hi', 'gnd', 'gnd_lo'}``, positions along ``r = (ny, -nx)`` from the center. ``lo`` and ``hi`` are
        the trace's two edges, ``gnd`` the ground's edge across the gap on the +r side, and ``gnd_lo`` the ground's
        edge on the -r side (None if there is none). None when no signal metal lies within `half_span`, or when there
        is no ground beyond it.

    Notes
    -----
    ``r`` points right when looking at the port from outside the chip, along +normal into the chip with z up. The
    trace is the signal metal nearest the center.
    """
    cx, cy = center
    nx, ny = normal
    rx, ry = ny, -nx
    um = um_per_unit(design)
    eps = _EDGE_PROBE_UM / um  # just inside the chip
    px, py = cx + nx * eps, cy + ny * eps
    probe = LineString([(px - rx * half_span, py - ry * half_span), (px + rx * half_span, py + ry * half_span)])

    traces = _line_spans(probe.intersection(_metal(design, layer)), px, py, rx, ry)
    if not traces:
        return None
    lo, hi = min(traces, key=_distance_from_center)
    ground = _ground(design, layer)
    reach = MAX_REACH_UM / um
    ray = LineString([(px + rx * hi, py + ry * hi), (px + rx * (hi + reach), py + ry * (hi + reach))])
    beyond = _line_spans(ray.intersection(ground), px, py, rx, ry)
    gnd = min((start for start, _ in beyond if start > hi + eps / 10), default=None)
    if gnd is None:
        return None
    ray = LineString([(px + rx * lo, py + ry * lo), (px + rx * (lo - reach), py + ry * (lo - reach))])
    below = _line_spans(ray.intersection(ground), px, py, rx, ry)
    gnd_lo = max((end for _, end in below if end < lo - eps / 10), default=None)
    return {'lo': lo, 'hi': hi, 'gnd': gnd, 'gnd_lo': gnd_lo}


def _propose_wave(design: dict, edge, at, layer, source) -> dict:
    """A wave port at the picked boundary edge, centered on and sized from the nearest CPW when there is one."""
    um = um_per_unit(design)
    ux, uy, length = _unit(edge[0], edge[1])
    if source == 'metal' or at is None:
        cx, cy = (edge[0][0] + edge[1][0]) / 2, (edge[0][1] + edge[1][1]) / 2
    else:
        t = max(0.0, min(length, (float(at[0]) - edge[0][0]) * ux + (float(at[1]) - edge[0][1]) * uy))
        cx, cy = edge[0][0] + ux * t, edge[0][1] + uy * t
    x0, y0, x1, y1 = _chip(design)
    # Into the chip, perpendicular to the edge.
    nx, ny = -uy, ux
    if not (x0 <= cx + nx * 1e-6 <= x1 and y0 <= cy + ny * 1e-6 <= y1):
        nx, ny = -nx, -ny
    # A trace-end edge looks along its own length; a pick on the chip outline looks within 100 um.
    reach = length if source == 'metal' else DEFAULT_WAVE_UM / 2 / um
    trace = gap = None
    cpw = cpw_at(design, layer, (cx, cy), (nx, ny), reach)
    if cpw:
        rx, ry = ny, -nx
        mid = (cpw['lo'] + cpw['hi']) / 2
        cx, cy = cx + rx * mid, cy + ry * mid
        trace, gap = cpw['hi'] - cpw['lo'], cpw['gnd'] - cpw['hi']
    if trace and gap:
        size = max(_MIN_WAVE_UM, round(WAVE_SPAN_FACTOR * (trace + 2 * gap) * um, 1))
    else:
        size = DEFAULT_WAVE_UM
    trace_um = round(trace * um, 3) if trace else None
    gap_um = round(gap * um, 3) if gap else None
    return {'kind': 'wave', 'layer': layer, 'edge': edge, 'center': [cx, cy], 'normal': [nx, ny],
            'width_um': size, 'height_um': size, 'trace_um': trace_um, 'gap_um': gap_um}


# --- geometry -------------------------------------------------------------------

def _rect_from_line(a, b, width):
    """The rectangle of the given width (design units) centered on the line a -> b, as four corners."""
    ux, uy, _ = _unit(a, b)
    px, py = -uy * width / 2, ux * width / 2
    return [[a[0] + px, a[1] + py], [b[0] + px, b[1] + py], [b[0] - px, b[1] - py], [a[0] - px, a[1] - py]]


def _wave_geometry(port: dict, um_per_unit: float) -> dict:
    """A wave port's footprint, a thin strip along the boundary ``width_um`` long, and its integration line."""
    cx, cy = port['center']
    nx, ny = port['normal']
    ux, uy = ny, -nx
    w = port['width_um'] / um_per_unit / 2
    t = _WAVE_STRIP_UM / um_per_unit
    polygon = [[cx - ux * w, cy - uy * w], [cx + ux * w, cy + uy * w],
               [cx + ux * w + nx * t, cy + uy * w + ny * t], [cx - ux * w + nx * t, cy - uy * w + ny * t]]
    line = None
    if port.get('line_user'):
        # A line drawn in the x-y plane is projected onto the edge the port stands on.
        line = [[cx + ux * pos, cy + uy * pos] for pos in _along(port, port['line_user'])]
    elif port.get('trace_um') and port.get('gap_um'):
        s, g = port['trace_um'] / um_per_unit, port['gap_um'] / um_per_unit
        line = [[cx + ux * s / 2, cy + uy * s / 2], [cx + ux * (s / 2 + g), cy + uy * (s / 2 + g)]]
    return {'polygon': polygon, 'line': line}


def geometry(port: dict, um_per_unit: float) -> dict:
    """A port's footprint and integration line.

    Parameters
    ----------
    port : dict
        A normalized port.
    um_per_unit : float
        Micrometers per design unit.

    Returns
    -------
    dict
        ``{'polygon': footprint, 'line': integration line or None}``, both in design units.
    """
    if port['kind'] == 'lumped' and port['method'] == 'line':
        a, b = port['a'], port['b']
        return {'polygon': _rect_from_line(a, b, port['width_um'] / um_per_unit), 'line': [a, b]}
    if port['kind'] == 'lumped':
        (x0, y0), (x1, y1) = port['edge']
        nx, ny = port['normal']
        d = port['length_um'] / um_per_unit
        polygon = [[x0, y0], [x1, y1], [x1 + nx * d, y1 + ny * d], [x0 + nx * d, y0 + ny * d]]
        mx, my = (x0 + x1) / 2, (y0 + y1) / 2
        return {'polygon': polygon, 'line': [[mx, my], [mx + nx * d, my + ny * d]]}
    return _wave_geometry(port, um_per_unit)


def default_line(design: dict, port: dict):
    """A wave port's default integration line, across the right-hand gap of the CPW at the port (see ``cpw_at``).

    The line runs from the trace edge to the ground edge. The trace width and gap found are recorded on the port as
    ``trace_um`` and ``gap_um``. Returns None, and clears both, when there is no CPW.
    """
    um = um_per_unit(design)
    cpw = cpw_at(design, port['layer'], port['center'], port['normal'], port['width_um'] / um / 2)
    if not cpw:
        port['trace_um'] = port['gap_um'] = None
        return None
    port['trace_um'] = round((cpw['hi'] - cpw['lo']) * um, 3)
    port['gap_um'] = round((cpw['gnd'] - cpw['hi']) * um, 3)
    return _edge_points(port, (cpw['hi'], cpw['gnd']))


def mesh_window(design: dict, port: dict):
    """A wave port's local mesh window along its edge, ``[[x, y], [x, y]]`` in design units.

    The window runs left to right as seen from outside the chip. It spans the CPW's ground edges grown by
    ``mesh_left_um`` and ``mesh_right_um`` and is kept on the port. Returns None without a CPW or with
    ``mesh_local`` off.
    """
    if not port.get('mesh_local'):
        return None
    um = um_per_unit(design)
    half = port['width_um'] / um / 2
    cpw = cpw_at(design, port['layer'], port['center'], port['normal'], half)
    if not cpw:
        return None
    if cpw['gnd_lo'] is not None:
        lo_edge = cpw['gnd_lo']
    else:
        lo_edge = cpw['lo'] - (cpw['gnd'] - cpw['hi'])
    t0 = max(-half, lo_edge - port['mesh_left_um'] / um)
    t1 = min(half, cpw['gnd'] + port['mesh_right_um'] / um)
    return _edge_points(port, (t0, t1))


def _along(port: dict, pts) -> list[float]:
    """Positions of points along a wave port's edge, from its center."""
    cx, cy = port['center']
    nx, ny = port['normal']
    ux, uy = ny, -nx
    return [(x - cx) * ux + (y - cy) * uy for x, y in pts]


def _edge_points(port: dict, ts) -> list[list[float]]:
    """The points at positions `ts` along a wave port's edge, from its center (the inverse of _along), rounded."""
    cx, cy = port['center']
    nx, ny = port['normal']
    rx, ry = ny, -nx
    return [[round(cx + rx * t, _COORD_DIGITS), round(cy + ry * t, _COORD_DIGITS)] for t in ts]


def auto_mesh_um(port: dict, um_per_unit: float) -> float | None:
    """A wave port's default mesh length (um): half its integration line, at least 0.1 um."""
    if not port.get('line'):
        return None
    (ax, ay), (bx, by) = port['line']
    return round(max(_MIN_AUTO_MESH_UM, math.hypot(bx - ax, by - ay) * um_per_unit / 2), 3)


# How far (um) a line end may be from metal / the sheet and still count as on it.
LINE_TOL_UM = 0.25


def _body_to_ground(design: dict, layer: int, line, um: float):
    """`line` (a -> b) turned to start on the body (signal metal) and end on the ground plane.

    The line is kept as given when that cannot be told.
    """
    a, b = line
    tol = LINE_TOL_UM / um
    metal, ground = _metal(design, layer), _ground(design, layer)

    def on(geom, q):
        return not geom.is_empty and geom.distance(Point(q)) <= tol

    forward_hits = on(metal, a) + on(ground, b)
    backward_hits = on(metal, b) + on(ground, a)
    if backward_hits > forward_hits:
        return [b, a]
    return [a, b]


def _lumped_line(design: dict, port: dict, default, um: float):
    """A lumped port's integration line as built (see the module docstring)."""
    if port['line_user']:
        line = [list(q) for q in port['line_user']]
    elif default:
        line = [list(q) for q in default]
        if port['method'] == 'line':
            line = _body_to_ground(design, port['layer'], line, um)
    else:
        return None
    if port['line_flip']:
        return line[::-1]
    return line


def _num(v, default=None, what='A port value'):
    """A spec value as a float, or `default` when it is missing or blank; PortError naming `what` when it is not a number."""
    if v is None or v == '':
        return default
    try:
        return float(v)
    except (TypeError, ValueError):
        raise PortError(f'{what} must be a number.') from None


def _pt(p, what, i):
    """A spec point as ``[x, y]`` floats; PortError naming port ``i + 1`` and `what` when it is not a point."""
    try:
        return [float(p[0]), float(p[1])]
    except (TypeError, ValueError, IndexError) as exc:
        raise PortError(f'Port {i + 1}: {what} is required.') from exc


def _unit_normal(p: dict, name: str, what: str) -> list[float]:
    """The spec's `normal` scaled to unit length; PortError ("the <what> needs a direction") for a zero one."""
    nx, ny = [float(v) for v in p.get('normal') or (0, 0)]
    n = math.hypot(nx, ny)
    if n == 0:
        raise PortError(f'{name}: the {what} needs a direction.')
    return [nx / n, ny / n]


def _line_user(p: dict, name: str, i: int):
    """The spec's drawn integration line (two points), or None for the default one."""
    drawn = p.get('line_user')
    line = [_pt(q, 'the integration line', i) for q in drawn] if drawn else None
    if line and len(line) != 2:
        raise PortError(f'{name}: the integration line needs two points.')
    return line


def _rounded_points(points) -> list[list[float]]:
    """Points rounded to ``_COORD_DIGITS`` digits."""
    return [[round(x, _COORD_DIGITS), round(y, _COORD_DIGITS)] for x, y in points]


def _port_name(p: dict, i: int, names: set) -> str:
    """The spec's name, or ``Port<i + 1>``; PortError when it is blank or already taken."""
    name = str(p.get('name') or f'Port{i + 1}').strip()
    if not name:
        raise PortError(f'Port {i + 1} has no name.')
    if name in names:
        raise PortError(f'Two ports are named {name!r}.')
    return name


def _normalize_lumped(p: dict, port: dict, name: str, i: int) -> None:
    """Fill in a lumped port's method, shape and integration-line fields from its spec."""
    method = p.get('method') or 'line'
    port['method'] = method
    if method == 'line':
        port['a'], port['b'] = _pt(p.get('a'), 'the start point', i), _pt(p.get('b'), 'the end point', i)
        _unit(port['a'], port['b'])
        port['width_um'] = _num(p.get('width_um'), DEFAULT_LINE_WIDTH_UM, f'{name}: the width (um)')
        if port['width_um'] <= 0:
            raise PortError(f'{name}: the width must be positive.')
    elif method == 'edge':
        port['edge'] = [_pt(q, 'the edge', i) for q in (p.get('edge') or [None, None])]
        _unit(*port['edge'])
        port['normal'] = _unit_normal(p, name, 'edge')
        port['length_um'] = _num(p.get('length_um'), 0.0, f'{name}: the length (um)')
        if port['length_um'] <= 0:
            raise PortError(f'{name}: the length must be positive.')
    else:
        raise PortError(f'{name}: unknown lumped port method {method!r}.')
    port['line_user'] = _line_user(p, name, i)
    if port['line_user']:
        _unit(*port['line_user'])
    port['line_flip'] = bool(p.get('line_flip', False))


def _normalize_wave(p: dict, port: dict, name: str, i: int) -> None:
    """Fill in a wave port's edge, size, z start, de-embedding and integration-line fields from its spec."""
    port['edge'] = [_pt(q, 'the edge', i) for q in (p.get('edge') or [None, None])]
    port['center'] = _pt(p.get('center'), 'the center', i)
    port['normal'] = _unit_normal(p, name, 'port')
    port['width_um'] = _num(p.get('width_um'), DEFAULT_WAVE_UM, f'{name}: the width (um)')
    port['height_um'] = _num(p.get('height_um'), DEFAULT_WAVE_UM, f'{name}: the height (um)')
    if port['width_um'] <= 0 or port['height_um'] <= 0:
        raise PortError(f'{name}: width and height must be positive.')
    try:
        port['z0_um'] = _num(p.get('z0_um'))  # None: centered on the metal
    except (TypeError, ValueError):
        raise PortError(f'{name}: the bottom z must be a number (um), or blank to center it on the metal.') from None
    port['deembed_um'] = _num(p.get('deembed_um'), 0.0, f'{name}: the de-embedding length (um)')
    port['trace_um'] = _num(p.get('trace_um'), None, f'{name}: the trace width (um)')
    port['gap_um'] = _num(p.get('gap_um'), None, f'{name}: the gap (um)')
    port['line_user'] = _line_user(p, name, i)


def _add_geometry(design: dict, port: dict, um: float) -> None:
    """Store the port's footprint and its integration line as built."""
    shape = geometry(port, um)
    port['polygon'] = [_rounded_points(shape['polygon'])]
    port['line'] = _rounded_points(shape['line']) if shape['line'] else None
    if port['kind'] == 'wave' and not port['line_user']:
        port['line'] = default_line(design, port)
    if port['kind'] == 'lumped':
        line = _lumped_line(design, port, port['line'], um)
        port['line'] = _rounded_points(line) if line else None


def normalize(spec: list[dict], design: dict) -> list[dict]:
    """Check port specs from the client and complete them with defaults, footprints and integration lines.

    Parameters
    ----------
    spec : list of dict
        The ports as sent by the client.
    design : dict
        The design payload the ports are drawn on.

    Returns
    -------
    list of dict
        The normalized ports, with ``polygon`` and ``line`` filled in.

    Raises
    ------
    PortError
        For a bad kind, a missing or duplicate name, a non-positive impedance or size, a missing point, an edge or
        line with no length, a zero normal, or an unknown lumped port method.
    """
    um = um_per_unit(design)
    ports, names = [], set()
    for i, p in enumerate(spec or []):
        kind = p.get('kind')
        if kind not in ('lumped', 'wave'):
            raise PortError(f'Port {i + 1}: kind must be lumped or wave.')
        name = _port_name(p, i, names)
        names.add(name)
        impedance = _num(p.get('impedance_ohm'), DEFAULT_IMPEDANCE, f'{name}: the impedance (ohm)')
        if impedance <= 0:
            raise PortError(f'{name}: the impedance must be positive.')
        port = {'id': str(p.get('id') or f'p{i + 1}'), 'name': name, 'kind': kind,
                'layer': _layer(design, p.get('layer')), 'impedance_ohm': impedance,
                'renormalize': bool(p.get('renormalize', True)), 'deembed': bool(p.get('deembed', True))}
        if kind == 'lumped':
            _normalize_lumped(p, port, name, i)
        else:
            _normalize_wave(p, port, name, i)
        _add_geometry(design, port, um)
        ports.append(port)
    return ports


def _wave_port_error(p: dict, chip_bounds, tol: float, um: float) -> str | None:
    """Why a wave port does not fit the chip region's boundary, or None when it does."""
    x0, y0, x1, y1 = chip_bounds
    cx, cy = p['center']
    nx, ny = p['normal']
    on_x = abs(ny) < 1e-9 and (abs(cx - x0) < tol or abs(cx - x1) < tol)
    on_y = abs(nx) < 1e-9 and (abs(cy - y0) < tol or abs(cy - y1) < tol)
    if not (on_x or on_y):
        return _NOT_ON_CHIP_EDGE
    w = p['width_um'] / um / 2
    if on_x:
        lo, hi = cy - w, cy + w
        span = (y0, y1)
    else:
        lo, hi = cx - w, cx + w
        span = (x0, x1)
    if lo < span[0] - tol or hi > span[1] + tol:
        return _WAVE_TOO_WIDE
    if not p.get('line_user'):
        return None
    t0, t1 = _along(p, p['line_user'])
    if abs(t1 - t0) < tol:
        return _WAVE_LINE_ACROSS
    if max(abs(t0), abs(t1)) > w + tol:
        return _WAVE_LINE_TOO_LONG
    return None


def _lumped_port_error(p: dict, chip: Polygon, um: float) -> str | None:
    """Why a lumped port does not fit the simulated region or its own sheet, or None when it does."""
    if not chip.contains(Polygon(p['polygon'][0])):
        return _LUMPED_OUTSIDE
    if p.get('line_user'):
        sheet = Polygon(p['polygon'][0]).buffer(LINE_TOL_UM / um)
        if not all(sheet.contains(Point(q)) for q in p['line_user']):
            return _LUMPED_LINE_OFF_SHEET
    return None


def validate(ports: list[dict], design: dict) -> list[dict]:
    """The ports with ``error`` set against the design as simulated.

    For a region, the region's outer rectangle is the chip.
    """
    if not ports:
        return []
    um = um_per_unit(design)
    x0, y0, x1, y1 = _chip(design)
    tol = 1e-6 * max(x1 - x0, y1 - y0, 1e-9)
    chip = Polygon([(x0, y0), (x1, y0), (x1, y1), (x0, y1)]).buffer(tol)
    checked = []
    for p in ports:
        if p['kind'] == 'wave' and 'line_user' not in p:
            p = {**p, 'line_user': None}  # a wave port stored without line_user
        if p['kind'] == 'wave':
            error = _wave_port_error(p, (x0, y0, x1, y1), tol, um)
        else:
            error = _lumped_port_error(p, chip, um)
        checked.append({**p, 'error': error})
    return checked
