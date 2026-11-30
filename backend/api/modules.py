"""The Modules page's focused workflows, beside the Simulate page:

- Surface loss: TLS participation of a CPW or a pad pair - analytic (services/surface_loss/analytic.py) or a 2D Palace
  cross-section run on this computer (palace_xsec.py, a background job).
- Junction admittance: modes, κ, χ / ZZ and Purcell T1 from a Touchstone file with the junctions as ports
  (services/admittance/analysis.py).
- Transmon design and Coherence: target qubit parameters -> the circuit to draw; a T1 / T2 budget from a circuit
  (services/transmon).
- Meander resonator: the frequency of a coupled meander from its L and C matrices (``/meander-chen``).
- Sources: the folder the LOM and EPR pages look in for finished simulations (``/sources*``).
- LOM and EPR: load a finished simulation and quantize it (``/lom/load``, ``/epr/*``).

Local-only: they run Palace and open files on this computer.
"""
from __future__ import annotations

import math
from pathlib import Path
from typing import Any

import numpy as np
from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel

from backend.api.hpc import local_only
from backend.services import chen_meander, file_dialog
from backend.services.admittance import analysis as admittance
from backend.services.palace import local as palace_local
from backend.services.surface_loss import analytic, palace_xsec
from backend.services.tracker import jobs as tracked_jobs, tracked

router = APIRouter(prefix='/api/modules', tags=['modules'], dependencies=[Depends(local_only)])


def _finite(v):
    """NaN / inf -> None, all the way down (JSON has neither)."""
    if isinstance(v, float):
        return v if math.isfinite(v) else None
    if isinstance(v, dict):
        return {k: _finite(x) for k, x in v.items()}
    if isinstance(v, (list, tuple)):
        return [_finite(x) for x in v]
    return v


class Opts(BaseModel):
    opts: dict[str, Any] = {}


class PathRequest(BaseModel):
    path: str


class PickRequest(BaseModel):
    initial_dir: str | None = None


class AnalyzeRequest(BaseModel):
    path: str
    ports: list[dict[str, Any]]
    f_min_ghz: float | None = None
    f_max_ghz: float | None = None
    fock: dict[str, Any] | None = None


def _num(o: dict, key: str, default=None):
    v = o.get(key)
    if v in (None, ''):
        return default
    try:
        return float(v)
    except (TypeError, ValueError):
        raise HTTPException(status_code=400, detail=f'{key}: not a number') from None


# ------------------------------------------------------------------ surface loss

@router.post('/surface-loss/analytic')
@tracked('estimate.surface-loss', 'Surface loss (analytic)', 'estimate')
def surface_loss_analytic(req: Opts) -> dict:
    o = req.opts
    args = dict(kind=o.get('kind') or 'cpw', width_um=_num(o, 'width_um'), gap_um=_num(o, 'gap_um'),
                eps_s=_num(o, 'eps_s', 11.45), layers=o.get('layers') or {},
                edge_cutoff_um=_num(o, 'edge_cutoff_um'),
                substrate_tan_delta=_num(o, 'substrate_tan_delta', analytic.DEFAULT_SUBSTRATE_TAN))
    if args['width_um'] is None or args['gap_um'] is None:
        raise HTTPException(status_code=400, detail='give the width and the gap')
    try:
        res = analytic.participation(**args, freq_ghz=_num(o, 'freq_ghz'))
        res['scan'] = analytic.scan(**args)
    except analytic.SurfaceLossError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    return _finite(res)


# ------------------------------------------------------------------ meander (L. Chen's thesis)

def _matrix(o: dict, key: str, scale: float):
    rows = o.get(key)
    if not isinstance(rows, list) or not rows or not all(isinstance(r, list) for r in rows):
        raise HTTPException(status_code=400, detail=f'{key}: give the matrix as rows of numbers')
    try:
        return np.array([[float(x) for x in r] for r in rows]) * scale
    except (TypeError, ValueError):
        raise HTTPException(status_code=400, detail=f'{key}: an entry is not a number') from None


