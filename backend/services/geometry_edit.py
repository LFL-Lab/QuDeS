"""Boolean operations (unite, subtract, merge into ground) on the exported design geometry.

The operations work on the JSON payload from `geometry_export.export_design`, not on the Qiskit Metal design, so the
script is never re-run. Every edit is a pure function that takes a design dict and returns a new one, which keeps undo
and redo in `design_loader` trivial: a stack of previous payloads.

The semantics follow Ansys and KLayout:

- Unite makes all selected shapes one body. Overlapping or touching parts merge. Disjoint parts stay separate polygons
  of the same body, and nothing is added to connect them.
- Subtract takes the first selected shape (the target) minus all the others (the tools). The tools are consumed unless
  ``keep_tools`` is set.
"""
from __future__ import annotations

import copy

from shapely.ops import unary_union

from backend.services.geometry_export import compute_ground, encode_polygons, geom_from_polygons


class EditError(ValueError):
    """A boolean edit cannot be done on the given selection. The message is shown to the user."""


def _next_id(shapes: list[dict]) -> int:
    """One more than the largest shape id, or 0 for an empty design."""
    return max((shape['id'] for shape in shapes), default=-1) + 1


def _counter(shapes: list[dict], prefix: str) -> int:
    """The smallest n >= 1 for which no shape is named ``f'{prefix}{n}'``."""
    n = 1
    names = {shape['element'] for shape in shapes}
    while f'{prefix}{n}' in names:
        n += 1
    return n


def _label(shape: dict) -> str:
    """The ``component.element`` name of a shape, as shown in messages and ``sources``."""
    return f"{shape['component']}.{shape['element']}"


def _pick(shapes: list[dict], ids: list[int]) -> list[dict]:
    """The shapes with the given ids, in selection order, after checking the selection can take part in a boolean."""
    by_id = {shape['id']: shape for shape in shapes}
    if len(set(ids)) != len(ids):
        raise EditError('The same shape was selected twice.')
    missing = [shape_id for shape_id in ids if shape_id not in by_id]
    if missing:
        raise EditError(f'Unknown shape id(s): {missing}')
    picked = [by_id[shape_id] for shape_id in ids]
    paths = [shape for shape in picked if not shape['polygons']]
    if paths:
        raise EditError(
            'Zero-width paths have no area and cannot be used in boolean operations: '
            + ', '.join(_label(shape) for shape in paths)
        )
    return picked


def _finalize(design: dict, shapes: list[dict]) -> dict:
    """A copy of `design` with new shapes and everything derived from them recomputed (ground, counts, layers)."""
    updated = dict(design)
    updated['shapes'] = shapes
    updated['ground'] = compute_ground(design['chips'], shapes, design.get('open_ends'), design.get('units') or 'mm')
    counts: dict[str, int] = {}
    for shape in shapes:
        counts[shape['component']] = counts.get(shape['component'], 0) + 1
    updated['components'] = [{**component, 'shape_count': counts.get(component['name'], 0)}
                             for component in design['components']]
    updated['layers'] = sorted({shape['layer'] for shape in shapes})
    return updated


def _body_of(target: dict) -> dict:
    """The result shape's fields copied from the target. Its geometry comes from the operation."""
    return copy.deepcopy({key: value for key, value in target.items() if key not in ('polygons', 'lines')})


def _replace(shapes: list[dict], target: dict, body: dict, removed: set) -> list[dict]:
    """The shapes with `body` in the target's place in draw order and the `removed` ids gone."""
    new_shapes = []
    for shape in shapes:
        if shape['id'] == target['id']:
            new_shapes.append(body)
        elif shape['id'] not in removed:
            new_shapes.append(shape)
    return new_shapes


