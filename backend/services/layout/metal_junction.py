"""A junction connection's drawing for Qiskit Metal: a library junction class placed between two pins, and its leads.

Metal's junction classes (jj_manhattan, jj_dolan, SQUID_LOOP, BridgeFreeJunction, or a custom component with
``QUDES_JUNCTION = True``) are drawn wherever their own ``make`` puts them, and some ignore their orientation. So the
junction is built at the origin and moved afterwards, as a mirror is (``metal_mirror.py``). ``qudes_place_junction``
turns its drawing so its axis runs the way asked and puts the middle of its outline on the point asked. Its metal goes
into Metal's junction table, as a qubit's junction metal does, so Simulate leaves it out and puts a lumped junction in
its place (``jj_design_import.py``). Its cut-outs (subtract shapes) stay where they are.

``qudes_junction_leads`` draws the leads. They are lines of one width, with flat ends and mitered corners, through the
points given, less the boxes given (where a junction sits on a drawn path). They become junction metal of the junction
they belong to.

Both functions record what they drew in ``design.metadata``, which Simulate reads. ``qudes_junctions`` holds each
junction's middle, the way its line runs, and its length along the line and width across, in design units.
``qudes_junction_leads`` holds each connection's lead paths and width.

The script the Design tab writes carries both functions (``source()``) and calls them after ``gui.rebuild()``, which
draws every component again where its own options put it. So each function imports what it needs inside itself.
"""
from __future__ import annotations

import inspect


def qudes_place_junction(design, component, x, y, angle, axis='long', connection='', line=None):
    """Move a junction's drawing onto its place between two pins and record what was drawn.

    Parameters
    ----------
    design : QDesign
        The Metal design.
    component : QComponent
        The junction, built at the origin with orientation 0.
    x, y : float
        Where the middle of its outline goes (design units).
    angle : float
        The direction its axis points (degrees).
    axis : str
        Which axis that is: 'x' or 'y' of its own frame, or 'long' for the longer side of its outline.
    connection : str
        The junction connection it belongs to.
    line : float, optional
        The way the junction's line runs, pin to pin (degrees); `angle` when not given. Its length along the line and
        width across are measured in this direction.

    Returns
    -------
    dict
        The record kept in ``design.metadata['qudes_junctions'][component.name]``.

    Raises
    ------
    ValueError
        When the component draws nothing.

    Notes
    -----
    Its metal moves into the junction table; its cut-outs stay in their own tables.
    """
    import math

    import numpy as np
    from shapely import affinity
    from shapely.geometry import Polygon
    from shapely.ops import unary_union

    tables = design.qgeometry.tables
    rows = {}
    for kind, table in tables.items():
        if table is None or table.empty or 'component' not in table.columns:
            continue
        mask = table['component'] == component.id
        if mask.any():
            rows[kind] = mask

    def outline(kind, row):
        """Return a row's shape as an area: a path, or a junction drawn as a line, is buffered by its width."""
        g = row['geometry']
        if kind == 'path' or (kind == 'junction' and not isinstance(g, Polygon) and not hasattr(g, 'geoms')):
            w = float(row.get('width') or 0.0)
            return g.buffer(w / 2, cap_style=2, join_style=2) if w > 0 else g
        return g

    shapes = [outline(kind, row) for kind, mask in rows.items() for _i, row in tables[kind][mask].iterrows()
              if not bool(row.get('helper'))]
    if not shapes:
        raise ValueError(f'{component.name} draws nothing to place')
    x0, y0, x1, y1 = unary_union(shapes).bounds
    cx, cy = (x0 + x1) / 2, (y0 + y1) / 2
    natural = 0.0 if axis == 'x' or (axis == 'long' and x1 - x0 >= y1 - y0) else 90.0
    turn = float(angle) - natural
    c, s = math.cos(math.radians(turn)), math.sin(math.radians(turn))

    def point(px, py):
        """Turn a point by `turn` about the outline's middle and move that middle to (x, y)."""
        dx, dy = np.asarray(px) - cx, np.asarray(py) - cy
        return x + c * dx - s * dy, y + s * dx + c * dy

    def move(g):
        """Apply the same turn and move as ``point`` to a shape."""
        return affinity.affine_transform(g, [c, -s, s, c, x - c * cx + s * cy, y - s * cx - c * cy])

    moved = []
    for kind, mask in rows.items():
        table = tables[kind]
        table.loc[mask, 'geometry'] = table.loc[mask, 'geometry'].apply(move)
        if kind in ('poly', 'path'):
            # Its metal moves into the junction table as polygons of width 0, drawn as they are. Its cut-outs stay.
            keep = table[mask & ~table['subtract'].astype(bool) & ~table['helper'].astype(bool)]
            for _i, row in keep.iterrows():
                moved.append((str(row['name']), outline(kind, row), int(float(row['layer'])), str(row['chip'])))
            tables[kind] = table.drop(keep.index)
    for name, g, layer, chip in moved:
        design.qgeometry.add_qgeometry('junction', component.id, {name: g}, width=0, layer=layer, chip=chip)
    for pin in component.pins.values():
        pin['points'] = np.array([point(px, py) for px, py in np.asarray(pin['points'], dtype=float)])
        pin['middle'] = np.array(point(*pin['middle']))
        for key in ('normal', 'tangent'):
            if key in pin and pin[key] is not None:
                v = pin[key]
                pin[key] = np.array([c * v[0] - s * v[1], s * v[0] + c * v[1]])

    # Measure what was drawn along the junction's line and across it.
    run = float(angle if line is None else line)
    drawn = unary_union([move(g) for g in shapes])
    flat = affinity.rotate(drawn, -run, origin=(x, y))
    fx0, fy0, fx1, fy1 = flat.bounds
    ux, uy = math.cos(math.radians(run)), math.sin(math.radians(run))
    mid_u, mid_v = (fx0 + fx1) / 2 - x, (fy0 + fy1) / 2 - y
    record = {'connection': str(connection), 'class': type(component).__name__,
              'x': float(x + mid_u * ux - mid_v * uy), 'y': float(y + mid_u * uy + mid_v * ux), 'angle': run % 360,
              'length': float(fx1 - fx0), 'width': float(fy1 - fy0),
              'layer': int(float(design.parse_value(component.options.get('layer', 1)))),
              'chip': str(component.options.get('chip', 'main'))}
    design.metadata.setdefault('qudes_junctions', {})[component.name] = record
    return record


