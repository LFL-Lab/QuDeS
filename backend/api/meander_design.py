"""Routes of Modules > Meander resonator, "From the design".

They map a CPW resonator of the loaded design (or of a cell open in GDS 4 Fab, ``gds``) onto L. Chen's coupled-line model (``services/meander_design``), with the
cross-sections solved by Palace on this computer. Because Palace runs here, every route is
limited to this computer.
"""
from __future__ import annotations

from typing import Any

from fastapi import APIRouter, Depends, HTTPException, Request
from pydantic import BaseModel

from backend.api.gds_source import GdsRef, guarded as gds_guarded
from backend.api.hpc import from_this_computer
from backend.api.sim import current_design
from backend.services import gds_source
from backend.services.meander_design import extract, job
from backend.services.palace import local as palace_local
from backend.services.tracker import designs as tracker_designs, jobs as tracked_jobs, tracked


def local_only(request: Request) -> None:
    """Refuse a request that does not come from this computer."""
    if not from_this_computer(request):
        raise HTTPException(status_code=403, detail='This route is only available from this computer.')


router = APIRouter(prefix='/api/meander-design', tags=['meander-design'], dependencies=[Depends(local_only)])


class DesignRequest(BaseModel):
    settings: dict[str, Any] = {}
    opts: dict[str, Any] = {}
    gds: GdsRef | None = None  # read this cell of a layout open in GDS 4 Fab instead of the Simulate design


def _design(req: DesignRequest) -> dict:
    """The design to read: the cell open in GDS 4 Fab when the request names one, else the one loaded in Simulate."""
    if req.gds is not None:
        return gds_guarded(gds_source.from_doc, req.gds.doc_id, req.gds.cell, req.gds.roles, req.gds.strip_um).design
    design, _ = current_design()
    return design


@router.post('/routes')
def routes(req: DesignRequest | None = None) -> dict:
    """List the CPW routes of the loaded design (or the GDS 4 Fab cell): their free ends, the meander found in each, and
    whether one looks like a resonator."""
    return {'routes': extract.candidates(_design(req or DesignRequest()))}


@router.get('/palace')
def palace() -> dict:
    """Can Palace run on this computer? {'ok', 'detail'} (its version line, or why not)."""
    ok, detail = palace_local.available()
    return {'ok': ok, 'detail': detail}


@router.post('/preview')
def preview(req: DesignRequest) -> dict:
    """The mapping of a route onto Chen's profile, with no field solve."""
    design = _design(req)
    try:
        return job.read_route(design, str(req.opts.get('route') or ''))
    except extract.ExtractError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@router.post('/estimate')
@tracked('estimate.meander-design', 'Meander resonator (from the design)', 'estimate',
         source=tracker_designs.or_gdsfab('simulate'), job=tracked_jobs.MEANDER_DESIGN)
def estimate(req: DesignRequest) -> dict:
    """Start the estimate of one route as the background job."""
    design = _design(req)
    try:
        return job.start(design, req.settings.get('model') or {}, req.opts)
    except job.JobError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc


@router.get('/status')
def status() -> dict:
    """Report the state of the estimate job."""
    return job.status()


@router.post('/cancel')
def cancel() -> dict:
    """Cancel the running estimate."""
    return job.cancel()
