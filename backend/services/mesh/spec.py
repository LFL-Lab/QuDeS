"""Turn a design and its settings into the mesh spec, the JSON-able dict the initial mesh is made from.

The Mesh page makes the initial mesh of the loaded design with Meshwell (``mesher.py``), and Palace takes that mesh file
as its input. Nothing here depends on a Palace problem type or on which conductors a solver treats as terminals. The
spec holds only the geometry and the mesh settings:

``layers``
    The imported GDS layers (Model & GDS tab).
``substrate``
    Its material and thickness.
``domain``
    The vacuum box as the Ansys build draws it (``ansys_build.draw_substrate_and_box`` and ``draw_stack``). That is the
    chip box (the stack's outline) in the GDS's coordinates, its z range from the substrate bottom to the chip top,
    the Model & GDS tab's lateral margins and the vacuum below and above. It also holds the metal's bounding box, which
    is the chip size the sizing uses.
``nets``
    Every connected metal body of the GDS. Bodies with ground-plane metal are under ``ground``, every other body is
    under ``signals`` with a readable name made from the components whose metal forms it. These names become the
    mesh's conductor groups (``conductor_<name>``, ``conductor_ground``).
``mesh``
    The automatic sizing: elements across the gap or trace at each metal edge, the growth away from the edges, a floor
    and a cap. Then the wavelength limit (solution frequency, elements per wavelength). The Simulate page's fine-mesh
    rules appear as refinement regions only when 'Use the fine-mesh rules' is on.

The mesh tab of the settings holds the mesh settings and the Model & GDS tab the geometry. Palace's manifest is this
spec plus what the solver needs (``palace/manifest.py``).
"""
from __future__ import annotations

import hashlib
import json
import re

from backend.services import gds_export, sim_thickness, stack_sim
from backend.services.geometry_export import um_per_unit
from backend.services.layout.stack import BUMP_VERTICES

SPEC_VERSION = 1
GDS_NAME = 'design.gds'

# The Mesh page's settings with their defaults (settings tab 'mesh').
MESH_DEFAULTS = {
    'edge_cells': 4.0,          # elements across the gap or trace next to a metal edge: size there is local width / this
    'growth': 0.3,              # away from an edge the element size grows by this per unit of distance
    'mesh_min_um': None,        # no element smaller (a floor for very narrow features); None means 0.2 um
    'mesh_max_um': None,        # no element larger; None means only the wavelength limit (or the chip size without one)
    'use_mesh_rules': False,    # the Simulate page's fine-mesh rules (lengths, bands, gaps) also refine the mesh
    'freq_ghz': 10.0,           # solution frequency, which sets the wavelength the element size is held to
    'per_wavelength': 3.0,      # at least this many elements per wavelength in each material; None means no limit
}

# Default of the Model & GDS tab's vacuum above and below, in um.
_DEFAULT_VACUUM_UM = 1000.0
# Longest readable net name, in characters.
_NET_NAME_MAX = 48
# A wave port further than this from the box face is refused, in um.
_WAVE_PORT_FACE_TOLERANCE_UM = 1e-3


class MeshSpecError(ValueError):
    """The design or the settings cannot be meshed, with a message for the user."""


def _num(v, default):
    """``v`` as a float, or ``default`` when it is missing, blank or not a number."""
    try:
        return float(v) if v not in (None, '') else default
    except (TypeError, ValueError):
        return default


def safe_name(text: str) -> str:
    """The text with every run of characters other than letters, digits and underscores turned into one underscore."""
    return re.sub(r'[^A-Za-z0-9_]+', '_', str(text)).strip('_')


# Wavelength fields where a blank value turns the limit off instead of keeping the default.
BLANK_IS_OFF = ('freq_ghz', 'per_wavelength')


def mesh_settings(settings: dict) -> dict:
    """The mesh tab with its defaults.

    A field the settings do not have takes its default. A blank one (null) keeps the default too, except the
    wavelength fields in ``BLANK_IS_OFF``, where blank turns the limit off.
    """
    given = {}
    for key, value in (settings.get('mesh') or {}).items():
        if value is not None or key in BLANK_IS_OFF:
            given[key] = value
    return {**MESH_DEFAULTS, **given}


