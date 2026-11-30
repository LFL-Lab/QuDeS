"""A design-like input built from a GDS cell, for the modules that read a layout.

Modules > QCap capacitance and Modules > Meander resonator ("From the design") take a built design: polygons per
chip, a ground plane and the components' metal. This module makes the same structure from one cell of a layout open in
GDS 4 Fab, so those modules can also work on a GDS file.

The roles of the GDS layers are the ones the Simulate Import GDS dialog uses (``gds_import.roles``): **Metal**,
**Cut-out** (etched from the metal) and **Ignore**. The default role of a layer is the one that dialog would guess.
Helper layers (junctions, airbridges, text) are not simulated, so they count as Ignore here.

The conversion, in the file's own frame and in um:

1. The metal is the union of the Metal layers minus the union of the Cut-out layers, of the cell and everything below
   it. The Cut-outs are subtracted from every Metal layer, so a Cut-out polygon is the etched area itself (the gaps
   around a trace or a pad); one that also covers the trace removes the trace.
2. Each connected piece of that metal is a body. A body is one net: the pieces touching along an edge are one body.
   The ground (below) is named ``ground``; the other bodies are ``body_1``, ``body_2`` ... from the largest area
   down.
3. The ground is the largest body that reaches the edge of the metal's bounding box (the bounding box of the Metal
   layers before the Cut-outs are taken out, the chip outline of a ground plane). When no body reaches it, the largest
   body is the ground and a note says so.
4. Optionally (``strip_um``), the signal strips are split off the ground body: a strip narrower than ``strip_um`` that
   runs into the ground (a shorted end of a CPW resonator) is part of the ground body by connectivity, but is signal
   metal. The ground is opened by half that width, and what the opening removes (narrow protrusions longer than a few
   widths) becomes ``strip_1``, ``strip_2`` ... Features of the ground narrower than ``strip_um`` are taken for strips
   too, so the value should be smaller than the ground's narrowest wanted feature.

The result has the shape of a Design-tab build: ``units`` 'um', one chip with the empty name, ``ground`` (the ground
body, its cut-outs already taken out), ``shapes`` (one per other body, ``component`` the body's name, ``element``
'metal') and ``components``. Nothing here needs a solver.
"""
from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any

import klayout.db as db

from backend.services.gds_import import regionio
from backend.services.gds_import import roles as rl

ROLES = ('metal', 'cut', 'ignore')
ROLE_LABELS = {key: rl.ROLE_NAMES[key] for key in ROLES}
GROUND_NAME = 'ground'
EDGE_TOL_UM = 0.01  # a body this close to the metal's bounding box edge reaches it
MIN_STRIP_AREA_FACTOR = 4.0  # a stripped-off piece smaller than this times (strip_um / 2)^2 is not a strip
UNIT = 'um'


class GdsSourceError(ValueError):
    """A cell that cannot be turned into a design, with the reason for the page."""


@dataclass
class Body:
    """One connected piece of metal."""

    name: str
    polygons: list  # [[hull, hole, ...], ...] in um, rings closed
    area_um2: float
    bbox: list  # [x0, y0, x1, y1] um
    ground: bool = False
    kind: str = 'body'  # 'body' or 'strip'


@dataclass
class GdsDesign:
    """The bodies of a cell and the design they make."""

    design: dict
    bodies: list[Body]
    bbox: list  # the metal's bounding box [x0, y0, x1, y1] um
    notes: list[str] = field(default_factory=list)

    @property
    def ground(self) -> Body | None:
        """The ground body, or None."""
        return next((b for b in self.bodies if b.ground), None)

    def summary(self) -> dict:
        """The bodies as plain data for the page (polygons included, for the viewer)."""
        return {'bbox': self.bbox, 'notes': self.notes,
                'bodies': [{'name': b.name, 'kind': b.kind, 'ground': b.ground, 'area_um2': round(b.area_um2, 3),
                            'bbox': b.bbox, 'polygons': b.polygons} for b in self.bodies]}


def default_role(layer: int, datatype: int) -> str:
    """The role the Import GDS dialog would give a layer, with Helper read as Ignore."""
    key = rl.role_key(layer, datatype)
    role = 'ignore' if key is None else rl.role_of_key(key)
    return role if role in ROLES else 'ignore'


def _regions(layout: db.Layout, cell: db.Cell) -> tuple[dict, float]:
    """Merged geometry per (layer, datatype) on the import's grid, and that grid's unit (um)."""
    unit = regionio.unit_for_dbu(layout.dbu)
    with regionio.using_unit(unit):
        return rl.layer_regions(layout, cell), unit


