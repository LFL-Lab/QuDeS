"""A chip stack (flip chip, flip chip on an interposer) as one simulation design.

The Design tab saves a stack as one script per chip plus the stack script ``<name>.py`` (``layout/stack.py``
``stack_script``). The stack script holds no geometry, only the stack line: every chip's level, size, offset,
thickness, material, which way it faces, its heights and its script, and the bumps and hard stops. Loading the stack
script on the Simulate page runs every chip's script and merges them here into one design. Every later step (viewer,
ports, junctions, fine mesh, GDS, AEDT build, 3D preview, mesh) works on it like any other design:

- One frame. Each chip's geometry is moved into the frame the chips share in the Design tab, where the bumps and the
  offsets are given: x = dx + x_chip, or x = dx - x_chip for a flipped chip, and y = dy + y_chip. A flipped chip is
  designed looking at its patterned face, so its frame is the mirror image. Pins and their normals move with it.
- Distinct layers. Chip k (0 = the bottom one) has its GDS layers moved up by k * base. The base is 1000, or 10000
  when a chip uses layer 1000 or more. The GDS, the layer table and the build then tell the chips apart with the
  per-layer machinery.
- A component name already used on a chip below gets ``_<chip id>`` after it.
- ``design['stack']`` is ``{whole: True, layer_base, chips: [...], fixtures: [...]}``, with heights in mm as the Design
  tab's ``stack.z_layout`` gives them. The bottom chip's face is at z = 0 when it faces up, a chip above rests ``gap``
  over the one below, and a flipped chip's patterned face is its lower face.

Heights in the simulation (``resolve_model``). A layer row's elevation is above its chip's patterned face, towards the
other chip: up from an upright chip's face, down from a flipped one's, whose metal hangs below it. ``resolve_model``
turns the rows into absolute heights (um, z = 0 at the bottom chip's face), so ansys_build, sim_scene and the mesh spec
place the metal without knowing about stacks.
"""
from __future__ import annotations

import copy
import math
from pathlib import Path
from typing import Any, Callable

from backend.services.geometry_export import UNIT_TO_UM, _num, um_per_unit
from backend.services.layout.stack import BUMP_LAYERS


MM_TO_UM = 1000.0
# The Design tab's UBM layer (layout/stack.BUMP_LAYERS), placed at this offset within a chip's own layer block.
UBM_LAYER_OFFSET = BUMP_LAYERS['underbump']
# The layer offset between chips, and the larger one used when a chip already has a layer at or past the first.
LAYER_BASE = 1000
LAYER_BASE_LARGE = 10000
# Junction layer used when the model names none, the same as GDS 4 Fab's default junction layer (11/0). gds_export
# writes junctions there, and the stack's layer offsets leave it free.
DEFAULT_JUNCTION_LAYER = 11
MIN_POST_HEIGHT_UM = 1e-6  # a bump or hard stop shorter than this spans no gap
MIN_GAP_UM = 1e-9  # a gap thinner than this gets no fill


class StackError(ValueError):
    """The chips of a stack cannot be merged into one design."""


def info_of(design: dict | None) -> dict | None:
    """The stack of a whole-stack simulation design, or None (a single chip, or one chip of a stack loaded alone)."""
    s = (design or {}).get('stack')
    return s if isinstance(s, dict) and s.get('whole') and len(s.get('chips') or []) > 1 else None


def is_stack(design: dict | None) -> bool:
    """Whether the design is a whole-stack simulation design."""
    return info_of(design) is not None


def is_stack_script(info: dict | None) -> bool:
    """A stack line (layout/stack.read_stack_header) of a stack script: the whole assembly, no chip of its own."""
    return bool(info) and info.get('active') is None and bool(info.get('whole')) and len(info.get('chips') or []) > 1


# --- loading --------------------------------------------------------------------------------------------------------

def load(script: Path, info: dict, run: Callable[[Path], dict]) -> dict:
    """Run every chip's script and merge them into one result like a script's own.

    Parameters
    ----------
    script : Path
        The stack script.
    info : dict
        Its stack line.
    run : callable
        Runs one script and returns its result (``design_loader.run_script``).

    Returns
    -------
    dict
        The load result, with ``script_kind`` 'stack'. A chip whose script is missing or fails fails the whole load,
        and the error names the chip.
    """
    designs: dict[str, dict] = {}
    logs, warnings, elapsed = [], [], 0.0
    for chip in info['chips']:
        label = chip.get('label') or chip['id']
        path = script.parent / str(chip.get('script') or '')
        if not path.is_file():
            return _fail(script, f'{label}: its script {path.name} is not beside the stack script - save the design in '
                                 'the Design tab again.')
        result = run(path)
        elapsed += float(result.get('elapsed_s') or 0)
        logs.append(f'--- {label} ({path.name}) ---\n{result.get("log") or ""}')
        if not result.get('ok'):
            return {**_fail(script, f'{label}: {result.get("error")}'), 'traceback': result.get('traceback'),
                    'log': '\n'.join(logs)}
        if result.get('warning'):
            warnings.append(f'{label}: {result["warning"]}')
        designs[chip['id']] = result['design']
    try:
        design = merge(info, designs)
    except StackError as exc:
        return _fail(script, str(exc))
    return {'ok': True, 'error': None, 'warning': '; '.join(warnings) or None, 'traceback': None, 'design': design,
            'log': '\n'.join(logs), 'elapsed_s': round(elapsed, 2), 'script_kind': 'stack'}


