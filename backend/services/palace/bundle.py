"""The upload bundle of a Palace job: one folder with everything the cluster needs.

The folder is ``<project dir>/<project name>_palace/`` and holds::

    design.gds              the geometry (same writer as the Ansys build)
    manifest.json           the mesh spec and the solver settings (manifest.py)
    qudes_palace_config.py  config.py, unchanged
    qudes_palace_run.py     runner.py, unchanged
    qudes_palace_rf.py      rf.py, unchanged (ports, box faces, S-parameters and modes)
    qudes_palace_fields.py  fields.py, unchanged (Palace's saved fields to view/fields.npz)
    qudes_mesh_export.py    mesh/export.py, unchanged (the final mesh to view/mesh.npz)
    qudes_mesh.py           mesh/mesher.py, unchanged (used when no mesh comes along)
    mesh.msh, mesh_tags.json  the Mesh page's mesh (<project>_mesh/), while it matches the manifest

The folder is rewritten on every call, so it always matches the current design and settings.
"""
from __future__ import annotations

import json
import shutil
from pathlib import Path

from backend.services import sim_jobs
from backend.services.mesh import local as mesh_local
from backend.services.palace import manifest as mf
from backend.services.palace import slurm

HERE = Path(__file__).resolve().parent
# Source script -> its name in the bundle. The order is the copy order and the order of the returned file list.
SHIPPED = {
    HERE / 'config.py': 'qudes_palace_config.py',
    HERE / 'runner.py': slurm.RUNNER_NAME,
    HERE / 'rf.py': 'qudes_palace_rf.py',
    HERE / 'fields.py': 'qudes_palace_fields.py',
    mesh_local.EXPORT_SCRIPT: 'qudes_mesh_export.py',
    mesh_local.MESHER_SCRIPT: 'qudes_mesh.py',
}


def bundle_dir(model: dict, script_path: str) -> Path:
    """The bundle folder of a model: ``<project dir>/<project name>_palace``."""
    paths = sim_jobs.resolve_paths(model, script_path)
    return Path(paths['project_dir']) / f"{model['project_name'].strip()}_palace"


def _clear_earlier_run(folder: Path) -> None:
    """Remove the mesh an earlier bundle left, which must not go up with this one."""
    for name in mesh_local.MESH_FILES:
        (folder / name).unlink(missing_ok=True)


def write(design: dict, settings: dict, script_path: str) -> dict:
    """Write the bundle folder.

    Parameters
    ----------
    design : dict
        The design document.
    settings : dict
        The simulation settings, with ``model`` and the ``palace_<kind>`` tab.
    script_path : str
        The design script, which anchors the project folder.

    Returns
    -------
    dict
        ``{'dir', 'files', 'manifest'}``.

    Raises
    ------
    manifest.PalaceError
        When the model settings do not resolve to a project folder, or the manifest cannot be built.

    Notes
    -----
    When the Mesh page's folder holds a mesh made for exactly this manifest's spec, the manifest says
    ``mesh.prebuilt`` and the mesh files go up with the bundle, unless the Palace tab turns that off
    (``use_local_mesh``). Without it the job meshes on the cluster from the same spec.
    """
    model = settings.get('model') or {}
    try:
        folder = bundle_dir(model, script_path)
    except sim_jobs.SettingsError as exc:
        raise mf.PalaceError(str(exc)) from exc
    folder.mkdir(parents=True, exist_ok=True)
    manifest = mf.build(design, settings, str(folder / mf.GDS_NAME))
    if manifest.get('stack'):
        # Nothing here could mesh it, because the job's mesher is the Mesh page's (mesh/mesher.py).
        from backend.services.mesh import spec as mesh_spec

        raise mf.PalaceError(mesh_spec.STACK_REFUSED)
    tab = settings.get(f"palace_{manifest['kind']}") or {}
    _clear_earlier_run(folder)
    if tab.get('use_local_mesh') is not False and manifest['kind'] != 'mode':
        mesh_folder = mesh_local.mesh_dir(model, script_path)
        if mesh_local.matches(mesh_folder, manifest):
            for name in mesh_local.MESH_FILES:
                shutil.copyfile(mesh_folder / name, folder / name)
            manifest['mesh']['prebuilt'] = True
    (folder / 'manifest.json').write_text(json.dumps(manifest, indent=1), encoding='utf-8')
    for source, name in SHIPPED.items():
        shutil.copyfile(source, folder / name)
    files = [mf.GDS_NAME, 'manifest.json', *SHIPPED.values()]
    if manifest['mesh'].get('prebuilt'):
        files += list(mesh_local.MESH_FILES)
    return {'dir': str(folder), 'files': files, 'manifest': manifest}
