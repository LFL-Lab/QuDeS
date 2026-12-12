"""Turn a built QDesign into plain JSON the frontend can draw directly.

The conversion mirrors how Qiskit Metal's own matplotlib renderer (``QMplRenderer``) turns qgeometry rows into
shapes, so what the web viewer shows matches what Metal and its GDS and Ansys renderers would produce:

- poly rows are drawn as they are;
- path rows are filleted with ``QMplRenderer.fillet_path`` and then buffered by half their width, with flat caps and
  miter joins;
- junction rows are buffered the same way, without fillets;
- paths and junctions of zero width stay lines.

On top of that, a ground plane is computed for every (chip, layer) that has any subtract geometry. It is the chip
rectangle minus the union of all subtracted shapes, which is the metal actually left on the wafer.
"""
from __future__ import annotations

import json
import math
from typing import Any

from shapely.geometry import LineString, MultiLineString, MultiPolygon, Polygon, box
from shapely.geometry.base import BaseGeometry
from shapely.ops import unary_union

# 1e-7 mm = 0.1 nm: far below anything drawable, and it keeps the JSON compact.
_COORD_DECIMALS = 7
# Micrometers per design unit. gds_export uses this table too.
UNIT_TO_UM = {'m': 1e6, 'cm': 1e4, 'mm': 1e3, 'um': 1.0, 'nm': 1e-3}

# Distance (design units) within which a path end counts as sitting on a pin.
_PIN_MATCH_TOLERANCE = 1e-6
# A path end whose last segment is this close to parallel with its pin direction is already square.
_SQUARE_TOLERANCE = 1e-12
# Bounds of a design with no chips and no shapes.
_EMPTY_BOUNDS = [-1.0, -1.0, 1.0, 1.0]


def um_per_unit(design: dict) -> float:
    """Return micrometers per design unit.

    The unit is mm when the design does not say, and a unit the table does not know counts as 1000 um.
    """
    return UNIT_TO_UM.get(design.get('units') or 'mm', 1e3)


def _round_coords(coords) -> list[list[float]]:
    return [[round(float(x), _COORD_DECIMALS), round(float(y), _COORD_DECIMALS)] for x, y, *_ in coords]


def _polygons_of(geom: BaseGeometry) -> list[Polygon]:
    """The polygons in a geometry of any kind, flattening collections."""
    if geom is None or geom.is_empty:
        return []
    if isinstance(geom, Polygon):
        return [geom]
    if isinstance(geom, MultiPolygon):
        return list(geom.geoms)
    if hasattr(geom, 'geoms'):  # GeometryCollection
        return [polygon for part in geom.geoms for polygon in _polygons_of(part)]
    return []


def _lines_of(geom: BaseGeometry) -> list[LineString]:
    """The line strings in a line or multi-line geometry."""
    if geom is None or geom.is_empty:
        return []
    if isinstance(geom, LineString):
        return [geom]
    if isinstance(geom, MultiLineString):
        return list(geom.geoms)
    return []


def _pin_normal_at(point, pins: list[dict]):
    """The normal of the first pin whose middle sits on `point`, or None."""
    for pin in pins:
        if math.dist(pin['middle'], point) < _PIN_MATCH_TOLERANCE:
            return pin['normal']
    return None


def _end_directions(line: LineString, original: BaseGeometry, pins: list[dict]) -> list:
    """Return the direction each end of a path should leave in, pointing out of the path.

    An end that sits on one of the component's pins takes that pin's normal. Otherwise a filleted path takes the
    direction of its original, unfilleted end segment. An end with neither gets None and is left as it is.
    """
    points = list(line.coords)
    original_points = None
    if isinstance(original, LineString) and original is not line:
        original_points = list(original.coords)

    directions = []
    ends = ((points[0], points[1]), (points[-1], points[-2]))
    for index, (end, _next) in enumerate(ends):
        direction = _pin_normal_at(end, pins)
        if direction is None and original_points and len(original_points) >= 2:
            if index == 0:
                tip, inner = original_points[0], original_points[1]
            else:
                tip, inner = original_points[-1], original_points[-2]
            direction = (tip[0] - inner[0], tip[1] - inner[1])
        directions.append(direction)
    return directions


