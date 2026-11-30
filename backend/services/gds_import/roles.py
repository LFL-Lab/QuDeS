"""One vocabulary for comparing a GDS file with a layout built by a design tool.

Both sides are reduced to roles. ``"n/0"`` is the metal of chip layer n and ``"n/1"`` its ground cut-outs, the DRAW /
ETCH convention of the quantum PDKs that the rest of the app uses too. ``"helper:L/D"`` is geometry that is drawn but
not simulated, such as junctions, airbridges and text. A role is a merged KLayout Region on the import's grid (1 nm, or the file's finer unit).

``source_roles`` classifies a GDS cell with the same rules ``layout_export`` applies to gdswell and gdsfactory output,
so a layer map set here means the same thing as in a script's ``QUDES_LAYER_MAP``.

``design_roles`` reads the design JSON a tool's ``build`` returns. The ground plane is left out: it is derived from the
cut-outs and the chip rectangle, so it would only say how big the chip was drawn.
"""
from __future__ import annotations

from typing import Any, Callable

import klayout.db as db

from backend.services.gds_import.regionio import unit_um
from backend.services.layout_export import classify_layer

ROLE_NAMES = {'metal': 'Metal', 'cut': 'Cut-out', 'helper': 'Helper', 'ignore': 'Ignore'}

HELPER_PREFIX = 'helper:'


def role_key(layer: int, datatype: int, layer_map: dict | None = None, name: str | None = None) -> str | None:
    """The role of a GDS layer, or None when the layer map says to leave it out.

    Parameters
    ----------
    layer, datatype : int
        The GDS layer and datatype.
    layer_map : dict, optional
        A ``classify_layer`` layer map, keyed by (layer, datatype), 'layer/datatype' or layer name.
    name : str, optional
        The layer's name, when the file has one.

    Returns
    -------
    str or None
        ``'n/0'``, ``'n/1'`` or ``'helper:L/D'``.
    """
    for key in ((layer, datatype), f'{layer}/{datatype}', name):
        if key is not None and layer_map and layer_map.get(key) == 'ignore':
            return None
    spec = classify_layer(layer, datatype, name, layer_map)
    if spec['helper']:
        return f'helper:{layer}/{datatype}'
    return f"{spec['layer']}/{1 if spec['subtract'] else 0}"


def normalize(roles: dict[str, db.Region]) -> dict[str, db.Region]:
    """Roles as they are compared: merged, empty ones dropped, and helper geometry keyed by layer only.

    "helper:20/1" and "helper:20/0" both become "helper:20", because Qiskit Metal's helper geometry has a layer number
    and no datatype.
    """
    merged: dict[str, db.Region] = {}
    for key, region in roles.items():
        if key.startswith(HELPER_PREFIX):
            key = key.split('/', 1)[0]
        merged.setdefault(key, db.Region()).insert(region)
    return {key: region.merged() for key, region in merged.items() if not region.is_empty()}


def role_of_key(key: str) -> str:
    """'helper', 'cut' or 'metal' for a role key."""
    if key.startswith(HELPER_PREFIX):
        return 'helper'
    return 'cut' if key.endswith('/1') else 'metal'


def layer_map_from_roles(assignments: dict[str, str]) -> dict:
    """Turn the layer table's role per layer into a ``classify_layer`` layer map.

    Parameters
    ----------
    assignments : dict of str to str
        ``{'1/0': 'metal', '15/0': 'helper', ...}`` as the layer table sends it.

    Returns
    -------
    dict
        The layer map. A layer set to 'metal' or 'cut' keeps its layer number; its datatype is ignored.
    """
    layer_map: dict[Any, Any] = {}
    for key, role in (assignments or {}).items():
        layer_text, _, _datatype = key.partition('/')
        layer = int(layer_text)
        if role == 'metal':
            layer_map[key] = {'layer': layer, 'subtract': False}
        elif role == 'cut':
            layer_map[key] = {'layer': layer, 'subtract': True}
        elif role == 'helper':
            layer_map[key] = 'helper'
        elif role == 'ignore':
            layer_map[key] = 'ignore'
    return layer_map


def _scaled(region: db.Region, dbu: float) -> db.Region:
    """`region` from a layout with database unit `dbu` (um) onto the import's grid."""
    if abs(dbu - unit_um()) < 1e-12:
        return region
    return region.transformed(db.ICplxTrans(dbu / unit_um(), 0.0, False, 0, 0))