def _fail(script: Path, msg: str) -> dict:
    """A failed load result."""
    return {'ok': False, 'error': msg, 'traceback': None, 'design': None, 'log': '', 'script_path': str(script),
            'elapsed_s': 0.0, 'script_kind': 'stack'}


# --- merging ----------------------------------------------------------------------------------------------------------

def layer_base(designs: list[dict]) -> int:
    """The layer offset between chips: LAYER_BASE, or LAYER_BASE_LARGE when any chip uses a layer that high."""
    top = max([int(x) for d in designs for x in d.get('layers') or []] or [0])
    if top < LAYER_BASE:
        return LAYER_BASE
    return LAYER_BASE_LARGE


def _xf(chip: dict, s_mm: float):
    """Chip frame -> shared frame, in design units (s_mm: mm per design unit)."""
    dx, dy = float(chip.get('dx') or 0) / s_mm, float(chip.get('dy') or 0) / s_mm
    if chip.get('flipped'):
        return lambda x, y: (round(dx - x, 7), round(dy + y, 7))
    return lambda x, y: (round(dx + x, 7), round(dy + y, 7))


def _rings(polygons, f, flip: bool):
    """Polygons moved by ``f``. A mirror reverses a ring's orientation, so a flipped chip's rings are turned back."""
    moved = []
    for polygon in polygons or []:
        rings = []
        for ring in polygon:
            points = [list(f(p[0], p[1])) for p in ring]
            rings.append(points[::-1] if flip else points)
        moved.append(rings)
    return moved


def _lines(lines, f) -> list:
    """Polylines moved by ``f``."""
    return [[list(f(p[0], p[1])) for p in line] for line in lines]


def _layer_map(design: dict, index: int, base: int) -> dict[int, int]:
    """A chip's GDS layers moved up by ``index * base``: its listed layers and those of its shapes and ground."""
    offset = index * base
    layer_map = {int(x): int(x) + offset for x in design.get('layers') or []}
    for shape in design.get('shapes') or []:
        layer_map.setdefault(int(shape['layer']), int(shape['layer']) + offset)
    for ground in design.get('ground') or []:
        layer_map.setdefault(int(ground['layer']), int(ground['layer']) + offset)
    return layer_map


def _unique_name(name: str, chip_id: str, taken: set[str]) -> str:
    """``name``, or ``name_<chip id>`` (then with 2, 3, ...) when a chip below already uses it."""
    if name not in taken:
        return name
    candidate, number = f'{name}_{chip_id}', 2
    while candidate in taken:
        candidate, number = f'{name}_{chip_id}{number}', number + 1
    return candidate


def _chip_bounds(design: dict, chip: dict, f, s_mm: float) -> list[float]:
    """The chip's outline in the shared frame: its own chip bounds, else the stack's size around its center."""
    own = (design.get('chips') or [{}])[0].get('bounds')
    if own:
        (ax, ay), (bx, by) = f(own[0], own[1]), f(own[2], own[3])
    else:
        width, height = float(chip['size'][0]) / s_mm, float(chip['size'][1]) / s_mm
        (ax, ay), (bx, by) = f(-width / 2, -height / 2), f(width / 2, height / 2)
    return [min(ax, bx), min(ay, by), max(ax, bx), max(ay, by)]


def _fixtures(info: dict, stack_chips: list[dict]) -> list[dict]:
    """The fixtures between each chip and the one above it, with the gap's heights.

    A fixture on the top chip has no chip above it and is dropped.
    """
    by_id = {chip['id']: chip for chip in stack_chips}
    ids = [chip['id'] for chip in stack_chips]
    fixtures = []
    for fixture in info.get('fixtures') or []:
        if fixture.get('chip') not in by_id or ids.index(fixture['chip']) + 1 >= len(ids):
            continue
        lower, upper = by_id[fixture['chip']], by_id[ids[ids.index(fixture['chip']) + 1]]
        fixtures.append({**fixture, 'z_bottom': lower['z_top'], 'z_top': upper['z_bottom'], 'to': upper['id']})
    return fixtures


