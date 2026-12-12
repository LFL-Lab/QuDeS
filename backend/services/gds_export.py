"""Write the current design geometry, with its boolean edits, to GDSII.

GDS is the hand-off format to Ansys. Each AEDT design imports the file layer by layer (see ansys_build.py), so what
goes in here is exactly what gets simulated.

Coordinates are written in micrometers (library unit 1 um) on the design's GDS grid (``gds_grid.py``): by default one
1 nm unit, or a finer unit an imported design keeps, or a two-step snap (a coarse grid, then a fine one). The metal is
merged and snapped on every step in turn, and the file's database unit is the finest step. The coordinates are shifted
so the exported part (the chip, or the simulation region with its extra ground) is centered on the origin, and AEDT
gets it at (0, 0).

Each design layer gets one merged set of polygons: the component metal (shapes that are not subtract, helper or
junction shapes) plus, with ``ground_as_metal``, the ground plane (chip minus cut-outs). That is a positive mask of the
metal actually on the wafer.

Junction shapes go on their own layer (``junction_layer``) so they can be turned into lumped RLC sheets after import.
Each junction stays a separate polygon, and their centers are returned so the importer can tell them apart.

Zero-width paths (lines) have no area and are skipped.
"""
from __future__ import annotations

import contextvars
from pathlib import Path

import gdstk
import shapely
import shapely.affinity
from shapely.ops import unary_union

from backend.services import gds_grid
from backend.services import junctions as jj_mod
from backend.services import mesh_rules, stack_sim
from backend.services.geometry_export import UNIT_TO_UM, geom_from_polygons


class GdsExportError(ValueError):
    """The design cannot be written to GDS. The message is shown to the user."""


# GDS database unit and precision of the written library, in meters per micrometer.
_METRES_PER_UM = 1e-6
# The largest polygon GDSII allows, in points. gdstk fractures above its own default of 199 on write.
_GDS_MAX_POINTS = 8190
# How far a junction's sheet reaches to find the metal bodies it bridges, in um.
_JUNCTION_BRIDGE_UM = 0.5
# How far a drawn junction's leads reach to find the bodies they touch, in um.
_LEAD_BRIDGE_UM = 0.1


def _to_gdstk(polygons, scale: float, layer: int, off=(0.0, 0.0), datatype: int = 0) -> list[gdstk.Polygon]:
    """Convert encoded polygons in design units to hole-free gdstk polygons in um.

    `polygons` is nested as [polygon][ring][point], with the exterior ring first. GDS has no holes, so gdstk's boolean
    connects each hole to its exterior with a zero-width cut, which AEDT's importer turns back into a real hole.
    """
    result = []
    for poly in polygons:
        if not poly or len(poly[0]) < 4:
            continue
        ox, oy = off
        exterior = gdstk.Polygon([(x * scale + ox, y * scale + oy) for x, y in poly[0][:-1]],
                                 layer=layer, datatype=datatype)
        holes = [gdstk.Polygon([(x * scale + ox, y * scale + oy) for x, y in ring[:-1]])
                 for ring in poly[1:] if len(ring) >= 4]
        if holes:
            result.extend(gdstk.boolean(exterior, holes, 'not', precision=_GRID.get()[-1],
                                        layer=layer, datatype=datatype))
        else:
            result.append(exterior)
    return result


# The grid steps (um, coarsest first) of the library being built. The metal is merged on every step; hole cuts, which
# add vertices, go on the last (finest) one.
_GRID = contextvars.ContextVar('gds_grid_snap_um', default=gds_grid.DEFAULT_STEPS_UM)


def _snap(geom, steps=None):
    """Snap `geom` to each grid step in turn, keeping it valid after every pass."""
    return gds_grid.snap(geom, steps or _GRID.get())


def _polygons(geom) -> list[shapely.Polygon]:
    """Return the non-empty polygons of a geometry or geometry collection."""
    return [g for g in getattr(geom, 'geoms', [geom]) if isinstance(g, shapely.Polygon) and not g.is_empty]


