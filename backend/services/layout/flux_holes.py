"""Flux holes: small openings in a chip's ground plane that pin vortices away from the circuit.

A design may carry ``flux_holes``, on a single chip as well as on every chip of a stack:

    "flux_holes": [{"id": "F1", "chip": "chip1" | null, "x": 0.1, "y": 0.2, "size": 0.006, "shape": "square" | "round"}]

Values are in millimeters, in the frame of the chip the holes are in. ``chip`` is null for a design that is not a stack.
The size and shape are the user's; there is no built-in one.

The design's own tool builds them as one more component of the chip: an ``imported_polygons`` instance whose polygons
are cut-outs of the ground on layer 1 (role ``1/1``). That component is the GDS import's fallback, which Qiskit Metal,
gdswell and gdsfactory all have (see imported_polygons.py). So the holes are in the drawing, the DRC, the generated
script, Simulate and the GDS like everything else. The instance itself is hidden from the build results, because it is
not something the user placed. DeviceLayout.jl has no such component, so its builds leave the holes out and say so.

The same hidden component also carries the other cut-outs and fills of a chip's ground: the cut-outs opposite the facing
chip's components (opposite_cutouts.py), the ground patches (ground_patches.py), the filled ground corners
(ground_fillets.py), and the marker that gives every chip of a stack its full ground plane.
"""
from __future__ import annotations

import copy
import json
import math
from typing import Any

from backend.services.layout import imported_polygons

INSTANCE_ID = 'qudes_flux_holes'
SHAPES = ('square', 'round')
TOOLS = ('metal', 'gdswell', 'gdsfactory')
ROLE = '1/1'  # a cut-out of the ground of layer 1
FILL_ROLE = '1/0'  # metal on layer 1 (a ground corner filled out, ground_fillets.py)
ROUND_SEGMENTS = 24


class FluxHoleError(ValueError):
    """A malformed ``flux_holes`` entry."""


def _hole_chip(hole: dict, hid: str, chip_ids: list[str]) -> str | None:
    """Return the chip a hole is in: None for a single chip, the first chip of a stack when it names none."""
    if not chip_ids:
        return None
    chip = hole.get('chip') or chip_ids[0]
    if chip not in chip_ids:
        raise FluxHoleError(f'Flux hole {hid} is in chip {chip!r}, which is not in the stack')
    return chip


def normalize(raw: Any, chip_ids: list[str], id_ok) -> list[dict]:
    """Check a document's ``flux_holes`` and return them in canonical form.

    Parameters
    ----------
    raw : Any
        The document's ``flux_holes`` value, or None.
    chip_ids : list of str
        The stack's chip ids, first chip first. Empty for a single chip, and every hole's chip is then None.
    id_ok : callable
        Returns whether a text is a valid identifier.

    Returns
    -------
    list of dict
        ``{id, chip, x, y, size, shape}`` per hole, positions and size in mm.

    Raises
    ------
    FluxHoleError
        For a malformed entry, a bad or repeated id, an unknown chip, a missing or unknown shape, or a missing size
        or one that is not positive.
    """
    if raw in (None, []):
        return []
    if not isinstance(raw, list):
        raise FluxHoleError('flux_holes must be a list')
    holes, seen = [], set()
    for i, hole in enumerate(raw, 1):
        if not isinstance(hole, dict):
            raise FluxHoleError(f'Flux hole {i} must be an object')
        hid = str(hole.get('id') or f'F{i}')
        if not id_ok(hid) or hid in seen:
            raise FluxHoleError(f'Flux hole id {hid!r} must be a unique identifier')
        seen.add(hid)
        chip = _hole_chip(hole, hid, chip_ids)
        shape = hole.get('shape')
        if not shape:
            raise FluxHoleError(f'Flux hole {hid} has no shape: set square or round in the Chip stack panel')
        if shape not in SHAPES:
            raise FluxHoleError(f'Flux hole {hid}: shape must be one of {", ".join(SHAPES)}')
        if hole.get('size') is None:
            raise FluxHoleError(f'Flux hole {hid} has no size: set it in the Chip stack panel')
        try:
            x, y, size = float(hole.get('x', 0)), float(hole.get('y', 0)), float(hole['size'])
        except (TypeError, ValueError):
            raise FluxHoleError(f'Flux hole {hid}: x, y and size must be numbers') from None
        if not all(map(math.isfinite, (x, y, size))) or size <= 0:
            raise FluxHoleError(f'Flux hole {hid}: the size must be positive')
        holes.append({'id': hid, 'chip': chip, 'x': x, 'y': y, 'size': size, 'shape': shape})
    return holes


