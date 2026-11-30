"""Simulation routes: GDS export and background AEDT build and run jobs.

Geometry always comes from the backend's current design, including boolean edits. The frontend only sends the
normalized settings (``normalizeSettings()`` in ``frontend/src/sim/simSettings.js``).
"""
from __future__ import annotations

from pathlib import Path
from typing import Any

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel

from backend.services import design_loader, gds_export, sim_compare, sim_jobs
from backend.services.tracker import jobs as tracked_jobs, tracked

router = APIRouter(prefix='/api/sim', tags=['sim'])


class SettingsRequest(BaseModel):
    settings: dict[str, Any]


class JobRequest(SettingsRequest):
    # False: build the AEDT project only. True: build, then solve every design.
    run: bool = False


class DeleteProjectRequest(SettingsRequest):
    # True: only list the files that would be deleted.
    dry_run: bool = False


class RevealRequest(BaseModel):
    path: str


def current_design() -> tuple[dict, str]:
    """Return the loaded design as the builds see it, and its script's path.

    The mesh and Palace routes use this too.

    Raises
    ------
    HTTPException
        409 when no design is loaded.
    """
    loaded = design_loader.current()
    if not loaded or not loaded.get('design'):
        raise HTTPException(status_code=409, detail='No design is loaded.')
    return design_loader.for_build(loaded['design']), loaded['script_path']


def _jsonable(obj):
    """Turn the export summary's shapely geometry into GeoJSON-style dicts for the browser.

    The summary holds the fine-mesh bands, regions and gaps (in um) that the AEDT build uses.
    """
    if hasattr(obj, '__geo_interface__'):
        return obj.__geo_interface__
    if isinstance(obj, dict):
        return {key: _jsonable(value) for key, value in obj.items()}
    if isinstance(obj, (list, tuple)):
        return [_jsonable(value) for value in obj]
    return obj


class PickSaveRequest(SettingsRequest):
    kind: str = 'aedt'  # 'aedt' (the project a build writes) or 'gds' (the file Export GDS writes)


def _default_save(model: dict, kind: str = 'aedt') -> tuple[Path, str]:
    """The folder and file name the settings give for the AEDT project, or for the GDS when ``kind`` is 'gds'.

    The folder is the project folder of the settings. Left blank, it is the simulations folder beside the design
    script. The name is the project name.
    """
    name = (model.get('project_name') or '').strip() or 'simulation'
    folder, filename = Path.cwd(), f'{name}.aedt'
    try:
        script = (design_loader.current() or {}).get('script_path') or '.'
        paths = sim_jobs.resolve_paths({**model, 'project_name': name}, script)
        folder = Path(paths['project_dir'])
        if kind == 'gds':
            folder, filename = Path(paths['gds']).parent, Path(paths['gds']).name
    except (sim_jobs.SettingsError, OSError):
        if kind == 'gds':
            filename = f'{name}.gds'
    return folder, filename


def _path_answer(path: Path) -> dict:
    """{path, directory, name} of a project or GDS path."""
    return {'path': str(path), 'directory': str(path.parent), 'name': path.stem}


@router.post('/aedt-path')
def aedt_path(req: PickSaveRequest) -> dict:
    """Where a build saves the AEDT project, without asking: the project folder and name of the settings.
    {path, directory, name}."""
    folder, filename = _default_save(req.settings.get('model') or {}, 'aedt')
    return _path_answer(folder / filename)


@router.post('/pick-aedt-save')
def pick_aedt_save(req: PickSaveRequest) -> dict:
    """Native "save as" dialog for the AEDT project a build writes, or for the GDS Export GDS writes (kind 'gds').

    The dialog starts at the folder and name the settings give, and the user may change either. The answer is
    {path, directory, name}, or {path: None} when canceled.
    """
    from backend.services import file_dialog

    folder, filename = _default_save(req.settings.get('model') or {}, req.kind)
    # The simulations folder may not exist yet, so start at its nearest existing parent.
    start = next((candidate for candidate in (folder, *folder.parents) if candidate.is_dir()), None)
    if req.kind == 'gds':
        title, kinds = 'Save the GDS as', [('GDS layout', '*.gds')]
    else:
        title, kinds = 'Save the AEDT project as', [('AEDT project', '*.aedt')]
    try:
        # Replacing is asked about later, by /save-check, and only when something would change.
        path = file_dialog.pick_save_file(title, kinds, str(start) if start else None, filename,
                                          confirm_overwrite=False)
    except Exception as exc:  # no display, or Tk is missing
        raise HTTPException(status_code=500, detail=f'Could not open a file dialog: {exc}') from exc
    if not path:
        return {'path': None}
    return _path_answer(Path(path))


class SaveCheckRequest(PickSaveRequest):
    path: str