def unite(design: dict, ids: list[int]) -> tuple[dict, int]:
    """Unite the selected shapes into one body.

    The body takes the first shape's place in draw order and the other shapes disappear.

    Parameters
    ----------
    design : dict
        The exported design payload.
    ids : list of int
        At least two shape ids, all on the same chip and layer and all metal or all cutouts.

    Returns
    -------
    tuple of (dict, int)
        The new design and the id of the united shape.

    Raises
    ------
    EditError
        The selection cannot be united.
    """
    if len(ids) < 2:
        raise EditError('Select at least two shapes to unite.')
    shapes = design['shapes']
    picked = _pick(shapes, ids)
    target = picked[0]
    for shape in picked[1:]:
        if shape['layer'] != target['layer'] or shape['chip'] != target['chip']:
            raise EditError('Unite needs all shapes on the same chip and layer.')
        if shape['subtract'] != target['subtract']:
            raise EditError('Cannot unite metal with a cutout (subtract) shape - use Subtract instead.')

    merged = unary_union([geom_from_polygons(shape['polygons']) for shape in picked])
    new_id = _next_id(shapes)
    body = {
        **_body_of(target),
        'id': new_id,
        'element': f"unite{_counter(shapes, 'unite')}",
        'kind': 'poly',
        'helper': False,
        'polygons': encode_polygons(merged),
        'lines': [],
        'sources': [_label(shape) for shape in picked],
    }
    return _finalize(design, _replace(shapes, target, body, set(ids))), new_id


def to_ground(design: dict, ids: list[int]) -> tuple[dict, None]:
    """Merge metal shapes into the ground plane.

    The shapes stay in the payload, flagged ``ground``, so that undo, regions and a later reload behave.
    `compute_ground` adds them to the plane.

    Returns
    -------
    tuple of (dict, None)
        The new design and ``None``, matching the other edits' (design, id) shape.

    Raises
    ------
    EditError
        Nothing is selected, or a selected shape is a cutout, a junction or a helper.
    """
    if not ids:
        raise EditError('Select the metal shapes to merge into the ground plane.')
    picked = _pick(design['shapes'], ids)
    not_metal = [_label(shape) for shape in picked
                 if shape['subtract'] or shape['kind'] == 'junction' or shape['helper']]
    if not_metal:
        raise EditError('Only metal shapes can be merged into ground (not cutouts or junctions): '
                        + ', '.join(not_metal))
    selected = set(ids)
    shapes = [{**shape, 'ground': True} if shape['id'] in selected else shape for shape in design['shapes']]
    return _finalize(design, shapes), None


def subtract(design: dict, ids: list[int], keep_tools: bool = False) -> tuple[dict, int]:
    """Subtract the tools ``ids[1:]`` from the target ``ids[0]``.

    Parameters
    ----------
    design : dict
        The exported design payload.
    ids : list of int
        The target's id first, then at least one tool id.
    keep_tools : bool
        Keep the tool shapes instead of consuming them.

    Returns
    -------
    tuple of (dict, int)
        The new design and the id of the result shape.

    Raises
    ------
    EditError
        The selection is too small or invalid, or nothing would be left of the target.
    """
    if len(ids) < 2:
        raise EditError('Select the target shape first, then at least one shape to subtract from it.')
    shapes = design['shapes']
    picked = _pick(shapes, ids)
    target, tools = picked[0], picked[1:]

    result = geom_from_polygons(target['polygons']).difference(
        unary_union([geom_from_polygons(tool['polygons']) for tool in tools])
    )
    polygons = encode_polygons(result)
    if not polygons:
        raise EditError('Nothing would be left of the target shape.')

    new_id = _next_id(shapes)
    body = {
        **_body_of(target),
        'id': new_id,
        'element': f"subtract{_counter(shapes, 'subtract')}",
        'kind': 'poly',
        'polygons': polygons,
        'lines': [],
        'sources': [_label(target)] + [f'-{_label(tool)}' for tool in tools],
    }

    removed = set() if keep_tools else {tool['id'] for tool in tools}
    return _finalize(design, _replace(shapes, target, body, removed)), new_id
