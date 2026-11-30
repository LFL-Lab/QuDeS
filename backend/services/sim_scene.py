"""The 3D model a build makes, for the Simulate page's 3D view.

The scene holds the substrate, the vacuum box, the metal of each imported layer at its height, and the ports: wave
ports standing on the box's faces and lumped ports lying on the metal. The placement is the same as in ansys_build.
The substrate top is at z = 0, and the box margins and heights are those of the Model & GDS tab. A wave port is
centered on its metal's mid-height, or starts at its bottom z, and is clipped to the box. Everything is in um, in the
design's frame. The build only shifts the model to center it on the origin.
"""
from __future__ import annotations

from shapely.geometry import box as _box
from shapely.ops import unary_union

from backend.services import sim_thickness, stack_sim
from backend.services.geometry_export import UNIT_TO_UM, encode_polygons, geom_from_polygons
from backend.services.mesh.spec import margins_um

DEFAULT_VACUUM_UM = 1000.0  # vacuum above and below when the model does not set it
SIMPLIFY_UM = 0.05  # metal outline simplification: plenty for a picture, and it keeps the scene light
_AXIS_ALIGNED = 1e-9  # a normal component below this is zero


class SceneError(ValueError):
    """The design cannot be shown as a scene."""


def _num(v, default: float = 0.0) -> float:
    """``v`` as a float, or ``default`` when it is not a number."""
    try:
        return float(v)
    except (TypeError, ValueError):
        return default


def _layer_z(row: dict) -> tuple[float, float, bool]:
    """``(bottom, top, solid)`` of a metal layer, in um above the substrate's top.

    A 3D solid rises from its elevation by its thickness, which is the user's (``build()`` refuses a blank one first).
    A 2D sheet lies flat at its elevation. See ``ansys_build.layer_solid`` and ``layer_thickness_um``.
    """
    z = _num(row.get('elevation'))
    thickness_um = (sim_thickness.layer_nm(row) or 0.0) / 1000.0
    solid = (row.get('model') or 'solid') == 'solid' and thickness_um > 0
    if solid:
        return z, z + thickness_um, True
    return z, z, False


def _scaled(geom, s: float):
    """``geom`` scaled by ``s`` about the origin."""
    from shapely.affinity import scale

    return scale(geom, s, s, origin=(0, 0))


def _box_of(item: dict) -> list:
    """``[x0, y0, z0, x1, y1, z1]`` of a stack item with ``rect_um``, ``z0_um`` and ``z1_um``."""
    return [*item['rect_um'][:2], item['z0_um'], *item['rect_um'][2:], item['z1_um']]


def _post(item: dict) -> dict:
    """A bump or hard stop as the scene shows it."""
    return {'id': item['id'], 'shape': item['shape'], 'center': item['center_um'], 'size': item['size_um'],
            'z0': item['z0_um'], 'z1': item['z1_um']}


def _stack_extra(design: dict, model: dict, s: float) -> dict:
    """The parts only a chip stack has: substrates, bumps, hard stops and gap fills."""
    substrates = [{'chip': chip['chip'], 'label': chip['label'], 'material': chip['material'],
                   'flipped': chip['flipped'], 'box': _box_of(chip)} for chip in model['stack_substrates']]
    return {
        'substrates': substrates,
        'bumps': [_post(bump) for bump in stack_sim.bumps(design, model, s)],
        'hardstops': [_post(stop) for stop in stack_sim.hardstops(design, model, s)],
        'gap_fills': [_box_of(fill) for fill in stack_sim.gap_fills(design, model, s)],
    }


def _vacuum_box(model: dict, outline: tuple, z_lo: float, z_hi: float) -> list:
    """The vacuum box around the outline. The x and y margins fall back to ``margin_xy`` (one margin for both)."""
    x0, y0, x1, y1 = outline
    margin_x, margin_y = margins_um(model)
    return [x0 - margin_x, y0 - margin_y, z_lo - _num(model.get('vacuum_below'), DEFAULT_VACUUM_UM),
            x1 + margin_x, y1 + margin_y, z_hi + _num(model.get('vacuum_above'), DEFAULT_VACUUM_UM)]


def _geometry_by_layer(design: dict) -> dict[int, list]:
    """The metal geometries of each layer: shapes (no cutouts, helpers or junctions) and ground."""
    by_layer: dict[int, list] = {}
    for shape in design.get('shapes') or []:
        if shape.get('subtract') or shape.get('helper') or shape.get('kind') == 'junction' or not shape.get('polygons'):
            continue
        by_layer.setdefault(int(shape['layer']), []).append(geom_from_polygons(shape['polygons']))
    for ground in design.get('ground') or []:
        by_layer.setdefault(int(ground['layer']), []).append(geom_from_polygons(ground['polygons']))
    return by_layer


def _wave_port(port: dict, box: list, z_bottom: float, z_top: float, s: float) -> dict:
    """A wave port's rectangle on the box face its normal points away from, clipped to the box in z."""
    center_x, center_y = (v * s for v in port['center'])
    normal_x, normal_y = port['normal']
    width, height = _num(port.get('width_um')), _num(port.get('height_um'))
    port_z0 = port.get('z0_um')
    if port_z0 is not None:
        low, high = max(box[2], float(port_z0)), min(box[5], float(port_z0) + height)
    else:
        z_mid = (z_bottom + z_top) / 2
        low, high = max(box[2], z_mid - height / 2), min(box[5], z_mid + height / 2)
    if abs(normal_y) < _AXIS_ALIGNED:  # on an x face of the box, in the y-z plane
        face_x = box[0] if normal_x > 0 else box[3]
        corners = [[face_x, center_y - width / 2, low], [face_x, center_y + width / 2, low],
                   [face_x, center_y + width / 2, high], [face_x, center_y - width / 2, high]]
    else:  # on a y face, in the z-x plane
        face_y = box[1] if normal_y > 0 else box[4]
        corners = [[center_x - width / 2, face_y, low], [center_x + width / 2, face_y, low],
                   [center_x + width / 2, face_y, high], [center_x - width / 2, face_y, high]]
    return {'name': port['name'], 'kind': 'wave', 'corners': corners, 'error': port.get('error')}


