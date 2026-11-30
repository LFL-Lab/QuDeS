"""Short to ground: joining the end of a trace to the ground plane.

A trace that ends in free space has a gap cut all round it, the end included, so it is open to ground. To short it, the
metal across that end gap is filled in. There are two ways to do that, and they differ in what they change:

* ``extend`` carries the *trace* across the end gap to the ground: a piece of trace as wide as the trace and as long as
  the gap, with the gap kept along its sides. The trace gets longer by one gap width, which counts towards a coupling
  length.
* ``ground`` brings the *ground* up to the trace: the whole end gap is filled from side to side, so the trace keeps its
  length.

Either way the change is a metal patch over the end gap, just as a pad drawn inside a pocket is metal over a cut in
every tool's geometry. It needs nothing special from the engines: the patch is computed from the built design, added to
its shapes and written into the generated script as one more polygon. Open to ground is the default (no termination).

A termination is ``{id, instance, hint: [x, y], method}``. ``hint`` is a point on the end edge in the component's own
frame (rotated with the instance, before any mirror), so it follows the component when it moves. The end edge is found again at every build, so it follows parameter
changes.
"""
from __future__ import annotations

import math

from shapely.geometry import LineString, Point, Polygon
from shapely.ops import unary_union

METHODS = ('extend', 'ground')
REACH_MM = 0.04  # how far from the hint the end edge may be (40 um): the click is snapped to it, this only forgives rounding
SCRIPT_TOOLS = ('metal', 'gdsfactory', 'gdswell')

# |cos| of the angle between the end edge and a side edge, at most: within 15 degrees of square (cos 75 deg = 0.259).
_SQUARE_COS = 0.26
# Length (mm) of the rays cast to measure the end gap. Far longer than any gap.
_RAY_MM = 1.0


def _polygons(shape: dict) -> list[Polygon]:
    """Return a shape's polygons as shapely polygons, skipping rings with fewer than three points."""
    polygons = []
    for rings in shape.get('polygons') or []:
        if rings and len(rings[0]) >= 3:
            polygons.append(Polygon(rings[0], rings[1:]))
    return polygons


def _world(inst: dict, local: list[float]) -> tuple[float, float]:
    """Return a point of the component's own frame where it is in the design, from the pose the build reports."""
    rad = math.radians(float(inst.get('rotation') or 0.0))
    return (float(inst['x']) + local[0] * math.cos(rad) - local[1] * math.sin(rad),
            float(inst['y']) + local[0] * math.sin(rad) + local[1] * math.cos(rad))


def _nearest_edge(metal_shapes: list[dict], point: tuple[float, float]):
    """Find the edge of any metal polygon nearest `point`.

    Returns ``(distance, a, b, shape, before, after)``: the edge from a to b, the shape it belongs to, and the corners
    just before a and just after b on its ring. None when there are no edges.
    """
    best = None
    for shape in metal_shapes:
        for poly in _polygons(shape):
            for ring in [poly.exterior, *poly.interiors]:
                corners = list(ring.coords)[:-1]
                for k in range(len(corners)):
                    a, b = corners[k], corners[(k + 1) % len(corners)]
                    edge = LineString([a, b])
                    distance = edge.distance(Point(point))
                    if edge.length > 1e-9 and (best is None or distance < best[0]):
                        before, after = corners[k - 1], corners[(k + 2) % len(corners)]
                        best = (distance, a, b, shape, before, after)
    return best


def _square_to(p, q, along: tuple[float, float], length: float) -> bool:
    """Return whether the edge from p to q meets an edge of direction `along` and `length` at a right angle."""
    dx, dy = q[0] - p[0], q[1] - p[1]
    norm = math.hypot(dx, dy) * length
    return norm > 1e-12 and abs(dx * along[0] + dy * along[1]) / norm < _SQUARE_COS


def _pieces(geometry) -> list:
    """Return the non-empty parts of a shapely geometry, which may or may not be a collection."""
    parts = geometry.geoms if hasattr(geometry, 'geoms') else [geometry]
    return [g for g in parts if not g.is_empty]


