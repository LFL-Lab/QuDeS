"""Take a GDS file apart: its layers, and the pieces that could each be one component.

``open_source`` reads the file. ``analyze`` is what the dialog shows before converting: cells, layers with a guessed
role, and the size. ``pieces`` splits the geometry into the parts the importer tries to recognize one by one.

How the pieces are found, in order of how much the file helps:

1. Instances. A file made by a design tool (gdswell, gdsfactory, DeviceLayout, a Metal export with cells) is
   hierarchical: every instance placed in the top cell is a component, and the cell's name is kept as a hint to what
   it is. A top cell that only wraps one other cell is looked through.
2. Shapes. Geometry drawn directly in the cell, or a flat file, is grouped by touching: everything that overlaps or
   shares an edge, across all layers, is one piece.
3. Necks. ``split_necks``, used on a piece that matched nothing, separates thin runs of metal and cut-out
   (transmission lines) from the wide bodies (pads, pockets), so a qubit and the line that leaves it can be recognized
   separately.

A piece is ``{id, name, hint, kind, roles: {role: Region}}`` with roles as in roles.py, on the import's grid (1 nm, or the file's finer unit).
"""
from __future__ import annotations

import functools
import re
from typing import Any

import klayout.db as db

from backend.services.gds_import import roles as rl
from backend.services.gds_import.regionio import unit_for_dbu, unit_um, using_unit

MAX_INSTANCES = 5000  # beyond this, recognizing instances one by one takes too long


class GdsImportError(ValueError):
    """A file or request that cannot be used; the message is shown to the user."""


class Source:
    """A GDS file read into KLayout: its layout, the cell being imported and the file's path."""

    def __init__(self, layout: db.Layout, cell: db.Cell, path: str):
        self.layout, self.cell, self.path = layout, cell, path

    @property
    def unit_um(self) -> float:
        """The grid the import works on, in micrometers: 1 nm, or the file's database unit when that is finer."""
        return unit_for_dbu(self.layout.dbu)


def _on_source_grid(func):
    """Run `func(src, ...)` with the import grid of the file `src`, whatever grid the caller has set."""
    @functools.wraps(func)
    def wrapper(src: Source, *args, **kwargs):
        with using_unit(src.unit_um):
            return func(src, *args, **kwargs)
    return wrapper


def open_source(path: str, top: str | None = None) -> Source:
    """Read a GDS file and pick the cell to import.

    Parameters
    ----------
    path : str
        The file to read.
    top : str, optional
        The cell to import. Without it the top cell is used, or the largest one when there are several.

    Returns
    -------
    Source

    Raises
    ------
    GdsImportError
        When the file cannot be read, has no cells, or has no cell named `top`.
    """
    layout = db.Layout()
    try:
        layout.read(str(path))
    except Exception as exc:  # noqa: BLE001 - klayout raises RuntimeError with the reason
        raise GdsImportError(f'Could not read {path}: {exc}') from exc
    if top:
        cell = layout.cell(top)
        if cell is None:
            raise GdsImportError(f'No cell {top!r} in {path}')
        return Source(layout, cell, str(path))
    tops = layout.top_cells()
    if not tops:
        raise GdsImportError(f'{path} has no cells')
    cell = max(tops, key=lambda c: c.bbox().area()) if len(tops) > 1 else tops[0]
    return Source(layout, cell, str(path))


def _own_shapes(layout: db.Layout, cell: db.Cell) -> bool:
    """Whether the cell draws any shape itself, rather than only through its instances."""
    return any(not cell.shapes(li).is_empty() for li in layout.layer_indexes())


def _array_members(cell: db.Cell):
    """Every placed copy in the cell, array members one by one, as (child cell, transformation)."""
    for inst in cell.each_inst():
        for trans in inst.cell_inst.each_cplx_trans():
            yield inst.cell, trans


def unwrap(src: Source) -> tuple[db.Cell, db.ICplxTrans]:
    """The cell whose children are the components, and the transformation from it to the top cell's frame.

    Cells that draw nothing themselves and hold exactly one copy of another cell are looked through.
    """
    cell, trans = src.cell, db.ICplxTrans()
    while not _own_shapes(src.layout, cell):
        members = list(_array_members(cell))
        if len(members) != 1:
            break
        child, child_trans = members[0]
        cell, trans = child, trans * child_trans
    return cell, trans


def _box_um(box: db.Box) -> list[float]:
    """A box on the import's grid (1 nm, or the file's finer unit) as [left, bottom, right, top] in micrometers."""
    return [round(v * unit_um(), 4) for v in (box.left, box.bottom, box.right, box.top)]