def _square_ends(line: LineString, directions: list) -> LineString:
    """Return a path centerline whose end segments run along the given end directions.

    With the directions from ``_end_directions``, a flat cap comes out square to the pin, as Metal's GDS renderer
    draws it.

    Notes
    -----
    A route whose arc reaches its end ends on an arc chord a few degrees off the pin direction. That happens for a
    fillet with ``end_straight == fillet``, or a router that draws its own arcs. A flat cap tilts with that chord, and
    against the straight end of the part it meets it leaves a wedge of ground across the gap and a crack into the
    trace. So a vertex is added half a chord back from each such end, along its direction. There the true arc lies
    within (chord/2)^2 / 2R of it, far below what the GDS grid resolves.
    """
    if not isinstance(line, LineString) or len(line.coords) < 2:
        return line
    points = [tuple(c) for c in line.coords]
    # The start is handled by working on the reversed list, so both ends are "the last point".
    for reverse, direction in ((True, directions[0]), (False, directions[1])):
        oriented = points[::-1] if reverse else points
        (ax, ay), (bx, by) = oriented[-2], oriented[-1]
        segment_length = math.hypot(bx - ax, by - ay)
        if direction is not None:
            direction_length = math.hypot(*direction)
        else:
            direction_length = 0.0
        if segment_length == 0 or direction_length == 0:
            continue
        ux, uy = direction[0] / direction_length, direction[1] / direction_length
        if abs((bx - ax) / segment_length * ux + (by - ay) / segment_length * uy - 1.0) < _SQUARE_TOLERANCE:
            continue
        oriented = oriented[:-1] + [(bx - ux * segment_length / 2.0, by - uy * segment_length / 2.0), (bx, by)]
        points = oriented[::-1] if reverse else oriented
    return LineString(points)


def _encode_polygons(geom: BaseGeometry) -> list[list[list[list[float]]]]:
    """Encode as ``[polygon][ring][point][x, y]``, where ring 0 is the exterior and the rest are holes."""
    return [
        [_round_coords(polygon.exterior.coords)] + [_round_coords(ring.coords) for ring in polygon.interiors]
        for polygon in _polygons_of(geom)
    ]


def _num(value, default: float = 0.0) -> float:
    """`value` as a float, or `default` when it is missing, not a number, or NaN."""
    try:
        number = float(value)
    except (TypeError, ValueError):
        return default
    if math.isnan(number):
        return default
    return number


def geom_from_polygons(polygons) -> BaseGeometry:
    """Decode ``[polygon][ring][point]`` into a shapely geometry, the inverse of ``encode_polygons``.

    Polygons whose exterior has fewer than 4 points are dropped.
    """
    decoded = [Polygon(rings[0], rings[1:]) for rings in polygons if rings and len(rings[0]) >= 4]
    if not decoded:
        return Polygon()
    if len(decoded) == 1:
        return decoded[0]
    return unary_union(decoded)


def encode_polygons(geom: BaseGeometry) -> list:
    """Encode a geometry's polygons as ``[polygon][ring][point][x, y]``; ring 0 is the exterior."""
    return _encode_polygons(geom)