def qudes_junction_leads(design, owner, paths, width, cuts=(), connection=''):
    """Draw a junction connection's leads as junction metal of component `owner`, on its junction's layer.

    Parameters
    ----------
    design : QDesign
        The Metal design.
    owner : QComponent
        The junction the leads belong to.
    paths : list of list of [x, y]
        Each lead's points (design units). Each becomes a line `width` wide with flat ends and mitered corners.
    width : float
        The leads' width (design units).
    cuts : sequence of [x, y, angle, length, across]
        Boxes taken out of the leads, where a junction sits on a path (design units and degrees).
    connection : str
        The junction connection; the leads are recorded in ``design.metadata['qudes_junction_leads'][connection]``.
    """
    import math

    from shapely.geometry import LineString, Polygon
    from shapely.ops import unary_union

    record = design.metadata.get('qudes_junctions', {}).get(owner.name) or {}
    layer = int(record.get('layer') or 1)
    chip = str(record.get('chip') or owner.options.get('chip', 'main'))
    lines = [LineString([(float(px), float(py)) for px, py in pts]).buffer(float(width) / 2, cap_style=2, join_style=2)
             for pts in paths if len(pts) >= 2]
    metal = unary_union(lines) if lines else Polygon()
    boxes = []
    for bx, by, ba, bl, bw in cuts:
        ux, uy = math.cos(math.radians(ba)), math.sin(math.radians(ba))
        hl, hw = float(bl) / 2, float(bw) / 2
        boxes.append(Polygon([(bx + sx * hl * ux - sy * hw * uy, by + sx * hl * uy + sy * hw * ux)
                              for sx, sy in ((-1, -1), (1, -1), (1, 1), (-1, 1))]))
    if boxes:
        metal = metal.difference(unary_union(boxes))
    pieces = [g for g in getattr(metal, 'geoms', [metal]) if isinstance(g, Polygon) and not g.is_empty]
    if pieces:
        design.qgeometry.add_qgeometry('junction', owner.id, {f'qudes_lead_{k + 1}': g for k, g in enumerate(pieces)},
                                       width=0, layer=layer, chip=chip)
    design.metadata.setdefault('qudes_junction_leads', {})[str(connection)] = {
        'owner': owner.name, 'paths': [[[float(px), float(py)] for px, py in pts] for pts in paths], 'width': float(width),
        'layer': layer, 'chip': chip}


def source() -> str:
    """Return the two functions' source as they go into a generated script."""
    return inspect.getsource(qudes_place_junction) + '\n\n' + inspect.getsource(qudes_junction_leads)