def merge(info: dict, designs: dict[str, dict]) -> dict:
    """Merge the chips' designs into one design in the shared frame.

    Parameters
    ----------
    info : dict
        The stack line, with ``chips`` (bottom first) and ``fixtures``.
    designs : dict
        Chip id to its loaded design.

    Returns
    -------
    dict
        The merged design, with ``chips``, ``shapes``, ``ground``, ``components``, ``layers``, ``bounds`` and
        ``stack``. Junction circuits are per chip and are not merged.

    Raises
    ------
    StackError
        When a chip has no design, or the chips' units differ or are not supported.
    """
    chips = info['chips']
    if any(c['id'] not in designs for c in chips):
        raise StackError('A chip of the stack has no design.')
    units = {designs[c['id']].get('units') or 'mm' for c in chips}
    if len(units) > 1:
        raise StackError(f'The chips of the stack are in different units ({", ".join(sorted(units))}).')
    unit = units.pop()
    if unit not in UNIT_TO_UM:
        raise StackError(f'Unsupported design units: {unit!r}')
    s_mm = UNIT_TO_UM[unit] / MM_TO_UM  # mm per design unit
    base = layer_base([designs[c['id']] for c in chips])
    first = designs[chips[0]['id']]
    # Everything else of the first chip's design carries over. Junction circuits are per chip, so they are not merged.
    out: dict[str, Any] = {k: copy.deepcopy(v) for k, v in first.items()
                           if k not in ('chips', 'shapes', 'ground', 'components', 'layers', 'bounds', 'variables',
                                        'stack', 'jj_circuits')}
    out.update({'units': unit, 'chips': [], 'shapes': [], 'ground': [], 'components': [], 'variables': {}})
    taken: set[str] = set()
    stack_chips = []
    for index, chip in enumerate(chips):
        design = designs[chip['id']]
        f = _xf(chip, s_mm)
        flip = bool(chip.get('flipped'))
        layer_map = _layer_map(design, index, base)
        rename = {}
        for component in design.get('components') or []:
            name = _unique_name(component['name'], chip['id'], taken)
            if name != component['name']:
                rename[component['name']] = name
            taken.add(name)
            pins = []
            for pin in component.get('pins') or []:
                middle_x, middle_y = f(*pin['middle'][:2])
                normal_x, normal_y = pin['normal'][:2]
                normal = [-normal_x if flip else normal_x, normal_y]
                pins.append({**pin, 'middle': [middle_x, middle_y], 'normal': normal})
            out['components'].append({**component, 'name': name, 'pins': pins, 'chip': chip['id']})
        for shape in design.get('shapes') or []:
            moved = {**shape, 'id': len(out['shapes']), 'chip': chip['id'],
                     'component': rename.get(shape['component'], shape['component']),
                     'layer': layer_map[int(shape['layer'])], 'polygons': _rings(shape.get('polygons'), f, flip),
                     'lines': _lines(shape.get('lines') or [], f)}
            if shape.get('centerlines'):  # a path's centerline, in the shared frame too
                moved['centerlines'] = _lines(shape['centerlines'], f)
            out['shapes'].append(moved)
        for ground in design.get('ground') or []:
            out['ground'].append({**ground, 'chip': chip['id'], 'layer': layer_map[int(ground['layer'])],
                                  'polygons': _rings(ground.get('polygons'), f, flip)})
        out['variables'].update(design.get('variables') or {})
        bounds = _chip_bounds(design, chip, f, s_mm)
        meta = {'id': chip['id'], 'label': chip.get('label') or chip['id'], 'index': index,
                'size': list(chip.get('size') or []),
                'thickness': float(chip.get('thickness') or (float(chip['z_top']) - float(chip['z_bottom']))),
                'material': chip.get('material') or 'silicon',
                'flipped': flip, 'offset': [float(chip.get('dx') or 0), float(chip.get('dy') or 0)],
                'z_bottom': float(chip['z_bottom']), 'z_top': float(chip['z_top']), 'z_face': float(chip['z_face']),
                'layers': {str(old): new for old, new in sorted(layer_map.items())}, 'script': chip.get('script')}
        stack_chips.append(meta)
        out['chips'].append({'name': chip['id'], 'label': meta['label'], 'bounds': [round(v, 7) for v in bounds],
                             'material': meta['material'], 'thickness': meta['thickness'], 'flipped': flip,
                             'z_bottom': meta['z_bottom'], 'z_top': meta['z_top'], 'z_face': meta['z_face']})
    out['layers'] = sorted({shape['layer'] for shape in out['shapes']} | {ground['layer'] for ground in out['ground']})
    out['stack'] = {'whole': True, 'active': None, 'layer_base': base, 'units_note': 'heights, sizes, offsets in mm',
                    'chips': stack_chips, 'fixtures': _fixtures(info, stack_chips)}
    for key in ('bump_pads', 'bump_groups'):  # the underbumps' sizes and merged groups (with_underbumps)
        if info.get(key):
            out['stack'][key] = copy.deepcopy(info[key])
    xs = [v for chip in out['chips'] for v in (chip['bounds'][0], chip['bounds'][2])]
    ys = [v for chip in out['chips'] for v in (chip['bounds'][1], chip['bounds'][3])]
    for shape in out['shapes']:
        for polygon in shape['polygons']:
            xs += [p[0] for p in polygon[0]]
            ys += [p[1] for p in polygon[0]]
    out['bounds'] = [min(xs), min(ys), max(xs), max(ys)]
    return out