@_on_source_grid
def analyze(src: Source, layer_map: dict | None = None) -> dict:
    """What the import dialog shows: cells, layers with the role they will get, and the overall size.

    Parameters
    ----------
    src : Source
        The file, as open_source read it.
    layer_map : dict, optional
        A ``classify_layer`` layer map.

    Returns
    -------
    dict
        ``path``, ``top``, ``dbu``, ``cells``, ``instances``, ``unwrapped_to``, ``bbox`` (um), ``layers`` (one row per
        layer with its role, polygon count, area and box) and ``grid_note`` (the file's unit) when it is finer than 1 nm.
    """
    layers = []
    for (layer, datatype), region in sorted(rl.layer_regions(src.layout, src.cell).items()):
        key = rl.role_key(layer, datatype, layer_map)
        layers.append({
            'key': f'{layer}/{datatype}', 'layer': layer, 'datatype': datatype,
            'role': 'ignore' if key is None else rl.role_of_key(key), 'role_key': key,
            'polygons': region.count(), 'area_um2': round(rl.area_um2(region), 3),
            'bbox': _box_um(region.bbox()),
        })
    cell, _ = unwrap(src)
    members = list(_array_members(cell))
    box = src.cell.dbbox()
    grid_nm = src.layout.dbu * 1000
    return {
        'path': src.path, 'top': src.cell.name, 'dbu': src.layout.dbu,
        'cells': src.layout.cells(), 'instances': len(members), 'unwrapped_to': cell.name,
        'bbox': [round(v, 4) for v in (box.left, box.bottom, box.right, box.top)],
        'layers': layers,
        'grid_note': f'The file uses a {grid_nm:g} nm grid, which the import keeps.' if grid_nm < 0.999 else None,
    }


def _clean(name: str) -> str:
    """A cell name without the hashes and counters design tools add.

    For example 'double_pad_transmon_a1b2c3_4' becomes 'double_pad_transmon'.
    """
    name = re.sub(r'\$\d+$', '', name)
    parts = name.split('_')
    while len(parts) > 1 and (parts[-1].isdigit() or re.fullmatch(r'[0-9a-f]{6,}', parts[-1])):
        parts.pop()
    return '_'.join(parts)


def _clusters_of(roles: dict[str, db.Region], touch_nm: int = 1) -> list[dict[str, db.Region]]:
    """Group roles into pieces of geometry that touch, any role to any role."""
    footprint = db.Region()
    for region in roles.values():
        footprint.insert(region)
    grown = footprint.sized(touch_nm).merged()
    clusters = []
    for poly in grown.each():
        area = db.Region(poly)
        piece = {key: (region & area) for key, region in roles.items()}
        piece = {key: region for key, region in piece.items() if not region.is_empty()}
        if piece:
            clusters.append(piece)
    return clusters


@_on_source_grid
def pieces(src: Source, layer_map: dict | None = None, touch_nm: int = 1) -> list[dict[str, Any]]:
    """The parts of the file that could each be one component: placed instances first, then touching shapes.

    Parameters
    ----------
    src : Source
        The file, as open_source read it.
    layer_map : dict, optional
        A ``classify_layer`` layer map.
    touch_nm : int
        How close, in grid units (1 nm, or the file's finer unit), two shapes must be to count as touching.

    Returns
    -------
    list of dict
        ``{id, name, hint, kind, roles}`` per piece; ``kind`` is 'instance' or 'shapes'.

    Raises
    ------
    GdsImportError
        When the cell holds more than `MAX_INSTANCES` instances.
    """
    cell, base = unwrap(src)
    layout = src.layout
    found: list[dict[str, Any]] = []
    members = list(_array_members(cell))
    if len(members) > MAX_INSTANCES:
        raise GdsImportError(f'{len(members)} instances in the top cell: too many to recognize one by one '
                             f'(the limit is {MAX_INSTANCES}). Pick a cell with fewer instances.')
    for child, trans in members:
        roles = rl.to_roles(rl.instance_regions(layout, child, base * trans), layer_map)
        if roles:
            found.append({'id': f'p{len(found) + 1}', 'name': child.name, 'hint': _clean(child.name),
                          'kind': 'instance', 'roles': roles})
    own = rl.regions_by_layer(layout, lambda li: db.Region(cell.shapes(li)).transformed(base))
    own_roles = rl.to_roles(own, layer_map)
    for roles in _clusters_of(own_roles, touch_nm):
        found.append({'id': f'p{len(found) + 1}', 'name': f'shapes_{len(found) + 1}', 'hint': None, 'kind': 'shapes',
                      'roles': roles})
    return found


def split_necks(roles: dict[str, db.Region], thin_nm: int) -> list[dict[str, db.Region]]:
    """Separate wide bodies from thin runs.

    Of every role, what is wider than `thin_nm` is a body, rebuilt out to its original corners, and what is left is a
    run. Helper geometry always goes with the bodies.

    Parameters
    ----------
    roles : dict of str to klayout.db.Region
        The roles of one piece.
    thin_nm : int
        The widest a run may be, in grid units (1 nm, or the file's finer unit).

    Returns
    -------
    list of dict
        Pieces that each hold one connected body or run.
    """
    radius = max(thin_nm // 2, 1)
    bodies: dict[str, db.Region] = {}
    runs: dict[str, db.Region] = {}
    for key, region in roles.items():
        if rl.role_of_key(key) == 'helper':
            bodies[key] = region
            continue
        opened = region.sized(-radius).sized(radius)
        # Growing the opened region back inside the original restores the corners the opening rounded off.
        body = (opened.sized(radius) & region).merged()
        bodies[key] = body
        rest = (region - body).merged()
        if not rest.is_empty():
            runs[key] = rest
    split = []
    for group in (bodies, runs):
        group = {key: region for key, region in group.items() if not region.is_empty()}
        if group:
            split += _clusters_of(group)
    return split
