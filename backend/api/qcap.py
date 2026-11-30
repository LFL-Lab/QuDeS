"""QCap routes for Modules > QCap capacitance and the Capacitance database.

They report the status of the models and the dataset and download them, give the QCap estimate of picked components
of a build, browse the dataset, and solve one dataset design by QCap beside its Q3D matrix. See ``services/qcap``.
"""
from __future__ import annotations

from typing import Any

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel

from backend.api.gds_source import GdsRef, guarded as gds_guarded
from backend.services import gds_source
from backend.services.qcap import compare, dataset, estimate as qcap_estimate, host, layout, store
from backend.services.tracker import designs as tracker_designs, tracked

router = APIRouter(prefix='/api/qcap', tags=['qcap'])


@router.get('/status')
def status() -> dict[str, Any]:
    """The models (here or not, their published accuracy), the dataset tables, the downloads and the worker."""
    return {**store.status(), 'worker': host.worker.state()}


class DownloadRequest(BaseModel):
    what: str = 'models'  # 'models' | 'dataset'
    force: bool = False


def _downloader(what: str) -> store.Downloader:
    """The downloader for 'models' or 'dataset'; anything else is a 400."""
    if what == 'models':
        return store.models_download
    if what == 'dataset':
        return store.dataset_download
    raise HTTPException(status_code=400, detail=f'Unknown download {what!r}: models or dataset')


@router.post('/download')
def download(req: DownloadRequest) -> dict[str, Any]:
    """Starts downloading the models or the dataset tables into the app's data folder (poll /status)."""
    return _downloader(req.what).start(force=req.force)


@router.post('/download/cancel')
def cancel(req: DownloadRequest) -> dict[str, Any]:
    """Cancel the download of the models or the dataset tables."""
    return _downloader(req.what).cancel()


class EstimateRequest(BaseModel):
    design: dict[str, Any] | None = None  # the `design` of the last build of the Design tab's document
    gds: GdsRef | None = None  # instead of `design`: a cell open in GDS 4 Fab (then `instances` are its body names)
    instances: list[str]  # the picked components, or the picked bodies of the GDS cell
    method: str = 'qcap'  # 'qcap' | 'qcap-fast'
    margin_um: float = 200.0  # metal this far around the selection is included (and clipped there)
    eps: dict[str, float] | None = None  # {'lo'}: a substrate permittivity instead of the chip's material


@router.post('/estimate')
@tracked('estimate.qcap', 'QCap capacitance', 'estimate', source=tracker_designs.or_gdsfab('design-doc'))
def estimate(req: EstimateRequest) -> dict[str, Any]:
    """QCap's Maxwell matrix (fF) of the nets around the picked components, ground excluded, with its range notes.

    The layout is the Design tab's last build (`design`) or a cell open in GDS 4 Fab (`gds`): its bodies are the nets,
    named as ``/api/gds-source/bodies`` lists them, and the roles of its layers are the request's.
    """
    design, extra = req.design, {}
    if req.gds is not None:
        found = gds_guarded(gds_source.from_doc, req.gds.doc_id, req.gds.cell, req.gds.roles, None)
        design = found.design
        extra = {'gds': {'cell': req.gds.cell, 'notes': found.notes}}
    try:
        return {**qcap_estimate.estimate(design or {}, req.instances, req.method, req.margin_um, req.eps), **extra}
    except qcap_estimate.EstimateError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except host.QcapError as exc:
        raise HTTPException(status_code=502, detail=str(exc)) from exc


def _dataset_call(fn, *args, **kwargs):
    """Call a dataset function and turn its errors into HTTP errors."""
    try:
        return fn(*args, **kwargs)
    except dataset.DatasetError as exc:
        code = 409 if 'not downloaded' in str(exc) else 404
        raise HTTPException(status_code=code, detail=str(exc)) from exc
    except (layout.QcapLayoutError, store.StoreError, compare.CompareError) as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except OSError as exc:  # a GDS that could not be fetched
        raise HTTPException(status_code=502, detail=f'Could not fetch the layout: {exc}') from exc


@router.get('/dataset/families')
def families() -> dict[str, Any]:
    """List the design families of the dataset."""
    return _dataset_call(dataset.families)


@router.get('/dataset/designs')
def designs(family: str | None = None, split: str | None = None, n_conductors: int | None = None,
            labelled: bool | None = True, search: str | None = None, offset: int = 0, limit: int = 50) -> dict[str, Any]:
    """List one page of dataset designs that match the filters."""
    return _dataset_call(dataset.designs, family, split, n_conductors, labelled, search, offset, limit)


@router.get('/dataset/design')
def design(design_id: str) -> dict[str, Any]:
    """One design: row, generator options, Q3D matrix, reference simulation, geometry (fetches its GDS once)."""
    return _dataset_call(dataset.design, design_id)


class CompareRequest(BaseModel):
    design_id: str
    methods: list[str] = ['qcap']


@router.post('/dataset/compare')
def compare_(req: CompareRequest) -> dict[str, Any]:
    """The design's Q3D matrix beside QCap's (and QCap-Fast's), with the differences."""
    unknown = [method for method in req.methods if method not in compare.METHODS]
    if unknown or not req.methods:
        raise HTTPException(status_code=400, detail=f'Methods are qcap and qcap-fast (got {req.methods})')
    try:
        return _dataset_call(compare.compare, req.design_id, tuple(req.methods))
    except host.QcapError as exc:
        raise HTTPException(status_code=502, detail=str(exc)) from exc
