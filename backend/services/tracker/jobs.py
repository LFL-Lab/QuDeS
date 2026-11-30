"""How to follow each kind of background job that the tracked endpoints start (``track.Job``)."""
from __future__ import annotations

import json
from pathlib import Path
from typing import Any, Callable

from .track import Job, register

_SLOT_STATE = {'running': 'running', 'done': 'done', 'error': 'failed', 'cancelled': 'cancelled'}
# Log offset passed to sim_jobs.get so that it returns no log lines, which the tracker does not keep.
_NO_LOG_LINES = 10**9


def _slot(name: str, status: Callable[[], dict], result_file: str | None = None) -> Job:
    """Register how to follow a service that runs one job at a time.

    Such a service (surface loss, mesh, local Palace) reports its job as ``status()``, a dict with 'state' (running,
    done, error or the stored value ``cancelled``), 'started', 'result' and 'error'. The job is named by when it
    started, so a later job in the same slot means this one is over.

    Parameters
    ----------
    name : str
        The job kind.
    status : callable
        Returns the service's status now.
    result_file : str, optional
        A file in the job's folder to read the result from when the status carries none.
    """
    def poll(started: Any) -> dict | None:
        current = status()
        if current.get('started') == started:
            return current
        return None

    def state(st: dict) -> str:
        return _SLOT_STATE.get(st.get('state'), 'interrupted')

    def result(st: dict) -> Any:
        found = st.get('result')
        if found is None and result_file and st.get('dir'):
            try:
                found = json.loads((Path(st['dir']) / result_file).read_text(encoding='utf-8'))
            except (OSError, ValueError):
                found = None
        if found is None and st.get('meta') is not None:
            found = st['meta']
        return found

    def files(st: dict) -> list[str]:
        if st.get('dir'):
            return [st['dir']]
        return []

    return register(Job(name, poll, key=lambda out: status().get('started'), state=state, result=result, files=files))


def surface_loss():
    """Status of the surface-loss Palace cross-section job."""
    from backend.services.surface_loss import palace_xsec

    return palace_xsec.status()


def meander_design():
    """Status of the design-driven meander estimate."""
    from backend.services.meander_design import job

    return job.status()


def mesh():
    """Status of the local meshing job."""
    from backend.services.mesh import local

    return local.status()


def palace_local():
    """Status of the Palace run on this computer."""
    from backend.services.palace import local_run

    return local_run.status()


MEANDER_DESIGN = _slot('meander-design', meander_design)
SURFACE_LOSS = _slot('surface-loss', surface_loss)
MESH = _slot('mesh', mesh)
PALACE_LOCAL = _slot('palace-local', palace_local, result_file='results.json')


def _sim_job(job_id: str) -> dict | None:
    """The status of an Ansys job on this computer, without its log."""
    from backend.services import sim_jobs

    return sim_jobs.get(job_id, _NO_LOG_LINES)


_SIM_STATE = {'running': 'running', 'succeeded': 'done', 'failed': 'failed', 'cancelled': 'cancelled'}


def _results_folder(aedt: str | None) -> str | None:
    """The ``.aedtresults`` folder beside an AEDT project, or None without a project."""
    if aedt:
        return f'{aedt[:-len(".aedt")]}.aedtresults'
    return None


def _aedt_files(st: dict) -> list[str]:
    """The project, its solutions, the exported results and the GDS it was built from."""
    paths = st.get('paths') or {}
    aedt = paths.get('aedt')
    candidates = (aedt, _results_folder(aedt), paths.get('results_dir'), paths.get('gds'))
    return [x for x in candidates if x]


AEDT = register(Job('aedt', _sim_job, key=lambda out: out.get('id'),
                    state=lambda st: _SIM_STATE.get(st.get('status'), 'interrupted'),
                    error=lambda st: (st.get('result') or {}).get('error'), files=_aedt_files))


def _hpc_job(job_id: str) -> dict | None:
    """The status of a cluster job, or None when the app no longer knows it."""
    from backend.services import hpc

    try:
        return hpc.get_job(job_id)
    except hpc.HpcError:
        return None


def _hpc_state(st: dict) -> str:
    """A Slurm job state as a tracker state."""
    from backend.services import hpc

    slurm_state = st.get('state')
    if slurm_state == 'COMPLETED':
        return 'done'
    if slurm_state == 'CANCELLED':
        return 'cancelled'
    if slurm_state in hpc.FINAL_STATES or slurm_state == 'SUBMIT_FAILED':
        return 'failed'
    return 'running'


def _hpc_result(st: dict) -> dict:
    """What a record keeps of a finished cluster job."""
    keep = ('name', 'host', 'slurm_id', 'state', 'remote_dir', 'local_aedt', 'local_dir', 'elapsed', 'message', 'fetch',
            'submitted_at', 'finished_at')
    return {k: st.get(k) for k in keep if st.get(k) is not None}


def _hpc_error(st: dict) -> Any:
    """The message of a cluster job that did not complete."""
    if st.get('state') != 'COMPLETED':
        return st.get('message')
    return None


def _hpc_files(st: dict) -> list[str]:
    """The local project (and its solutions, once brought back) or the Palace bundle, and where the results came to."""
    aedt = st.get('local_aedt')
    fetch = st.get('fetch') if isinstance(st.get('fetch'), dict) else {}
    candidates = (aedt, _results_folder(aedt), st.get('local_dir'), fetch.get('dest') or fetch.get('dest_dir'))
    return [x for x in candidates if isinstance(x, str) and x]


HPC = register(Job('hpc', _hpc_job, key=lambda out: out.get('id'), state=_hpc_state, result=_hpc_result,
                   error=_hpc_error, files=_hpc_files, resumable=True))
