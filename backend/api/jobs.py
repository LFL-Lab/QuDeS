"""Is a background job of this backend running?

The launcher asks before it restarts the backend for a code change or for the window's Restart backend
(``launcher.py``: ``watch_code`` and ``request_restart``). The restart ends the backend's process tree
(``taskkill /T /F``), and with it every job thread and every child process a job started::

    GET /api/jobs/busy -> {busy: bool, jobs: [{kind, label}]}

Each runner is read from the module already loaded in this process (``sys.modules``) and never imported here. A
module that was never imported has never started a job in this process, so it has nothing a restart could end, and
importing it just to ask would load its solvers into the backend. A runner whose state cannot be read counts as busy,
so a broken check holds the restart (the launcher names it) instead of cutting a job short.

Not covered here are the cluster jobs (Palace and AEDT on the HPC) and their uploads, which run in the HPC server that a
backend restart leaves alone, and the sidebar's chats, which run in the assistant host.
"""
from __future__ import annotations

import sys
from typing import Callable

from fastapi import APIRouter

router = APIRouter(prefix='/api/jobs', tags=['jobs'])


def _slot(module: str, attr: str = 'status') -> Callable[[], list[str]]:
    """Build the check of a runner that has one job at a time.

    The runner's ``status()`` says {'state': 'running', ...} while it works. This covers palace local_run, mesh local,
    surface_loss and the meander resonator estimate.
    """
    def check() -> list[str]:
        runner = sys.modules.get(module)
        if runner is None:
            return []
        state = getattr(runner, attr)() or {}
        if state.get('state') != 'running':
            return []
        where = state.get('dir') or state.get('folder')
        what = state.get('kind')
        return [', '.join(str(part) for part in (what, where) if part)]
    return check


def _aedt() -> list[str]:
    """Every running AEDT worker of this backend: the build or solve, the results export and the EPR read."""
    sim_jobs = sys.modules.get('backend.services.sim_jobs')
    if sim_jobs is None:
        return []
    return [str(job.get('action') or '') for job in list(sim_jobs._jobs.values()) if job.get('status') == 'running']


def _gds_import() -> list[str]:
    """One empty detail per running GDS import."""
    gdsimport = sys.modules.get('backend.api.gdsimport')
    if gdsimport is None:
        return []
    return ['' for job in list(gdsimport._jobs.values()) if job.get('status') == 'running']


def _qcap() -> list[str]:
    """The QCap downloads that are running: 'models', 'dataset' or both."""
    qcap_store = sys.modules.get('backend.services.qcap.store')
    if qcap_store is None:
        return []
    downloads = (('models', qcap_store.models_download), ('dataset', qcap_store.dataset_download))
    return [name for name, downloader in downloads if downloader.running()]


def _squadds() -> list[str]:
    """One empty detail while the SQuADDS database downloads."""
    squadds_store = sys.modules.get('backend.services.squadds.store')
    if squadds_store is not None and squadds_store.downloader.running():
        return ['']
    return []


def _tracker_save() -> list[str]:
    """The Simulation Tracker runs whose files are still being copied into the design folder by Save."""
    saved = sys.modules.get('backend.services.tracker.saved')
    if saved is None:
        return []
    return [run_id for run_id, thread in list(saved._copying.items()) if thread.is_alive()]


# (kind, label, check): check() lists the running jobs of that kind, each by a detail ('' for none)
RUNNERS: list[tuple[str, str, Callable[[], list[str]]]] = [
    ('aedt', 'AEDT job', _aedt),
    ('palace-local', 'Local Palace run', _slot('backend.services.palace.local_run')),
    ('mesh', 'Gmsh meshing', _slot('backend.services.mesh.local')),
    ('meander-design', 'Meander resonator estimate', _slot('backend.services.meander_design.job')),
    ('surface-loss', 'Surface-loss Palace run', _slot('backend.services.surface_loss.palace_xsec')),
    ('gds-import', 'GDS import', _gds_import),
    ('qcap-download', 'QCap download', _qcap),
    ('squadds-download', 'SQuADDS download', _squadds),
    ('tracker-save', 'Simulation Tracker save', _tracker_save),
]


def busy_jobs() -> list[dict]:
    """List the running jobs of every runner as {kind, label}.

    A runner whose state cannot be read is listed as busy, with the error in its label.
    """
    jobs = []
    for kind, label, check in RUNNERS:
        try:
            details = check()
        except Exception as exc:  # noqa: BLE001 - unreadable counts as busy (see the module docstring)
            jobs.append({'kind': kind, 'label': f'{label} (its state could not be read: {type(exc).__name__}: {exc})'})
            continue
        for detail in details:
            jobs.append({'kind': kind, 'label': f'{label} ({detail})' if detail else label})
    return jobs


@router.get('/busy')
def busy() -> dict:
    """Say whether any background job is running, and which."""
    jobs = busy_jobs()
    return {'busy': bool(jobs), 'jobs': jobs}