def _ports(design: dict, rows: list, box: list | None, s: float) -> list:
    """The scene's wave and lumped ports."""
    z_of = {int(row['layer']): _layer_z(row) for row in rows}
    # A flipped chip's metal faces down, so its exposed face is its underside.
    facing_down = {int(row['layer']) for row in rows if row.get('down')}
    ports = []
    for port in design.get('ports') or []:
        layer = int(port.get('layer') or 0)
        z_bottom, z_top, _solid = z_of.get(layer, (0.0, 0.0, False))
        if port.get('kind') == 'wave':
            if box is None:
                ports.append({'name': port['name'], 'kind': 'wave', 'corners': [], 'error': 'Needs the vacuum box.'})
                continue
            ports.append(_wave_port(port, box, z_bottom, z_top, s))
        elif port.get('polygon'):
            points = port['polygon'][0][:4]
            z_face = z_bottom if layer in facing_down else z_top
            ports.append({'name': port['name'], 'kind': 'lumped', 'corners': [[x * s, y * s, z_face] for x, y in points],
                          'error': port.get('error')})
    return ports


def build(design: dict, model: dict) -> dict:
    """The scene of a build, in um.

    Parameters
    ----------
    design : dict
        The design document.
    model : dict
        The Model & GDS settings.

    Returns
    -------
    dict
        ``{'units', 'substrate': [x0, y0, z0, x1, y1, z1], 'box': [...] | None, 'layers': [{layer, name, z0, z1,
        solid, material, polygons}], 'ports': [{name, kind, corners: [[x, y, z] x 4], error}], 'bounds': [lo, hi]}``.

    Raises
    ------
    SceneError
        When the units are not supported or the design has no chip outline.

    Notes
    -----
    A chip stack (stack_sim.py) also has 'substrates' (one box per chip: ``{chip, label, material, flipped, box}``),
    'bumps' (``{id, shape, center, size, z0, z1}``), 'hardstops' (the same, for silicon posts when a region keeps
    them) and 'gap_fills' (boxes). 'substrate' is then the bottom chip's, the box surrounds the whole stack, and each
    layer sits at its chip's height, with its underbumps when the model says so (``stack_sim.with_underbumps``).
    """
    # The substrate's, the UBM's and the 3D-solid layers' thicknesses are the user's, so there is nothing to draw
    # while one is blank.
    try:
        design, model = stack_sim.with_underbumps(design, model)
        sim_thickness.require(model, design)
    except ValueError as exc:
        raise SceneError(str(exc)) from exc
    s = UNIT_TO_UM.get(design.get('units') or 'mm')
    if s is None:
        raise SceneError(f"Unsupported design units: {design.get('units')!r}")
    chips = design.get('chips') or []
    bounds = chips[0]['bounds'] if chips else design.get('bounds')
    if not bounds:
        raise SceneError('The design has no chip outline.')
    x0, y0, x1, y1 = (v * s for v in bounds)
    substrate_um = sim_thickness.substrate_um(model) or 0.0  # a stack's chips have their own (below)
    substrate = [x0, y0, -substrate_um, x1, y1, 0.0]
    z_lo, z_hi = -substrate_um, 0.0
    extra = {}
    if stack_sim.is_stack(design):
        model = stack_sim.resolve_model(model, design)
        extra = _stack_extra(design, model, s)
        substrate = extra['substrates'][0]['box']
        x0, y0, x1, y1 = stack_sim.outline_um(design, s)
        z_lo, z_hi = stack_sim.z_range_um(design)
    box = None
    if model.get('include_vacuum_box') is not False:
        box = _vacuum_box(model, (x0, y0, x1, y1), z_lo, z_hi)

    rows = [row for row in model.get('layers') or [] if row.get('include', True)]
    by_layer = _geometry_by_layer(design)
    layers = []
    for row in rows:
        geoms = by_layer.get(int(row['layer']))
        if not geoms:
            continue
        z0, z1, solid = _layer_z(row)
        metal = _scaled(unary_union(geoms), s).intersection(_box(x0, y0, x1, y1)).simplify(SIMPLIFY_UM)
        layers.append({'layer': int(row['layer']), 'name': row.get('name') or f"metal_L{row['layer']}", 'z0': z0,
                       'z1': z1, 'solid': solid, 'material': row.get('material') or 'pec',
                       'polygons': encode_polygons(metal)})
    ports = _ports(design, rows, box, s)

    outer = box or [x0, y0, z_lo, x1, y1, z_hi]
    heights = [outer[2], outer[5]] + [z for layer in layers for z in (layer['z0'], layer['z1'])]
    return {'units': 'um', 'substrate': substrate, 'box': box, 'layers': layers, 'ports': ports,
            'bounds': [[outer[0], outer[1], min(heights)], [outer[3], outer[4], max(heights)]], **extra}