def regions_by_layer(layout: db.Layout, region_of: Callable[[int], db.Region]) -> dict[tuple[int, int], db.Region]:
    """Merged geometry per (layer, datatype), on the import's grid (1 nm, or the file's finer unit).

    Parameters
    ----------
    layout : klayout.db.Layout
        The layout the layers belong to.
    region_of : callable
        ``region_of(layer index)`` is a layer's geometry in the layout's database units.

    Returns
    -------
    dict of (int, int) to klayout.db.Region
        Empty layers are left out.
    """
    by_layer: dict[tuple[int, int], db.Region] = {}
    for layer_index in layout.layer_indexes():
        info = layout.get_info(layer_index)
        region = region_of(layer_index)
        if region.is_empty():
            continue
        by_layer[(info.layer, info.datatype)] = _scaled(region, layout.dbu).merged()
    return by_layer


def layer_regions(layout: db.Layout, cell: db.Cell) -> dict[tuple[int, int], db.Region]:
    """Merged geometry per (layer, datatype) of a cell and everything below it, on the import's grid (1 nm, or the file's finer unit)."""
    return regions_by_layer(layout, lambda li: db.Region(cell.begin_shapes_rec(li)))


def instance_regions(layout: db.Layout, inst_cell: db.Cell, trans: db.ICplxTrans) -> dict[tuple[int, int], db.Region]:
    """Like layer_regions for one placed instance of a cell (`trans` in the layout's database units)."""
    return regions_by_layer(layout, lambda li: db.Region(db.RecursiveShapeIterator(layout, inst_cell, li), trans))


def to_roles(by_layer: dict[tuple[int, int], db.Region], layer_map: dict | None = None) -> dict[str, db.Region]:
    """Geometry per (layer, datatype) gathered into merged roles; layers the map ignores are dropped."""
    roles: dict[str, db.Region] = {}
    for (layer, datatype), region in by_layer.items():
        key = role_key(layer, datatype, layer_map)
        if key is None:
            continue
        roles.setdefault(key, db.Region()).insert(region)
    return {key: region.merged() for key, region in roles.items() if not region.is_empty()}


def source_roles(layout: db.Layout, cell: db.Cell, layer_map: dict | None = None) -> dict[str, db.Region]:
    """The roles of a GDS cell and everything below it."""
    return to_roles(layer_regions(layout, cell), layer_map)


def _design_role_key(shape: dict) -> str:
    """The role key of one shape of a design JSON."""
    if shape.get('helper'):
        element = str(shape.get('element') or '')
        if '/' in element and element.replace('/', '').isdigit():
            return f'helper:{element}'
        return f"helper:{shape['layer']}/0"
    return f"{int(shape['layer'])}/{1 if shape.get('subtract') else 0}"


def design_roles(design: dict, only: set[str] | None = None) -> dict[str, db.Region]:
    """Roles of a built design, the design JSON of the layout engines.

    Parameters
    ----------
    design : dict
        The design JSON, with ``units`` and ``shapes``.
    only : set of str, optional
        Component names to limit it to.

    Returns
    -------
    dict of str to klayout.db.Region
        Normalized roles.
    """
    from backend.services.drc import UNIT_UM, _polygon_region

    factor = UNIT_UM[design.get('units') or 'mm']
    roles: dict[str, db.Region] = {}
    for shape in design.get('shapes', []):
        if not shape.get('polygons') or (only is not None and shape['component'] not in only):
            continue
        key = _design_role_key(shape)
        roles.setdefault(key, db.Region()).insert(_polygon_region(shape['polygons'], factor, unit_um()))
    return normalize(roles)


def area_um2(region: db.Region) -> float:
    """The area of a region on the import's grid (1 nm, or the file's finer unit), in um2."""
    return region.area() * unit_um() * unit_um()


def total_area(roles: dict[str, db.Region]) -> float:
    """The summed area of every role, in um2."""
    return sum(area_um2(r) for r in roles.values())


def bbox_nm(roles: dict[str, db.Region]) -> db.Box:
    """The box around every role, in grid units (1 nm, or the file's finer unit)."""
    box = db.Box()
    for region in roles.values():
        box += region.bbox()
    return box