def _round_ring(cx: float, cy: float, r: float) -> list[list[float]]:
    """Return a circle of radius `r` around (cx, cy) as a ROUND_SEGMENTS-gon (um)."""
    ring = []
    for k in range(ROUND_SEGMENTS):
        turn = 2 * math.pi * k / ROUND_SEGMENTS
        ring.append([round(cx + r * math.cos(turn), 6), round(cy + r * math.sin(turn), 6)])
    return ring


def _square_ring(cx: float, cy: float, r: float) -> list[list[float]]:
    """Return a square of half-side `r` around (cx, cy), counterclockwise from its lower left corner (um)."""
    return [[round(cx - r, 6), round(cy - r, 6)], [round(cx + r, 6), round(cy - r, 6)],
            [round(cx + r, 6), round(cy + r, 6)], [round(cx - r, 6), round(cy + r, 6)]]


def polygons_um(holes: list[dict]) -> list[list[list[list[float]]]]:
    """Return each hole as a polygon (``[outline]``) in micrometers."""
    polygons = []
    for hole in holes:
        # Center in um, and half the size (mm) in um.
        cx, cy, r = hole['x'] * 1000, hole['y'] * 1000, hole['size'] * 500
        if hole['shape'] == 'round':
            ring = _round_ring(cx, cy, r)
        else:
            ring = _square_ring(cx, cy, r)
        polygons.append([ring])
    return polygons


def ground_marker_um(chip: dict) -> list[list[list[float]]]:
    """Return a 2 um square of cut-out 1 um outside the chip's corner, in um in the chip's centered frame.

    It takes nothing from the chip. A tool draws a chip's ground plane only where something is cut out of it, so with
    this marker every chip of a stack has its full plane on layer 1, even a lid with only bump pads on it.
    """
    x, y = chip['size_x'] * 500 + 1, chip['size_y'] * 500 + 1
    return [[[x, y], [x + 2, y], [x + 2, y + 2], [x, y + 2]]]


def inject(doc: dict) -> dict:
    """Return one chip's document with its ground cut-outs and fills as a hidden component.

    Parameters
    ----------
    doc : dict
        A single chip's document, or stack.sub_doc's. Its ``flux_holes``, ``cutouts_um`` (polygons in um already),
        ``fills_um`` and ``ground_plane`` (for a chip of a stack, what makes its ground plane) go into the component.

    Returns
    -------
    dict
        The document without those keys, with the hidden component added to its instances. Without the component when
        there is nothing to add or the tool cannot build it.
    """
    holes = doc.get('flux_holes') or []
    injected = {k: v for k, v in doc.items() if k not in ('flux_holes', 'ground_plane', 'cutouts_um', 'fills_um')}
    polygons = polygons_um(holes) + list(doc.get('cutouts_um') or [])
    if doc.get('ground_plane'):
        polygons.append(ground_marker_um(doc['chip']))
    fills = list(doc.get('fills_um') or [])
    if not (polygons or fills) or doc['tool'] not in TOOLS:
        return injected
    groups = [{'role': ROLE, 'polygons': polygons}] if polygons else []
    if fills:
        groups.append({'role': FILL_ROLE, 'polygons': fills})
    shapes = json.dumps({'shapes': groups}, separators=(',', ':'))
    component = imported_polygons.METAL_NAME if doc['tool'] == 'metal' else imported_polygons.NAME
    injected['instances'] = [*copy.deepcopy(doc['instances']), {
        'id': INSTANCE_ID, 'component': component, 'params': {'shapes': shapes}, 'x': 0.0, 'y': 0.0, 'rotation': 0.0, 'mirror': False,
    }]
    return injected


def unsupported(doc: dict) -> str | None:
    """Return why the holes of this chip are left out of its build, or None."""
    if doc.get('flux_holes') and doc['tool'] not in TOOLS:
        return f'{len(doc["flux_holes"])} flux holes are not built: DeviceLayout.jl has no component to cut them from the ground'
    return None


def strip(result: dict) -> dict:
    """Remove the hidden component from a build result, in place, and return it.

    Its cut-outs stay in the drawing, marked ``flux_holes`` so they are drawn as the ground's cut-outs rather than as a
    part to pick. When the component could not be built, the chip has no ground plane or no holes, and that is said in
    the result's notes rather than lost.
    """
    result.get('instances', {}).pop(INSTANCE_ID, None)
    failed = result.get('errors', {}).pop(INSTANCE_ID, None)
    if failed:
        result.setdefault('notes', []).append(f'The ground plane and flux holes of this chip could not be built: {failed}')
    design = result.get('design') or {}
    if 'components' in design:
        design['components'] = [c for c in design['components'] if c.get('name') != INSTANCE_ID]
    for shape in design.get('shapes') or []:
        if shape.get('component') == INSTANCE_ID:
            shape['flux_holes'] = True
    _fills_into_ground(design)
    _drop_spikes(design)
    return result