def end_patch(design: dict, instance: str, point: tuple[float, float], method: str) -> dict:
    """Compute the patch that shorts the end of one component's trace nearest `point`.

    Parameters
    ----------
    design : dict
        The built design, with its ``'shapes'``.
    instance : str
        The component whose trace end to short.
    point : tuple of float
        A point on or near the end edge (mm, design frame).
    method : str
        ``'extend'`` or ``'ground'``, see the module docstring.

    Returns
    -------
    dict
        ``{layer, ring, gap, width, across, shape}``: the patch polygon as a closed ring (mm), the end gap's depth, the
        trace's width at the end, the width of the gap across it (all mm) and the metal shape the edge belongs to.

    Raises
    ------
    ValueError
        Saying why there is no trace end to short there.
    """
    shapes = [s for s in design['shapes'] if s['component'] == instance and not s['helper']]
    metal_shapes = [s for s in shapes if not s['subtract']]
    if not metal_shapes:
        raise ValueError(f'{instance} has no metal to short')
    best = _nearest_edge(metal_shapes, point)
    if best is None or best[0] > REACH_MM:
        raise ValueError('No trace end found there. Click the end of the trace (the short edge across it).')
    _, a, b, shape, before, after = best
    length = math.hypot(b[0] - a[0], b[1] - a[1])
    along = (b[0] - a[0], b[1] - a[1])

    # An end is the short edge across a trace, square to its sides.
    len_before = math.hypot(a[0] - before[0], a[1] - before[1])
    len_after = math.hypot(after[0] - b[0], after[1] - b[1])
    if length > 1.001 * min(len_before, len_after) or not (_square_to(before, a, along, length)
                                                           and _square_to(b, after, along, length)):
        raise ValueError('That is not the end of a trace: an end is a short edge across it, square to its sides. Click the end.')
    d = ((b[0] - a[0]) / length, (b[1] - a[1]) / length)
    center = ((a[0] + b[0]) / 2, (a[1] + b[1]) / 2)
    metal = unary_union([p for s in metal_shapes for p in _polygons(s)])
    cuts = [p for s in shapes if s['subtract'] for p in _polygons(s)]
    if not cuts:
        raise ValueError(f'{instance} has no gap around its trace: there is nothing to fill in')
    cut = unary_union(cuts)

    # Outwards is the side where the point just beyond the edge is gap, not metal.
    probe = max(length, 0.01) * 0.02
    n = (-d[1], d[0])
    for sign in (1, -1):
        outward = (sign * n[0], sign * n[1])
        beyond = Point(center[0] + outward[0] * probe, center[1] + outward[1] * probe)
        if not metal.buffer(1e-9).contains(beyond) and cut.buffer(1e-9).contains(beyond):
            n = outward
            break
    else:
        raise ValueError('That edge has no gap beyond it: it is not the end of a trace with a gap around it.')

    # The end gap's depth: along the outward normal, from the middle of the edge to where the gap stops.
    ray = LineString([center, (center[0] + n[0] * _RAY_MM, center[1] + n[1] * _RAY_MM)]).intersection(cut)
    touching = (g for g in _pieces(ray) if g.distance(Point(center)) < 1e-6)
    reach = max(touching, key=lambda g: g.length, default=None)
    if reach is None or reach.length < 1e-6:
        raise ValueError('No end gap found beyond that edge.')
    gap = reach.length

    # The gap's width across the end, level with the middle of its depth.
    mid = (center[0] + n[0] * gap / 2, center[1] + n[1] * gap / 2)
    cross = LineString([(mid[0] - d[0] * _RAY_MM, mid[1] - d[1] * _RAY_MM),
                        (mid[0] + d[0] * _RAY_MM, mid[1] + d[1] * _RAY_MM)]).intersection(cut)
    across = next((g for g in _pieces(cross) if g.distance(Point(mid)) < 1e-6), None)
    if across is None:
        raise ValueError('No end gap found beyond that edge.')
    offsets = sorted(((x - mid[0]) * d[0] + (y - mid[1]) * d[1]) for x, y in across.coords)

    if method == 'extend':
        t0, t1 = -length / 2, length / 2
    else:
        t0, t1 = offsets[0], offsets[-1]
    ring = [
        (center[0] + d[0] * t0, center[1] + d[1] * t0),
        (center[0] + d[0] * t1, center[1] + d[1] * t1),
        (center[0] + d[0] * t1 + n[0] * gap, center[1] + d[1] * t1 + n[1] * gap),
        (center[0] + d[0] * t0 + n[0] * gap, center[1] + d[1] * t0 + n[1] * gap),
    ]
    ring.append(ring[0])
    return {'layer': shape['layer'], 'ring': [[round(x, 7), round(y, 7)] for x, y in ring], 'gap': gap, 'width': length,
            'across': offsets[-1] - offsets[0], 'shape': shape}