def _union_um(polys: list[gdstk.Polygon]) -> list[shapely.Polygon]:
    """Union gdstk polygons in um into shapely polygons on the GDS grid, with holes kept as holes.

    Snapping here, rather than when gdstk rounds on write, keeps every piece valid. Rounding a near-degenerate spike
    later can make it self-intersect.
    """
    merged = unary_union([shapely.Polygon(p.points).buffer(0) for p in polys if len(p.points) >= 3])
    return _polygons(_snap(merged))


def _cut_x(poly: shapely.Polygon, ring) -> float:
    """Return the x position of a vertical cut through the hole `ring` of `poly`.

    The cut goes through the middle of the widest stretch between the polygon's vertex x positions that still crosses
    the hole. It is never on a vertex, so it crosses edges cleanly. A cut along an existing edge, such as a trace's
    slanted end where it joins ground, leaves wedges and sub-micron steps.
    """
    hole = shapely.Polygon(ring)
    hx0, hy0, hx1, hy1 = hole.bounds
    vertex_xs = sorted({round(c[0], 6) for r in (poly.exterior, *poly.interiors) for c in r.coords})
    best_width, best_x = 0.0, hole.representative_point().x
    for left, right in zip(vertex_xs, vertex_xs[1:]):
        middle = (left + right) / 2
        if right - left <= best_width or not hx0 < middle < hx1:
            continue
        line = shapely.LineString([(middle, hy0 - 1.0), (middle, hy1 + 1.0)])
        if hole.intersection(line).length > 0:
            best_width, best_x = right - left, middle
    return best_x


def _cut_holes(poly: shapely.Polygon, depth: int = 0) -> list[shapely.Polygon]:
    """Split a polygon with holes into hole-free pieces.

    Each hole gets a vertical cut (see :func:`_cut_x`), snapped to the GDS grid so neighboring pieces share their cut
    vertices exactly. The pieces touch along the cuts with real width on both sides, with no zero-width keyhole.
    Recursion stops after 8 levels.
    """
    if not poly.interiors or depth > 8:
        return [poly]
    from shapely.ops import split

    x0, y0, x1, y1 = poly.bounds
    pieces = [poly]
    for ring in poly.interiors:
        x = _cut_x(poly, ring)
        line = shapely.LineString([(x, y0 - 1.0), (x, y1 + 1.0)])
        next_pieces = []
        for piece in pieces:
            if not piece.intersects(line):
                next_pieces.append(piece)
                continue
            for half in split(piece, line).geoms:
                if isinstance(half, shapely.Polygon):
                    next_pieces.extend(_polygons(shapely.set_precision(half, _GRID.get()[-1])))
        pieces = next_pieces
    return [q for p in pieces for q in _cut_holes(p, depth + 1)]


def _shapely_to_gdstk(polys, layer: int) -> list[gdstk.Polygon]:
    """Convert shapely polygons in um to hole-free gdstk polygons."""
    result = []
    for poly in polys:
        exterior = gdstk.Polygon(list(poly.exterior.coords)[:-1], layer=layer)
        holes = [gdstk.Polygon(list(ring.coords)[:-1]) for ring in poly.interiors]
        if holes:
            result.extend(gdstk.boolean(exterior, holes, 'not', precision=_GRID.get()[-1], layer=layer))
        else:
            result.append(exterior)
    return result


def _center(polys: list[gdstk.Polygon]) -> list[float]:
    """Return the center of the joint bounding box of gdstk polygons, in um, rounded to 1e-6."""
    xs0, ys0, xs1, ys1 = zip(*[(p.bounding_box()[0][0], p.bounding_box()[0][1],
                                p.bounding_box()[1][0], p.bounding_box()[1][1]) for p in polys])
    return [round((min(xs0) + max(xs1)) / 2, 6), round((min(ys0) + max(ys1)) / 2, 6)]


def _um(geom, scale: float, off=(0.0, 0.0)):
    """Scale a geometry from design units to um and shift it by `off`."""
    return shapely.affinity.affine_transform(geom, [scale, 0, 0, scale, off[0], off[1]])


