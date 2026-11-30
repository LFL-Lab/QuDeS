"""Make the initial mesh from the GDS and the mesh spec.

The output is ``mesh.msh`` (Gmsh 2.2, first-order tetrahedra) and ``mesh_tags.json``::

    python mesher.py spec.json

This script runs in the mesh sidecar environment (``tools/mesh_env``: Meshwell, Gmsh, meshio, gdstk and shapely) locally. It also ships next to the Palace runner as ``qudes_mesh.py``, for a cluster that meshes a Palace job itself,
so it imports nothing of the webapp. The spec (``spec.py``) holds the geometry and the mesh settings, and nothing here
knows about a solver.

The mesher works in two steps. First it reads the GDS and matches every merged metal body to a net of the spec by its
bounding box. Then it builds the mesh with Meshwell: a substrate block in a larger vacuum box, with the conductors as
zero-thickness surfaces on the substrate top (physical groups ``conductor_<net>`` and ``conductor_ground``). When the
mesh settings use them, the spec's mesh rules refine it. These are the Simulate page's fine-mesh rules: whole-body
lengths, the pieces of a body, the ground bands and the gaps.

Element sizes are automatic. At each metal edge facing a gap the size is the local width (that gap, or the trace the
edge bounds) divided by ``edge_cells``, never below ``min_um``. Away from the edges it grows linearly by ``growth`` per
um. It never exceeds ``max_um``, nor the wavelength at ``freq_ghz`` divided by ``per_wavelength``. In the vacuum that is
the free-space wavelength, in the substrate the free-space wavelength divided by sqrt(permittivity).
"""
from __future__ import annotations

import json
import math
import sys
from pathlib import Path

BBOX_TOL_UM = 0.05  # how far a GDS body's bounding box may be from the spec's and still match, in um
MIN_PIECE_UM2 = 0.01  # a refinement piece smaller than this (um^2) stays part of its body
# The grid in um the metal and the fine-mesh rules are cut on, unless the spec gives the design's own (``grid_um``, the
# GDS database unit). It is Meshwell's point tolerance too, which snaps every surface to it. The rules are in exact
# design coordinates, so along a curve their outline and the metal's miss each other by about 1e-5 um. A cut between
# them would leave zero-width slivers and near-duplicate vertices that OpenCASCADE cannot build an edge between. Cut on
# this grid, both land on the same points, and anything thinner than the grid is dropped.
GRID_UM = 1e-3
C0 = 299_792_458.0  # speed of light, m/s


class MeshRunError(RuntimeError):
    """The mesh cannot be made from this spec and GDS."""


def log(msg: str) -> None:
    """Print a line of the mesher's log, which local.py collects."""
    print(f'[qudes-mesh] {msg}', flush=True)


def stage(name: str) -> None:
    """A step of the meshing, for the progress bar (local.py reads 'stage: <name>')."""
    log(f'stage: {name}')


# Geometry and sizes (pure functions)

def match_bodies(polys: list[tuple[int, tuple[float, float, float, float]]], nets: dict) -> list[str | None]:
    """Match merged GDS polygons to the spec's nets.

    Parameters
    ----------
    polys : list of (int, tuple)
        The (layer, bounding box in um) of each merged GDS polygon.
    nets : dict
        The spec's nets.

    Returns
    -------
    list
        Per polygon the net name, 'ground', or None if the spec has no such body.

    Notes
    -----
    The bounding box is the key, because the spec's bodies come from the same union as the GDS polygons.
    """
    def close(a, b):
        return all(abs(x - y) <= BBOX_TOL_UM for x, y in zip(a, b))

    names = []
    for layer, bbox in polys:
        hit = None
        for net in nets['signals']:
            # The net's own body, or one lying on it (a stack's underbump).
            if any(b['layer'] == layer and close(b['bbox_um'], bbox) for b in [net, *net.get('also', [])]):
                hit = net['name']
                break
        if hit is None and any(g['layer'] == layer and close(g['bbox_um'], bbox) for g in nets['ground']):
            hit = 'ground'
        names.append(hit)
    return names


def wavelength_limits(spec: dict) -> dict | None:
    """The largest element the wavelength allows.

    Returns
    -------
    dict or None
        ``{'lambda0_um', 'vacuum_um', 'substrate_um'}`` in um, or None when the spec has no frequency or no element
        count per wavelength.
    """
    m = spec.get('mesh') or {}
    f, n = m.get('freq_ghz'), m.get('per_wavelength')
    if not f or not n or f <= 0 or n <= 0:
        return None
    lam0 = C0 / (f * 1e9) * 1e6
    eps = max(float((spec.get('substrate') or {}).get('permittivity') or 1.0), 1.0)
    return {'lambda0_um': lam0, 'vacuum_um': lam0 / n, 'substrate_um': lam0 / (n * math.sqrt(eps))}


FLOOR_UM = 0.2      # the smallest element when the mesh settings set none
EDGE_CELLS = 4.0    # elements across the gap or trace next to an edge
GROWTH = 0.3        # away from an edge the element size grows by this per unit of distance (about 30 % per element)


