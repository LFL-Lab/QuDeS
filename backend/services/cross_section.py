"""The 2D cross-section of the design along a line, which is what Q2D (Ansys) and Palace's mode analysis solve.

The user draws a line across the layout with the Simulate page's Cross-section tool. It is stored in the model
settings as xsec_x1, xsec_y1, xsec_x2 and xsec_y2, in mm. The cross-section is the vertical slice of the design along
that line. Horizontally it runs over the distance s along the line (um, 0 at the first point); vertically over the
height z above the substrate's top surface (um). The metal is what the line crosses on each metal layer of the layer
stack (Model & GDS tab), over the layer's elevation and thickness. The dielectric is the substrate (z from -thickness
to 0) and the vacuum above and below it.

Metal comes from the same merged bodies the GDS export makes (gds_export._bodies), so it is what the Ansys and Palace
3D models hold: edited geometry and the ground plane (when it is metal), with drawn junction wires left out. A body
that holds ground-plane metal is ground; every other body is a signal conductor named after its components, like the
nets of the other simulations.

The result has this shape::

    {'line_um': [[x, y], [x, y]], 'length_um', 'width_um' (= length), 'z_range_um': [lowest, highest],
     'layers': [{'layer', 'name', 'z0_um', 'z1_um', 'thickness_um', 'sheet', 'material',
                 'conductors': [{'net', 'ground', 'components', 'intervals': [[s0, s1], ...]}]}],
     'nets': {'signals': [name, ...], 'ground': bool}, 'substrate': {...}}

A stack of chips adds 'substrates' (one per chip under the line) and 'stacked': True.
"""
from __future__ import annotations

import math

from shapely.geometry import LineString, Point, box

from backend.services import gds_export

MIN_SEGMENT_UM = 1e-3  # a crossing shorter than this (a vertex grazing the line) is not metal in the section
MIN_LINE_UM = 1.0  # a shorter cross-section line is refused
MAX_NET_NAME = 48  # characters of a signal net's name
MM_TO_UM = 1000.0


class CrossSectionError(ValueError):
    """A cross-section that cannot be made; the message tells the user what to change."""


def _num(v):
    """`v` as a float, or None when it is missing, blank or not a number."""
    try:
        return float(v) if v not in (None, '') else None
    except (TypeError, ValueError):
        return None


def line_from_model(model: dict) -> tuple[tuple[float, float], tuple[float, float]]:
    """The cross-section line's two end points in um, from the model settings (stored in mm).

    Raises
    ------
    CrossSectionError
        When the line is not drawn or is shorter than 1 um.
    """
    keys = ('xsec_x1', 'xsec_y1', 'xsec_x2', 'xsec_y2')
    values = [_num(model.get(k)) for k in keys]
    if any(v is None for v in values):
        raise CrossSectionError('Draw the cross-section line first: Cross-section tool in the viewer, or type its two '
                                'end points (Model & GDS tab).')
    x1, y1, x2, y2 = (v * MM_TO_UM for v in values)
    if math.hypot(x2 - x1, y2 - y1) < MIN_LINE_UM:
        raise CrossSectionError('The cross-section line is shorter than 1 um - draw it across the structure.')
    return (x1, y1), (x2, y2)


def _merge_intervals(intervals: list[list[float]]) -> list[list[float]]:
    """Sorted intervals with those closer than MIN_SEGMENT_UM joined."""
    merged: list[list[float]] = []
    for a, b in sorted(intervals):
        if merged and a <= merged[-1][1] + MIN_SEGMENT_UM:
            merged[-1][1] = max(merged[-1][1], b)
        else:
            merged.append([a, b])
    return merged


def _intervals(geom, line: LineString) -> list[list[float]]:
    """Where `line` runs through `geom`, as [[s0, s1], ...] distances from the line's start.

    Crossings shorter than MIN_SEGMENT_UM are dropped and touching pieces merged.
    """
    crossing = geom.intersection(line)
    pieces = [g for g in getattr(crossing, 'geoms', [crossing]) if g.geom_type == 'LineString' and not g.is_empty]
    intervals = []
    for piece in pieces:
        s = sorted(line.project(Point(c)) for c in piece.coords)
        if s[-1] - s[0] >= MIN_SEGMENT_UM:
            intervals.append([round(s[0], 4), round(s[-1], 4)])
    return _merge_intervals(intervals)