def _bodies(design: dict, model: dict, scale: float, off=(0.0, 0.0), jj_wires: bool = True):
    """Find the connected metal bodies per layer, as AEDT ends up with them after the importer's unite and separate.

    Returns
    -------
    bodies : dict
        Per layer, one dict per body with its bounding box, area, the components whose metal forms it (used to give
        Q3D nets readable names), whether it is ground, and its mesh lengths.
    bands : dict
        Ground-plane refinement bands per layer from the fine-mesh rules.
    parts : dict
        Per layer, the shapely polygon of each body, in the same order.

    Notes
    -----
    Any body containing ground-plane metal is at ground potential, whatever its size. With fine-mesh rules this also
    stores ``_mesh_regions`` and ``_mesh_gaps`` on `design` for :func:`build_library` to pick up.
    """
    per_layer: dict[int, list] = {}
    comp_geoms: dict[int, list] = {}
    # Layer -> the layer whose metal it lies on, for a stack's underbumps (stack_sim).
    stands_on: dict[int, int] = {}
    for shape in design['shapes']:
        if shape['helper'] or shape['subtract'] or shape['kind'] == 'junction' or not shape['polygons']:
            continue
        geom = _um(geom_from_polygons(shape['polygons']), scale, off)
        per_layer.setdefault(shape['layer'], []).append(geom)
        if shape.get('on_layer') is not None:
            stands_on[shape['layer']] = int(shape['on_layer'])
        # A shape merged into the ground plane is not a component's conductor.
        if not shape.get('ground'):
            comp_geoms.setdefault(shape['layer'], []).append((shape['component'], geom))
    # Drawn junction wires are metal too, already in um, except in Q3D.
    drawn = jj_mod.geometry(design, scale, off) if jj_wires else {'metal': {}}
    for layer, polys in drawn['metal'].items():
        per_layer.setdefault(layer, []).extend(polys)
    ground_polys: dict[int, list] = {}
    if model.get('ground_as_metal', True):
        for ground_piece in design.get('ground') or []:
            geom = _um(geom_from_polygons(ground_piece['polygons']), scale, off)
            per_layer.setdefault(ground_piece['layer'], []).append(geom)
            ground_polys.setdefault(ground_piece['layer'], []).append(geom)

    chips = design.get('chips') or []
    cb = chips[0]['bounds'] if chips else design['bounds']
    chip = (cb[0] * scale + off[0], cb[1] * scale + off[1], cb[2] * scale + off[0], cb[3] * scale + off[1])

    out: dict[int, list[dict]] = {}
    bands: dict[int, list[dict]] = {}
    geoms_out: dict[int, list] = {}
    ground_flags: dict[int, list] = {}
    ground_planes: dict[int, object] = {}
    for layer, geoms in per_layer.items():
        union = unary_union(geoms)
        parts = [p for p in (list(union.geoms) if hasattr(union, 'geoms') else [union])
                 if not p.is_empty and p.area > 0]
        ground = unary_union(ground_polys[layer]) if ground_polys.get(layer) else None
        is_ground = [bool(ground is not None and ground.intersection(p).area > 1e-9 * p.area) for p in parts]
        bodies = []
        for k, part in enumerate(parts):
            comps = sorted({name for name, geom in comp_geoms.get(layer, [])
                            if geom.intersects(part) and geom.intersection(part).area > 0})
            x0, y0, x1, y1 = part.bounds
            bodies.append({
                'bbox_um': [round(x0, 4), round(y0, 4), round(x1, 4), round(y1, 4)],
                'area_um2': round(part.area, 3),
                'components': comps,
                'is_ground': is_ground[k],
                'mesh_um': None,
                'feature_um': None,
            })
        out[layer] = bodies
        geoms_out[layer] = parts
        ground_flags[layer] = is_ground
        ground_planes[layer] = ground
    for layer, below in stands_on.items():
        _join_below(out[layer], geoms_out[layer], out.get(below) or [], geoms_out.get(below) or [], below)
        ground_flags[layer] = [b['is_ground'] for b in out[layer]]
    # The user's fine-mesh rules (mesh_rules.py) give per-body lengths and ground bands. Junction wires and open-end
    # gaps take part as virtual shapes.
    if design.get('mesh_rules'):
        body_mesh, regions, bands, gaps = mesh_rules.plan(design, geoms_out, ground_flags, scale, off,
                                                          ground_planes, chip)
        design['_mesh_regions'] = regions  # build_library pops these two
        design['_mesh_gaps'] = gaps
        for layer, bodies in out.items():
            for k, body in enumerate(bodies):
                body['mesh_um'] = body_mesh[layer][k]
    return out, bands, geoms_out