def sizing(spec: dict) -> dict:
    """The automatic sizing, in um.

    At each metal edge the element size is the local width (the gap or trace it faces) divided by ``edge_cells``, never
    below the floor. Away from the edges it grows by ``growth`` per um up to the far size. The far size is the max size
    of the settings, else the wavelength limit (vacuum and substrate apart), else a share of the chip size.

    Returns
    -------
    dict
        ``min_um``, ``far_um``, ``substrate_um``, ``span_um`` (the metal's larger extent), ``wavelength``
        (``wavelength_limits``), ``edge_cells`` and ``growth``.
    """
    x0, y0, x1, y1 = spec['domain']['metal_bounds_um']
    span = max(x1 - x0, y1 - y0)
    m = spec['mesh']
    floor = float(m.get('min_um') or FLOOR_UM)
    lam = wavelength_limits(spec)
    if m.get('max_um'):
        far, sub = m['max_um'], m['max_um'] / 2.0
    elif lam:
        # Away from the metal only the wavelength limits the elements.
        far, sub = lam['vacuum_um'], lam['substrate_um']
    else:
        far = max(span / 8.0, floor * 4.0)
        sub = far / 2.0
    if lam:
        far = min(far, lam['vacuum_um'])
        sub = min(sub, lam['substrate_um'])
    floor = min(floor, far, sub)
    cells = float(m.get('edge_cells') or EDGE_CELLS)
    growth = float(m.get('growth') or GROWTH)
    return {'min_um': floor, 'far_um': float(far), 'substrate_um': float(sub), 'span_um': span, 'wavelength': lam,
            'edge_cells': max(cells, 0.5), 'growth': min(max(growth, 0.01), 2.0)}


def grading_distance(size: dict, h: float) -> float:
    """How far from an edge with element size ``h`` the size reaches the far size, in um.

    The size grows linearly by ``growth`` per um, over at least ten edge sizes.

    Notes
    -----
    Far from the edge the size is then in proportion to the distance from it. That is the grading the field's
    singularity at a thin edge needs at any element order.
    """
    return max((size['far_um'] - h) / size['growth'], 10.0 * h)


# Edge sizes from the local width (pure functions)

PIECE_UM = 20.0     # an edge is sized in pieces at most this long (um), since a long edge can face different things
SIZE_STEP = 2 ** 0.25  # edge sizes are rounded down to steps of this ratio, with one grading field per step
EDGE_MAX_UM = 50.0  # no metal edge gets elements longer than this (um); the rays look no further than edge_cells x this


def edge_pieces(lines: list, piece_um: float = PIECE_UM):
    """The straight pieces of the edge lines, none longer than ``piece_um``, as an (n, 4) array of x0, y0, x1, y1 in um."""
    import numpy as np

    out = []
    for line in lines:
        c = np.asarray(line.coords, dtype=float)
        for (ax, ay), (bx, by) in zip(c[:-1], c[1:]):
            n = max(1, int(np.ceil(np.hypot(bx - ax, by - ay) / piece_um)))
            t = np.linspace(0.0, 1.0, n + 1)
            xs, ys = ax + (bx - ax) * t, ay + (by - ay) * t
            out.extend(zip(xs[:-1], ys[:-1], xs[1:], ys[1:]))
    a = np.asarray(out, dtype=float).reshape(-1, 4)
    return a[np.hypot(a[:, 2] - a[:, 0], a[:, 3] - a[:, 1]) > 1e-3]


FAN_DEG = (0.0, 30.0, -30.0, 60.0, -60.0)  # angles in degrees of the rays from an edge piece, off its normal


def local_widths(pieces, outline, reach: float):
    """The local width of each edge piece, in um.

    The local width is the distance from the piece's middle to the nearest metal outline on either side. That is the
    gap it faces or the trace it bounds, whichever is narrower.

    Parameters
    ----------
    pieces : ndarray
        (n, 4) edge pieces (``edge_pieces``).
    outline : shapely geometry
        The metal's whole outline as lines.
    reach : float
        The longest distance looked at, in um. A piece with nothing that close gets ``reach``.

    Returns
    -------
    ndarray
        (n,) widths in um.

    Notes
    -----
    The distance is measured along a fan of rays (``FAN_DEG`` off the normal). A slanted ray never finds a parallel
    facing edge nearer than the normal one does. It does find a conductor's corner beside the piece and a pocket's
    inner corner, which is where the field is strongest.
    """
    import numpy as np
    import shapely

    n = len(pieces)
    if not n:
        return np.zeros(0)
    mid = (pieces[:, :2] + pieces[:, 2:]) / 2.0
    d = pieces[:, 2:] - pieces[:, :2]
    tangent = d / np.hypot(d[:, 0], d[:, 1])[:, None]
    normal = np.stack([-tangent[:, 1], tangent[:, 0]], axis=1)
    eps = 1e-3  # the ray starts just off the edge so it does not hit the piece itself
    dirs = []
    for side in (1.0, -1.0):
        for deg in FAN_DEG:
            a = math.radians(deg)
            dirs.append(side * (math.cos(a) * normal + math.sin(a) * tangent))
    k = len(dirs)
    dirs = np.concatenate(dirs)
    origin = np.tile(mid, (k, 1))
    rays = shapely.linestrings(np.stack([origin + eps * dirs, origin + reach * dirs], axis=1))
    segs = []
    for line in getattr(outline, 'geoms', [outline]):
        c = np.asarray(line.coords, dtype=float)
        segs.append(np.stack([c[:-1], c[1:]], axis=1))
    segs = shapely.linestrings(np.concatenate(segs)) if segs else np.array([])
    width = np.full(k * n, float(reach))
    if len(segs):
        ray_i, seg_j = shapely.STRtree(segs).query(rays, predicate='intersects')
        if len(ray_i):
            hit = shapely.intersection(rays[ray_i], segs[seg_j])
            dist = shapely.distance(shapely.points(origin[ray_i]), hit)
            np.minimum.at(width, ray_i, np.maximum(dist, eps))
    return width.reshape(k, n).min(axis=0)