def layer_table(layout: db.Layout, cell: db.Cell, roles: dict | None = None) -> dict:
    """The layers of a cell with the role each gets.

    Parameters
    ----------
    layout : klayout.db.Layout
        The layout.
    cell : klayout.db.Cell
        The cell; its sub-cells are included.
    roles : dict, optional
        ``{'1/0': 'metal' | 'cut' | 'ignore'}`` as the page's table sends it. A layer it leaves out gets its default
        role. Unknown role names are an error.

    Returns
    -------
    dict
        ``cell``, ``bbox`` (um, every layer), ``roles`` (the labels) and ``layers``: ``key``, ``layer``, ``datatype``,
        ``polygons``, ``area_um2``, ``bbox``, ``role`` and ``default``.
    """
    regions, unit = _regions(layout, cell)
    given = _checked_roles(roles)
    rows = []
    for (layer, datatype), region in sorted(regions.items()):
        key = f'{layer}/{datatype}'
        default = default_role(layer, datatype)
        box = region.bbox()
        rows.append({'key': key, 'layer': layer, 'datatype': datatype, 'polygons': region.count(),
                     'area_um2': round(region.area() * unit * unit, 3), 'default': default,
                     'role': given.get(key, default),
                     'bbox': [round(v * unit, 4) for v in (box.left, box.bottom, box.right, box.top)]})
    box = cell.dbbox()
    return {'cell': cell.name, 'bbox': [round(v, 4) for v in (box.left, box.bottom, box.right, box.top)],
            'roles': ROLE_LABELS, 'layers': rows}


def _checked_roles(roles: dict | None) -> dict[str, str]:
    """The roles as a dict of layer key to role, raising GdsSourceError for a role that does not exist."""
    out = {}
    for key, role in (roles or {}).items():
        role = 'ignore' if role == 'helper' else role
        if role not in ROLES:
            raise GdsSourceError(f'Layer {key}: the role "{role}" is not one of {", ".join(ROLES)}.')
        out[str(key)] = role
    return out


def _metal(regions: dict, roles: dict[str, str]) -> tuple[db.Region, db.Region]:
    """(the metal minus the cut-outs, the metal alone) on the import's grid."""
    metal, cut = db.Region(), db.Region()
    for (layer, datatype), region in regions.items():
        key = f'{layer}/{datatype}'
        role = roles.get(key, default_role(layer, datatype))
        if role == 'metal':
            metal.insert(region)
        elif role == 'cut':
            cut.insert(region)
    metal = metal.merged()
    return (metal - cut.merged()).merged(), metal


def _um_polygons(region: db.Region, unit: float) -> list:
    """The polygons of a region as [hull, hole, ...] rings in um, each ring closed."""
    out = []
    for rings in regionio.pack(region):
        out.append([[[round(x * unit, 6), round(y * unit, 6)] for x, y in ring + [ring[0]]] for ring in rings])
    return out


def _body(name: str, poly: db.Polygon, unit: float, kind: str = 'body') -> Body:
    region = db.Region(poly)
    box = poly.bbox()
    return Body(name, _um_polygons(region, unit), poly.area() * unit * unit,
                [round(v * unit, 4) for v in (box.left, box.bottom, box.right, box.top)], kind=kind)


def _reaches(poly: db.Polygon, box: db.Box, tol: int) -> bool:
    """Whether a polygon's box reaches an edge of `box`."""
    b = poly.bbox()
    return b.left <= box.left + tol or b.bottom <= box.bottom + tol or b.right >= box.right - tol \
        or b.top >= box.top - tol


def _split_strips(ground: db.Region, width_um: float, unit: float) -> list[db.Polygon]:
    """The narrow protrusions of a ground region: what its opening by half of `width_um` removes.

    A strip running into the ground ends exactly at the ground's edge, because an opening cannot reach into a
    protrusion narrower than itself. Pieces smaller than ``MIN_STRIP_AREA_FACTOR`` times (width / 2) squared are the
    rounded corners of the ground, not strips.
    """
    r = max(int(round(width_um / 2 / unit)), 1)
    opened = ground.sized(-r).sized(r)
    thin = (ground - opened).merged()
    least = MIN_STRIP_AREA_FACTOR * (width_um / 2 / unit) ** 2
    return [p for p in thin.each() if p.area() >= least]


