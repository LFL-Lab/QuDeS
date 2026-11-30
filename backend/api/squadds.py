"""SQuADDS routes for the Design tab's Design from targets panel.

They report the database's status and download it, query the designs closest to target Hamiltonian parameters, and
turn a chosen design into Design-tab components. See ``services/squadds``.
"""
from __future__ import annotations

from typing import Any

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel

from backend.services.layout.document import LayoutDocError
from backend.services.squadds import host, store, systems, to_design

router = APIRouter(prefix='/api/squadds', tags=['squadds'])


@router.get('/status')
def status() -> dict[str, Any]:
    """Report the database, the download and the worker, and what the panel offers.

    The database part says which files are here, where and how big. The download part gives the bytes so far. The
    systems, targets and metrics the panel offers are included as well.
    """
    return {**store.status(), 'worker': host.worker.state(), **systems.describe()}


class DownloadRequest(BaseModel):
    force: bool = False  # download again even the files that are there


@router.post('/download')
def download(req: DownloadRequest) -> dict[str, Any]:
    """Starts downloading the database into the app's data folder (a background job: poll /status)."""
    return store.downloader.start(force=req.force)


@router.post('/download/cancel')
def cancel_download() -> dict[str, Any]:
    """Cancel the database download."""
    return store.downloader.cancel()


@router.post('/warm')
def warm() -> dict[str, Any]:
    """Starts the worker and reads the database, so the first query does not wait for SQuADDS's import."""
    host.warm()
    return host.worker.state()


class QueryRequest(BaseModel):
    system: str = 'qubit_cavity'
    targets: dict[str, Any]
    num_top: int = 5
    metric: str = 'Euclidean'
    interpolate: bool = True


@router.post('/query')
def query(req: QueryRequest) -> dict[str, Any]:
    """The designs closest to the targets ({rows, interpolated, ranges, outside, notes}; see library.Library.query)."""
    try:
        systems.check_query(req.system, req.targets, req.num_top, req.metric)
    except systems.QueryError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    if not store.downloaded():
        raise HTTPException(status_code=409, detail='The SQuADDS database is not downloaded yet')
    try:
        return host.query(system=req.system, targets=req.targets, num_top=req.num_top, metric=req.metric,
                          interpolate=req.interpolate)
    except host.SquaddsInputError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except host.SquaddsError as exc:
        raise HTTPException(status_code=502, detail=str(exc)) from exc


class ToDesignRequest(BaseModel):
    doc: dict[str, Any]
    design: dict[str, Any]
    mode: str = 'add'  # 'add': new components; 'apply': the sizes onto component `target`
    target: str | None = None
    system: str | None = None
    chip: str | None = None  # the chip of a stack the new components go on


@router.post('/to-design')
def to_design_(req: ToDesignRequest) -> dict[str, Any]:
    """The design document with the chosen SQuADDS design added (or applied to `target`): {doc, added|changed, notes}."""
    try:
        if req.mode == 'add':
            return to_design.add(req.doc, req.design, system=req.system, chip=req.chip)
        if req.mode == 'apply':
            if not req.target:
                raise to_design.ToDesignError('Pick the component to apply the design to')
            return to_design.apply(req.doc, req.design, req.target)
        raise to_design.ToDesignError(f'Unknown mode {req.mode!r}')
    except (to_design.ToDesignError, LayoutDocError) as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