def build(design: dict, model: dict, line_um=None) -> dict:
    """The cross-section of the design along a line.

    Parameters
    ----------
    design : dict
        The Simulate page's design. A chip of a stack (design['stack'], from its script) is cut together with every
        chip of the stack (_build_stack); a whole stack loaded as one design is cut once (_build_whole).
    model : dict
        The model settings.
    line_um : tuple, optional
        The line's two end points (um). Default: the model's line.

    Returns
    -------
    dict
        The cross-section, as described in the module docstring.

    Raises
    ------
    CrossSectionError
        When the line crosses no metal or no signal conductor.
    """
    # Imported here: palace.manifest imports this module for the mode analysis.
    from backend.services.palace import manifest as palace_manifest

    (ax, ay), (bx, by) = line_um or line_from_model(model)
    stack_info = design.get('stack') if isinstance(design.get('stack'), dict) else None
    if stack_info and stack_info.get('whole'):
        return _build_whole(design, model, ((ax, ay), (bx, by)))
    if stack_info and len(stack_info.get('chips') or []) > 1:
        return _build_stack(design, model, ((ax, ay), (bx, by)), stack_info)
    line = LineString([(ax, ay), (bx, by)])
    layers, signals, has_ground = _cut(design, model, line, {'ground'})
    if not any(c['conductors'] for c in layers):
        raise CrossSectionError('The cross-section line crosses no metal: draw it across the conductors.')
    if not signals:
        raise CrossSectionError('The cross-section line crosses no signal conductor, only ground: draw it across at '
                                'least one trace or pad.')
    zs = [z for row in layers for z in (row['z0_um'], row['z1_um'])] + [0.0]
    return {'line_um': [[ax, ay], [bx, by]], 'length_um': round(line.length, 4), 'width_um': round(line.length, 4),
            'z_range_um': [min(zs), max(zs)], 'layers': layers,
            'nets': {'signals': signals, 'ground': has_ground}, 'substrate': palace_manifest.substrate(model)}


def _unique_name(name: str, used: set) -> str:
    """`name`, or `name_2`, `name_3`, ... when it is already in `used`; the result is added to `used`."""
    base, n = name, 2
    while name in used:
        name, n = f'{base}_{n}', n + 1
    used.add(name)
    return name


def _cut(design: dict, model: dict, line: LineString, used: set, prefix: str = '') -> tuple[list, list, bool]:
    """The metal of one chip's design along `line`, in its own frame (um).

    Parameters
    ----------
    design, model : dict
        The chip's design and the model settings.
    line : shapely.geometry.LineString
        The cut line (um).
    used : set
        Net names already taken; new signal names are made unique against it and added.
    prefix : str, optional
        Put in front of every signal net name.

    Returns
    -------
    layers : list of dict
        Each layer with its conductors' intervals and z above the substrate's face.
    signals : list of str
        The signal net names.
    has_ground : bool
        Whether ground is crossed.
    """
    from backend.services.palace import manifest as palace_manifest

    scale = gds_export.UNIT_TO_UM.get(design.get('units') or 'mm')
    if scale is None:
        raise CrossSectionError(f"Unsupported design units: {design.get('units')!r}")
    # No fine-mesh rules (they only matter for meshing) and no drawn junction wires (a capacitance-type model).
    plain = {**design, 'mesh_rules': []}
    bodies, _bands, parts = gds_export._bodies(plain, model, scale, (0.0, 0.0), jj_wires=False)
    stack = palace_manifest.layer_stack(model, sorted({int(k) for k in parts}))
    if not stack:
        raise CrossSectionError('No metal layer is imported: tick Import for at least one layer (Model & GDS tab).')
    layers, signals, has_ground = [], [], False
    for row in stack:
        layer = row['layer']
        conductors = []
        for k, part in enumerate(parts.get(layer) or []):
            intervals = _intervals(part, line)
            if not intervals:
                continue
            body = bodies[layer][k]
            if body['is_ground']:
                has_ground = True
                conductors.append({'net': 'ground', 'ground': True, 'components': body['components'],
                                   'intervals': intervals})
                continue
            name = palace_manifest.safe_name(prefix + '_'.join(body['components']))[:MAX_NET_NAME]
            name = _unique_name(name or f'{prefix}net_L{layer}_{k}', used)
            signals.append(name)
            conductors.append({'net': name, 'ground': False, 'components': body['components'], 'intervals': intervals})
        layers.append({**row, 'z0_um': row['elevation_um'], 'z1_um': row['elevation_um'] + row['thickness_um'],
                       'conductors': conductors})
    return layers, signals, has_ground


