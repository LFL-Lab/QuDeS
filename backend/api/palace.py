"""Palace routes: build the upload bundle of the loaded design, preview the Slurm script, and submit it to the HPC.

The bundle can also run on this computer (``/local``), with the same runner and the local Palace
(``services/palace/local_run.py``).

There are two routers, because they need different things.

``router`` lives in this backend. It serves everything that needs the loaded design (``/bundle``) and the pure
``/script`` preview. The mesh itself belongs to the Mesh page (``api/mesh.py``), and Palace takes it as its input.

``hpc_router`` lives in the process that owns the HPC login (see ``hpc_server.py``). It serves ``/submit-bundle``,
which uploads a bundle and submits it with sbatch. Palace jobs are HPC jobs, so they appear in ``/api/hpc/jobs`` and
are refreshed, fetched and canceled there.

Geometry always comes from the backend's current design, including boolean edits. The frontend sends the normalized
settings (the model tab plus the ``palace_<type>`` tab) and the Slurm options. Like the rest of the HPC API, every route
is limited to this computer.
"""
from __future__ import annotations

from typing import Any

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel

from backend.api.hpc import hpc_host, local_only
from backend.api.sim import current_design
from backend.services import design_loader, hpc  # noqa: F401 - tests patch design_loader through this module
from backend.services.mesh import view
from backend.services.palace import bundle, jobs, local, local_run, results_view, slurm
from backend.services.palace.manifest import PalaceError
from backend.services.tracker import jobs as tracked_jobs, tracked

router = APIRouter(prefix='/api/palace', tags=['palace'], dependencies=[Depends(local_only)])
hpc_router = APIRouter(prefix='/api/palace', tags=['palace'], dependencies=[Depends(local_only), Depends(hpc_host)])


class BundleRequest(BaseModel):
    settings: dict[str, Any]


class ScriptRequest(BaseModel):
    slurm: dict[str, Any] = {}


class SubmitBundleRequest(BaseModel):
    bundle_dir: str
    remote_base: str = '~/palace_runs'
    slurm: dict[str, Any] = {}
    auto_fetch: bool = True


def _write_bundle(settings: dict) -> dict:
    """Write the bundle of the loaded design; a 400 when the settings or the disk refuse."""
    design, script = current_design()
    try:
        return bundle.write(design, settings, script)
    except PalaceError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except OSError as exc:
        raise HTTPException(status_code=400, detail=f'Could not write the Palace bundle: {exc}') from exc


def _summary(written: dict) -> dict:
    """The page's summary of a written bundle: folder, files, problem kind, signal nets and ground body count."""
    manifest = written['manifest']
    return {'dir': written['dir'], 'files': written['files'], 'kind': manifest['kind'],
            'signals': [signal['name'] for signal in manifest['nets']['signals']],
            'ground_bodies': len(manifest['nets']['ground'])}


@router.post('/bundle')
def make_bundle(req: BundleRequest) -> dict:
    """Write <project>_palace/ (GDS, manifest, runner) without submitting: for inspection or a manual run."""
    return _summary(_write_bundle(req.settings))


@router.get('/bundle-info')
def bundle_info(dir: str) -> dict:  # noqa: A002 - the query parameter's name
    """Describe a bundle folder for the HPC page before it is submitted.

    The answer gives its problem type, the mesh (made on the Mesh page and carried along, or to be made on the cluster,
    and by which mesher), the conductors, ports and junctions, the solver settings, and which of the bundle's files are
    there.
    """
    import json
    from pathlib import Path

    folder = Path(dir.strip().strip('"'))
    manifest_path = folder / 'manifest.json'
    if not manifest_path.is_file():
        raise HTTPException(status_code=400, detail=f'{folder} is not a Palace bundle (no manifest.json): write one on the '
                                                    'Simulate page (Palace) first.')
    try:
        manifest = json.loads(manifest_path.read_text(encoding='utf-8'))
    except (OSError, ValueError) as exc:
        raise HTTPException(status_code=400, detail=f'Could not read {manifest_path}: {exc}') from exc
    ports = manifest.get('ports') or []
    expected = ['design.gds', 'manifest.json', *bundle.SHIPPED.values()]
    mesh = manifest.get('mesh') or {}
    expected_files = list(expected)
    if mesh.get('prebuilt'):
        expected_files.append('mesh.msh')
    port_counts = {kind: sum(1 for port in ports if port.get('kind') == kind) for kind in ('lumped', 'wave', 'junction')}
    return {
        'dir': str(folder), 'kind': manifest.get('kind'), 'name': manifest.get('name'),
        'mesh': {'prebuilt': bool(mesh.get('prebuilt')), 'mesher': mesh.get('mesher') or 'meshwell'},
        'signals': [signal['name'] for signal in (manifest.get('nets') or {}).get('signals') or []],
        'ports': port_counts,
        'solver': manifest.get('solver') or {},
        'files': {name: (folder / name).is_file() for name in expected_files},
    }