# --- heights ----------------------------------------------------------------------------------------------------------

def chip_of_layer(design: dict) -> dict[int, dict]:
    """GDS layer -> the stack chip (design['stack']['chips'] entry) it is on."""
    st = info_of(design)
    if not st:
        return {}
    return {int(new): c for c in st['chips'] for new in (c.get('layers') or {}).values()}


def _thickness_nm(row: dict) -> float:
    """A layer row's thickness (nm) as the user set it.

    0 is kept (a sheet), and so is a blank one (no height yet). The Ansys build, the mesh and the 3D view refuse a
    blank 3D solid first (sim_thickness.require).
    """
    thickness = row.get('thickness')
    if thickness is None or thickness == '':
        return 0.0
    return _num(thickness)


def _solid(row: dict) -> bool:
    """Whether a layer row is a 3D solid with a thickness, rather than a 2D sheet."""
    return (row.get('model') or 'solid') == 'solid' and _thickness_nm(row) > 0


def _scale(design: dict, scale: float | None) -> float:
    """um per design unit: `scale` when given, else from the design's units."""
    return scale or um_per_unit(design)


def resolve_model(model: dict, design: dict) -> dict:
    """The model with every layer row of a stack at its absolute height.

    Each chip's row gets ``elevation`` (um, z = 0 at the bottom chip's face), where the metal starts in z. That is the
    face of its chip plus the row's elevation for an upright chip, and minus the elevation and the thickness (of a
    solid) for a flipped one. The row also gets ``elevation_rel`` (the elevation as given), ``chip`` (its id),
    ``down`` (on a flipped chip, whose exposed face is its underside) and ``face_um``. The model also gets
    ``stack_substrates`` (``substrates()``). A single chip's model, or one already resolved, is returned as it is.
    """
    if not is_stack(design) or model.get('_stack_resolved'):
        return model
    chip_of = chip_of_layer(design)
    rows = []
    for row in model.get('layers') or []:
        chip = chip_of.get(int(row['layer'])) if isinstance(row, dict) and 'layer' in row else None
        if chip is None:
            rows.append(row)
            continue
        face_um = chip['z_face'] * MM_TO_UM
        elevation = _num(row.get('elevation'))
        thickness_um = _thickness_nm(row) / 1000.0
        if chip['flipped']:
            z = face_um - elevation - (thickness_um if _solid(row) else 0.0)
        else:
            z = face_um + elevation
        rows.append({**row, 'elevation': round(z, 9), 'elevation_rel': elevation, 'chip': chip['id'],
                     'down': bool(chip['flipped']), 'face_um': round(face_um, 9)})
    resolved = {**model, 'layers': rows, '_stack_resolved': True}
    resolved['stack_substrates'] = substrates(design, model)
    return resolved


SUBSTRATE_DEFAULTS = {'silicon': (11.45, 1e-7), 'sapphire': (10.0, 1e-8), 'germanium': (16.0, 0.0),
                      'gaas': (12.9, 0.0), 'quartz': (3.8, 0.0)}


def substrates(design: dict, model: dict, scale: float | None = None) -> list[dict]:
    """Each chip's substrate.

    Returns
    -------
    list of dict
        ``[{chip, label, index, material, same_as_model, permittivity, loss_tangent, flipped, rect_um, z0_um,
        z1_um}]``, with ``rect_um`` in the design frame. Empty for a single chip.

    Notes
    -----
    A chip's material is the Model & GDS tab's per-chip choice (``model['stack_chips']``), else the Design tab's. A
    chip of the model's substrate material takes the model's permittivity and loss tangent when they are set.
    """
    stack = info_of(design)
    if not stack:
        return []
    s = _scale(design, scale)
    picked = {row.get('key'): row for row in model.get('stack_chips') or [] if isinstance(row, dict)}
    rects = {chip['name']: chip['bounds'] for chip in design.get('chips') or []}
    main_material = model.get('substrate_material') or 'silicon'
    chip_substrates = []
    for chip in stack['chips']:
        material = (picked.get(chip['id']) or {}).get('material') or chip.get('material') or 'silicon'
        same = material == main_material
        permittivity, loss_tangent = SUBSTRATE_DEFAULTS.get(material, (11.45, 0.0))
        if same and model.get('substrate_permittivity') is not None:
            permittivity = _num(model.get('substrate_permittivity'), permittivity)
        if same and model.get('substrate_loss_tangent') is not None:
            loss_tangent = _num(model.get('substrate_loss_tangent'), loss_tangent)
        rect = rects.get(chip['id'])
        chip_substrates.append({
            'chip': chip['id'], 'label': chip['label'], 'index': chip['index'], 'material': material,
            'same_as_model': same, 'permittivity': permittivity, 'loss_tangent': loss_tangent,
            'flipped': chip['flipped'], 'rect_um': [round(v * s, 6) for v in rect] if rect else None,
            'z0_um': round(chip['z_bottom'] * MM_TO_UM, 6), 'z1_um': round(chip['z_top'] * MM_TO_UM, 6)})
    return chip_substrates


