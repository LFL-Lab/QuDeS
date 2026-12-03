"""Routes behind the sidebar's Report Bug and Request Feature buttons.

Reports are queued locally and synced to GitHub Issues by ``services/reports.py``. Every route that opens a dialog or
writes a report is limited to this computer.
"""
from __future__ import annotations

from fastapi import APIRouter, Depends, HTTPException, Request
from pydantic import BaseModel

from backend.api.hpc import from_this_computer
from backend.api.system import app_version
from backend.services import file_dialog, reports

router = APIRouter(prefix='/api/reports', tags=['reports'])


def local_only(request: Request) -> None:
    """Picking files opens a dialog on this computer: only from this computer."""
    if not from_this_computer(request):
        raise HTTPException(status_code=403, detail='Reports can only be filed from this computer.')


class PickRequest(BaseModel):
    initial_dir: str | None = None


class InspectRequest(BaseModel):
    paths: list[str]


class Item(BaseModel):
    path: str
    include_large: bool = False


class CreateRequest(BaseModel):
    kind: str
    name: str
    project: str = ''
    description: str
    items: list[Item] = []
    page: str = ''


@router.get('')
def list_reports() -> dict:
    """List the filed reports and the state of the GitHub sync."""
    return {'reports': reports.list_reports(), 'sync': reports.sync_status()}


@router.post('/pick-files', dependencies=[Depends(local_only)])
def pick_files(req: PickRequest) -> dict:
    """Native dialog for files to attach to a report."""
    try:
        return {'paths': file_dialog.pick_files('Choose files to attach to the report', req.initial_dir)}
    except Exception as exc:  # no display, or Tk is missing
        raise HTTPException(status_code=500, detail=f'Could not open a file dialog: {exc}') from exc


@router.post('/pick-folder', dependencies=[Depends(local_only)])
def pick_folder(req: PickRequest) -> dict:
    """Native dialog for a folder to attach to a report."""
    try:
        return {'path': file_dialog.pick_folder('Choose a folder to attach to the report', req.initial_dir)}
    except Exception as exc:
        raise HTTPException(status_code=500, detail=f'Could not open a folder dialog: {exc}') from exc


@router.post('/inspect', dependencies=[Depends(local_only)])
def inspect(req: InspectRequest) -> dict:
    """Describe the chosen attachments: sizes, and whether they are too large to include by default."""
    return {'items': reports.inspect_paths(req.paths)}


@router.post('', dependencies=[Depends(local_only)])
def create(req: CreateRequest) -> dict:
    """File a bug report or feature request with its attachments."""
    items = [item.model_dump() for item in req.items]
    try:
        return reports.create(req.kind, req.name, req.project, req.description, items,
                              app_version=app_version(), page=req.page)
    except reports.ReportError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@router.get('/{report_id}/preview', dependencies=[Depends(local_only)])
def preview(report_id: str) -> dict:
    """What sending the report would do: the Issue's exact text, where it goes, and every file of the upload."""
    try:
        return reports.preview(report_id)
    except reports.ReportError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    except OSError as exc:
        raise HTTPException(status_code=404, detail='No such report.') from exc


class SendRequest(BaseModel):
    fingerprint: str


@router.post('/{report_id}/send', dependencies=[Depends(local_only)])
def send(report_id: str, req: SendRequest) -> dict:
    """Send the report as previewed. 409 when it or its destination changed since the preview."""
    try:
        return reports.send(report_id, req.fingerprint)
    except reports.ReportChanged as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc
    except reports.ReportError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except OSError as exc:
        raise HTTPException(status_code=404, detail='No such report.') from exc


@router.delete('/{report_id}', dependencies=[Depends(local_only)])
def delete(report_id: str) -> dict:
    """Remove a report and its copies from this computer. An Issue already on GitHub stays there."""
    try:
        reports.delete(report_id)
    except reports.ReportError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    return {'ok': True}


@router.post('/sync', dependencies=[Depends(local_only)])
def sync() -> dict:
    """Try every unsynced report now.

    Reports also sync by themselves while the app runs. A sync that is already running is not waited for; the answer
    says so ('running').
    """
    return reports.sync_pending(wait=False)
