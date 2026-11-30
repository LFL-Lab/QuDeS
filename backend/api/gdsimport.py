"""GDS import routes, shared by the Design and Simulate tabs.

The flow is to look at a GDS file, recreate it in a design tool (Qiskit Metal, gdswell or gdsfactory) as a layout
document, and check the result against the file. The document uses library components where they reproduce the file
and plain polygons where they do not.

Converting takes from seconds to minutes, because every piece is fitted by building candidate components, so it runs as
a job. ``POST /convert`` returns the job id, and ``GET /jobs/{id}`` says how far it is and holds the result when done.
"""
from __future__ import annotations

import threading
import time
import uuid
from typing import Any

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel

from backend.services.gds_import import deconstruct, pipeline
from backend.services.gds_import.roles import layer_map_from_roles
from backend.services.layout import files, manager
from backend.services.layout.document import LayoutDocError

router = APIRouter(prefix='/api/gds-import', tags=['gds-import'])

_jobs: dict[str, dict] = {}
_lock = threading.Lock()
MAX_JOBS = 20


class AnalyzeRequest(BaseModel):
    path: str
    top: str | None = None
    # {"1/0": "metal" | "cut" | "helper" | "ignore"}: overrides of the roles layers get by default
    layers: dict[str, str] | None = None


@router.post('/analyze')
def analyze(req: AnalyzeRequest) -> dict[str, Any]:
    """Describe a GDS file: its cells, layers and the roles the layers get."""
    try:
        source = deconstruct.open_source(req.path, req.top)
        return deconstruct.analyze(source, layer_map_from_roles(req.layers or {}))
    except deconstruct.GdsImportError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


class ConvertRequest(BaseModel):
    path: str
    tool: str
    top: str | None = None
    layers: dict[str, str] | None = None
    tol_um: float = pipeline.DEFAULT_TOL_UM
    mode: str = 'exact'  # exact | approximate | polygons
    name: str | None = None
    recenter: bool | str = 'auto'
    thin_um: float | None = None
    # cut CPW traces free from the ground at their shorts and from pads (services/gds_import/cpw_split.py)
    cpw_split: bool = True
    # tolerances of that rule ({'max_width_um': 30, 'max_gap_um': 30, ...}); the defaults when left out
    cpw_settings: dict[str, float] | None = None
    # write <name>.py (what Simulate loads) and <name>.design.json (to reopen in the Design tab) when done
    save: bool = False
    directory: str | None = None


def _run(job_id: str, req: ConvertRequest) -> None:
    """Run one conversion in its thread and record how it ended in the job."""
    job = _jobs[job_id]

    def progress(text: str, fraction: float) -> None:
        job['progress'] = {'text': text, 'fraction': round(fraction, 3)}

    try:
        conversion = pipeline.Conversion(
            req.path, req.tool, top=req.top, layer_map=layer_map_from_roles(req.layers or {}), tol_um=req.tol_um,
            mode=req.mode, name=req.name, recenter=req.recenter, thin_um=req.thin_um, cpw_split=req.cpw_split,
            cpw_settings=req.cpw_settings, progress=progress, canceled=lambda: job['cancel'])
        result = conversion.run()
        if req.save:
            progress('Saving the design', 0.95)
            result['files'] = files.save(result['doc'], manager.script(result['doc']), req.directory)
        job.update(status='done', result=result, progress={'text': 'Done', 'fraction': 1.0})
    except pipeline.ConversionCanceled:
        job.update(status='cancelled', error='Canceled')
    except (deconstruct.GdsImportError, LayoutDocError, ValueError) as exc:
        job.update(status='error', error=str(exc), code=400)
    except manager.EngineUnavailable as exc:
        job.update(status='error', error=str(exc), code=409)
    except (manager.LayoutError, OSError) as exc:
        job.update(status='error', error=str(exc), code=502)
    except Exception as exc:  # noqa: BLE001 - a job must always end
        job.update(status='error', error=f'{type(exc).__name__}: {exc}', code=500)
    finally:
        job['finished'] = time.time()


def _evict_finished_jobs() -> None:
    """Make room for a new job by dropping the earliest finished ones. The caller holds ``_lock``."""
    if len(_jobs) < MAX_JOBS:
        return
    excess = len(_jobs) - MAX_JOBS + 1
    # Running jobs have no 'finished' time and sort last. Among the oldest, only finished jobs are dropped.
    oldest_first = sorted(_jobs, key=lambda jid: _jobs[jid].get('finished', float('inf')))
    for jid in oldest_first[:excess]:
        if _jobs[jid]['status'] != 'running':
            del _jobs[jid]


@router.post('/convert')
def convert(req: ConvertRequest) -> dict[str, Any]:
    """Start converting a GDS file into a layout document; returns the job id."""
    if req.tool not in ('metal', 'gdswell', 'gdsfactory'):
        raise HTTPException(status_code=400, detail='The GDS import supports Qiskit Metal, gdswell and gdsfactory.')
    with _lock:
        _evict_finished_jobs()
        job_id = uuid.uuid4().hex[:12]
        _jobs[job_id] = {'id': job_id, 'status': 'running', 'cancel': False, 'started': time.time(),
                         'progress': {'text': 'Starting', 'fraction': 0.0}}
    threading.Thread(target=_run, args=(job_id, req), daemon=True).start()
    return {'job': job_id}


def _view(job: dict) -> dict:
    """The job as the page sees it: without the cancel flag, with the elapsed time in seconds."""
    # Copy first, in one step. The worker adds keys while this runs, and iterating the live dict could fail with
    # 'dictionary changed size during iteration'.
    snapshot = dict(job)
    view = {key: value for key, value in snapshot.items() if key not in ('cancel',)}
    view['elapsed'] = round((snapshot.get('finished') or time.time()) - snapshot['started'], 1)
    return view


@router.get('/jobs/{job_id}')
def job_status(job_id: str) -> dict[str, Any]:
    """Report a conversion job's progress, and its result once it is done."""
    job = _jobs.get(job_id)
    if job is None:
        raise HTTPException(status_code=404, detail='No such import job (the app was restarted?).')
    return _view(job)


@router.post('/jobs/{job_id}/cancel')
def cancel(job_id: str) -> dict[str, Any]:
    """Ask a conversion job to stop at its next check."""
    job = _jobs.get(job_id)
    if job is None:
        raise HTTPException(status_code=404, detail='No such import job.')
    job['cancel'] = True
    return _view(job)