def layer_stack(model: dict, design_layers: list[int]) -> list[dict]:
    """The imported GDS layers.

    Parameters
    ----------
    model : dict
        The Model & GDS tab. Its ``layers`` rows give each layer's name, elevation (um), thickness (nm), model and
        material.
    design_layers : list of int
        The GDS layers the design has.

    Returns
    -------
    list of dict
        ``{layer, name, elevation_um, thickness_um, sheet, material}`` per included layer. A layer without a row is a
        zero-thickness sheet on the substrate.
    """
    rows = {int(row['layer']): row for row in model.get('layers') or [] if isinstance(row, dict) and 'layer' in row}
    stack = []
    for layer in design_layers:
        row = rows.get(int(layer), {})
        if row.get('include') is False:
            continue
        thickness_nm = _num(row.get('thickness'), 0.0)
        sheet = row.get('model') == 'sheet' or thickness_nm <= 0
        stack.append({'layer': int(layer), 'name': safe_name(row.get('name') or f'metal_L{layer}'),
                      'elevation_um': _num(row.get('elevation'), 0.0),
                      'thickness_um': 0.0 if sheet else thickness_nm / 1000.0, 'sheet': sheet,
                      'material': row.get('material') or 'pec'})
    return stack


def substrate(model: dict) -> dict:
    """The substrate's material, thickness (um), permittivity and loss tangent from the Model & GDS tab."""
    material = model.get('substrate_material') or 'silicon'
    permittivity, loss_tangent = stack_sim.SUBSTRATE_DEFAULTS.get(material, (11.45, 0.0))
    return {'material': material,
            # None while not set, which build() refuses for a single chip.
            'thickness_um': sim_thickness.substrate_um(model),
            'permittivity': _num(model.get('substrate_permittivity'), permittivity),
            'loss_tangent': _num(model.get('substrate_loss_tangent'), loss_tangent)}


def _unique_net_name(body: dict, layer: int, k: int, used: set[str]) -> str:
    """A readable name for a signal body that no other net has yet. Adds it to ``used``."""
    name = safe_name('_'.join(body['components']))[:_NET_NAME_MAX] or f'net_L{layer}_{k}'
    base, n = name, 2
    while name in used:
        name, n = f'{base}_{n}', n + 1
    used.add(name)
    return name


def nets_from_bodies(bodies: dict[int, list[dict]], used_layers: set[int]) -> dict:
    """Sort the metal bodies of the GDS into the ground net and named signal nets.

    Parameters
    ----------
    bodies : dict
        GDS layer -> its connected metal bodies (``gds_export``).
    used_layers : set of int
        The imported layers. Bodies on other layers are skipped.

    Returns
    -------
    dict
        ``{'ground': [body], 'signals': [{'name', 'layer', 'bbox_um', 'area_um2', 'components'}]}``. Every ground body
        is listed, since they all share the ground potential. The other bodies get unique readable names.

    Notes
    -----
    A body lying on a signal body (a stack's underbump, ``on`` in ``gds_export._join_below``) is part of that net and
    is listed in its ``also``. The layer below always comes first because layers are visited in increasing order.
    """
    ground, signals, used = [], [], {'ground'}
    net_of: dict[tuple[int, int], dict] = {}
    for layer in sorted(bodies):
        if layer not in used_layers:
            continue
        for k, body in enumerate(bodies[layer]):
            ref = {'layer': layer, 'bbox_um': body['bbox_um'], 'area_um2': body['area_um2']}
            if body.get('mesh_um'):  # a fine-mesh rule covers this whole body
                ref['mesh_um'] = float(body['mesh_um'])
            if body['is_ground']:
                ground.append(ref)
                continue
            under = net_of.get(tuple(body['on'])) if body.get('on') else None
            if under is not None:
                under.setdefault('also', []).append({'layer': layer, 'bbox_um': body['bbox_um']})
                continue
            name = _unique_net_name(body, layer, k, used)
            signals.append({'name': name, 'components': body['components'], **ref})
            net_of[(layer, k)] = signals[-1]
    return {'ground': ground, 'signals': signals}