# --- a stack of chips -------------------------------------------------------------------------------------------------
#
# The line is drawn on the chip Simulate has, in its own frame. It is carried into the frame the chips share and from
# there into each chip's own frame, which keeps distances along it; a flipped chip's x runs the other way (shared
# x = dx - x). Each chip's metal is cut there and put at its height: from the face of an upright chip upwards, from the
# face of a flipped one downwards (`down`). Each chip's substrate spans the part of the line over that chip. z is in
# um with the bottom chip's face at 0, as for a single chip (layout/stack.py z_layout, in mm).

_STACK_DESIGNS: dict[tuple[str, float], dict] = {}


def _chip_design(path: str) -> dict:
    """The design of another chip of the stack, from its script, run once per version of the file."""
    from pathlib import Path

    from backend.services import design_loader

    p = Path(path)
    if not p.is_file():
        raise CrossSectionError(f'A chip of the stack has no script at {p}: save the design in the Design tab again.')
    key = (str(p), p.stat().st_mtime)
    if key not in _STACK_DESIGNS:
        result = design_loader.run_script(p)
        if not result.get('ok'):
            raise CrossSectionError(f'The script of a chip of the stack ({p.name}) did not run: {result.get("error")}')
        _STACK_DESIGNS[key] = result['design']
    return _STACK_DESIGNS[key]


def _to_shared(chip: dict, x: float, y: float) -> tuple[float, float]:
    """A point (um) from a chip's frame into the frame the chips share."""
    dx, dy = chip['dx'] * MM_TO_UM, chip['dy'] * MM_TO_UM
    return (dx - x if chip['flipped'] else dx + x, dy + y)


def _to_local(chip: dict, x: float, y: float) -> tuple[float, float]:
    """A point (um) from the shared frame into a chip's own frame."""
    dx, dy = chip['dx'] * MM_TO_UM, chip['dy'] * MM_TO_UM
    return (dx - x if chip['flipped'] else x - dx, y - dy)


def _chip_substrate(chip: dict, over: list) -> dict:
    """The substrate entry of a chip the line runs over (`over`: its intervals along the line)."""
    return {'chip': chip['id'], 'label': chip.get('label') or chip['id'], 'material': chip.get('material') or 'silicon',
            'z0_um': round(chip['z_bottom'] * MM_TO_UM, 6), 'z1_um': round(chip['z_top'] * MM_TO_UM, 6),
            'thickness_um': round((chip['z_top'] - chip['z_bottom']) * MM_TO_UM, 6), 'intervals': over,
            'flipped': bool(chip['flipped'])}


def _placed_layer(row: dict, chip: dict, prefix: str, face_um: float) -> dict:
    """A cut layer of a chip of the stack, put at its height above the bottom chip's face."""
    if chip['flipped']:
        # Hanging from the face: z0 is its top, on the face side, and it is drawn downwards.
        z_top = face_um - row['elevation_um']
        return {**row, 'name': f"{prefix}{row['name']}", 'chip': chip['id'], 'down': True,
                'z0_um': round(z_top, 6), 'z1_um': round(z_top - row['thickness_um'], 6)}
    z0 = face_um + row['elevation_um']
    return {**row, 'name': f"{prefix}{row['name']}", 'chip': chip['id'],
            'z0_um': round(z0, 6), 'z1_um': round(z0 + row['thickness_um'], 6)}