@router.post('/script')
def script(req: ScriptRequest) -> dict:
    """Preview the Slurm job script for these options."""
    try:
        return {'script': slurm.job_script(req.slurm)}
    except hpc.HpcError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@hpc_router.post('/submit-bundle')
@tracked('em.palace-hpc', 'Palace on the HPC', 'em', source='simulate', job=tracked_jobs.HPC)
def submit_bundle(req: SubmitBundleRequest) -> dict:
    """Submit a bundle written earlier by /bundle (the Simulate page builds it, the HPC page submits it)."""
    try:
        return jobs.submit(req.bundle_dir.strip().strip('"'), req.remote_base, req.slurm, req.auto_fetch)
    except hpc.HpcError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@router.get('/local/available')
def local_available() -> dict:
    """Is there a Palace on this computer (site.json "palace_local")? {'ok', 'detail'}."""
    ok, detail = local.available()
    return {'ok': ok, 'detail': detail}


@router.post('/local/start')
@tracked('em.palace-local', 'Palace (this computer)', 'em', source='simulate', job=tracked_jobs.PALACE_LOCAL)
def local_start(req: BundleRequest) -> dict:
    """Write the bundle of the loaded design and run it here (meshing, Palace, results)."""
    if local_run.running():
        raise HTTPException(status_code=400, detail=local_run.ALREADY_RUNNING)
    written = _write_bundle(req.settings)
    try:
        return {**local_run.start(written['dir']), 'bundle': _summary(written)}
    except local_run.LocalRunError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@router.get('/local/status')
def local_status() -> dict:
    """Report the state of the local Palace run."""
    return local_run.status()


@router.post('/local/cancel')
def local_cancel() -> dict:
    """Cancel the local Palace run."""
    return local_run.cancel()


# Results: the Palace side of the Results page.

def _results(fn):
    """Call a results reader and turn its errors into HTTP errors."""
    try:
        return fn()
    except results_view.ResultsViewError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    except view.MeshViewError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except ValueError as exc:
        # A results file that does not parse is still being written, or damaged. Say so instead of answering a 500.
        raise HTTPException(status_code=400, detail=f'A results file could not be read: {exc}') from exc


def _split_groups(groups: str) -> list[str]:
    """The group names of a comma-separated query parameter, without empty entries."""
    return [group for group in groups.split(',') if group]


@router.get('/results')
def results_open(path: str) -> dict:
    """A job's answer (results.json) and what came back to view (the mesh, the fields).

    ``path`` is the bundle folder, its results folder or a results.json.
    """
    return _results(lambda: results_view.summary(path))


@router.get('/results/last')
def results_last() -> dict:
    """The folder of the last local run (this session), if any: {'dir'}."""
    return {'dir': local_run.status().get('dir')}


@router.get('/results/mesh/info')
def results_mesh_info(path: str) -> dict:
    """Describe the mesh that came back with a result."""
    return _results(lambda: results_view.mesh(path).info())


@router.get('/results/mesh/surface')
def results_mesh_surface(path: str, name: str) -> dict:
    """The surface of one group of the result's mesh."""
    return _results(lambda: results_view.mesh(path).surface(name))


@router.get('/results/mesh/section')
def results_mesh_section(path: str, axis: str, pos: float, groups: str) -> dict:
    """The volumes ``groups`` (comma separated) of the result's mesh cut by the plane axis = pos (um)."""
    return _results(lambda: results_view.mesh(path).section(axis, pos, _split_groups(groups)))


@router.get('/results/fields/info')
def results_fields_info(path: str) -> dict:
    """Describe the saved fields: cycles and quantities."""
    return _results(lambda: results_view.field_data(path).info())


@router.get('/results/fields/surface')
def results_fields_surface(path: str, cycle: int, quantity: str, groups: str) -> dict:
    """The boundary groups (comma separated) colored by `quantity` of saved field `cycle`."""
    return _results(lambda: results_view.field_data(path).surface(cycle, quantity, _split_groups(groups)))


@router.get('/results/fields/section')
def results_fields_section(path: str, cycle: int, quantity: str, axis: str, pos: float) -> dict:
    """The volumes cut by the plane axis = pos, colored by `quantity` (or 'indicator': Palace's error indicator)."""
    return _results(lambda: results_view.field_data(path).section(cycle, quantity, axis, pos))