def _ring(coords) -> list[list[float]]:
    """A closed coordinate ring as [x, y] pairs rounded to 0.1 nm, without the repeated last point."""
    return [[round(float(x), 4), round(float(y), 4)] for x, y in coords][:-1]


def _polygon(poly) -> dict:
    return {'exterior': _ring(poly.exterior.coords), 'holes': [_ring(h.coords) for h in poly.interiors]}


def mesh_rules(summary: dict) -> list[dict]:
    """The Simulate page's fine-mesh rules as refinement regions of the mesh.

    Parameters
    ----------
    summary : dict
        The GDS export summary, with ``mesh_bands``, ``mesh_regions`` and ``mesh_gaps`` per layer.

    Returns
    -------
    list of dict
        ``{'kind': 'region' | 'band' | 'gap', 'layer', 'mesh_um', 'rule', 'polygon': {'exterior', 'holes'}}`` in the
        GDS's coordinates (um).

    Notes
    -----
    A region is the part of a conductor body that has its own element length, such as a launch pad on its CPW. A band
    is a strip of the ground plane; a gradient gives one entry per division, finest next to the structure. A gap is the
    empty substrate in a cutout. Whole-body lengths are on the nets (``mesh_um``). Port rules do not apply because they
    are Ansys ports.
    """
    rules = []
    for kind, key in (('band', 'mesh_bands'), ('region', 'mesh_regions'), ('gap', 'mesh_gaps')):
        for layer, items in sorted((summary.get(key) or {}).items()):
            for item in items:
                if not item.get('mesh_um') or item['polygon'].is_empty or item['polygon'].geom_type != 'Polygon':
                    continue
                rules.append({'kind': kind, 'layer': int(layer), 'mesh_um': float(item['mesh_um']),
                              'rule': str(item.get('rule') or ''), 'polygon': _polygon(item['polygon'])})
    return rules


def signature(spec: dict) -> str:
    """A short hash of what the mesh depends on. A mesh made for one spec belongs to any spec with the same signature."""
    keep = {key: spec.get(key) for key in ('layers', 'substrate', 'nets', 'domain')}
    # Only in the specs that have them, so a design without a stack, ports or GDS grid keeps its signature.
    for key in ('stack', 'ports', 'grid_um'):
        if spec.get(key):
            keep[key] = spec[key]
    # 'prebuilt' is a bundle's mark, not part of the mesh.
    keep['mesh'] = {key: value for key, value in (spec.get('mesh') or {}).items() if key != 'prebuilt'}
    return hashlib.sha256(json.dumps(keep, sort_keys=True).encode()).hexdigest()[:16]


def _positive_or_none(value):
    """The value when it is a positive number, else None (the limit is off)."""
    if value and value > 0:
        return value
    return None


def _metal_bounds(nets: list[dict]) -> list[float]:
    """The bounding box [x0, y0, x1, y1] of the nets' bounding boxes."""
    xs = [value for net in nets for value in (net['bbox_um'][0], net['bbox_um'][2])]
    ys = [value for net in nets for value in (net['bbox_um'][1], net['bbox_um'][3])]
    return [min(xs), min(ys), max(xs), max(ys)]