def _metal_extent(model: dict, chip_id: str, up: bool) -> float:
    """How far the chip's metal reaches out of its face (um, >= 0): the highest top of its included rows over the face
    (upright), the lowest bottom under it (flipped). Rows must be resolved (resolve_model)."""
    best = 0.0
    for row in model.get('layers') or []:
        if row.get('chip') != chip_id or row.get('include') is False:
            continue
        thickness_um = _thickness_nm(row) / 1000.0 if _solid(row) else 0.0
        z, face_um = _num(row.get('elevation')), _num(row.get('face_um'))
        if up:
            best = max(best, z + thickness_um - face_um)
        else:
            best = max(best, face_um - z)
    return best


def bumps(design: dict, model: dict, scale: float | None = None) -> list[dict]:  # noqa: ARG001 - like the others
    """The bumps as metal posts (um, design frame): ``[{id, shape, center_um, size_um, z0_um, z1_um, chip, to}]``.

    A bump runs from the top of the lower chip's metal to the underside of the upper chip's metal. It touches that
    metal and never overlaps it. Only the bumps between a face-up chip and a face-down one carry current between metal
    faces; the others still span the gap. ``model`` must be resolved (``resolve_model``). The list is empty for a
    single chip or when bumps are left out of the model.
    """
    st = info_of(design)
    if not st or (model.get('bump_model') or 'conductor') == 'none':
        return []
    return _posts(st, model, 'bump')


def hardstops(design: dict, model: dict, scale: float | None = None) -> list[dict]:  # noqa: ARG001 - like the others
    """The hard stops as silicon posts, like the bumps (metal face to metal face).

    Returns ``[{id, shape, center_um, size_um, z0_um, z1_um, chip, to, material, permittivity, loss_tangent}]``, but
    only when a simulation region keeps them (``stack['model_hardstops']``, region.py). Otherwise they are spacers left
    out of the model. ``model`` must be resolved.
    """
    st = info_of(design)
    if not st or not st.get('model_hardstops'):
        return []
    eps, tan = SUBSTRATE_DEFAULTS['silicon']
    return [{**p, 'material': 'silicon', 'permittivity': eps, 'loss_tangent': tan}
            for p in _posts(st, model, 'hardstop')]


def _posts(st: dict, model: dict, kind: str) -> list[dict]:
    """The fixtures of ``kind`` as posts spanning the gap.

    A bump stands on the lower chip's metal. A hard stop stands on its substrate, because the metal around it is
    etched away (layout/stack.py). Both end on the upper chip's metal.

    Raises
    ------
    ValueError
        When a fixture has no size or shape in the stack script.
    """
    chips = {chip['id']: chip for chip in st['chips']}
    posts = []
    for fixture in st.get('fixtures') or []:
        if fixture.get('kind') != kind:
            continue
        # A hand-edited or incomplete stack line may lack them.
        if not fixture.get('size') or not fixture.get('shape'):
            raise ValueError(f"{kind.capitalize()} {fixture.get('id')} has no size or shape in the stack script: set "
                             'them in the Design tab (Chip stack panel) and save the design again')
        lower, upper = chips.get(fixture['chip']), chips.get(fixture.get('to'))
        if not lower or not upper:
            continue
        on_metal = kind == 'bump' and not lower['flipped']
        z0 = lower['z_top'] * MM_TO_UM + (_metal_extent(model, lower['id'], True) if on_metal else 0.0)
        z1 = upper['z_bottom'] * MM_TO_UM - (_metal_extent(model, upper['id'], False) if upper['flipped'] else 0.0)
        if z1 - z0 <= MIN_POST_HEIGHT_UM:
            continue
        posts.append({'id': fixture['id'], 'shape': fixture['shape'], 'chip': lower['id'], 'to': upper['id'],
                      'center_um': [round(float(fixture['x']) * MM_TO_UM, 6), round(float(fixture['y']) * MM_TO_UM, 6)],
                      'size_um': round(float(fixture['size']) * MM_TO_UM, 6),
                      'z0_um': round(z0, 6), 'z1_um': round(z1, 6)})
    return posts