def _drop_spikes(design: dict) -> None:
    """Remove zero-width spikes from the ground's outlines, in place.

    A spike is an outline running out and straight back along itself, where two cut-outs meet edge to edge. It has no
    area (the merged GDS has none), but drawn as an outline it shows as a line of ground that is not there.
    """
    for ground in design.get('ground') or []:
        ground['polygons'] = [[_unspiked(ring) for ring in poly] for poly in ground.get('polygons') or []]


SPIKE_POINT_MM = 1e-6  # points closer than this (1 nm) are one: a spike's turn can be split over two
SPIKE_SIN = 1e-3  # a turn back within this (sine of the angle): under a nm wide per um of spike


def _without_near_duplicates(points: list) -> list[list]:
    """Return the points with each one closer than SPIKE_POINT_MM to the one before dropped, the last included."""
    kept = []
    for p in points:
        if not kept or math.hypot(p[0] - kept[-1][0], p[1] - kept[-1][1]) >= SPIKE_POINT_MM:
            kept.append(list(p))
    if len(kept) > 3 and math.hypot(kept[0][0] - kept[-1][0], kept[0][1] - kept[-1][1]) < SPIKE_POINT_MM:
        kept.pop()
    return kept


def _is_spike_tip(a, b, c) -> bool:
    """Return whether b is a repeated point, or a turn straight back from a to c (the tip of a spike)."""
    u, v = (b[0] - a[0], b[1] - a[1]), (c[0] - b[0], c[1] - b[1])
    len_u, len_v = math.hypot(*u), math.hypot(*v)
    if len_u < 1e-12:
        return True
    if len_v <= 1e-12:
        return False
    turns_back = (u[0] * v[0] + u[1] * v[1]) < 0
    return turns_back and abs(u[0] * v[1] - u[1] * v[0]) / (len_u * len_v) < SPIKE_SIN


def _unspiked(ring: list) -> list:
    """Return a ring without spike tips, closed again if it was closed."""
    closed = len(ring) > 3 and ring[0] == ring[-1]
    pts = _without_near_duplicates(ring[:-1] if closed else ring)
    # Removing one tip can expose the next along the spike, so start over after each removal.
    changed = True
    while changed and len(pts) > 3:
        changed = False
        for i in range(len(pts)):
            if _is_spike_tip(pts[i - 1], pts[i], pts[(i + 1) % len(pts)]):
                del pts[i]
                changed = True
                break
    return pts + [pts[0]] if closed else pts


GROUND_FILL = 'ground_fill'  # a component's metal element named this (or ground_fill_...) is part of the ground plane


def _is_ground_fill(s: dict) -> bool:
    """Return whether a shape is metal that fills the ground: the hidden component's, or a ``ground_fill`` element."""
    if s.get('subtract') or s.get('helper'):
        return False
    return s.get('component') == INSTANCE_ID or str(s.get('element') or '').startswith(GROUND_FILL)


def _polygon_rings(polygon) -> list[list[list[float]]]:
    """Return a shapely polygon as open rings: the outline, then its holes."""
    rings = [[list(c) for c in polygon.exterior.coords][:-1]]
    rings += [[list(c) for c in hole.coords][:-1] for hole in polygon.interiors]
    return rings


def _fills_into_ground(design: dict) -> None:
    """Merge the metal that fills the ground into the ground plane, in place.

    That metal is the hidden component's (ground corners filled out, ground_fillets.py) and a component's own
    ``ground_fill`` elements (a corner of its gap filled out, say). The ground is then drawn and read with its corners
    round, with no wedge of metal over the corner. The merged fill shapes are removed from the design's
    shapes.
    """
    from shapely.geometry import MultiPolygon, Polygon
    from shapely.ops import unary_union

    shapes = design.get('shapes') or []
    fills = [s for s in shapes if _is_ground_fill(s)]
    if not fills:
        return

    def geom(polys):
        return unary_union([Polygon(p[0], p[1:]) for p in polys or [] if p and len(p[0]) >= 3])

    for layer in {int(s.get('layer', 1)) for s in fills}:
        entry = next((g for g in design.get('ground') or [] if int(g.get('layer', 1)) == layer), None)
        if entry is None:
            continue
        on_layer = [s for s in fills if int(s.get('layer', 1)) == layer]
        merged = unary_union([geom(entry['polygons'])] + [geom(s['polygons']) for s in on_layer])
        parts = merged.geoms if isinstance(merged, MultiPolygon) else [merged]
        entry['polygons'] = [_polygon_rings(p) for p in parts if isinstance(p, Polygon) and not p.is_empty]
        merged_ids = {id(s) for s in on_layer}
        design['shapes'] = [s for s in design['shapes'] if id(s) not in merged_ids]