def build(design: dict, settings: dict, gds_path: str) -> tuple[dict, dict]:
    """Write the design's GDS and return its mesh spec.

    Parameters
    ----------
    design : dict
        The loaded design.
    settings : dict
        All settings tabs; ``model`` is the Model & GDS tab and ``mesh`` the mesh tab.
    gds_path : str
        Where to write the GDS.

    Returns
    -------
    tuple
        (spec, the GDS export summary).

    Raises
    ------
    MeshSpecError
        When the GDS cannot be written or the settings cannot be meshed.
    """
    model = settings.get('model') or {}
    # Adds a stack's underbump metal when the model asks for it.
    design, model = stack_sim.with_underbumps(design, model)
    # The substrate's and the 3D-solid layers' thicknesses are the user's, so the spec is refused while one is blank.
    try:
        sim_thickness.require(model, design)
    except sim_thickness.MissingThickness as exc:
        raise MeshSpecError(str(exc)) from exc
    tab = mesh_settings(settings)
    try:
        summary = gds_export.write_gds(design, model, gds_path)
    except gds_export.GdsExportError as exc:
        raise MeshSpecError(str(exc)) from exc
    if model.get('include_vacuum_box') is False:
        raise MeshSpecError("The mesh needs the vacuum box (the air around the chip): tick 'Include vacuum box' on the "
                            'Model & GDS tab.')
    layers = layer_stack(model, [int(k) for k in summary['layers']])
    if not layers:
        raise MeshSpecError('No GDS layer is imported: tick Import for at least one layer (Model & GDS tab).')
    nets = nets_from_bodies(summary['bodies'], {row['layer'] for row in layers})
    use_rules = bool(tab.get('use_mesh_rules'))
    if not use_rules:
        # A rule on a whole body is a fine-mesh rule too.
        for net in nets['signals'] + nets['ground']:
            net.pop('mesh_um', None)
    every_net = nets['signals'] + nets['ground']
    if not every_net:
        raise MeshSpecError('The imported layers hold no metal.')
    per_wavelength = _num(tab.get('per_wavelength'), None)
    freq_ghz = _num(tab.get('freq_ghz'), None)
    spec = {
        'version': SPEC_VERSION, 'name': safe_name(model.get('project_name') or 'design'),
        'gds': GDS_NAME, 'top_cell': summary['top_cell'], 'units': 'um',
        # The GDS database unit, which the mesher cuts the metal and the mesh rules on (the design's GDS grid).
        'grid_um': summary['grid_um'][-1],
        'layers': layers, 'substrate': substrate(model),
        'domain': {'metal_bounds_um': _metal_bounds(every_net),
                   **domain_of(design, model, summary, None)},
        'nets': nets,
        'mesh': {'min_um': _num(tab.get('mesh_min_um'), None), 'max_um': _num(tab.get('mesh_max_um'), None),
                 'edge_cells': _num(tab.get('edge_cells'), MESH_DEFAULTS['edge_cells']),
                 'growth': _num(tab.get('growth'), MESH_DEFAULTS['growth']),
                 'freq_ghz': _positive_or_none(freq_ghz),
                 'per_wavelength': _positive_or_none(per_wavelength),
                 'rules': mesh_rules(summary) if use_rules else []},
    }
    found_ports = port_entries(design, summary, spec['layers'], model)
    if found_ports:
        spec['ports'] = found_ports
    stack = stack_sim.mesh_stack(design, model)
    if stack:
        spec.update(stack_spec(stack, summary, layers, model))
        spec['domain']['metal_bounds_um'] = _union_bounds(spec['domain']['metal_bounds_um'], stack, summary)
        spec['domain'].update(domain_of(design, model, summary, stack))
        if found_ports:
            # Their heights follow the stack's layers.
            spec['ports'] = port_entries(design, summary, spec['layers'], model)
    check_wave_ports(spec)
    return spec, summary


def margins_um(model: dict) -> list[float]:
    """The Model & GDS tab's lateral margins [x, y] in um, as the Ansys build reads them.

    ``margin_x`` and ``margin_y`` win. Without them ``margin_xy`` (one margin for both) applies, else 0.
    A blank value counts as missing here.
    """
    both_axes = _num(model.get('margin_xy'), 0.0)
    return [_num(model.get('margin_x'), both_axes), _num(model.get('margin_y'), both_axes)]