def piece_sizes(pieces, outline, size: dict):
    """The element size next to each edge piece.

    The size is the piece's local width divided by ``edge_cells``, at least the floor, at most the far and substrate
    sizes and ``EDGE_MAX_UM``, rounded down to a step of ``SIZE_STEP``.

    Parameters
    ----------
    pieces : ndarray
        (n, 4) edge pieces (``edge_pieces``).
    outline : shapely geometry
        The metal's whole outline.
    size : dict
        The sizing (``sizing``).

    Returns
    -------
    tuple
        (steps, sizes): the integer step of each piece, and {step: size in um}.
    """
    import numpy as np

    top = min(size['far_um'], size['substrate_um'], EDGE_MAX_UM)
    if not len(pieces):
        return np.zeros(0, int), {}
    h = np.clip(local_widths(pieces, outline, reach=top * size['edge_cells']) / size['edge_cells'], size['min_um'], top)
    k = np.floor(np.log(h / size['min_um']) / np.log(SIZE_STEP) + 1e-9).astype(int)
    return k, {int(step): float(min(size['min_um'] * SIZE_STEP ** step, top)) for step in set(k.tolist())}


def edge_classes(lines: list, outline, size: dict) -> list[tuple[float, list]]:
    """The metal edges sorted by the element size next to them, as [(size in um, [shapely lines])], finest first.

    A piece's size comes from ``piece_sizes``. Each class later gets one grading field.
    """
    from shapely.geometry import LineString

    pieces = edge_pieces(lines)
    k, sizes = piece_sizes(pieces, outline, size)
    return [(sizes[step], [LineString([(p[0], p[1]), (p[2], p[3])]) for p in pieces[k == step]])
            for step in sorted(sizes)]


def clean_polygon(poly) -> list:
    """A GDS polygon as valid shapely polygons with real holes.

    Notes
    -----
    GDS has no holes. gdstk joins each hole to the outline by a zero-width cut (a keyhole), which is two coincident
    edges that Meshwell and OpenCASCADE cannot fragment. The whole sheet would then be meshed loose on top of the
    substrate instead of conformal with it. Once the polygon is made valid the cut is gone and the hole is an interior
    ring, which ``without_holes`` then splits the Meshwell way.
    """
    import shapely
    from shapely.ops import unary_union

    if poly.is_valid:
        return [poly]
    fixed = unary_union([g for g in getattr(shapely.make_valid(poly), 'geoms', [shapely.make_valid(poly)])
                         if g.geom_type in ('Polygon', 'MultiPolygon')])
    return [g for g in getattr(fixed, 'geoms', [fixed]) if g.geom_type == 'Polygon' and g.area > 0]


def without_holes(poly) -> list:
    """The polygon as parts without holes that together are exactly the polygon.

    A ring, such as a band around a pad or a gap inside a pocket, becomes two C shapes.

    Notes
    -----
    Meshwell does not fragment a surface with a hole together with the rest of the model. It meshes it as a loose sheet
    on top of the surfaces it lies on, not conformal with them or the volumes. Cut by a line across the polygon through
    each hole, the parts are simply connected.
    """
    from shapely.geometry import LineString, Polygon
    from shapely.ops import split

    if poly.is_empty or poly.geom_type != 'Polygon':
        return []
    if not poly.interiors:
        return [poly]
    _, y0, _, y1 = poly.bounds
    inside = Polygon(poly.interiors[0]).representative_point()  # a point inside the hole
    # A vertical line through the hole, which cuts the metal on both sides of it.
    cut = LineString([(inside.x, y0 - 1.0), (inside.x, y1 + 1.0)])
    parts = [g for g in split(poly, cut).geoms if g.geom_type == 'Polygon' and g.area > 0]
    if len(parts) < 2:
        return [poly]
    return [q for part in parts for q in without_holes(part)]


EDGES = 'metal_edges'  # the helper line entity the grading starts from


