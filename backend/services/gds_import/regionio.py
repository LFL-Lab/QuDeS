"""KLayout Regions to and from plain lists, so geometry can cross the process boundary to an engine host.

A region travels as ``[polygon, ...]``, a polygon as ``[hull, hole, ...]`` and a ring as ``[[x, y], ...]``, all in
units of the import's grid (integers). The grid is 1 nm, or the file's database unit when that is finer, and
`using_unit` sets it for the code that runs inside it (each job and each engine host call sets its own).
"""
from __future__ import annotations

import contextlib
from contextvars import ContextVar

import klayout.db as db

DEFAULT_UNIT_UM = 0.001  # the import's grid unless the file is finer: 1 nm, in micrometers
_unit_um: ContextVar[float] = ContextVar('gds_import_unit_um', default=DEFAULT_UNIT_UM)


def unit_for_dbu(dbu: float) -> float:
    """The grid unit in micrometers for a file with database unit `dbu`: 1 nm, or `dbu` when that is finer."""
    return DEFAULT_UNIT_UM if dbu >= DEFAULT_UNIT_UM - 1e-12 else float(dbu)


def unit_um() -> float:
    """The import's grid unit in micrometers (what one integer step of a region is)."""
    return _unit_um.get()


@contextlib.contextmanager
def using_unit(unit: float):
    """Run the code inside with `unit` (micrometers) as the grid unit, and restore the previous one after."""
    token = _unit_um.set(float(unit))
    try:
        yield
    finally:
        _unit_um.reset(token)


def um_to_units(um: float) -> int:
    """A length in micrometers as whole grid units."""
    return int(round(um / unit_um()))


def tol_nm_of(tol_um: float) -> int:
    """A tolerance in micrometers as whole grid units (at least 1)."""
    return max(1, um_to_units(tol_um))


def pack(region: db.Region) -> list:
    """`region` as a list of polygons, each a list of rings (hull first, then holes) of [x, y] in grid units."""
    polygons = []
    for poly in region.each():
        rings = [[[p.x, p.y] for p in poly.each_point_hull()]]
        for hole in range(poly.holes()):
            rings.append([[p.x, p.y] for p in poly.each_point_hole(hole)])
        polygons.append(rings)
    return polygons


def unpack(data: list) -> db.Region:
    """The region of a packed list of polygons (the inverse of pack). None or empty gives an empty region."""
    region = db.Region()
    for rings in data or []:
        poly = db.Polygon([db.Point(x, y) for x, y in rings[0]])
        for hole in rings[1:]:
            poly.insert_hole([db.Point(x, y) for x, y in hole])
        region.insert(poly)
    return region


def pack_roles(roles: dict[str, db.Region]) -> dict:
    """Every non-empty role packed, keyed by role."""
    return {key: pack(region) for key, region in roles.items() if not region.is_empty()}


def unpack_roles(data: dict) -> dict[str, db.Region]:
    """Packed roles back as regions (the inverse of pack_roles)."""
    return {key: unpack(packed) for key, packed in (data or {}).items()}


def to_um(data: list) -> list:
    """Packed polygons in micrometers (floats), for payloads that people or other tools read."""
    return [[[[x * unit_um(), y * unit_um()] for x, y in ring] for ring in rings] for rings in data]
