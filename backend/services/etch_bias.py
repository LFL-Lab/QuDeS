"""Etch bias: every edge of the metal moves back, perpendicular to itself, by a given distance.

The etch removes a little more metal than the mask says. A trace comes out narrower, a gap wider and a pad smaller, all
by the bias on every edge. A straight edge simply moves inwards, a curved one is pulled in along its normal (the offset
curve), and a corner stays a sharp corner. The bias is one number for the whole design, in micrometers in the document
and the scripts (``etch_bias`` / ``QUDES_ETCH_BIAS``).

The bias is applied to the exported shapes before the ground plane is worked out. Metal shapes shrink and the cut-outs
of the ground plane (``subtract`` shapes) grow, so the ground plane's edges move back too, except along the chip's own
outline, which is not etched. Helper geometry and junctions are left as drawn.
"""
from __future__ import annotations

import math
from typing import Any

from backend.services.geometry_export import _encode_polygons, geom_from_polygons

# Miter limit of the offset, in multiples of the bias. A corner sharper than this is cut off instead of running out
# to a long spike.
MITRE_LIMIT = 5.0


def bias_mm(value: Any) -> float:
    """Convert an etch bias in micrometers to mm.

    None, '', non-numbers, non-finite and non-positive values all mean no bias and give 0.0.
    """
    try:
        bias_um = float(value)
    except (TypeError, ValueError):
        return 0.0
    if math.isfinite(bias_um) and bias_um > 0:
        return bias_um / 1000.0
    return 0.0


def apply(shapes: list[dict], bias: float) -> None:
    """Shrink every metal shape and grow every cut-out by `bias`, in place.

    Parameters
    ----------
    shapes : list of dict
        Exported shapes with encoded ``polygons``. Helper shapes, junctions and empty shapes are skipped.
    bias : float
        The etch bias in mm. Zero leaves the shapes untouched.
    """
    if not bias:
        return
    for shape in shapes:
        if shape.get('helper') or not shape.get('polygons') or shape.get('kind') == 'junction':
            continue
        geom = geom_from_polygons(shape['polygons'])
        offset = bias if shape.get('subtract') else -bias
        moved = geom.buffer(offset, join_style='mitre', mitre_limit=MITRE_LIMIT)
        shape['polygons'] = _encode_polygons(moved) if not moved.is_empty else []