def metal_edges(polygons: list, footprint):
    """The metal's edges inside the chip as shapely lines in um, or None when there is no such edge.

    These are the outline of all the metal, less where it lies on the substrate's outline. There the chip edge or the
    region boundary cuts the metal, and no field concentrates on it.
    """
    from shapely.ops import unary_union

    if not polygons:
        return None
    lines = unary_union(polygons).boundary.difference(footprint.exterior.buffer(0.01))
    lines = [g for g in getattr(lines, 'geoms', [lines]) if g.geom_type == 'LineString' and g.length > 0.01]
    return lines or None


def vacuum_box(spec: dict) -> list[float]:
    """The vacuum box [x0, y0, z0, x1, y1, z1] in um and the GDS's coordinates.

    It matches the Ansys build (``ansys_build.draw_substrate_and_box`` and ``draw_stack``). Laterally it is the chip
    box (a stack's outline) grown by the margins. In z it runs from the substrate bottom (a stack's lowest chip bottom)
    minus ``vacuum_below_um`` to the top plus ``vacuum_above_um``.

    Notes
    -----
    A wave port stands on a face of this box, so ``spec.check_wave_ports`` wants margin 0 on the port's side.
    """
    d = spec['domain']
    x0, y0, x1, y1 = d['chip_bounds_um']
    mx, my = d['margin_um']
    z0, z1 = d['z_range_um']
    return [x0 - mx, y0 - my, z0 - d['vacuum_below_um'], x1 + mx, y1 + my, z1 + d['vacuum_above_um']]


def domain(spec: dict) -> dict:
    """The substrate footprint (the chip box) and the vacuum box in um.

    Returns
    -------
    dict
        ``footprint``, ``z_bottom``, ``z_top``, ``substrate_thickness_um`` and ``box`` [x0, y0, x1, y1], the last three
        from ``vacuum_box``.
    """
    v = vacuum_box(spec)
    return {'footprint': list(spec['domain']['chip_bounds_um']), 'z_bottom': v[2], 'z_top': v[5],
            'substrate_thickness_um': spec['substrate']['thickness_um'], 'box': [v[0], v[1], v[3], v[4]]}


def box_text(box: list[float], z0: float, z1: float) -> str:
    """'vacuum box 1200 x 1100 x 2000 um (x -600 .. 600, y -550 .. 550, z -1000 .. 1000 um)' for the log."""
    return (f'vacuum box {box[2] - box[0]:.0f} x {box[3] - box[1]:.0f} x {z1 - z0:.0f} um (x {box[0]:g} .. {box[2]:g}, '
            f'y {box[1]:g} .. {box[3]:g}, z {z0:g} .. {z1:g} um)')


def top_cell(spec: dict, gds: Path):
    """The spec's top cell of the GDS file (gdstk), else the GDS's first top-level cell."""
    import gdstk

    lib = gdstk.read_gds(str(gds))
    return next((c for c in lib.cells if c.name == spec['top_cell']), None) or lib.top_level()[0]


def layer_polygons(cell, layer: int) -> list:
    """A GDS layer's polygons (datatype 0) merged into shapely polygons."""
    import gdstk
    import shapely

    merged = gdstk.boolean(cell.get_polygons(layer=layer, datatype=0), [], 'or')
    return [shapely.Polygon(p.points) for p in merged]


def port_sheets(spec: dict, gds: Path) -> list[tuple[str, float, object]]:
    """The sheets of the lumped ports and junctions, as [(group, z in um, shapely polygon)].

    A lumped port's polygon comes from the spec. A junction's is the polygon of the GDS's junction layer nearest its
    center.

    Raises
    ------
    MeshRunError
        When a junction's GDS layer has no polygon.
    """
    import shapely

    out = []
    ports = spec.get('ports') or []
    for p in ports:
        if p['kind'] == 'lumped':
            out.append((p['group'], float(p['z_um']), shapely.Polygon(p['polygon_um'])))
    jjs = [p for p in ports if p['kind'] == 'junction']
    if jjs:
        cell = top_cell(spec, gds)
        by_layer: dict[int, list] = {}
        for j in jjs:
            if j['gds_layer'] not in by_layer:
                by_layer[j['gds_layer']] = layer_polygons(cell, int(j['gds_layer']))
            polys = by_layer[j['gds_layer']]
            if not polys:
                raise MeshRunError(f"junction {j['key']}: no sheet on GDS layer {j['gds_layer']}")
            c = shapely.Point(j['center_um'])
            out.append((j['group'], float(j['z_um']), min(polys, key=lambda q: q.distance(c))))
    return out


def port_info(spec: dict, groups: dict) -> dict:
    """The mesh_tags.json entries, with each port's and junction's group as [tag, dim, info].

    The info holds what a Palace LumpedPort or WavePort needs: the kind, the direction of the integration line and the
    values (impedance, or Lj, Cj and Rj).
    """
    keep = ('kind', 'name', 'direction', 'line_um', 'impedance_ohm', 'renormalize', 'deembed', 'deembed_um', 'normal',
            'side', 'key', 'row_key', 'lj', 'cj', 'rj')
    out = dict(groups)
    for p in spec.get('ports') or []:
        if p['group'] in out:
            tag, dim = out[p['group']][:2]
            out[p['group']] = (tag, dim, {k: p[k] for k in keep if k in p})
    return out


