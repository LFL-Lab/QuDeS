"""Cut-outs that go through other components' metal, for Qiskit Metal.

In Qiskit Metal a subtract shape cuts only the ground plane. A junction cut-out placed on a qubit's arm would leave the
arm's metal whole. A component class with ``QUDES_CUTS_METAL = True`` (such as JunctionCutout), and every component
named in ``also`` (the cut-outs a junction connection places), therefore has its subtract shapes taken out of the metal
of every other component they overlap, on the same chip and layer, after everything is built.

The script the Design tab writes carries the same function, see :func:`source`.
"""
from __future__ import annotations

import inspect


def qudes_cut_metal(design, also=()):
    """Take the subtract shapes of components marked QUDES_CUTS_METAL, and of the components named in `also`, out of the other
    components' polygons they overlap."""
    from shapely.geometry import MultiPolygon, Polygon
    from shapely.ops import unary_union

    poly = design.qgeometry.tables.get('poly')
    if poly is None or poly.empty:
        return
    cutters = {c.id for c in design._components.values() if getattr(type(c), 'QUDES_CUTS_METAL', False) or c.name in set(also)}
    if not cutters:
        return
    cuts = poly[poly['component'].isin(cutters) & poly['subtract'].astype(bool)]
    if cuts.empty:
        return
    for idx, row in poly.iterrows():
        if row['component'] in cutters or bool(row['subtract']) or bool(row.get('helper')):
            continue
        same = cuts[(cuts['chip'] == row['chip']) & (cuts['layer'] == row['layer'])]
        if same.empty:
            continue
        geom = row['geometry']
        hit = [g for g in same['geometry'] if g.intersects(geom)]
        if not hit:
            continue
        cut = geom.difference(unary_union(hit))
        if not isinstance(cut, (Polygon, MultiPolygon)):  # a collection: only its polygons
            cut = MultiPolygon([g for g in getattr(cut, 'geoms', []) if isinstance(g, Polygon)])
        # every piece stays (a cut-out can leave a piece of metal apart from the rest)
        if not cut.is_empty:
            poly.at[idx, 'geometry'] = cut


def source() -> str:
    """Return the source of :func:`qudes_cut_metal`, for the script the Design tab writes."""
    return inspect.getsource(qudes_cut_metal)