def compute_ground(chips: list[dict], shapes: list[dict], open_ends: list[dict] | None = None,
                   units: str = 'mm') -> list[dict]:
    """Return the ground plane of every (chip, layer) that has subtract, ground or open-end geometry.

    Parameters
    ----------
    chips : list of dict
        Chips with their ``name`` and ``bounds``.
    shapes : list of dict
        Shapes as ``export_design`` makes them. Helper shapes are ignored.
    open_ends : list of dict, optional
        Open-end cutouts (``services/open_ends.py``), subtracted from the plane last.
    units : str
        The design's length unit, used to size the open-end cutouts.

    Returns
    -------
    list of dict
        ``{chip, layer, polygons}`` for each plane, in (chip order, then sorted chip and layer) order.

    Notes
    -----
    The plane is the chip rectangle minus the union of every subtracted shape, plus the metal shapes marked
    ``"ground": True`` (for example a pad extension drawn inside a qubit's cutout), clipped to the chip, minus the
    open-end cutouts.
    """
    subtracted: dict[tuple[str, int], list[BaseGeometry]] = {}
    added: dict[tuple[str, int], list[BaseGeometry]] = {}
    for shape in shapes:
        if shape['helper'] or not shape['polygons']:
            continue
        key = (shape['chip'], shape['layer'])
        if shape['subtract']:
            subtracted.setdefault(key, []).append(geom_from_polygons(shape['polygons']))
        elif shape.get('ground'):
            added.setdefault(key, []).append(geom_from_polygons(shape['polygons']))

    opened: dict[tuple[str, int], list[BaseGeometry]] = {}
    if open_ends:
        from backend.services import open_ends as oe

        um = UNIT_TO_UM.get(units or 'mm', 1e3)
        for end in open_ends:
            opened.setdefault((end['chip'], end['layer']), []).append(oe.rect(end, um))

    ground = []
    for chip in chips:
        rect = box(*chip['bounds'])
        for chip_name, layer in sorted(set(subtracted) | set(added) | set(opened)):
            if chip_name != chip['name']:
                continue
            key = (chip_name, layer)
            plane = rect.difference(unary_union(subtracted.get(key, [])))
            if added.get(key):
                plane = unary_union([plane, *added[key]]).intersection(rect)
            if opened.get(key):
                plane = plane.difference(unary_union(opened[key]))
            ground.append({'chip': chip_name, 'layer': layer, 'polygons': _encode_polygons(plane)})
    return ground


def _json_safe(value: Any) -> Any:
    """`value` with anything JSON cannot hold turned into a string.

    Component options are nested Dicts of strings and numbers, but they can hold arbitrary objects.
    """
    return json.loads(json.dumps(value, default=str))


def _chip_rect(design, chip_name: str) -> Polygon | None:
    """The chip's rectangle in design units, or None when its size cannot be read."""
    try:
        size = design.chips[chip_name]['size']
        cx = design.parse_value(size['center_x'])
        cy = design.parse_value(size['center_y'])
        sx = design.parse_value(size['size_x'])
        sy = design.parse_value(size['size_y'])
        return box(cx - sx / 2, cy - sy / 2, cx + sx / 2, cy + sy / 2)
    except Exception:
        return None


def _chip_info(design, chip_name: str) -> dict:
    """Substrate material and z extents (design units), used only as defaults for the simulation's layer stack."""
    info: dict[str, Any] = {}
    try:
        chip = design.chips[chip_name]
        info['material'] = str(chip.get('material', ''))
        size = chip['size']
        for key in ('size_z', 'sample_holder_top', 'sample_holder_bottom'):
            if key in size:
                info[key] = round(float(design.parse_value(size[key])), _COORD_DECIMALS)
    except Exception:
        pass
    # The substrate set in the Design tab (layout/engine_metal._substrate) is in mm, whatever the design's units.
    try:
        substrate = design.metadata.get('qudes_substrate')
        if isinstance(substrate, dict) and float(substrate.get('thickness_mm') or 0) > 0:
            info['design_thickness_mm'] = float(substrate['thickness_mm'])
            if substrate.get('material'):
                info['material'] = str(substrate['material'])
    except Exception:
        pass
    return info


def _pins_of(comp) -> list[dict]:
    """Pin locations (geometry only), used to place ports in the GDS-imported Ansys model."""
    pins = []
    try:
        items = comp.pins.items()
    except Exception:
        return pins
    for name, pin in items:
        try:
            pins.append({
                'name': str(name),
                'middle': [round(float(v), _COORD_DECIMALS) for v in pin['middle']],
                'normal': [round(float(v), _COORD_DECIMALS) for v in pin['normal']],
                'width': round(_num(pin.get('width')), _COORD_DECIMALS),
                'gap': round(_num(pin.get('gap')), _COORD_DECIMALS),
            })
        except Exception:
            continue
    return pins