def domain_of(design: dict, model: dict, summary: dict, stack: dict | None) -> dict:
    """The vacuum box's inputs, exactly as the Ansys build takes them.

    Coordinates are um in the GDS's frame: the design shifted by the export's ``offset_um``, as AEDT imports it.

    Returns
    -------
    dict
        ``chip_bounds_um``
            The substrate's footprint. That is the first chip's bounds, or the design's without chips
            (``Builder.chip_box_um``). For a stack it is the outline around every chip (``stack_sim.outline_um``,
            ``Builder.draw_stack``).
        ``z_range_um``
            [substrate bottom, chip top], which is [-substrate thickness, 0] with the chip's top surface at z = 0. For
            a stack it is the lowest chip bottom and the highest chip top (``stack_sim.z_range_um``).
        ``margin_um``
            The lateral margins [x, y] (``margins_um``).
        ``vacuum_below_um``, ``vacuum_above_um``
            Vacuum below the substrate bottom and above the top.

    Notes
    -----
    The box is the chip box grown by the margins, from ``z_range[0] - below`` to ``z_range[1] + above``
    (``mesher.vacuum_box``).
    """
    offset = summary.get('offset_um') or (0.0, 0.0)
    if stack:
        chip = _shift(stack['outline_um'], offset)
        z_range = [float(v) for v in stack['z_range_um']]
    else:
        chips = design.get('chips') or []
        bounds = chips[0]['bounds'] if chips else design['bounds']
        scale = um_per_unit(design)
        chip = _shift([v * scale for v in bounds], offset)
        # A single chip's thickness is set, because the build refuses it blank.
        z_range = [-(substrate(model)['thickness_um'] or 0.0), 0.0]
    return {'chip_bounds_um': chip, 'z_range_um': [round(v, 6) for v in z_range], 'margin_um': margins_um(model),
            'vacuum_above_um': _num(model.get('vacuum_above'), _DEFAULT_VACUUM_UM),
            'vacuum_below_um': _num(model.get('vacuum_below'), _DEFAULT_VACUUM_UM)}


def _shift(rect, off):
    """The rectangle [x0, y0, x1, y1] moved by the offset (dx, dy) and rounded to 1 pm."""
    return [round(rect[0] + off[0], 6), round(rect[1] + off[1], 6), round(rect[2] + off[0], 6),
            round(rect[3] + off[1], 6)]


def _union_bounds(bounds, stack: dict, summary: dict) -> list[float]:
    """The metal's bounds grown to every chip of the stack (GDS coordinates), which is the chip size of the sizing."""
    outline = _shift(stack['outline_um'], summary.get('offset_um') or (0.0, 0.0))
    return [min(bounds[0], outline[0]), min(bounds[1], outline[1]), max(bounds[2], outline[2]),
            max(bounds[3], outline[3])]


def _substrate_blocks(stack: dict, offset) -> list[dict]:
    """One block per chip substrate, bottom chip first and named 'substrate'."""
    blocks = []
    for chip in sorted(stack['substrates'], key=lambda c: c['index']):
        if not chip.get('rect_um'):
            raise MeshSpecError(f"Chip {chip['label']} of the stack has no outline.")
        name = 'substrate' if chip['index'] == 0 else f"substrate_{safe_name(chip['chip'])}"
        blocks.append({'name': name, 'z_um': [chip['z0_um'], chip['z1_um']],
                       'footprint_um': _shift(chip['rect_um'], offset),
                       'permittivity': float(chip['permittivity']), 'loss_tangent': float(chip['loss_tangent']),
                       'material': chip['material'], 'chip': chip['chip']})
    return blocks


def _hardstop_blocks(stack: dict, offset) -> list[dict]:
    """One block per silicon hardstop post."""
    hardstops = stack.get('hardstops') or []
    if not hardstops:
        return []
    blocks = []
    for hardstop in hardstops:
        center = [hardstop['center_um'][0] + offset[0], hardstop['center_um'][1] + offset[1]]
        poly = bump_polygon({**hardstop, 'center_um': center})
        blocks.append({'name': f"hardstop_{safe_name(str(hardstop['id']))}",
                       'z_um': [hardstop['z0_um'], hardstop['z1_um']],
                       'footprint_um': {'exterior': [list(p) for p in poly.exterior.coords], 'holes': []},
                       'permittivity': float(hardstop['permittivity']),
                       'loss_tangent': float(hardstop['loss_tangent']),
                       'material': hardstop['material'], 'chip': None})
    return blocks