@router.post('/meander-chen')
@tracked('estimate.meander-chen', "Meander resonator (L. Chen's thesis)", 'estimate')
def meander_chen(req: Opts) -> dict:
    """Inputs in µm, nH/m and pF/m; the N x N matrices as rows."""
    o = req.opts
    need = [k for k in ('n', 'd_um', 's_um', 'L1_nh_m', 'C1_pf_m') if _num(o, k) is None]
    if need:
        raise HTTPException(status_code=400, detail='give ' + ', '.join(need))
    n = _num(o, 'n')
    if not math.isfinite(n) or n != int(n):
        raise HTTPException(status_code=400, detail='N must be a whole number')
    m = chen_meander.Meander(
        n=int(n), d_um=_num(o, 'd_um'), s_um=_num(o, 's_um'),
        L=_matrix(o, 'L_nh_m', 1e-9), C=_matrix(o, 'C_pf_m', 1e-12),
        L1=_num(o, 'L1_nh_m') * 1e-9, C1=_num(o, 'C1_pf_m') * 1e-12,
        r_bend=_num(o, 'r_bend', 0.3), end=o.get('end') or 'short')
    try:
        return _finite(chen_meander.run(m, _num(o, 'f_min_ghz', 1.0), _num(o, 'f_max_ghz', 15.0)))
    except chen_meander.MeanderError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@router.get('/surface-loss/palace/available')
def surface_loss_palace_available() -> dict:
    ok, detail = palace_local.available()
    return {'ok': ok, 'detail': detail}


@router.post('/surface-loss/palace')
@tracked('estimate.surface-loss-palace', 'Surface loss (Palace cross-section)', 'estimate',
         job=tracked_jobs.SURFACE_LOSS)
def surface_loss_palace_start(req: Opts) -> dict:
    try:
        return _finite(palace_xsec.start(req.opts))
    except analytic.SurfaceLossError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except palace_xsec.JobError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc


@router.get('/surface-loss/palace/status')
def surface_loss_palace_status() -> dict:
    return _finite(palace_xsec.status())


@router.post('/surface-loss/palace/cancel')
def surface_loss_palace_cancel() -> dict:
    return _finite(palace_xsec.cancel())


# ------------------------------------------------------------------ junction admittance

def _info(path: str) -> dict:
    try:
        return _finite(admittance.info(path))
    except admittance.AdmittanceError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@router.post('/admittance/pick')
def admittance_pick(req: PickRequest) -> dict:
    """Native dialog for a Touchstone file -> its ports and frequency range (path null if canceled)."""
    start = file_dialog.existing_dir(req.initial_dir)
    try:
        path = file_dialog.pick_file('Open a Touchstone file', [('Touchstone', '*.s?p *.s??p'), ('All files', '*.*')],
                                     start)
    except Exception as exc:  # no display / Tk missing
        raise HTTPException(status_code=500, detail=f'Could not open a file dialog: {exc}') from exc
    return _info(path) if path else {'path': None}


@router.post('/admittance/info')
def admittance_info(req: PathRequest) -> dict:
    return _info(req.path)


@router.post('/admittance/analyze')
@tracked('post.blackbox', 'Black-box quantization', 'post')
def admittance_analyze(req: AnalyzeRequest) -> dict:
    try:
        return _finite(admittance.analyze(req.path, req.ports, req.f_min_ghz, req.f_max_ghz, req.fock))
    except admittance.AdmittanceError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


# ------------------------------------------------------------------ quantization (LOM, EPR, Black-box)

class SourcesRequest(BaseModel):
    folder: str
    kind: str  # 'capacitance' | 'eigenmode' | 'driven'


class EprAnalyzeRequest(BaseModel):
    path: str
    modes: list[int] | None = None  # 0-based; all when empty
    renorm: bool = True
    fock: dict[str, Any] | None = None


class EprRunRequest(BaseModel):
    path: str  # the .aedt project
    design: str
    setup: str
    aedt_version: str | None = None


@router.get('/sources/default')
def sources_default() -> dict:
    """The folder to look in first: the last Simulate build's project folder (its results are under it)."""
    from backend.services import sim_jobs

    job = sim_jobs.current(0) or {}
    folder = (job.get('paths') or {}).get('project_dir')
    return {'folder': folder}


@router.post('/sources/pick-folder')
def sources_pick_folder(req: PickRequest) -> dict:
    start = file_dialog.existing_dir(req.initial_dir)
    try:
        return {'folder': file_dialog.pick_folder('Folder with simulation results', start)}
    except Exception as exc:  # no display / Tk missing
        raise HTTPException(status_code=500, detail=f'Could not open a folder dialog: {exc}') from exc