def gap_fills(design: dict, model: dict, scale: float | None = None) -> list[dict]:
    """The dielectric between neighboring chips when the Model & GDS tab fills the gap.

    Returns
    -------
    list of dict
        ``[{between: [lower, upper], rect_um, z0_um, z1_um, permittivity, loss_tangent}]``. ``rect_um`` is where the
        two chips overlap, ``z0_um`` the top of the lower chip and ``z1_um`` the bottom of the upper one. Empty for a
        vacuum gap.
    """
    stack = info_of(design)
    if not stack or (model.get('stack_gap_fill') or 'vacuum') != 'dielectric':
        return []
    s = _scale(design, scale)
    rects = {chip['name']: chip['bounds'] for chip in design.get('chips') or []}
    fills = []
    for lower, upper in zip(stack['chips'], stack['chips'][1:]):
        a, b = rects[lower['id']], rects[upper['id']]
        overlap = [max(a[0], b[0]) * s, max(a[1], b[1]) * s, min(a[2], b[2]) * s, min(a[3], b[3]) * s]
        z0, z1 = lower['z_top'] * MM_TO_UM, upper['z_bottom'] * MM_TO_UM
        if overlap[2] - overlap[0] <= 0 or overlap[3] - overlap[1] <= 0 or z1 - z0 <= MIN_GAP_UM:
            continue
        fills.append({'between': [lower['id'], upper['id']], 'rect_um': [round(v, 6) for v in overlap],
                      'z0_um': round(z0, 6), 'z1_um': round(z1, 6),
                      'permittivity': _num(model.get('stack_gap_permittivity'), 3.0),
                      'loss_tangent': _num(model.get('stack_gap_loss_tangent'), 0.0)})
    return fills


def outline_um(design: dict, scale: float | None = None) -> list[float]:
    """[x0, y0, x1, y1] around every chip (um, design frame)."""
    s = _scale(design, scale)
    bounds = [chip['bounds'] for chip in design.get('chips') or []]
    return [min(b[0] for b in bounds) * s, min(b[1] for b in bounds) * s,
            max(b[2] for b in bounds) * s, max(b[3] for b in bounds) * s]


def z_range_um(design: dict) -> tuple[float, float]:
    """The stack's lowest and highest z, in um."""
    stack = info_of(design)
    return (min(chip['z_bottom'] for chip in stack['chips']) * MM_TO_UM,
            max(chip['z_top'] for chip in stack['chips']) * MM_TO_UM)


def mesh_stack(design: dict, model: dict) -> dict | None:
    """What a mesh spec needs of a stack, in um in the design frame.

    Add the GDS export's ``offset_um`` for GDS coordinates.

    Returns
    -------
    dict or None
        ``{layers: [{layer, name, chip, down, elevation_um (absolute bottom), thickness_um, sheet, material}],
        substrates, bumps, hardstops, gap_fills, outline_um, z_range_um}``. None for a single chip.
    """
    if not is_stack(design):
        return None
    resolved = resolve_model(model, design)
    layers = []
    for row in resolved.get('layers') or []:
        if row.get('include') is False or 'chip' not in row:
            continue
        thickness_um = _thickness_nm(row) / 1000.0
        sheet = not _solid(row)
        layers.append({'layer': int(row['layer']), 'name': row.get('name') or f"metal_L{row['layer']}",
                       'chip': row['chip'], 'down': row['down'], 'elevation_um': row['elevation'],
                       'thickness_um': 0.0 if sheet else thickness_um, 'sheet': sheet,
                       'material': row.get('material') or 'pec'})
    z_low, z_high = z_range_um(design)
    return {'layers': layers, 'substrates': resolved['stack_substrates'], 'bumps': bumps(design, resolved),
            'hardstops': hardstops(design, resolved), 'gap_fills': gap_fills(design, resolved),
            'outline_um': outline_um(design), 'z_range_um': [z_low, z_high]}


# --- underbump metal (Model & GDS: "Include underbumps (UBM)") ------------------------------------------------------

# The underbump element as it is built on the chip's metal: the UBM square, as (element of layout/stack.BUMP_LAYERS,
# name of its layer row). The enclosure outline around it is a rule of the Design tab, not metal, so it is never built.
UNDERBUMP_ELEMENTS = (('underbump', 'UBM'),)
# The UBM's thickness is the user's (model 'stack_ubm_thickness', nm), asked for with the underbumps; there is no
# built-in one. It is a thin film on the base metal, whatever that metal's own thickness.
UBM_THICKNESS_KEY = 'stack_ubm_thickness'