def _row_shape(kind: str, row: dict, comp, comp_name: str, renderer, resolution: int,
               pins_by_comp: dict[str, list[dict]], shape_id: int) -> dict | None:
    """Turn one qgeometry row into a shape dict, or None when it draws nothing."""
    geom = row.get('geometry')
    if geom is None or geom.is_empty:
        return None

    width = _num(row.get('width'))
    fillet = _num(row.get('fillet'))
    centerlines = []
    if kind in ('path', 'junction') and width > 0:
        if kind == 'path' and isinstance(geom, LineString):
            # A path's end is squared to the pin it ends on.
            if comp_name not in pins_by_comp:
                pins_by_comp[comp_name] = _pins_of(comp) if comp is not None else []
            pins = pins_by_comp[comp_name]
            if fillet > 0:
                line = renderer.fillet_path({'geometry': geom, 'fillet': fillet})
            else:
                line = geom
            if isinstance(line, LineString) and len(line.coords) >= 2:
                geom = _square_ends(line, _end_directions(line, geom, pins))
            else:
                geom = line
        if kind == 'path':
            # The filleted centerline the polygon is drawn around. The Airbridges tool, the GDS import and simulation regions read it.
            # A route's 'trace' and wider 'cut' rows share it, so gap = (cut - trace) / 2.
            centerlines = [_round_coords(part.coords) for part in _lines_of(geom)]
        geom = geom.buffer(width / 2.0, cap_style='flat', join_style='mitre', quad_segs=resolution)

    layer = int(_num(row.get('layer'), 1))
    chip = str(row.get('chip') or 'main')
    subtract = bool(row.get('subtract'))
    helper = bool(row.get('helper'))

    polygons = _encode_polygons(geom)
    lines = [_round_coords(part.coords) for part in _lines_of(geom)]
    if not polygons and not lines:
        return None

    shape = {
        'id': shape_id,
        'component': comp_name,
        'element': str(row.get('name')),
        'kind': kind,
        'layer': layer,
        'chip': chip,
        'subtract': subtract,
        'helper': helper,
        'polygons': polygons,
        'lines': lines,
    }
    if centerlines:
        shape['centerlines'] = centerlines
        shape['path_width'] = width
    return shape


def _chips_of(design) -> list[dict]:
    """The design's chips whose size can be read, with bounds and layer-stack defaults."""
    chips = []
    for chip_name in design.chips.keys():
        rect = _chip_rect(design, chip_name)
        if rect is None:
            continue
        chips.append({
            'name': chip_name,
            'bounds': [round(v, _COORD_DECIMALS) for v in rect.bounds],
            **_chip_info(design, chip_name),
        })
    return chips


def _components_of(design, shape_counts: dict[str, int]) -> list[dict]:
    """The design's components with options and pins, sorted by name without case."""
    components = []
    for comp in design._components.values():
        components.append({
            'name': comp.name,
            'id': comp.id,
            'class_name': type(comp).__name__,
            'module': type(comp).__module__,
            'shape_count': shape_counts.get(comp.name, 0),
            'options': _json_safe(comp.options),
            'pins': _pins_of(comp),
        })
    components.sort(key=lambda c: c['name'].lower())
    return components


def _point_bounds(points) -> list:
    xs = [p[0] for p in points]
    ys = [p[1] for p in points]
    return [min(xs), min(ys), max(xs), max(ys)]


def _overall_bounds(chips: list[dict], shapes: list[dict]) -> list:
    """The bounding box of every chip, polygon exterior and line."""
    all_bounds = [c['bounds'] for c in chips]
    for shape in shapes:
        for polygon in shape['polygons']:
            all_bounds.append(_point_bounds(polygon[0]))
        for line in shape['lines']:
            all_bounds.append(_point_bounds(line))
    if not all_bounds:
        return list(_EMPTY_BOUNDS)
    return [min(b[0] for b in all_bounds), min(b[1] for b in all_bounds),
            max(b[2] for b in all_bounds), max(b[3] for b in all_bounds)]


