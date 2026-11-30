"""Open ends: ground-plane cutouts that leave a metal edge open to ground.

Typical use: a simulation region cuts a CPW, so its trace ends at the cut line, and the region's extra ground plane
then shorts it. Picking that end edge adds a rectangular cutout next to it, on the side away from the metal. The
cutout reaches `length_um` outward from the edge and `margin_um` past the edge on each side, so it spans the trace and
its gaps. The trace becomes its own net, open-ended. The cutout only removes ground plane (never metal) and only exists
for the Ansys model; the Qiskit Metal design is not changed.

Open ends are stored in the design payload as::

    open_ends: [{id, name, chip, layer, edge: [[x, y], [x, y]], normal: [nx, ny], length_um, margin_um, polygon}]

in design units. `normal` points out of the metal and `polygon` is derived from the rest.
"""
from __future__ import annotations

import math

from shapely.geometry import LineString, Point, Polygon
from shapely.ops import unary_union

from backend.services.geometry_export import um_per_unit

DEFAULT_GAP_UM = 6.0  # an arbitrary fallback for the open end's length and margin when the CPW gap cannot be read
MAX_MARGIN_UM = 200.0
PROBE_OFFSET_UM = 0.05  # how far off the edge the metal side is probed (50 nm)
MARGIN_EPS_UM = 1e-6


class OpenEndError(ValueError):
    """An open end that cannot be made; the message tells the user why."""


def rect(end: dict, um_per_unit: float) -> Polygon:
    """The cutout rectangle of an open end, in design units.

    Parameters
    ----------
    end : dict
        The open end: 'edge', 'normal' (a unit vector out of the metal), 'length_um' and 'margin_um'.
    um_per_unit : float
        Micrometers per design unit.
    """
    (x0, y0), (x1, y1) = end['edge']
    nx, ny = end['normal']
    edge_length = math.hypot(x1 - x0, y1 - y0) or 1.0
    ux, uy = (x1 - x0) / edge_length, (y1 - y0) / edge_length
    margin = end['margin_um'] / um_per_unit
    depth = end['length_um'] / um_per_unit
    a = (x0 - ux * margin, y0 - uy * margin)
    b = (x1 + ux * margin, y1 + uy * margin)
    return Polygon([a, b, (b[0] + nx * depth, b[1] + ny * depth), (a[0] + nx * depth, a[1] + ny * depth)])


def _metal(design: dict, layer: int):
    """The union of the components' metal on `layer` (no subtract, helper, junction or ground shapes)."""
    shapes = []
    for s in design['shapes']:
        if s['subtract'] or s['helper'] or s['kind'] == 'junction' or not s['polygons']:
            continue
        if s['layer'] == layer and not s.get('ground'):
            shapes.append(_poly(s['polygons']))
    return unary_union(shapes)


def _poly(polygons):
    """Design polygons as one shapely geometry."""
    from backend.services.geometry_export import geom_from_polygons

    return geom_from_polygons(polygons)


def _gap_margin(design: dict, layer: int, edge, um: float, unit: tuple, normal: tuple, eps: float) -> float | None:
    """The CPW gap beside an edge (um), or None when it cannot be read.

    Just inside the metal side, the stretch of the edge's line that is not ground plane is the trace plus its gaps.
    The margin is how far that stretch reaches past the edge.
    """
    (x0, y0), (x1, y1) = edge
    ux, uy = unit
    nx, ny = normal
    edge_length = math.hypot(x1 - x0, y1 - y0)
    ground = unary_union([_poly(g['polygons']) for g in design.get('ground') or [] if g['layer'] == layer])
    reach = MAX_MARGIN_UM / um
    probe = LineString([(x0 - ux * reach - nx * eps, y0 - uy * reach - ny * eps),
                        (x1 + ux * reach - nx * eps, y1 + uy * reach - ny * eps)])
    free = probe.difference(ground) if not ground.is_empty else probe
    mid = Point((x0 + x1) / 2 - nx * eps, (y0 + y1) / 2 - ny * eps)
    for seg in getattr(free, 'geoms', [free]):
        if isinstance(seg, LineString) and seg.distance(mid) < eps:
            s0 = probe.project(Point(seg.coords[0]))
            s1 = probe.project(Point(seg.coords[-1]))
            lo, hi = min(s0, s1), max(s0, s1)
            edge_start, edge_end = reach, reach + edge_length  # the edge's own stretch on the probe
            return max(0.0, edge_start - lo, hi - edge_end) * um
    return None


