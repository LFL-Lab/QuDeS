"""The process geometry Simulate takes from the user: the substrate's thickness and each 3D-solid metal layer's.

The app has no values of its own for either, since they are a process's numbers. A single chip's substrate thickness
comes from the Design tab's chip or is typed on the Model & GDS tab. A chip of a stack has its own, from the Design
tab's Chip stack. A 2D sheet needs no thickness, and a thickness of 0 means a sheet.

``require(model, design)`` is what the Ansys build, the mesh (and so the Palace export) and the 3D view call first. It
raises MissingThickness naming every field still blank. The other helpers read a value without making one up.
"""
from __future__ import annotations

SUBSTRATE_FIELD = 'the substrate thickness (Model & GDS tab, Substrate, Thickness)'
_NM_PER_UM = 1000.0


class MissingThickness(ValueError):
    """A thickness Simulate needs is blank. The message names every such field."""


def _num(v) -> float | None:
    """Return `v` as a float, or None for a blank, a bool, text that is not a number, or NaN."""
    if v is None or v == '' or isinstance(v, bool):
        return None
    try:
        number = float(v)
    except (TypeError, ValueError):
        return None
    if number != number:  # NaN is not a value
        return None
    return number


def substrate_um(model: dict) -> float | None:
    """Return the single chip's substrate thickness (um), or None while it is not set."""
    thickness = _num((model or {}).get('substrate_thickness'))
    if thickness is not None and thickness > 0:
        return thickness
    return None


def layer_nm(row: dict) -> float | None:
    """Return a layer row's thickness (nm) as set (0 is a sheet), or None while it is blank."""
    thickness = _num((row or {}).get('thickness'))
    if thickness is not None and thickness >= 0:
        return thickness
    return None


def is_sheet(row: dict) -> bool:
    """Return whether a layer is a 2D sheet: modeled as one, or 0 thick."""
    return (row.get('model') or 'solid') == 'sheet' or layer_nm(row) == 0


def layer_field(row: dict) -> str:
    """Return how the error message names a layer's thickness field."""
    name = row.get('name') or f"metal_L{row.get('layer')}"
    return (f"the thickness of layer {row.get('layer')} ({name}), a 3D solid (Model & GDS tab, Layer stack, Thickness; "
            'or model it as a 2D sheet)')


def missing(model: dict, design: dict | None = None) -> list[str]:
    """Return the thicknesses still blank.

    These are the substrate's (for a single chip; a stack's chips have their own) and each included 3D-solid layer's.
    """
    from backend.services import stack_sim

    model = model or {}
    fields = []
    if not stack_sim.is_stack(design) and substrate_um(model) is None:
        fields.append(SUBSTRATE_FIELD)
    for row in model.get('layers') or []:
        if not isinstance(row, dict) or not row.get('include', True):
            continue
        if not is_sheet(row) and layer_nm(row) is None:
            fields.append(layer_field(row))
    return fields


def message(fields: list[str]) -> str:
    """Return the error message naming the blank `fields`."""
    return 'Set ' + '; '.join(fields) + '. The app has no process thicknesses of its own.'


def require(model: dict, design: dict | None = None) -> None:
    """Raise MissingThickness naming every thickness still blank (see ``missing``)."""
    fields = missing(model, design)
    if fields:
        raise MissingThickness(message(fields))


def layer_um(row: dict) -> float:
    """Return a layer row's thickness in um for the geometry.

    A sheet is 0. A 3D solid needs its own thickness, else MissingThickness is raised.
    """
    thickness = layer_nm(row)
    if thickness is None:
        if (row.get('model') or 'solid') == 'sheet':
            return 0.0
        raise MissingThickness(message([layer_field(row)]))
    return thickness / _NM_PER_UM