@router.post('/save-check')
def save_check(req: SaveCheckRequest) -> dict:
    """Say what saving over ``path`` would do, by comparing the file with what would be written.

    The answer is {exists, changed, results}. ``changed`` is false when the file already holds exactly what would be
    saved, so there is nothing to replace. ``results`` is the <name>.aedtresults folder that replacing an AEDT project
    deletes, or null.
    """
    design, _ = current_design()
    path = Path(req.path)
    if not path.is_file():
        return {'exists': False, 'changed': True, 'results': None}
    model = req.settings.get('model') or {}
    try:
        if req.kind == 'gds':
            return {'exists': True, 'changed': sim_compare.gds_would_change(design, model, path), 'results': None}
        changed = sim_compare.aedt_would_change(path, sim_compare.build_fingerprint(design, req.settings))
    except (sim_jobs.SettingsError, gds_export.GdsExportError, OSError) as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    results_dir = path.with_suffix('.aedtresults')
    if changed and results_dir.is_dir():
        return {'exists': True, 'changed': changed, 'results': str(results_dir)}
    return {'exists': True, 'changed': changed, 'results': None}


@router.post('/export-gds')
def export_gds(req: SettingsRequest) -> dict:
    """Write the GDS of the loaded design to the path the settings give."""
    design, script = current_design()
    model = req.settings.get('model') or {}
    try:
        paths = sim_jobs.resolve_paths(model, script)
        # This GDS is for fabrication, so structures put on a GDS layer of their own go there.
        return _jsonable(gds_export.write_gds(design, model, paths['gds'], gds_layers=True))
    except (sim_jobs.SettingsError, gds_export.GdsExportError) as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except OSError as exc:
        raise HTTPException(status_code=400, detail=f'Could not write GDS: {exc}') from exc


@router.post('/cross-section')
def cross_section_preview(req: SettingsRequest) -> dict:
    """What a Q2D build draws along the model's cross-section line.

    That is the layers' conductors as intervals along the line, and the substrate. For a chip of a stack there is one
    substrate per chip, with their heights; the other chips are run from their scripts.
    """
    from backend.services import cross_section

    design, _ = current_design()
    try:
        return cross_section.build(design, req.settings.get('model') or {})
    except cross_section.CrossSectionError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@router.post('/scene')
def scene_preview(req: SettingsRequest) -> dict:
    """The 3D model a build makes (``services/sim_scene.py``), for the Simulate page's 3D view.

    It holds the substrate, the vacuum box, each layer's metal at its height, and the wave and lumped ports.
    """
    from backend.services import sim_scene

    design, _ = current_design()
    try:
        return sim_scene.build(design, req.settings.get('model') or {})
    except sim_scene.SceneError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@router.post('/jobs')
@tracked('em.aedt', 'AEDT build / solve', 'em', source='simulate', job=tracked_jobs.AEDT)
def start_job(req: JobRequest) -> dict:
    """Start building the AEDT project, and solving it when ``run`` is set."""
    design, script = current_design()
    try:
        return sim_jobs.start('build', design, req.settings, script, run=req.run)
    except sim_jobs.JobBusy as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc
    except sim_jobs.SettingsError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@router.get('/jobs/current')
def current_job(since: int = 0) -> dict | None:
    """The current build job, with its log from line ``since`` on."""
    return sim_jobs.current(since)


@router.get('/jobs/{job_id}')
def get_job(job_id: str, since: int = 0) -> dict:
    """One job, with its log from line ``since`` on."""
    job = sim_jobs.get(job_id, since)
    if job is None:
        raise HTTPException(status_code=404, detail='Unknown job.')
    return job


@router.post('/jobs/{job_id}/cancel')
def cancel_job(job_id: str) -> dict:
    """Cancel a job."""
    job = sim_jobs.cancel(job_id)
    if job is None:
        raise HTTPException(status_code=404, detail='Unknown job.')
    return job


@router.post('/delete-project')
def delete_project(req: DeleteProjectRequest) -> dict:
    """Delete the AEDT project (.aedt + .aedtresults) and its exported results (<name>_results); the GDS stays."""
    _, script = current_design()
    try:
        return sim_jobs.delete_project(req.settings.get('model') or {}, script, dry_run=req.dry_run)
    except sim_jobs.SettingsError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except sim_jobs.ProjectInUse as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc


@router.post('/reveal', status_code=204)
def reveal(req: RevealRequest) -> None:
    """Show a build output (project, GDS, results) in the file manager.

    That is Explorer, Finder or the Linux desktop's own (``services/reveal.py``).
    """
    path = Path(req.path)
    if not path.exists():
        raise HTTPException(status_code=404, detail=f'Not found: {path}')
    from backend.services import reveal as reveal_svc

    try:
        reveal_svc.reveal(path)
    except reveal_svc.RevealError as exc:
        raise HTTPException(status_code=501, detail=str(exc)) from exc