def compute(doc: dict, built: dict) -> dict:
    """Compute the document's terminations on a build.

    Returns
    -------
    dict
        ``{'statuses': [{id, instance, ok, error, gap, width, method, across?}], 'patches': [{id, instance, layer, ring,
        _shape}]}``, one status per termination and one patch per termination that worked.
    """
    statuses, patches = [], []
    instances = built.get('instances') or {}
    for term in doc.get('terminations') or []:
        status = {'id': term['id'], 'instance': term['instance'], 'ok': False, 'error': None, 'gap': None, 'width': None,
                  'method': term['method']}
        statuses.append(status)
        if doc['tool'] not in SCRIPT_TOOLS:
            status['error'] = 'Short to ground is available for Qiskit Metal, gdsfactory and gdswell.'
            continue
        inst = instances.get(term['instance'])
        if inst is None:
            status['error'] = f"{term['instance']} could not be built"
            continue
        try:
            patch = end_patch(built['design'], term['instance'], _world(inst, term['hint']), term['method'])
        except ValueError as exc:
            status['error'] = str(exc)
            continue
        status.update(ok=True, gap=round(patch['gap'], 7), width=round(patch['width'], 7), across=round(patch['across'], 7))
        patches.append({'id': term['id'], 'instance': term['instance'], 'layer': patch['layer'], 'ring': patch['ring'],
                        '_shape': patch['shape']})
    return {'statuses': statuses, 'patches': patches}


def add_shapes(built: dict, patches: list[dict]) -> None:
    """Add the patches to the build as metal shapes of their components, so they are drawn and simulated like any other."""
    shapes = built['design']['shapes']
    for patch in patches:
        inherited = {k: v for k, v in patch['_shape'].items() if k not in ('id', 'element', 'polygons', 'subtract', 'helper')}
        shapes.append({**inherited,
                       'id': max((s['id'] for s in shapes), default=-1) + 1, 'component': patch['instance'],
                       'element': f"{patch['id']}_short", 'subtract': False, 'helper': False,
                       'polygons': [[patch['ring']]]})


_METAL_CLASS = '''
class EndPatches(QComponent):
    """Metal patches over the end gaps of traces: short to ground (written by the QuDeS Design tab)."""
    default_options = Dict(patches=[])

    def make(self):
        for i, (layer, ring) in enumerate(self.p.patches):
            self.add_qgeometry("poly", {f"patch{i}": draw.Polygon([tuple(pt) for pt in ring])}, layer=int(layer))
'''


def _insert_before(script: str, marker: str, block: str) -> str:
    """Insert `block` before the first `marker` in `script`, or append it when the marker is missing."""
    if marker in script:
        return script.replace(marker, block + marker, 1)
    return script + '\n' + block


def _ring_um(ring: list) -> list[tuple[float, float]]:
    """Return a closed ring (mm) as open polygon points in um, for gdsfactory and gdswell scripts."""
    return [(round(x * 1000, 4), round(y * 1000, 4)) for x, y in ring[:-1]]


def inject(tool: str, script: str, patches: list[dict]) -> str:
    """Return the script with the patches added, before it sets up its viewer or its chip size lines."""
    if not patches:
        return script
    if tool == 'metal':
        by_instance: dict[str, list] = {}
        for patch in patches:
            by_instance.setdefault(patch['instance'], []).append([patch['layer'], patch['ring']])
        lines = ['# Short to ground: metal patches over the end gaps of traces', 'from qiskit_metal import Dict, draw',
                 'from qiskit_metal.qlibrary.core import QComponent', _METAL_CLASS]
        for inst, items in by_instance.items():
            lines.append(f"EndPatches(design, {inst + '_ends'!r}, options=dict(patches={items!r}))")
        return _insert_before(script, 'gui = MetalGUI(design)', '\n'.join(lines) + '\n\n')
    if tool == 'gdsfactory':
        rows = [f"design.add_polygon({_ring_um(p['ring'])!r}, ({p['layer']}, 0))  # {p['id']}: short to ground"
                for p in patches]
    else:  # gdswell takes a Layer object
        rows = [f"design.add_polygon({_ring_um(p['ring'])!r}, gw.Layer({p['layer']}, 0))  # {p['id']}: short to ground"
                for p in patches]
    block = '\n'.join(['# Short to ground: metal patches over the end gaps of traces (um)', *rows, '', ''])
    return _insert_before(script, '# Chip size for the simulation (mm)', block)


def apply(doc: dict, built: dict) -> dict:
    """Return the build result with the terminations done.

    The patches are added to the shapes, the script is extended, and ``'terminations'`` holds a status for each.
    """
    applied = {**built}
    if not doc.get('terminations'):
        applied['terminations'] = []
        return applied
    done = compute(doc, built)
    applied['design'] = {**built['design'], 'shapes': [dict(s) for s in built['design']['shapes']]}
    add_shapes(applied, done['patches'])
    if applied.get('script'):
        applied['script'] = inject(doc['tool'], applied['script'], done['patches'])
    applied['terminations'] = done['statuses']
    return applied