def export_design(design, resolution: int = 16) -> dict:
    """Export a built QDesign as the JSON the Design tab draws.

    Parameters
    ----------
    design : QDesign
        The built Qiskit Metal design.
    resolution : int
        Segments per quarter circle for fillets and buffered paths.

    Returns
    -------
    dict
        The design's class, name, units, bounds, chips, layers, components, shapes, ground planes and variables, plus
        ``foundry`` when the design names one, ``gds_grid_um`` when it sets a GDS grid other than 1 nm, and
        ``jj_circuits`` and ``jj_circuit_notes`` when it has junction components.
    """
    from qiskit_metal.renderers.renderer_mpl.mpl_renderer import QMplRenderer

    # A headless renderer, used only for its fillet_path() so fillets come out identical to Metal's own rendering.
    renderer = QMplRenderer(design)
    renderer.options['resolution'] = str(resolution)

    comp_by_id = dict(design._components.items())

    shapes: list[dict] = []
    shape_counts: dict[str, int] = {}
    pins_by_comp: dict[str, list[dict]] = {}
    # The junctions of junction connections (metal_junction.py). Their rows in the junction table are drawn metal,
    # unlike the junction lines of Metal's own qubits (rect_jj), which only mark where a junction goes.
    connection_junctions = set(((getattr(design, 'metadata', None) or {}).get('qudes_junctions') or {}).keys())

    for kind, table in design.qgeometry.tables.items():
        if table is None or len(table) == 0:
            continue
        for row in table.to_dict('records'):
            comp = comp_by_id.get(row.get('component'))
            if comp is not None:
                comp_name = comp.name
            else:
                comp_name = str(row.get('component'))
            shape = _row_shape(kind, row, comp, comp_name, renderer, resolution, pins_by_comp, len(shapes))
            if shape is None:
                continue
            if kind == 'junction' and comp_name in connection_junctions:
                shape['junction_metal'] = True
            shapes.append(shape)
            shape_counts[comp_name] = shape_counts.get(comp_name, 0) + 1

    chips = _chips_of(design)

    from backend.services import etch_bias

    # The etch bias changes the shapes, so it goes before the ground plane is computed from them.
    metadata = getattr(design, 'metadata', None) or {}
    etch_bias.apply(shapes, etch_bias.bias_mm(metadata.get('qudes_etch_bias_um')))
    ground = compute_ground(chips, shapes)

    components = _components_of(design, shape_counts)

    export = {
        'design_class': type(design).__name__,
        'design_name': getattr(design, 'name', None),
        'units': design.get_units(),
        'bounds': _overall_bounds(chips, shapes),
        'chips': chips,
        'layers': sorted({s['layer'] for s in shapes}),
        'components': components,
        'shapes': shapes,
        'ground': ground,
        'variables': _json_safe(design.variables),
    }
    # The foundry it is made for, when the design says. None named means no foundry.
    if (getattr(design, 'metadata', None) or {}).get('qudes_foundry'):
        export['foundry'] = str(design.metadata['qudes_foundry'])
    # The GDS grid, when the design sets one other than the default 1 nm (gds_grid.py).
    from backend.services import gds_grid

    gds_grid.stamp(export, metadata.get(gds_grid.METADATA_KEY))
    _add_junction_circuits(export, design)
    return export


def _add_junction_circuits(out: dict, design) -> None:
    """Add the design's junctions to `out` as junction circuits for the Simulate page (``jj_design_import.py``).

    They are its JunctionCircuit components and its junction connections, which metal_junction.py drew and kept in the
    design's metadata. A problem there never stops the export; it becomes a note instead.
    """
    meta = getattr(design, 'metadata', None) or {}
    records = meta.get('qudes_junctions') or {}
    leads = meta.get('qudes_junction_leads') or {}
    if not records and not any(c['class_name'] == 'JunctionCircuit' for c in out['components']):
        return
    from backend.services import jj_design_import

    def parse(value):
        return float(design.parse_value(value))

    try:
        circuits, notes = jj_design_import.from_components(out, parse, records=dict(records), leads=dict(leads))
    except Exception as exc:  # noqa: BLE001 - the geometry export must not fail over the circuits
        circuits, notes = [], [f'Junction circuits not read: {exc}']
    if circuits:
        out['jj_circuits'] = circuits
    if notes:
        out['jj_circuit_notes'] = notes