# The Mesh page meshes one chip with Meshwell. mesher.STACK_REFUSED has the same words, because mesher.py runs without
# this module.
STACK_REFUSED = ('A chip stack cannot be meshed here: the Meshwell mesher meshes one chip. Simulate the stack with Ansys, '
                 'or load one chip of it.')

# A round bump or hardstop is drawn as this regular polygon, its diameter the size. The count is layout/stack's.
BUMP_SIDES = BUMP_VERTICES


def bump_polygon(b: dict):
    """A bump's or hardstop's footprint (um): a square of its size, or a regular BUMP_SIDES-gon of that diameter."""
    import math

    import shapely

    x, y = (float(v) for v in b['center_um'])
    r = float(b['size_um']) / 2.0
    if (b.get('shape') or 'round') == 'square':
        return shapely.box(x - r, y - r, x + r, y + r)
    return shapely.Polygon([(x + r * math.cos(2 * math.pi * k / BUMP_SIDES), y + r * math.sin(2 * math.pi * k / BUMP_SIDES))
                            for k in range(BUMP_SIDES)])


def stack_spec(stack: dict, summary: dict, layers: list[dict], model: dict) -> dict:
    """A chip stack's part of the spec, from ``stack_sim.mesh_stack`` moved into the GDS's coordinates.

    Returns
    -------
    dict
        ``layers``
            The imported layers at their absolute heights. ``elevation_um`` is where the metal starts in z, with z = 0
            at the bottom chip's face. ``chip`` names its chip and ``down`` marks a face-down chip, whose metal hangs
            below its face.
        ``substrate``
            The bottom chip's substrate (Palace's 'substrate'), with the chip's thickness.
        ``stack``
            ``{'blocks', 'bumps'}``. The blocks are each chip's substrate ('substrate' for the bottom chip,
            'substrate_<chip>' above), the hardstops and each dielectric gap fill ('gap_fill_<k>'). The bumps are
            metal posts.

    Raises
    ------
    MeshSpecError
        When no layer of the stack is imported or a chip has no outline.

    Notes
    -----
    The Mesh page does not mesh a stack (``mesher.STACK_REFUSED``). The spec still describes it, for its signature and
    the Palace manifest.
    """
    offset = summary.get('offset_um') or (0.0, 0.0)
    wanted = {row['layer'] for row in layers}
    rows = [{'layer': int(r['layer']), 'name': safe_name(r['name']), 'elevation_um': float(r['elevation_um']),
             'thickness_um': float(r['thickness_um']), 'sheet': bool(r['sheet']), 'material': r['material'],
             'chip': r['chip'], 'down': bool(r['down'])}
            for r in stack['layers'] if int(r['layer']) in wanted]
    if not rows:
        raise MeshSpecError('No GDS layer of the stack is imported: tick Import for at least one layer.')
    blocks = _substrate_blocks(stack, offset)
    # Hardstops come before the gap fills so they win where they overlap one.
    blocks += _hardstop_blocks(stack, offset)
    for k, fill in enumerate(stack.get('gap_fills') or []):
        blocks.append({'name': f'gap_fill_{k}', 'z_um': [fill['z0_um'], fill['z1_um']],
                       'footprint_um': _shift(fill['rect_um'], offset),
                       'permittivity': float(fill['permittivity']), 'loss_tangent': float(fill['loss_tangent']),
                       'material': 'dielectric', 'chip': None})
    bumps = []
    for bump in stack.get('bumps') or []:
        center = [round(bump['center_um'][0] + offset[0], 6), round(bump['center_um'][1] + offset[1], 6)]
        bumps.append({'id': str(bump['id']), 'shape': bump['shape'], 'size_um': float(bump['size_um']),
                      'z_um': [bump['z0_um'], bump['z1_um']], 'center_um': center,
                      'chip': bump.get('chip'), 'to': bump.get('to')})
    first = blocks[0]
    bottom_substrate = {'material': first['material'], 'thickness_um': round(first['z_um'][1] - first['z_um'][0], 6),
                        'permittivity': first['permittivity'], 'loss_tangent': first['loss_tangent']}
    return {'layers': rows, 'substrate': bottom_substrate, 'stack': {'blocks': blocks, 'bumps': bumps}}