def grid_of(spec: dict) -> float:
    """The grid the mesh is cut on, um: the spec's ``grid_um`` (the GDS database unit), else ``GRID_UM``."""
    return float(spec.get('grid_um') or GRID_UM)


def on_grid(geom, grid: float = GRID_UM):
    """The geometry snapped to `grid` (um).

    The result is valid: vertices closer than the grid are merged and parts thinner than it collapse.
    """
    import shapely

    return shapely.set_precision(geom, grid)


def solid_parts(geom, grid: float = GRID_UM) -> list:
    """The polygons of a cut's result that are thicker than `grid` (um).

    The thickness is 2 x area / perimeter. A sliver along a curve has the area of a few square nanometers over microns
    of outline.
    """
    return [g for g in getattr(geom, 'geoms', [geom])
            if g.geom_type == 'Polygon' and g.area > 0 and 2 * g.area / g.length > grid]


def rule_polygon(rule: dict, grid: float = GRID_UM):
    """The shapely polygon of a spec mesh rule, on `grid` (um)."""
    import shapely

    p = rule['polygon']
    return on_grid(shapely.Polygon(p['exterior'], p['holes']), grid)


def split_body(shapes: list, rules: list[dict], grid: float = GRID_UM) -> tuple[list, list[tuple[int, object]]]:
    """Cut the polygons of one conductor on one layer by the refinement rules.

    Returns
    -------
    tuple
        (rest, [(rule index, piece)]). A piece smaller than ``MIN_PIECE_UM2`` stays with the rest.

    Notes
    -----
    The rules are applied finest first, so where two overlap the finer one keeps the metal. The cuts are made on
    `grid` so the rule's outline and the metal's meet exactly, and a sliver thinner than the grid is dropped.
    """
    from shapely.ops import unary_union

    rest = on_grid(unary_union(shapes), grid)
    pieces: list[tuple[int, object]] = []
    for k in sorted(range(len(rules)), key=lambda i: rules[i]['mesh_um']):
        hit = rest.intersection(rule_polygon(rules[k], grid), grid_size=grid)
        for poly in solid_parts(hit, grid):
            if poly.area >= MIN_PIECE_UM2:
                pieces.append((k, poly))
                rest = rest.difference(poly, grid_size=grid)
    return solid_parts(rest, grid), pieces


def mesh_refinements(spec: dict) -> dict[str, list[dict]]:
    """The spec's mesh rules by kind: {'band': [...], 'region': [...], 'gap': [...]}."""
    out: dict[str, list[dict]] = {'band': [], 'region': [], 'gap': []}
    for r in (spec.get('mesh') or {}).get('rules') or []:
        if r.get('kind') in out and r.get('mesh_um'):
            out[r['kind']].append(r)
    return out


def conductor_parts(spec: dict, bodies: dict[str, list]) -> dict:
    """The metal and the gap rules as the mesh's surface groups.

    Returns
    -------
    dict
        ``metal``
            [(group, layer, polygon, body index)]. The group is ``conductor_<net>``, or for a rule's piece of it
            ``conductor_<net>@refine_<kind>_<layer>_<k>``. The part before the @ is the conductor it belongs to.
        ``gaps``
            [(group, layer, polygon)] with groups ``refine_gap_<layer>_<k>``.
        ``refine``
            {piece or gap group: its element length in um}.
        ``fixed``
            {net: whole-body element length in um}.
        ``pieces``, ``n_gaps``
            The number of body pieces and gap rules.

    Notes
    -----
    Each element belongs to one physical group only. A tuple of names would write the element once per name, and a
    solver would see a duplicated boundary facet.
    """
    rules = mesh_refinements(spec)
    out = {'metal': [], 'gaps': [], 'refine': {}, 'pieces': 0, 'n_gaps': len(rules['gap']),
           'fixed': {n['name']: n['mesh_um'] for n in spec['nets']['signals'] if n.get('mesh_um')}}
    for i, (name, shapes) in enumerate(sorted(bodies.items())):
        for layer in sorted({layer for layer, _ in shapes}):
            mine = [g for lay, g in shapes if lay == layer]
            on_layer = [r for kind in ('band', 'region') for r in rules[kind] if r['layer'] == layer]
            rest, pieces = split_body(mine, on_layer, grid_of(spec)) if on_layer else (mine, [])
            out['metal'].extend((f'conductor_{name}', layer, g, i) for g in rest)
            for k, g in pieces:
                tag = f'conductor_{name}@refine_{on_layer[k]["kind"]}_{layer}_{k}'
                out['refine'][tag] = on_layer[k]['mesh_um']
                out['metal'].append((tag, layer, g, i))
                out['pieces'] += 1
    for k, r in enumerate(rules['gap']):
        tag = f'refine_gap_{r["layer"]}_{k}'
        out['refine'][tag] = r['mesh_um']
        out['gaps'].append((tag, r['layer'], rule_polygon(r, grid_of(spec))))
    return out