def _join_below(bodies: list[dict], parts: list, below: list[dict], below_parts: list, below_layer: int) -> None:
    """Join bodies that lie on the metal of layer `below_layer` to the conductor under them, in place.

    This is for a stack's underbump squares. Each body takes the ground flag and the components of the body it
    overlaps most on `below_layer`, and records which one that is as ``on: [layer, index]`` so the builds join the
    two. A body that lies on no metal stays a conductor of its own.
    """
    for body, part in zip(bodies, parts):
        overlap = [(part.intersection(p).area, k) for k, p in enumerate(below_parts) if part.intersects(p)]
        overlap = [(a, k) for a, k in overlap if a > 1e-9 * part.area]
        if not overlap:
            continue
        k = max(overlap)[1]
        body.update(is_ground=below[k]['is_ground'], components=list(below[k]['components']), on=[below_layer, k])


def origin_offset_um(design: dict, scale: float) -> tuple[float, float]:
    """Return the shift, in um, that puts the center of the exported part on the origin.

    The part is the first chip's outline, else the design's bounds. When a simulation region is set, the chip outline
    is the region's outer rectangle.
    """
    chips = design.get('chips') or []
    x0, y0, x1, y1 = chips[0]['bounds'] if chips else design['bounds']
    return (round(-(x0 + x1) / 2 * scale, 6), round(-(y0 + y1) / 2 * scale, 6))


def build_library(design: dict, model: dict, center: bool = True,
                  jj_wires: bool = True, gds_layers: bool = False) -> tuple[gdstk.Library, dict]:
    """Build the GDS library of a design and a summary of what went into it.

    Parameters
    ----------
    design : dict
        The exported design geometry.
    model : dict
        The simulation model settings (``junction_layer``, ``ground_as_metal``, ``top_cell``).
    center : bool
        Shift the exported part's center to the origin.
    jj_wires : bool
        False leaves the drawn junction wires out of the metal. Q3D uses this, because its capacitance model is the
        design's own pads and ground with the junctions open. The junctions are still listed, for the LOM circuit
        hints.
    gds_layers : bool
        True for a GDS for fabrication. A shape the design put on a GDS layer of its own (``gds: [layer, datatype]``,
        see layout/gds_layers.py) is then written there as drawn, whether metal, cut-out or helper, and not with its
        design layer's metal. The simulation's GDS leaves it off and goes by the design layers. A GDS for fabrication
        also keeps the junction and leads of each junction connection (``junction_metal`` shapes), merged with the
        metal of their layer. Both leave out Metal's own junction lines (rect_jj).

    Returns
    -------
    library : gdstk.Library
    summary : dict
        Layers, bodies, mesh bands and regions, the coordinate offset, the junctions and the grid steps the file is
        written on (``grid_um``, um, coarsest first).

    Raises
    ------
    GdsExportError
        For unsupported units, a junction layer already used by the design, a GDS grid that is not valid, or a design
        with no polygons.
    """
    scale = UNIT_TO_UM.get(design.get('units') or 'mm')
    if scale is None:
        raise GdsExportError(f"Unsupported design units: {design.get('units')!r}")
    off = origin_offset_um(design, scale) if center else (0.0, 0.0)

    if model.get('junction_layer') is not None:
        junction_layer = int(model.get('junction_layer'))
    else:
        junction_layer = stack_sim.DEFAULT_JUNCTION_LAYER
    if junction_layer in set(design.get('layers') or []):
        raise GdsExportError(
            f'Junction GDS layer {junction_layer} is already used by the design geometry - pick another one.'
        )

    try:
        steps = gds_grid.steps_of(design)
    except gds_grid.GridError as exc:
        raise GdsExportError(str(exc)) from None
    token = _GRID.set(steps)
    try:
        lib, summary = _build_library(design, model, scale, off, junction_layer, steps, jj_wires, gds_layers)
    finally:
        _GRID.reset(token)
    return lib, {**summary, 'grid_um': list(steps)}


