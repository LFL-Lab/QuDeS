"""Mirroring for Qiskit Metal, which has none of its own.

A component drawn by Metal is reflected afterwards, geometry and pins, across its own x axis: the line through its
position at its orientation. This matches how gdsfactory and gdswell (KLayout) mirror, which is to flip y and then turn.

The Design tab uses it to keep a component looking the same from the top of a stack when it moves between a face-up and
a face-down chip. The script the Design tab writes carries the same function, see :func:`source`.
"""
from __future__ import annotations

import inspect


def qudes_mirror(design, component, x0, y0, angle_deg):
    """Reflect `component`'s geometry and pins across the line through (x0, y0) at angle_deg (its own x axis), in place."""
    import math

    import numpy as np
    from shapely.ops import transform

    a = math.radians(angle_deg)
    c2, s2 = math.cos(2 * a), math.sin(2 * a)

    def point(x, y):
        dx, dy = np.asarray(x) - x0, np.asarray(y) - y0
        return x0 + c2 * dx + s2 * dy, y0 + s2 * dx - c2 * dy

    def vector(v):
        return np.array([c2 * v[0] + s2 * v[1], s2 * v[0] - c2 * v[1]])

    for table in design.qgeometry.tables.values():
        if table is None or table.empty or 'component' not in table.columns:
            continue
        rows = table['component'] == component.id
        if rows.any():
            table.loc[rows, 'geometry'] = table.loc[rows, 'geometry'].apply(lambda g: transform(point, g))
    for pin in component.pins.values():
        pts = np.asarray(pin['points'], dtype=float)
        pin['points'] = np.array([point(px, py) for px, py in pts])[::-1]  # reversed: the normal stays on the same side
        pin['middle'] = np.array(point(*pin['middle']))
        for key in ('normal', 'tangent'):
            if key in pin and pin[key] is not None:
                pin[key] = vector(pin[key])


def source() -> str:
    """Return the source of :func:`qudes_mirror`, as it goes into a generated script."""
    return inspect.getsource(qudes_mirror)