def log_sizes(spec: dict, size: dict, box: str) -> None:
    """Log the sizing: the edge sizes, the vacuum box (``box``, from ``box_text``) and any wavelength limit."""
    log(f"mesh sizes: {size['edge_cells']:g} element(s) across the gap or trace at each metal edge, growing "
        f"{size['growth']:g} per um away from it; smallest {size['min_um']:.2f} um, far {size['far_um']:.1f} um, "
        f"substrate {size['substrate_um']:.1f} um; {box}")
    lam = size['wavelength']
    if lam:
        m = spec['mesh']
        log(f"wavelength limit at {m['freq_ghz']:g} GHz, {m['per_wavelength']:g} elements per wavelength: "
            f"vacuum {lam['vacuum_um']:.0f} um, substrate {lam['substrate_um']:.0f} um")


def log_rules(parts: dict) -> None:
    """Log how many fine-mesh rules apply, when any do."""
    if parts['refine'] or parts['fixed']:
        log(f"mesh rules: {len(parts['fixed'])} whole-body length(s), {parts['pieces']} body piece(s) (regions and "
            f"bands), {parts['n_gaps']} gap(s)")


# Meshing (mesh environment)

def read_bodies(spec: dict, gds: Path) -> dict[str, list]:
    """The metal of the GDS by net, as {'ground': [(layer, shapely polygon)], net name: [(layer, polygon)]}.

    Raises
    ------
    MeshRunError
        When a GDS body is not in the spec or a net of the spec is missing from the GDS.
    """
    cell = top_cell(spec, gds)
    wanted = {s['layer'] for s in spec['layers']}
    found: dict[str, list] = {}
    for layer in sorted(wanted):
        shapes = layer_polygons(cell, layer)
        names = match_bodies([(layer, s.bounds) for s in shapes], spec['nets'])
        for shape, name in zip(shapes, names):
            if name is None:
                raise MeshRunError(f'GDS layer {layer}: a metal body at {tuple(round(v, 2) for v in shape.bounds)} '
                                   'is not in the spec (was the GDS changed after the spec was made?)')
            found.setdefault(name, []).extend((layer, g) for g in clean_polygon(shape))
    absent = [n['name'] for n in spec['nets']['signals'] if n['name'] not in found]
    if absent:
        raise MeshRunError(f'conductor(s) missing from the GDS: {", ".join(absent)}')
    return found


# A chip stack is not meshed here: Meshwell's model is one chip (a substrate block, its metal on top, the vacuum box).
STACK_REFUSED = ('A chip stack cannot be meshed here: the Meshwell mesher meshes one chip. Simulate the stack with Ansys, '
                 'or load one chip of it.')