# Ports and junctions

def _metal_z(row: dict) -> tuple[float, float]:
    """The (bottom, exposed face) z of a layer row's metal in um.

    A sheet sits at its elevation. A solid rises from its elevation by its thickness and its exposed face is the top,
    or the bottom on a face-down chip (``down``).
    """
    bottom = float(row.get('elevation_um') or 0.0)
    thickness = 0.0 if row.get('sheet') else float(row.get('thickness_um') or 0.0)
    if row.get('down'):
        return bottom, bottom
    return bottom, bottom + thickness


def _unit(a, b) -> list[float]:
    """The in-plane unit vector from point a to point b, as [x, y, 0]."""
    dx, dy = b[0] - a[0], b[1] - a[1]
    length = (dx * dx + dy * dy) ** 0.5 or 1.0
    return [round(dx / length, 9), round(dy / length, 9), 0.0]


def _wave_entry(port: dict, base: dict, xy, z_bottom: float, z_face: float) -> dict:
    """The spec entry of a wave port: a rectangle on a side face of the vacuum box."""
    cx, cy = xy(port['center'])
    nx, ny = (float(v) for v in port['normal'])
    width, height = float(port['width_um']), float(port['height_um'])
    if abs(ny) < 1e-9:
        side = 'xmin' if nx > 0 else 'xmax'
        face_um, along = cx, cy
    else:
        side = 'ymin' if ny > 0 else 'ymax'
        face_um, along = cy, cx
    mid = (min(z_bottom, z_face) + max(z_bottom, z_face)) / 2.0
    if port.get('z0_um') is not None:
        z_range = [float(port['z0_um']), float(port['z0_um']) + height]
    else:
        z_range = [mid - height / 2, mid + height / 2]
    line = [xy(q) for q in port['line']] if port.get('line') else None
    return {**base, 'kind': 'wave', 'side': side, 'face_um': face_um,
            'span_um': [round(along - width / 2, 6), round(along + width / 2, 6)],
            'z_um': [round(v, 6) for v in z_range],
            'normal': [nx, ny, 0.0], 'line_um': [q + [mid] for q in line] if line else None,
            'direction': _unit(*line) if line else None, 'deembed_um': float(port.get('deembed_um') or 0.0)}


def _junction_entries(summary: dict, rows: dict, model: dict) -> list[dict]:
    """The spec entries of the drawn junctions on imported layers, with their Model & GDS tab values."""
    values = {row.get('key'): row for row in model.get('junctions') or [] if isinstance(row, dict)}
    entries = []
    for junction in summary.get('junctions') or []:
        row = rows.get(int(junction['layer']))
        if row is None:
            continue
        line = [[round(v, 6) for v in q] for q in junction['line_um']] if junction.get('line_um') else None
        row_key = junction.get('row_key') or junction['key']
        junction_values = values.get(row_key) or {}
        entries.append({'name': safe_name(junction['key']), 'kind': 'junction',
                        'group': f"junction_{safe_name(junction['key'])}",
                        'key': junction['key'], 'row_key': row_key, 'layer': int(junction['layer']),
                        'z_um': _metal_z(row)[1], 'gds_layer': summary.get('junction_layer'),
                        'center_um': [round(v, 6) for v in junction['center_um']], 'line_um': line,
                        'direction': _unit(*line) if line else None,
                        **{key: junction_values.get(key) for key in ('lj', 'cj', 'rj')}})
    return entries