def _build_stack(design: dict, model: dict, ends, info: dict) -> dict:
    """The cross-section through every chip of a stack, the line drawn on the active chip."""
    chips = info['chips']
    active = next((c for c in chips if c.get('id') == info.get('active')), chips[0])
    a_shared, b_shared = (_to_shared(active, *p) for p in ends)
    shared = LineString([a_shared, b_shared])
    used: set[str] = {'ground'}
    layers, signals, has_ground, substrates = [], [], False, []
    for i, chip in enumerate(chips):
        w, h = chip['size'][0] * MM_TO_UM, chip['size'][1] * MM_TO_UM
        cx, cy = chip['dx'] * MM_TO_UM, chip['dy'] * MM_TO_UM
        over = _intervals(box(cx - w / 2, cy - h / 2, cx + w / 2, cy + h / 2), shared)
        if not over:
            continue  # the line misses this chip
        substrates.append(_chip_substrate(chip, over))
        chip_design = design if chip is active else _chip_design(chip['script'])
        local = LineString([_to_local(chip, *a_shared), _to_local(chip, *b_shared)])
        prefix = f'L{i + 1}_'
        rows, chip_signals, chip_ground = _cut(chip_design, model, local, used, prefix)
        signals += chip_signals
        has_ground = has_ground or chip_ground
        face = chip['z_face'] * MM_TO_UM
        for row in rows:
            if row['conductors']:
                layers.append(_placed_layer(row, chip, prefix, face))
    return _stacked(model, ends, shared, layers, signals, has_ground, substrates)


def _build_whole(design: dict, model: dict, ends) -> dict:
    """The cross-section of a whole stack loaded as one design (stack_sim.py).

    The line is in the frame the chips share, and every chip's metal is already there on its own layers. It is cut
    once at the heights the layer rows resolve to; a flipped chip's sheet hangs from its face (`down`). Each chip's
    substrate spans the part of the line over that chip.
    """
    from backend.services import stack_sim

    resolved = stack_sim.resolve_model(model, design)
    line = LineString(ends)
    layers, signals, has_ground = _cut(design, resolved, line, {'ground'})
    rows = {int(r['layer']): r for r in resolved.get('layers') or [] if 'chip' in r}
    for row in layers:
        resolved_row = rows.get(int(row['layer']))
        if resolved_row is None:
            continue
        row['chip'] = resolved_row['chip']
        if resolved_row['down'] and row.get('sheet'):
            row.update({'down': True, 'z1_um': row['z0_um']})  # a sheet on a flipped chip, drawn down from the face
    substrates = []
    for sub in resolved['stack_substrates']:
        over = _intervals(box(*sub['rect_um']), line)
        if over:
            substrates.append({'chip': sub['chip'], 'label': sub['label'], 'material': sub['material'],
                               'z0_um': sub['z0_um'], 'z1_um': sub['z1_um'], 'thickness_um': sub['z1_um'] - sub['z0_um'],
                               'intervals': over, 'flipped': sub['flipped']})
    return _stacked(model, ends, line, layers, signals, has_ground, substrates)


def _stacked(model: dict, ends, line: LineString, layers: list, signals: list, has_ground: bool,
             substrates: list) -> dict:
    """The cross-section of a stack of chips from what was cut along `line`, in the frame the chips share.

    The substrate is the bottom chip's: the first one the line is over.

    Raises
    ------
    CrossSectionError
        When the line is over no chip, or crosses no metal or no signal conductor.
    """
    from backend.services.palace import manifest as palace_manifest

    if not substrates:
        raise CrossSectionError('The cross-section line is not over any chip of the stack.')
    if not any(c['conductors'] for c in layers):
        raise CrossSectionError('The cross-section line crosses no metal on any chip: draw it across the conductors.')
    if not signals:
        raise CrossSectionError('The cross-section line crosses no signal conductor on any chip, only ground: draw it '
                                'across at least one trace or pad.')
    zs = [z for row in layers for z in (row['z0_um'], row['z1_um'])]
    zs += [z for s in substrates for z in (s['z0_um'], s['z1_um'])]
    return {'line_um': [list(ends[0]), list(ends[1])], 'length_um': round(line.length, 4),
            'width_um': round(line.length, 4), 'z_range_um': [min(zs), max(zs)], 'layers': layers,
            'nets': {'signals': signals, 'ground': has_ground},
            'substrate': {**palace_manifest.substrate(model), 'thickness_um': substrates[0]['thickness_um']},
            'substrates': substrates, 'stacked': True}
