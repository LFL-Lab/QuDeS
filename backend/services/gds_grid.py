"""The GDS grid of a design: one database unit, or a two-step snap.

Every design has a grid its GDS is written on. By default it is a single unit of 1 nm, or the database unit of the GDS
file the design was imported from when that file is finer (0.5 nm, 0.1 nm). A process that wants it can set a
two-step snap instead: all geometry goes to a coarse grid first, then to a fine one. The coarse step is a whole
multiple of the fine step, and the fine step is the GDS database unit.

The setting is a list of steps in micrometers, coarsest first, kept as ``gds_grid_um`` in the Design tab's document,
in the design JSON a build makes, in the generated scripts (``QUDES_GDS_GRID_UM``, or the Qiskit Metal design's
``qudes_gds_grid_um`` metadata) and in a GDS 4 Fab document. It is written only when it is not the default ``[0.001]``.

Only plain validation runs at import time, so the layout environments can use this module too. Shapely is imported
where geometry is snapped.
"""
from __future__ import annotations

import math
from typing import Any

DEFAULT_UNIT_UM = 0.001  # the single 1 nm unit of a design that sets nothing, um
DEFAULT_STEPS_UM = (DEFAULT_UNIT_UM,)
TWO_STEP_DEFAULT_UM = (0.005, 0.001)  # what the Design tab offers when the two-step snap is turned on, um
MAX_STEPS = 2
KEY = 'gds_grid_um'  # the key in a document or a design JSON
SCRIPT_NAME = 'QUDES_GDS_GRID_UM'  # the variable of a generated gdsfactory, gdswell or DeviceLayout script
METADATA_KEY = 'qudes_gds_grid_um'  # the Qiskit Metal design's metadata entry
# How far a ratio of two steps may be from a whole number and still count as one (float steps such as 0.005 / 0.001).
_RATIO_TOL = 1e-6


class GridError(ValueError):
    """A grid setting that is not valid. The message is shown to the user."""


def validate(raw: Any) -> tuple[float, ...]:
    """Return the grid steps of a setting, in um, coarsest first.

    Parameters
    ----------
    raw : Any
        None for the default, a number for a single unit, or a list of one or two numbers (um).

    Returns
    -------
    tuple of float
        One unit, or the coarse and the fine step.

    Raises
    ------
    GridError
        For more than two steps, a step that is not a positive number, or a coarse step that is not a whole multiple
        of the fine one (larger than it).
    """
    if raw is None:
        return DEFAULT_STEPS_UM
    values = raw if isinstance(raw, (list, tuple)) else [raw]
    if not values:
        return DEFAULT_STEPS_UM
    if len(values) > MAX_STEPS:
        raise GridError(f'The GDS grid has at most {MAX_STEPS} steps (a coarse and a fine one), got {len(values)}')
    steps = []
    for value in values:
        try:
            step = float(value)
        except (TypeError, ValueError):
            raise GridError(f'A GDS grid step must be a number (um), got {value!r}') from None
        if not math.isfinite(step) or step <= 0:
            raise GridError(f'A GDS grid step must be above 0 um, got {value!r}')
        steps.append(step)
    if len(steps) == 2:
        coarse, fine = steps
        ratio = coarse / fine
        if ratio < 2 - _RATIO_TOL or abs(ratio - round(ratio)) > _RATIO_TOL * ratio:
            raise GridError(f'The coarse GDS grid ({coarse:g} um) must be a whole multiple of the fine one '
                            f'({fine:g} um), larger than it')
    return tuple(steps)


def steps_of(holder: dict | None) -> tuple[float, ...]:
    """Return the grid steps (um, coarsest first) a document or a design JSON sets, else the default 1 nm."""
    return validate((holder or {}).get(KEY))


def unit_um(holder: dict | None) -> float:
    """Return the GDS database unit of a document or a design JSON, um: its finest step."""
    return steps_of(holder)[-1]


def setting(steps) -> list[float] | None:
    """Return the value to store for `steps`: the list, or None for the default single 1 nm unit."""
    steps = validate(steps)
    if len(steps) == 1 and abs(steps[0] - DEFAULT_UNIT_UM) < 1e-12:
        return None
    return list(steps)


def stamp(design: dict | None, steps) -> None:
    """Record `steps` on a design JSON in place, or take the key off for the default grid."""
    if design is None:
        return
    value = setting(steps)
    if value is None:
        design.pop(KEY, None)
    else:
        design[KEY] = value


def label(steps) -> str:
    """The grid in words, for notes and summaries: "1 nm", or "5 nm, then 1 nm"."""
    return ', then '.join(f'{s * 1000:g} nm' for s in validate(steps))


def script_line(holder: dict | None) -> str | None:
    """The generated script's line that carries the grid, or None for the default."""
    value = setting(steps_of(holder))
    if value is None:
        return None
    return f'{SCRIPT_NAME} = {value!r}  # um, coarsest first: the GDS grid (gds_grid.py)'


def snap(geom, steps):
    """Snap a shapely geometry to each step in turn, coarsest first, keeping it valid after every pass.

    The steps are in the geometry's own length unit.
    """
    import shapely

    for step in steps:
        geom = shapely.make_valid(shapely.set_precision(geom, step))
    return geom


def snap_design(design: dict) -> dict:
    """Return a copy of a design JSON with every shape and ground polygon snapped to the design's grid.

    The polygons are in design units and the steps in um, so the steps are converted with the design's ``units``.
    Zero-width lines are left as they are. A shape that snaps away to nothing keeps no polygons. A design with no
    shapes and no ground is returned as it is.
    """
    from backend.services.geometry_export import UNIT_TO_UM, encode_polygons, geom_from_polygons

    scale = UNIT_TO_UM.get(design.get('units') or 'mm')
    if scale is None or not (design.get('shapes') or design.get('ground')):
        return design
    steps = [s / scale for s in steps_of(design)]

    def snapped(polygons):
        if not polygons:
            return polygons
        return encode_polygons(snap(geom_from_polygons(polygons), steps))

    out = dict(design)
    if design.get('shapes'):
        out['shapes'] = [{**s, 'polygons': snapped(s.get('polygons'))} for s in design['shapes']]
    if design.get('ground'):
        out['ground'] = [{**g, 'polygons': snapped(g.get('polygons'))} for g in design['ground']]
    return out