def port_entries(design: dict, summary: dict, layers: list[dict], model: dict) -> list[dict]:
    """The design's ports and drawn junctions as the mesh's port sheets, in um and the GDS's coordinates.

    Returns
    -------
    list of dict
        One entry per port or junction, [] without any. The kinds are:

        ``lumped``
            ``{name, kind, group: 'port_<name>', layer, z_um, polygon_um, line_um, direction, impedance_ohm,
            renormalize, deembed}``. A sheet in the metal plane between the line's two conductors. ``z_um`` is the
            metal's exposed face, ``line_um`` the integration line and ``direction`` its unit vector.
        ``wave``
            ``{name, kind, group, layer, side, face_um, span_um, z_um, normal, line_um, direction, impedance_ohm,
            renormalize, deembed, deembed_um}``. A rectangle on a side face of the vacuum box. ``side`` is 'xmin',
            'xmax', 'ymin' or 'ymax', ``face_um`` the x or y of that side, ``span_um`` [lo, hi] along it, ``normal``
            points into the model and ``line_um`` is 3D or None.
        ``junction``
            ``{name, kind, group: 'junction_<key>', key, row_key, layer, z_um, gds_layer, center_um, line_um,
            direction, lj, cj, rj}``. Its sheet is the GDS's junction polygon around ``center_um``, ``direction``
            runs along the current and lj, cj, rj come from the Model & GDS tab's junction row.

    Raises
    ------
    MeshSpecError
        For a port with an error (``ports.validate``), a port on a layer that is not imported, a lumped port without
        an integration line, or two entries with the same name.

    Notes
    -----
    The box face is the chip edge plus the margin on that side, so the margin there must be 0 for a wave port
    (``check_wave_ports``), as for Ansys's wave port on its region's face.
    """
    from backend.services import ports as port_mod

    rows = {int(row['layer']): row for row in layers}
    um = um_per_unit(design)
    ox, oy = summary.get('offset_um') or (0.0, 0.0)

    def xy(q):
        return [round(q[0] * um + ox, 6), round(q[1] * um + oy, 6)]

    entries: list[dict] = []
    items = port_mod.validate(design.get('ports') or [], design)
    bad = [f"{p['name']}: {p['error']}" for p in items if p.get('error')]
    if bad:
        raise MeshSpecError('Fix these ports first (Ports panel on the Simulate page): ' + ' | '.join(bad))
    for port in items:
        row = rows.get(int(port['layer']))
        if row is None:
            raise MeshSpecError(f"Port {port['name']} is on layer {port['layer']}, which is not imported.")
        z_bottom, z_face = _metal_z(row)
        base = {'name': safe_name(port['name']), 'group': f"port_{safe_name(port['name'])}",
                'layer': int(port['layer']), 'impedance_ohm': float(port['impedance_ohm']),
                'renormalize': bool(port['renormalize']), 'deembed': bool(port['deembed'])}
        if port['kind'] != 'lumped':
            entries.append(_wave_entry(port, base, xy, z_bottom, z_face))
            continue
        line = [xy(q) for q in port['line']] if port.get('line') else None
        if not line:
            raise MeshSpecError(f"Port {port['name']} has no integration line.")
        entries.append({**base, 'kind': 'lumped', 'z_um': z_face,
                        'polygon_um': [xy(q) for q in port['polygon'][0][:4]],
                        'line_um': line, 'direction': _unit(*line)})
    entries += _junction_entries(summary, rows, model)
    groups = [entry['group'] for entry in entries]
    if len(set(groups)) != len(groups):
        raise MeshSpecError('Two ports or junctions have the same name.')
    return entries


def check_wave_ports(spec: dict) -> None:
    """Refuse a wave port that does not stand on the box face.

    The box face is the chip edge plus the margin on its side (``domain_of``), so the margin there must be 0, as for
    Ansys's wave port on its region's face.

    Raises
    ------
    MeshSpecError
        For a wave port inside the model's edge.
    """
    domain = spec['domain']
    x0, y0, x1, y1 = domain['chip_bounds_um']
    mx, my = domain['margin_um']
    edge = {'xmin': x0 - mx, 'xmax': x1 + mx, 'ymin': y0 - my, 'ymax': y1 + my}
    for port in spec.get('ports') or []:
        if port['kind'] != 'wave':
            continue
        off = abs(port['face_um'] - edge[port['side']])
        if off > _WAVE_PORT_FACE_TOLERANCE_UM:
            raise MeshSpecError(f"Wave port {port['name']} is {off:g} um inside the model's edge: set the Model & GDS "
                                f"tab's margin in {port['side'][0]} to 0 (with the metal reaching the chip edge) so "
                                'the model ends where the port is.')
