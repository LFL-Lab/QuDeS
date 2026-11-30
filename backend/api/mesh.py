"""Routes of the Mesh page: make the initial mesh of the loaded design on this computer and look at it.

Meshing runs Meshwell in the mesh environment and is independent of any solver. The geometry comes from the Model & GDS
tab, and the element sizes, wavelength limit and fine-mesh rules come from the mesh tab of the settings. Palace takes
the resulting mesh file as its input. Every route is limited to this computer.
"""
from __future__ import annotations

from pathlib import Path
from typing import Any

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel

from backend.api.hpc import local_only
from backend.api.sim import current_design
from backend.services import design_loader  # noqa: F401 - tests patch the loaded design through this module
from backend.services.mesh import local, view
from backend.services.mesh.spec import MeshSpecError
from backend.services.tracker import jobs as tracked_jobs, tracked

router = APIRouter(prefix='/api/mesh', tags=['mesh'], dependencies=[Depends(local_only)])


class MeshRequest(BaseModel):
    settings: dict[str, Any]


def _mesh_dir() -> Path:
    """The folder of the mesh the viewer shows; a 404 when there is none yet."""
    folder = local.current_dir()
    if folder is None:
        raise HTTPException(status_code=404, detail='There is no mesh to show yet - generate it first.')
    return folder


def _viewer_call(fn):
    """Call ``fn`` with the loaded mesh view and turn viewer errors into HTTP errors."""
    try:
        return fn(view.load(local.view_path(_mesh_dir())))
    except view.MeshViewError as exc:
        raise HTTPException(status_code=404 if 'generate it first' in str(exc) else 400, detail=str(exc)) from exc


@router.post('')
@tracked('em.mesh', 'Mesh (Meshwell)', 'em', source='simulate', job=tracked_jobs.MESH)
def make_mesh(req: MeshRequest) -> dict:
    """Write the spec of the loaded design and mesh it here, in the background."""
    design, script = current_design()
    try:
        return local.start(design, req.settings, script)
    except MeshSpecError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except local.MeshError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc


@router.get('/status')
def mesh_status() -> dict:
    """Report the state of the meshing job."""
    return local.status()


@router.post('/cancel')
def mesh_cancel() -> dict:
    """Cancel the running meshing job."""
    return local.cancel()


@router.post('/open')
def mesh_open(req: MeshRequest) -> dict:
    """Point the viewer at the mesh folder of these settings.

    The mesh may have been made earlier, maybe before a restart. The answer says whether it still belongs to the
    design and the mesh settings: {'dir', 'exists', 'stale', 'environment', 'setup_hint', 'status'}.
    """
    design, script = current_design()
    try:
        folder = local.mesh_dir(req.settings.get('model') or {}, script)
        spec = local.spec_of(design, req.settings)
    except MeshSpecError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    local.set_current(folder)
    exists = local.view_path(folder).is_file()
    return {'dir': str(folder), 'exists': exists, 'stale': exists and not local.matches(folder, spec),
            'environment': local.mesh_python() is not None, 'setup_hint': local.SETUP_HINT, 'status': local.status()}


@router.get('/info')
def mesh_info() -> dict:
    """Describe the shown mesh: its groups, counts and the meta data written with it."""
    return _viewer_call(lambda mesh: {**mesh.info(), 'meta': local.read_meta(_mesh_dir())})


@router.get('/surface')
def mesh_surface(name: str) -> dict:
    """The surface of one group (a volume: its outside faces): base64 float32 positions and uint32 triangle corners."""
    return _viewer_call(lambda mesh: mesh.surface(name))


@router.get('/section')
def mesh_section(axis: str, pos: float, groups: str) -> dict:
    """The volumes `groups` (comma separated) cut by the plane axis = pos (um): cut triangles and their outlines."""
    group_names = [group for group in groups.split(',') if group]
    return _viewer_call(lambda mesh: mesh.section(axis, pos, group_names))