def _build_library(design: dict, model: dict, scale: float, off, junction_layer: int, steps: tuple[float, ...],
                   jj_wires: bool, gds_layers: bool) -> tuple[gdstk.Library, dict]:
    """Build the library on the grid `steps`, which :func:`build_library` has already set as the active grid."""
    lib = gdstk.Library(unit=_METRES_PER_UM, precision=steps[-1] * _METRES_PER_UM)
    cell = lib.new_cell(str(model.get('top_cell') or 'TOP'))

    metal: dict[int, list[gdstk.Polygon]] = {}
    junction_polys: dict[str, dict] = {}
    drawn = jj_mod.geometry(design, scale, off)
    # Only drawn junctions are simulated, never Qiskit Metal's junction shapes (rect_jj). Their gap is left open.
    own_layers: dict[tuple[int, int], int] = {}
    for shape in design['shapes']:
        if gds_layers and shape.get('gds') and shape['polygons']:
            # The shape's own GDS layer and datatype, written as drawn.
            gds_layer, gds_datatype = int(shape['gds'][0]), int(shape['gds'][1])
            cell.add(*_to_gdstk(shape['polygons'], scale, gds_layer, off, datatype=gds_datatype))
            own_layers[(gds_layer, gds_datatype)] = own_layers.get((gds_layer, gds_datatype), 0) + 1
            continue
        if shape['helper'] or not shape['polygons']:
            continue
        if shape['kind'] == 'junction' and not (gds_layers and shape.get('junction_metal')):
            # Metal's own junction rows (a qubit's rect_jj) only mark where Simulate puts a junction, so they are never
            # written. A junction connection's junction and leads are drawn metal: a GDS for fabrication keeps them on
            # their layer, and a GDS for simulation leaves them out for the lumped junction Simulate puts there.
            continue
        if not shape['subtract']:
            metal.setdefault(shape['layer'], []).extend(_to_gdstk(shape['polygons'], scale, shape['layer'], off))

    if model.get('ground_as_metal', True):
        for ground_piece in design.get('ground') or []:
            metal.setdefault(ground_piece['layer'], []).extend(
                _to_gdstk(ground_piece['polygons'], scale, ground_piece['layer'], off))
    for layer, polys in (drawn['metal'] if jj_wires else {}).items():
        metal.setdefault(layer, []).extend(_shapely_to_gdstk(polys, layer))
    for j in drawn['junctions']:
        key = j['key']
        junction_polys[key] = {'key': key, 'row_key': j['row_key'], 'component': 'jj', 'element': j['name'],
                               'layer': j['layer'], 'polys': _shapely_to_gdstk([j['polygon']], junction_layer),
                               'line_um': j['line_um'], 'leads': j.get('leads') or [], 'kind': j['kind'],
                               'arm': j.get('arm'), 'mesh_um': j.get('mesh_jj_um'), 'as': j.get('as')}

    layer_counts = {}
    for layer, polys in sorted(metal.items()):
        # Merge touching and overlapping metal so each connected body is one polygon, and Q3D nets and HFSS
        # boundaries follow the physical conductors. A body with holes, such as a ground plane around an island, is
        # written as hole-free pieces cut straight through each hole rather than with gdstk's zero-width keyhole cuts.
        # AEDT imports a keyhole as a self-touching sheet with extra faces and sub-micron edges, while it unites the
        # pieces back into one sheet with real holes (import_layer).
        bodies_geom = _union_um(polys)
        for body in bodies_geom:
            cell.add(*[gdstk.Polygon(list(q.exterior.coords)[:-1], layer=layer) for q in _cut_holes(body)])
        layer_counts[layer] = len(bodies_geom)

    junctions = []
    for key, j in sorted(junction_polys.items()):
        merged = gdstk.boolean(j['polys'], [], 'or', layer=junction_layer, precision=steps[-1])
        merged = [gdstk.Polygon(list(q.exterior.coords)[:-1], layer=junction_layer)
                  for m in merged for q in _polygons(_snap(shapely.Polygon(m.points)))]
        if not merged:
            continue
        j['merged'] = merged
        cell.add(*merged)
        junctions.append({
            'key': key, 'component': j['component'], 'element': j['element'],
            'layer': j['layer'], 'center_um': _center(merged), 'polygons': len(merged),
            # Drawn junctions know their current direction, along the wire.
            **({'line_um': j['line_um']} if j.get('line_um') else {}),
            # The settings row (Lj, Cj, Rj). The two junctions of a symmetric SQUID share one.
            'row_key': j.get('row_key') or key, 'kind': j.get('kind') or 'single', 'arm': j.get('arm'),
            # Its own sheet mesh when junction fine mesh is on, else None for the global one.
            'mesh_um': j.get('mesh_um'),
            # How it is simulated in driven modal: 'port', 'rlc', or None for the global default.
            'as': j.get('as'),
        })

    if not layer_counts and not junctions and not own_layers:
        raise GdsExportError('Nothing to export: the design has no polygon geometry.')

    bodies, bands, parts = _bodies(design, model, scale, off, jj_wires=jj_wires)
    # Record which metal bodies each junction bridges, for the LOM circuit: the bodies on the junction's layer near
    # its sheet. A drawn junction also bridges whatever its wire's leads touch, since the leads may not be in the
    # metal (for Q3D, for example).
    for j in junctions:
        source = junction_polys[j['key']]
        sheet = unary_union([shapely.Polygon(p.points) for p in source['merged']]).buffer(_JUNCTION_BRIDGE_UM)
        sheet = unary_union([sheet, *[lead.buffer(_LEAD_BRIDGE_UM) for lead in source.get('leads') or []]])
        j['bodies'] = [bodies.get(j['layer'], [])[k]['bbox_um'] for k, part in enumerate(parts.get(j['layer']) or [])
                       if part.intersects(sheet)]

    return lib, {
        'top_cell': cell.name,
        'layers': layer_counts,
        'bodies': bodies,
        # Ground-plane refinement bands per layer, as um polygons, for the mesh.
        'mesh_bands': bands,
        # Fine-mesh regions on part of a metal body, as um polygons.
        'mesh_regions': design.pop('_mesh_regions', None) or {},
        # Fine-mesh gap regions, as um polygons. They become vacuum fills or sheets in AEDT.
        'mesh_gaps': design.pop('_mesh_gaps', None) or {},
        # Added to design coordinates in um to get GDS and AEDT coordinates.
        'offset_um': list(off),
        'junction_layer': junction_layer if junctions else None,
        'junctions': junctions,
        'junction_source': 'drawn',
        **({'own_layers': {f'{a}/{b}': n for (a, b), n in sorted(own_layers.items())}} if own_layers else {}),
    }