@router.post('/sources')
def sources_scan(req: SourcesRequest) -> dict:
    from backend.services.quantum import sources

    try:
        return sources.scan(req.folder, req.kind)
    except sources.SourceError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@router.post('/lom/load')
def lom_load(req: PathRequest) -> dict:
    """A capacitance result (Q3D export or Palace electrostatic run) -> nets, Maxwell matrix and junction hints."""
    from backend.services.quantum import sources

    try:
        return _finite(sources.load_capacitance(req.path))
    except sources.SourceError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@router.post('/epr/load')
def epr_load(req: PathRequest) -> dict:
    from backend.services.quantum import epr

    try:
        return _finite(epr.public(epr.load(req.path)))
    except (epr.EprError, OSError, ValueError) as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@router.post('/epr/analyze')
@tracked('post.epr', 'EPR quantization', 'post')
def epr_analyze(req: EprAnalyzeRequest) -> dict:
    from backend.services.quantum import epr

    try:
        return _finite(epr.analyze(epr.load(req.path), req.modes, req.renorm, req.fock))
    except (epr.EprError, OSError, ValueError) as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@router.post('/epr/aedt/setups')
def epr_aedt_setups(req: PathRequest) -> dict:
    """The eigenmode setups of an .aedt project (from the file) and the participation files already read from them."""
    from backend.services import aedt_file, sim_jobs
    from backend.services.quantum import epr_aedt

    try:
        found = epr_aedt.eigenmode_setups(req.path)
    except aedt_file.AedtFileError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    p = Path(req.path)
    results_dir = sim_jobs.resolve_paths({'project_name': p.stem, 'project_dir': str(p.parent)}, str(p))['results_dir']
    for s in found:
        out = epr_aedt.out_path(results_dir, s['design'], s['setup'])
        s['saved'] = str(out) if out.is_file() else None
    return {'path': str(p), 'setups': found, 'locked': Path(f'{p}.lock').exists()}


@router.post('/epr/aedt/run')
@tracked('post.epr-aedt', 'EPR participations (AEDT)', 'post', job=tracked_jobs.AEDT)
def epr_aedt_run(req: EprRunRequest) -> dict:
    from backend.services import sim_jobs

    try:
        settings = {'design': req.design, 'setup': req.setup, 'aedt_version': req.aedt_version}
        return sim_jobs.start_epr(req.path, settings)
    except sim_jobs.SettingsError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except sim_jobs.JobBusy as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc


@router.get('/epr/aedt/job')
def epr_aedt_job(since: int = 0) -> dict | None:
    """The last participation read (running or finished); cancel it through /api/sim/jobs/{id}/cancel."""
    from backend.services import sim_jobs

    return sim_jobs.current_epr(since)


# ------------------------------------------------------------------ transmon design and coherence

class TransmonSpec(BaseModel):
    spec: dict[str, Any]


class CoherenceRequest(BaseModel):
    circuit: dict[str, Any]
    opts: dict[str, Any] = {}
    sweep: bool = True


@router.post('/transmon/synthesize')
@tracked('estimate.transmon-targets', 'Transmon from targets', 'estimate')
def transmon_synthesize(req: TransmonSpec) -> dict:
    """Target qubit parameters -> the circuit to draw (services/transmon/targets.py)."""
    from backend.services.transmon import targets
    from backend.services.transmon.hamiltonian import TransmonError

    try:
        return _finite(targets.synthesize(req.spec))
    except TransmonError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@router.post('/transmon/coherence')
@tracked('estimate.coherence', 'Coherence budget (T1 / T2)', 'estimate')
def transmon_coherence(req: CoherenceRequest) -> dict:
    """The T1 / T2 budget of a circuit (services/transmon/coherence.py), and for a SQUID its sweep over flux."""
    from backend.services.transmon import coherence
    from backend.services.transmon.hamiltonian import TransmonError

    try:
        out = coherence.budget(req.circuit, req.opts)
        out['sweep'] = coherence.sweep(req.circuit, req.opts) if req.sweep else []
        return _finite(out)
    except TransmonError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