def build(layout: db.Layout, cell: db.Cell, roles: dict | None = None, strip_um: float | None = None) -> GdsDesign:
    """The bodies of a cell and the design they make (see the module docstring).

    Parameters
    ----------
    layout : klayout.db.Layout
        The layout.
    cell : klayout.db.Cell
        The cell; its sub-cells are included.
    roles : dict, optional
        The role of each layer (``layer_table``); layers it leaves out get their default.
    strip_um : float, optional
        Width (um) below which a protrusion of the ground body is a signal strip. None or 0 leaves the ground whole.

    Returns
    -------
    GdsDesign

    Raises
    ------
    GdsSourceError
        When no layer is Metal, or the Metal is all cut out.
    """
    regions, unit = _regions(layout, cell)
    given = _checked_roles(roles)
    metal, whole = _metal(regions, given)
    if whole.is_empty():
        raise GdsSourceError('No layer is set to Metal: set the role of at least one layer to Metal.')
    if metal.is_empty():
        raise GdsSourceError('The Cut-out layers remove all of the Metal.')
    box = whole.bbox()
    tol = max(int(round(EDGE_TOL_UM / unit)), 1)
    polys = sorted(metal.each(), key=lambda p: -p.area())
    notes: list[str] = []
    ground_at = next((i for i, p in enumerate(polys) if _reaches(p, box, tol)), None)
    if ground_at is None:
        ground_at = 0
        notes.append('No body reaches the edge of the metal: the largest body was taken as the ground.')
    ground_region = db.Region(polys[ground_at])
    others = [p for i, p in enumerate(polys) if i != ground_at]
    strips: list[db.Polygon] = []
    if strip_um and strip_um > 0:
        strips = sorted(_split_strips(ground_region, strip_um, unit), key=lambda p: -p.area())
        if strips:
            ground_region = (ground_region - _union(strips)).merged()
    gbox = ground_region.bbox()
    plane = Body(GROUND_NAME, _um_polygons(ground_region, unit), ground_region.area() * unit * unit,
                 [round(v * unit, 4) for v in (gbox.left, gbox.bottom, gbox.right, gbox.top)], ground=True)
    named = [_body(f'body_{k}', p, unit) for k, p in enumerate(others, 1)]
    named += [_body(f'strip_{k}', p, unit, 'strip') for k, p in enumerate(strips, 1)]
    return _assemble([plane] + named, [round(v * unit, 4) for v in (box.left, box.bottom, box.right, box.top)], notes)


def _union(polys: list[db.Polygon]) -> db.Region:
    region = db.Region()
    for p in polys:
        region.insert(p)
    return region.merged()


def _assemble(bodies: list[Body], bbox: list, notes: list[str]) -> GdsDesign:
    """The design dict of a list of bodies, the ground ones as the ground plane."""
    ground = [b for b in bodies if b.ground]
    ground_polygons = [p for b in ground for p in b.polygons]
    shapes = [{'component': b.name, 'element': 'metal', 'chip': '', 'layer': 1, 'kind': 'polygon',
               'polygons': b.polygons, 'helper': False, 'subtract': False}
              for b in bodies if not b.ground]
    design: dict[str, Any] = {
        'units': UNIT,
        'ground': [{'chip': '', 'layer': 1, 'polygons': ground_polygons}],
        'shapes': shapes,
        'components': [{'name': b.name, 'class_name': 'GdsBody', 'options': {}} for b in bodies if not b.ground],
    }
    return GdsDesign(design, bodies, bbox, notes)


def from_doc(doc_id: str, cell: str, roles: dict | None = None, strip_um: float | None = None) -> GdsDesign:
    """``build`` for one cell of a layout open in GDS 4 Fab.

    Raises
    ------
    backend.services.gdsfab.GdsError
        When the layout is not open or has no such cell.
    GdsSourceError
        As ``build``.
    """
    from backend.services import gdsfab

    doc = gdsfab.get(doc_id)
    with doc.lock:
        return build(doc.layout, doc.cell(cell), roles, strip_um)


def table_from_doc(doc_id: str, cell: str, roles: dict | None = None) -> dict:
    """``layer_table`` for one cell of a layout open in GDS 4 Fab, with the file's path (None for an unsaved layout)."""
    from backend.services import gdsfab

    doc = gdsfab.get(doc_id)
    with doc.lock:
        table = layer_table(doc.layout, doc.cell(cell), roles)
    return {**table, 'doc_id': doc_id, 'path': str(doc.path) if doc.path else None}