def write_gds(design: dict, model: dict, path: str | Path, jj_wires: bool = True, gds_layers: bool = False) -> dict:
    """Write a design to a GDS file.

    A stack's underbump metal is added first when the model asks for it. See :func:`build_library` for the
    parameters.

    Returns
    -------
    dict
        The library summary of :func:`build_library` plus the written ``path``.
    """
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    design, _ = stack_sim.with_underbumps(design, model)
    lib, summary = build_library(design, model, jj_wires=jj_wires, gds_layers=gds_layers)
    # gdstk fractures larger polygons on write. Anything above the GDSII maximum still gets split, and the AEDT
    # importer re-unites the fragments per layer.
    lib.write_gds(str(path), max_points=_GDS_MAX_POINTS)
    return {**summary, 'path': str(path)}


def write_band_gds(bands: dict[int, list[dict]], path: str | Path, first_layer: int) -> dict[int, int]:
    """Write the mesh refinement bands to their own GDS file, kept out of the design GDS.

    Each metal layer's bands go on their own GDS layer, numbered from `first_layer` up.

    Returns
    -------
    dict
        ``{metal layer: band GDS layer}``.
    """
    lib = gdstk.Library(unit=_METRES_PER_UM, precision=1e-9)
    cell = lib.new_cell('BANDS')
    layers = {}
    for index, (layer, items) in enumerate(sorted(bands.items())):
        band_layer = first_layer + index
        layers[layer] = band_layer
        for item in items:
            cell.add(*_shapely_to_gdstk([item['polygon']], band_layer))
    Path(path).parent.mkdir(parents=True, exist_ok=True)
    lib.write_gds(str(path), max_points=_GDS_MAX_POINTS)
    return layers