def build_mesh(spec: dict, bodies: dict[str, list], mesh_path: Path, threads: int = 1) -> dict[str, tuple[int, int]]:
    """Write mesh.msh (Gmsh 2.2, first-order tetrahedra) with Meshwell.

    Returns
    -------
    dict
        {physical name: (tag, dimension)}.

    Raises
    ------
    MeshRunError
        For a chip stack, which Meshwell meshes as one chip only.
    """
    if spec.get('stack'):
        raise MeshRunError(STACK_REFUSED)
    import meshio
    import shapely
    from meshwell.orchestrator import generate_mesh
    from meshwell.polyline import PolyLine
    from meshwell.polyprism import PolyPrism
    from meshwell.polysurface import PolySurface
    from meshwell.resolution import ConstantInField, ThresholdField

    size, dom = sizing(spec), domain(spec)
    log_sizes(spec, size, box_text(dom['box'], dom['z_bottom'], dom['z_top']))
    for s in spec['layers']:
        if s['elevation_um'] or s['thickness_um']:
            log(f"layer {s['layer']}: elevation/thickness are not modeled yet - conductors are zero-thickness "
                'surfaces on the substrate top (like Q3D thin conductors)')
    x0, y0, x1, y1 = dom['footprint']
    sub_foot = shapely.box(x0, y0, x1, y1)
    box_foot = shapely.box(*dom['box'])
    t = dom['substrate_thickness_um']

    parts = conductor_parts(spec, bodies)
    fixed, refine = parts['fixed'], parts['refine']
    entities = []
    for group, _layer, poly, i in parts['metal']:
        entities.extend(PolySurface(p, physical_name=group, mesh_order=i, mesh_bool=False) for p in without_holes(poly))
    for group, _layer, poly in parts['gaps']:
        entities.extend(PolySurface(p, physical_name=group, mesh_order=40, mesh_bool=False) for p in without_holes(poly))
    log_rules(parts)
    # A lumped port's or junction's sheet lies in the metal plane (all metal is at z = 0 here), under the metal and over
    # the gaps. A wave port's sheet lies on the box's side face, where the margin is 0 (spec.check_wave_ports).
    sheets = port_sheets(spec, Path(mesh_path).parent / spec['gds'])
    for group, _z, poly in sheets:
        entities.extend(PolySurface(p, physical_name=group, mesh_order=30, mesh_bool=False) for p in without_holes(poly))
    waves = [p for p in spec.get('ports') or [] if p['kind'] == 'wave']
    for p in waves:
        entities.append(wave_sheet(PolySurface, p, dom))
    if sheets or waves:
        log(f'ports: {len(waves)} wave port(s) on the box, {len(sheets)} lumped port / junction sheet(s)')
    entities.append(PolyPrism(sub_foot, {-t: 0.0, 0.0: 0.0}, physical_name='substrate', mesh_order=50))
    entities.append(PolyPrism(box_foot, {dom['z_bottom']: 0.0, dom['z_top']: 0.0}, physical_name='vacuum',
                              mesh_order=100))

    # The grading is fine at the metal's edges inside the chip, where the metal faces a gap, and coarser away from
    # them, out to the far size (the wavelength limit when no far size is set). It never grades by the distance to a
    # conductor's surface, which is 0 all over it and would give the whole ground plane the edge size. Nor does it
    # grade from the chip's outline, where the region just cuts the metal. Each edge's own size comes from its local
    # width (the gap it faces or the trace it bounds), so a narrow junction lead is fine and a wide pad's outline
    # coarser. The edges are helper line entities, one per size class (EDGES_<k>), dropped from the mesh file
    # afterwards. With the fine-mesh rules on, bands are pieces of their own at their own lengths along those edges.
    specs = {}
    metal = [g for shapes in bodies.values() for _, g in shapes]
    edges = metal_edges(metal, sub_foot)
    if edges is not None:
        from shapely.ops import unary_union

        stage('sizing the metal edges')
        classes = edge_classes(edges, unary_union(metal).boundary, size)
        n_edge = sum(len(lines) for _, lines in classes)
        at_floor = sum(len(lines) for h, lines in classes if h <= size['min_um'] * 1.0001)
        log(f"metal edges: {n_edge} piece(s) in {len(classes)} size class(es), {classes[0][0]:.2f} to "
            f"{classes[-1][0]:.2f} um" + (f"; {at_floor} at the smallest size (narrower than {size['edge_cells']:g} x "
                                         f"{size['min_um']:.2f} um)" if at_floor else ''))
        for k, (h, lines) in enumerate(classes):
            name = f'{EDGES}_{k}'
            entities.append(PolyLine(lines, physical_name=name, mesh_order=0, mesh_bool=False))
            # Sampled at half the size along each piece, since Meshwell caps a field's samples per curve.
            specs[name] = [ThresholdField(apply_to='curves', sizemin=h, sizemax=size['far_um'], distmin=0.0,
                                          distmax=grading_distance(size, h),
                                          max_sampling=int(2 * PIECE_UM / h) + 4)]
    for net, length in fixed.items():  # a rule that covers the whole body sets its length
        specs[f'conductor_{net}'] = [ConstantInField(apply_to='surfaces', resolution=length)]
    for tag, length in refine.items():
        specs[tag] = [ConstantInField(apply_to='surfaces', resolution=length)]
    specs['substrate'] = [ConstantInField(apply_to='volumes', resolution=size['substrate_um'])]
    stage('building the geometry')
    # With verbosity 1 Gmsh prints its steps (Meshing 1D / 2D / 3D, a percentage per curve and surface, Optimizing).
    # The Mesh page's progress bar follows them (local.py).
    generate_mesh(entities, dim=3, output_mesh=mesh_path, default_characteristic_length=size['far_um'],
                  resolution_specs=specs, mesh_element_order=1, gmsh_version=2.2, n_threads=threads,
                  point_tolerance=grid_of(spec), verbosity=1)
    stage('writing the mesh')
    drop_groups(mesh_path, extra_group)
    if waves:
        drop_port_faces_from_walls(mesh_path, {p['group'] for p in waves})
    mesh = meshio.read(mesh_path)
    return port_info(spec, {k: (int(v[0]), int(v[1])) for k, v in mesh.field_data.items()})


def wave_sheet(PolySurface, p: dict, dom: dict):
    """A wave port's sheet for Meshwell.

    The rectangle is drawn in the x-y plane and turned onto the box's side face. For an x side it turns about y by
    -90 degrees, taking (u, w, 0) to (0, w, u). For a y side it turns about x by 90 degrees, taking (u, w, 0) to
    (u, 0, w).
    """
    import shapely

    lo, hi = p['span_um']
    z0, z1 = max(dom['z_bottom'], p['z_um'][0]), min(dom['z_top'], p['z_um'][1])
    if p['side'][0] == 'x':
        rect = shapely.box(z0, lo, z1, hi)
        return PolySurface(rect, physical_name=p['group'], mesh_order=20, mesh_bool=False, rotation_axis=(0, 1, 0),
                           rotation_point=(0, 0, 0), rotation_angle=-90.0, translation=(p['face_um'], 0, 0))
    rect = shapely.box(lo, z0, hi, z1)
    return PolySurface(rect, physical_name=p['group'], mesh_order=20, mesh_bool=False, rotation_axis=(1, 0, 0),
                       rotation_point=(0, 0, 0), rotation_angle=90.0, translation=(0, p['face_um'], 0))


