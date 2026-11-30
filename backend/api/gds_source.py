"""Routes of the GDS source of the modules: the layers of a cell open in GDS 4 Fab with their roles, and its bodies.

Modules > QCap capacitance and Modules > Meander resonator can take the cell open in GDS 4 Fab instead of a built
design. These routes give the page what it needs to set the layer roles and to pick nets. The conversion is
``services/gds_source``; the layout is the document GDS 4 Fab holds (``services/gdsfab``).
"""
from __future__ import annotations

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel

from backend.services import gds_source
from backend.services.gdsfab import GdsError

router = APIRouter(prefix='/api/gds-source', tags=['gds-source'])


class GdsRef(BaseModel):
    """A cell of a layout open in GDS 4 Fab, and how to read it."""

    doc_id: str
    cell: str
    roles: dict[str, str] = {}  # layer 'L/D' -> 'metal' | 'cut' | 'ignore'; a layer left out has its default role
    strip_um: float | None = None  # a protrusion of the ground narrower than this is a signal strip (see gds_source)
    path: str | None = None  # the layout's file, as the page knows it (the server's own record is used)


def guarded(fn, *args, **kwargs):
    """Call a gds_source function and turn its errors into a 400 that says why."""
    try:
        return fn(*args, **kwargs)
    except (GdsError, gds_source.GdsSourceError) as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@router.post('/layers')
def layers(ref: GdsRef) -> dict:
    """The layers of the cell with the role each gets, and the file and cell they belong to."""
    return guarded(gds_source.table_from_doc, ref.doc_id, ref.cell, ref.roles)


@router.post('/bodies')
def bodies(ref: GdsRef) -> dict:
    """The bodies (nets) of the cell with the given roles: name, area, whether it is the ground, and its polygons (um)."""
    return guarded(gds_source.from_doc, ref.doc_id, ref.cell, ref.roles, ref.strip_um).summary()