def ubm_thickness_nm(model: dict) -> float:
    """Return the UBM thickness the Model & GDS tab gives, in nm.

    Raises
    ------
    ValueError
        When it is not set to a positive number.
    """
    value = model.get(UBM_THICKNESS_KEY)
    try:
        thickness = float(value)
    except (TypeError, ValueError):
        thickness = float('nan')
    if value in (None, '') or math.isnan(thickness) or thickness <= 0:
        raise ValueError('Include underbumps (UBM) is on: set the UBM thickness (nm) in Model & GDS, Chip stack')
    return thickness


def underbump_rects(design: dict) -> list[dict]:
    """The underbump rectangles of a loaded stack, in mm in the shared frame.

    They are ``layout/stack.underbump_rects`` of what the stack script says: the bumps, the square sizes and the merged
    groups. Returns ``[{owner, members, chip, middle, outer: (x0, y0, x1, y1)}]``.
    """
    from backend.services.layout import stack as layout_stack

    st = info_of(design)
    if not st:
        return []
    doc = {'stack': [{'id': chip['id'], 'flipped': bool(chip.get('flipped'))} for chip in st['chips']],
           'fixtures': st.get('fixtures') or [], 'bump_pads': st.get('bump_pads'), 'bump_groups': st.get('bump_groups')}
    return layout_stack.underbump_rects(doc, both=True)


def underbump_layers(design: dict, model: dict) -> dict[str, dict[str, int]]:
    """Chip id to ``{'underbump': UBM layer}``.

    Notes
    -----
    The Design tab's UBM layer is not moved up by the layer base like a chip's own layers, because it would land on a
    chip's own layer moved there. Instead each chip k (0 = the bottom one) of n gets a layer block of its own past
    every chip's, (n + k) * base, with its UBM at UBM_LAYER_OFFSET in it. While that layer is taken, by the design or
    the junction layer, the next block up is used.
    """
    stack = info_of(design)
    base, n_chips = int(stack['layer_base']), len(stack['chips'])
    taken = {int(x) for x in design.get('layers') or []}
    if model.get('junction_layer') is not None:
        taken.add(int(model.get('junction_layer')))
    else:
        taken.add(DEFAULT_JUNCTION_LAYER)
    layers, block = {}, n_chips
    for chip in stack['chips']:
        while block * base + UBM_LAYER_OFFSET in taken:
            block += 1
        layers[chip['id']] = {'underbump': block * base + UBM_LAYER_OFFSET}
        taken.update(layers[chip['id']].values())
        block += 1
    return layers


def _chip_rows(design: dict, model: dict, chip_id: str) -> dict[int, dict]:
    """The chip's layer rows (layer -> row), as the Model & GDS tab has them (not resolved)."""
    chip_of = chip_of_layer(design)
    return {int(row['layer']): row for row in model.get('layers') or []
            if isinstance(row, dict) and 'layer' in row and chip_of.get(int(row['layer']), {}).get('id') == chip_id}


def _metal_row(design: dict, rows: dict[int, dict], chip_id: str) -> dict | None:
    """The row of the metal the chip's underbumps stand on.

    That is its ground plane's layer (the lowest one), else its lowest layer. None when that row is not imported.
    """
    grounds = sorted({int(g['layer']) for g in design.get('ground') or [] if g.get('chip') == chip_id} & set(rows))
    if grounds:
        layer = grounds[0]
    elif rows:
        layer = min(rows)
    else:
        return None
    row = rows.get(layer)
    if row and row.get('include') is not False:
        return row
    return None


def _reach_um(model: dict, layers: set[int]) -> float:
    """How far a chip's metal (its included layer rows, not yet resolved) reaches out of its face, in um.

    That is the highest elevation plus thickness of a 3D solid, or the elevation of a 2D sheet (0 for plain metal
    drawn as a sheet).
    """
    best = 0.0
    for row in model.get('layers') or []:
        if not isinstance(row, dict) or 'layer' not in row or int(row['layer']) not in layers:
            continue
        if row.get('include') is False:
            continue
        elevation = _num(row.get('elevation'))
        best = max(best, elevation + (_thickness_nm(row) / 1000.0 if _solid(row) else 0.0))
    return best