def drop_port_faces_from_walls(mesh_path: Path, ports: set[str]) -> None:
    """Take the wave ports' triangles out of the outer-wall groups ('<volume>___None').

    The outer wall is a solver's ground (PEC) and the port is not. The edit is made on the text of the ASCII MSH 2.2
    file, and every other element stays as written.
    """
    lines = Path(mesh_path).read_text().splitlines()
    i, j = lines.index('$PhysicalNames'), lines.index('$Elements')
    names = {}
    for r in lines[i + 2:i + 2 + int(lines[i + 1])]:
        dim, tag, name = r.split(maxsplit=2)
        names[(int(dim), int(tag))] = name.strip('"')
    n_el = int(lines[j + 1])
    rows = [r.split() for r in lines[j + 2:j + 2 + n_el]]
    port_faces = {frozenset(r[3 + int(r[2]):]) for r in rows
                  if ELEMENT_DIM.get(int(r[1])) == 2 and names.get((2, int(r[3]))) in ports}
    kept = [r for r in rows if not (ELEMENT_DIM.get(int(r[1])) == 2 and names.get((2, int(r[3])), '').endswith('___None')
                                    and frozenset(r[3 + int(r[2]):]) in port_faces)]
    body = [' '.join([str(k + 1), *r[1:]]) for k, r in enumerate(kept)]
    Path(mesh_path).write_text('\n'.join(lines[:j + 1] + [str(len(body))] + body + lines[j + 2 + n_el:]) + '\n')


ELEMENT_DIM = {15: 0, 1: 1, 8: 1, 2: 2, 3: 2, 9: 2, 4: 3, 11: 3}  # MSH 2.2 element type -> dimension


VOLUMES = ('substrate', 'vacuum')


def extra_group(name: str) -> bool:
    """Whether the mesh file drops this physical group.

    Dropped are the helper edges and the interfaces of a metal or gap surface with a volume, such as
    'conductor_ground___substrate' or 'refine_gap_1_0___vacuum'. Meshwell 2.5 and later writes those, and they hold
    the same faces as the surface's own group, so a solver would see each facet twice. The volumes' own interfaces
    ('substrate___vacuum', 'vacuum___None') stay.
    """
    if EDGES in name:
        return True
    parts = name.split('___')
    return len(parts) == 2 and parts[0] not in VOLUMES and parts[1] in VOLUMES


def drop_groups(mesh_path: Path, drop) -> None:
    """Remove the physical groups ``drop(name)`` picks, with their elements, from the mesh file (ASCII MSH 2.2).

    ``extra_group`` picks the helper edges and a surface's interfaces with the volumes. Every other element stays
    exactly as written, renumbered in order.

    Notes
    -----
    The edit is made on the text. Reading the file into Gmsh and writing it back would duplicate every element that is
    in two groups, such as a gap piece and the substrate / vacuum interface.
    """
    lines = Path(mesh_path).read_text().splitlines()
    try:
        i = lines.index('$PhysicalNames')
        j = lines.index('$Elements')
    except ValueError:
        return
    n_names = int(lines[i + 1])
    names = lines[i + 2:i + 2 + n_names]
    # A physical group is (dimension, tag). Gmsh numbers each dimension's groups on their own, so the helper edges' tag
    # can also be a surface group's. Matching on the tag alone would drop that surface (a band of the metal) too.
    gone = {(int(r.split()[0]), int(r.split()[1])) for r in names if drop(r.split('"')[1] if '"' in r else '')}
    if not gone:
        return
    kept_names = [r for r in names if (int(r.split()[0]), int(r.split()[1])) not in gone]
    n_el = int(lines[j + 1])
    elements = []
    for row in lines[j + 2:j + 2 + n_el]:
        parts = row.split()
        dim = ELEMENT_DIM.get(int(parts[1]))
        if int(parts[2]) > 0 and (dim, int(parts[3])) in gone:  # the first tag is the physical group
            continue
        elements.append(parts)
    body = [' '.join([str(k + 1), *parts[1:]]) for k, parts in enumerate(elements)]
    out = (lines[:i + 1] + [str(len(kept_names))] + kept_names + lines[i + 2 + n_names:j + 1]
           + [str(len(body))] + body + lines[j + 2 + n_el:])
    Path(mesh_path).write_text('\n'.join(out) + '\n')


def run(spec_path: Path, threads: int = 1) -> dict[str, tuple[int, int]]:
    """Mesh the spec at ``spec_path``, whose GDS lies next to it, and write mesh.msh and mesh_tags.json there.

    Returns
    -------
    dict
        The groups written to mesh_tags.json.
    """
    spec = json.loads(spec_path.read_text())
    here = spec_path.parent
    stage('reading the GDS')
    bodies = read_bodies(spec, here / spec['gds'])
    log(f'{len(bodies)} conductor group(s) read from the GDS')
    groups = build_mesh(spec, bodies, here / 'mesh.msh', threads)
    (here / 'mesh_tags.json').write_text(json.dumps(groups, indent=1))
    log('wrote mesh.msh, mesh_tags.json')
    return groups


if __name__ == '__main__':
    try:
        run(Path(sys.argv[1]), threads=int(sys.argv[2]) if len(sys.argv) > 2 else 1)
    except MeshRunError as exc:
        log(f'ERROR: {exc}')
        sys.exit(2)
