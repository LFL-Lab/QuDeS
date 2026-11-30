"""Results routes: export an AEDT project's results to files and serve them to the Results tab.

The export is a background job (``services/results_export.py``). Reading never needs AEDT, because the exports are
JSON files under ``<project>_results/native/``.

Everything is addressed by the .aedt path plus design, setup and object names. Names map to folders through
``results_parse.safe_name``, so a request cannot reach outside the native folder.
"""
from __future__ import annotations

import json
from pathlib import Path
from typing import Any

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel

from backend.services import file_dialog, results_export, results_parse, sim_jobs

router = APIRouter(prefix='/api/results', tags=['results'])


class PickRequest(BaseModel):
    initial_dir: str | None = None


class PathRequest(BaseModel):
    aedt_path: str


class ExportRequest(BaseModel):
    aedt_path: str
    designs: list[str] | None = None
    aedt_version: str | None = None


def _native(aedt_path: str) -> Path:
    """The native export folder of an .aedt project; a 400 for any other path."""
    project = Path(aedt_path).expanduser()
    if project.suffix.lower() != '.aedt':
        raise HTTPException(status_code=400, detail=f'Not an .aedt project: {aedt_path}')
    return results_export.native_dir(project.parent / f'{project.stem}_results')


def _json(path: Path) -> Any:
    """Read an exported JSON file; a 404 before the first export, a 500 when it cannot be read."""
    try:
        return json.loads(path.read_text(encoding='utf-8'))
    except FileNotFoundError as exc:
        raise HTTPException(status_code=404, detail='Not exported yet - run "Export results" first.') from exc
    except (OSError, ValueError) as exc:
        raise HTTPException(status_code=500, detail=f'Could not read {path.name}: {exc}') from exc


@router.post('/pick-file')
def pick_file(req: PickRequest) -> dict:
    """Native dialog for an AEDT project."""
    start = file_dialog.existing_dir(req.initial_dir)
    try:
        return {'path': file_dialog.pick_file('Open an AEDT project', [('AEDT project', '*.aedt')], start)}
    except Exception as exc:  # no display, or Tk is missing
        raise HTTPException(status_code=500, detail=f'Could not open a file dialog: {exc}') from exc


@router.post('/export')
def start_export(req: ExportRequest) -> dict:
    """Start exporting the project's results as a background AEDT job."""
    try:
        return sim_jobs.start_results(req.aedt_path, {
            'designs': req.designs, 'aedt_version': req.aedt_version,
        })
    except sim_jobs.JobBusy as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc
    except sim_jobs.SettingsError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@router.post('/close-aedt')
def close_aedt(req: PathRequest) -> dict:
    """Stop background (non-graphical) AEDT sessions and clear the project's stale lock."""
    _native(req.aedt_path)  # validates the .aedt path
    try:
        return sim_jobs.close_background_aedt(req.aedt_path)
    except sim_jobs.ProjectInUse as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc


@router.get('/jobs/current')
def current_export(since: int = 0) -> dict | None:
    """The last results export (running or finished); poll it, and cancel it, through /api/sim/jobs/{id}."""
    return sim_jobs.current_results(since)


@router.get('/index')
def index(aedt_path: str) -> dict:
    """What has been exported for the project: designs, their setups. {'exported': False} before the first export."""
    native = _native(aedt_path)
    if not (native / 'index.json').is_file():
        return {'exported': False, 'project': aedt_path, 'designs': []}
    exported = _json(native / 'index.json')
    # 'project' is where the project is now, the path asked with, so a project moved or copied together with its
    # results folder keeps working. Where it was when exported stays as 'exported_from'.
    return {'exported': True, **exported, 'project': aedt_path, 'exported_from': exported.get('project')}


def _setup_dir(aedt_path: str, design: str, setup: str) -> Path:
    """The export folder of one setup of one design."""
    return _native(aedt_path) / results_parse.safe_name(design) / results_parse.safe_name(setup)


@router.get('/setup')
def setup_results(aedt_path: str, design: str, setup: str) -> dict:
    """summary.json of one setup: convergence, mesh statistics, profile, S-parameters, mesh object list.

    The convergence is parsed again from its raw text, so an export written in any of the formats the parser reads (AEDT
    2025's '|' tables, the stop criteria) shows it, without exporting again.
    """
    summary = _json(_setup_dir(aedt_path, design, setup) / 'summary.json')
    convergence = summary.get('convergence')
    if isinstance(convergence, dict) and isinstance(convergence.get('raw'), str):
        summary['convergence'] = results_parse.parse_convergence(convergence['raw'])
    return summary


@router.get('/mesh')
def mesh(aedt_path: str, design: str, setup: str, object: str) -> dict:
    """The triangle mesh of one object (an entry of summary['mesh']['objects'])."""
    folder = _setup_dir(aedt_path, design, setup)
    summary = _json(folder / 'summary.json')
    mesh_objects = (summary.get('mesh') or {}).get('objects', [])
    entry = next((item for item in mesh_objects if item.get('name') == object), None)
    if entry is None or not entry.get('file'):
        raise HTTPException(status_code=404, detail=f'No mesh exported for {object}.')
    return _json(folder / 'mesh' / Path(entry['file']).name)