def with_vacuum_gaps(design: dict, model: dict) -> dict:
    """The stack with each gap taken as the vacuum between the two chips' metal, not between their substrates.

    This is the Design tab's 'Gap'. Every chip moves up by how far the metal facing each gap below it reaches into
    that gap: the lower chip's metal when it faces up, the upper one's when it faces down. A 3D solid reaches by its
    thickness. A 2D sheet does not reach, so the gap is then the substrates'. The heights of the chips, their fixtures
    and the merged design follow. The design is unchanged for a single chip or when already applied. ``model`` must
    not be resolved yet.
    """
    stack = info_of(design)
    if not stack or design.get('_vacuum_gaps'):
        return design
    chips = stack['chips']
    reach = {chip['id']: _reach_um(model, {int(v) for v in (chip.get('layers') or {}).values()}) for chip in chips}
    shift, lift_mm = {}, 0.0  # how far each chip moves up, in mm
    for index, chip in enumerate(chips):
        if index:
            lower = chips[index - 1]
            lower_reach = reach[lower['id']] if not lower['flipped'] else 0.0
            upper_reach = reach[chip['id']] if chip['flipped'] else 0.0
            lift_mm += (lower_reach + upper_reach) / 1000.0
        shift[chip['id']] = lift_mm
    if not any(shift.values()):
        return {**design, '_vacuum_gaps': True}

    def moved(c: dict, key: str = 'id') -> dict:
        """A chip entry with its heights shifted up by its chip's lift."""
        lift = shift.get(c.get(key), 0.0)
        return {**c, **{k: round(float(c[k]) + lift, 9) for k in ('z_bottom', 'z_top', 'z_face') if k in c}}

    new_chips = [moved(chip) for chip in chips]
    by_id = {chip['id']: chip for chip in new_chips}
    fixtures = []
    for fixture in stack.get('fixtures') or []:
        if fixture.get('chip') in by_id and fixture.get('to') in by_id:
            fixture = {**fixture, 'z_bottom': by_id[fixture['chip']]['z_top'],
                       'z_top': by_id[fixture['to']]['z_bottom']}
        fixtures.append(fixture)
    return {**design, '_vacuum_gaps': True, 'stack': {**stack, 'chips': new_chips, 'fixtures': fixtures},
            'chips': [moved(chip, 'name') for chip in design.get('chips') or []]}


def with_underbumps(design: dict, model: dict) -> tuple[dict, dict]:
    """The design and the model to build, with the underbumps when the Model & GDS tab says to simulate them.

    Every stack build goes through here first, so the gaps are always made the vacuum between the chips' metal
    (``with_vacuum_gaps``).

    Notes
    -----
    With the model's 'stack_underbumps' set, every bump's UBM square (a merged group's rectangle) becomes metal of the
    chip it stands on and of the flip chip above, where it lands. Each sits on that chip's metal, facing the gap, on a
    layer of its own (``underbump_layers``). Its layer row is made like the row of the chip's metal (its material and
    model), the user's UBM thickness (``ubm_thickness_nm``) thick, on top of the chip's imported metal. Each shape says
    which layer's metal it stands on (``on_layer``), so its body is part of the conductor under it (gds_export).

    The underbumps are not added when the setting is off, for a single chip, without bumps, or when already applied.
    ``model`` must not be resolved yet; ``resolve_model`` then places the new rows like any other of their chip.
    """
    design = with_vacuum_gaps(design, model)
    if not model.get('stack_underbumps') or not is_stack(design) or design.get('_underbumps'):
        return design, model
    rects = underbump_rects(design)
    if not rects:
        return design, model
    ubm_nm = ubm_thickness_nm(model)
    st = info_of(design)
    s_mm = UNIT_TO_UM[design.get('units') or 'mm'] / MM_TO_UM
    layers = underbump_layers(design, model)
    shapes, rows, chips = list(design.get('shapes') or []), list(model.get('layers') or []), copy.deepcopy(st['chips'])
    for c in chips:
        mine = _chip_rows(design, model, c['id'])
        metal = _metal_row(design, mine, c['id'])
        if metal is None or not any(u['chip'] == c['id'] for u in rects):
            continue
        # The UBM starts at the top of the chip's imported metal, as an elevation above its face like the rows.
        z = max(_num(r.get('elevation')) + (_thickness_nm(r) / 1000.0 if _solid(r) else 0.0)
                for r in mine.values() if r.get('include') is not False)
        for element, label in UNDERBUMP_ELEMENTS:
            layer = layers[c['id']][element]
            c['layers'][element] = layer
            rows.append({'key': str(layer), 'layer': layer, 'name': f"L{c['index'] + 1}_{label}", 'include': True,
                         'model': metal.get('model') or 'solid', 'thickness': ubm_nm,
                         'material': metal.get('material') or 'pec', 'elevation': round(z, 9)})
            for u in rects:
                if u['chip'] != c['id']:
                    continue
                x0, y0, x1, y1 = (round(v / s_mm, 7) for v in u['middle'])
                shapes.append({'id': len(shapes), 'component': u['owner'], 'element': element, 'kind': 'poly',
                               'layer': layer, 'chip': c['id'], 'subtract': False, 'helper': False,
                               'polygons': [[[[x0, y0], [x1, y0], [x1, y1], [x0, y1], [x0, y0]]]], 'lines': [],
                               'on_layer': int(metal['layer']), 'underbump': True})
    if len(shapes) == len(design.get('shapes') or []):
        return design, model
    out = {**design, 'shapes': shapes, 'layers': sorted({*(design.get('layers') or []), *(s['layer'] for s in shapes)}),
           'stack': {**st, 'chips': chips}, '_underbumps': True}
    return out, {**model, 'layers': rows}