def propose(design: dict, edge, layer: int | None = None) -> dict:
    """An open end for a picked metal edge.

    The normal is pointed out of the metal, and the margin and length are sized from the gap next to the edge (the
    CPW gap), or DEFAULT_GAP_UM when it cannot be read.

    Parameters
    ----------
    design : dict
        The Simulate page's design.
    edge : sequence
        The edge's two end points (design units).
    layer : int, optional
        The metal layer; default the lowest layer of the design.

    Returns
    -------
    dict
        {'edge', 'normal', 'layer', 'length_um', 'margin_um'}.

    Raises
    ------
    OpenEndError
        When the edge has no length.
    """
    (x0, y0), (x1, y1) = [[float(v) for v in p] for p in edge]
    edge_length = math.hypot(x1 - x0, y1 - y0)
    if edge_length <= 0:
        raise OpenEndError('The edge has no length.')
    um = um_per_unit(design)
    layers = sorted({s['layer'] for s in design['shapes']}) or [1]
    layer = int(layer) if layer is not None else layers[0]
    ux, uy = (x1 - x0) / edge_length, (y1 - y0) / edge_length
    nx, ny = -uy, ux
    mx, my = (x0 + x1) / 2, (y0 + y1) / 2
    eps = PROBE_OFFSET_UM / um
    metal = _metal(design, layer)
    if metal.contains(Point(mx + nx * eps, my + ny * eps)):
        nx, ny = -nx, -ny  # point the normal out of the metal
    margin = _gap_margin(design, layer, ((x0, y0), (x1, y1)), um, (ux, uy), (nx, ny), eps)
    if margin is None or margin <= MARGIN_EPS_UM or margin >= MAX_MARGIN_UM - MARGIN_EPS_UM:
        margin = DEFAULT_GAP_UM
    margin = round(margin, 3)
    return {'edge': [[x0, y0], [x1, y1]], 'normal': [nx, ny], 'layer': layer,
            'length_um': margin, 'margin_um': margin}


def normalize(spec: list[dict], design: dict) -> list[dict]:
    """Validated open ends with defaults filled in and each one's cutout polygon.

    Parameters
    ----------
    spec : list of dict
        The open ends as the page sends them.
    design : dict
        The Simulate page's design (for its units and chips).

    Returns
    -------
    list of dict
        The open ends in the stored form (module docstring), the normal made a unit vector.

    Raises
    ------
    OpenEndError
        For a missing or degenerate edge, a bad length or margin, or two open ends with the same name.
    """
    um = um_per_unit(design)
    chips = [c['name'] for c in design.get('chips') or []] or ['main']
    out, names = [], set()
    for i, entry in enumerate(spec or []):
        try:
            (x0, y0), (x1, y1) = [[float(v) for v in p] for p in entry['edge']]
            nx, ny = [float(v) for v in entry['normal']]
        except (KeyError, TypeError, ValueError) as exc:
            raise OpenEndError(f'Open end {i + 1}: edge and normal are required.') from exc
        norm = math.hypot(nx, ny)
        if norm == 0 or math.hypot(x1 - x0, y1 - y0) == 0:
            raise OpenEndError(f'Open end {i + 1}: degenerate edge.')
        length = float(entry.get('length_um') if entry.get('length_um') is not None else DEFAULT_GAP_UM)
        margin = float(entry.get('margin_um') if entry.get('margin_um') is not None else DEFAULT_GAP_UM)
        if length <= 0 or margin < 0:
            raise OpenEndError(f'Open end {i + 1}: length must be positive and the margin not negative.')
        name = str(entry.get('name') or f'open{i + 1}')
        if name in names:
            raise OpenEndError(f'Two open ends are named {name}.')
        names.add(name)
        end = {'id': str(entry.get('id') or f'o{i + 1}'), 'name': name,
               'chip': entry.get('chip') if entry.get('chip') in chips else chips[0],
               'layer': int(entry.get('layer') if entry.get('layer') is not None else 1),
               'edge': [[x0, y0], [x1, y1]], 'normal': [nx / norm, ny / norm], 'length_um': length,
               'margin_um': margin}
        end['polygon'] = [[[round(x, 9), round(y, 9)] for x, y in rect(end, um).exterior.coords]]
        out.append(end)
    return out


def cutouts(design: dict, chip: str, layer: int) -> list[Polygon]:
    """The cutout rectangles (design units) of the design's open ends on one chip and layer."""
    um = um_per_unit(design)
    return [rect(e, um) for e in design.get('open_ends') or [] if e['chip'] == chip and e['layer'] == layer]
