"""Schematic tab endpoints: three independent engines, each with its own library, documents and analyses
(services/schematic/).

  /api/schematic/skrf/*  scikit-rf circuits: catalog, S-parameters over a sweep, modes seen by a Josephson junction,
                         harmonic balance of one junction in the circuit, Touchstone blocks, saving / reopening
                         ``<name>.skrf.schematic.json``
  /api/schematic/jc/*    JosephsonCircuits.jl: catalog, harmonic balance, pump-power sweep, status of the Julia pieces,
                         saving / reopening ``<name>.jc.schematic.json``
  /api/schematic/scq/*   scqubits: circuit quantization and predefined qubits / resonators, couplings, spectra, matrix
                         elements, wavefunctions, sweeps, coherence, saving / reopening ``<name>.scq.schematic.json``
                         (analyses in api/schematic_scq.py)

A document of one engine is refused by the other. A problem in the schematic (bad value, missing port) is a normal
result ``{ok: false, error, component}``; only unusable requests (unreadable files, bad paths) are HTTP errors.
"""
from __future__ import annotations

from typing import Any

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel

from backend.api import schematic_scq
from backend.services import file_dialog
from backend.services.schematic import files, stopping
from backend.services.schematic.common import SchematicError
from backend.services.schematic.jc import catalog as jc_catalog
from backend.services.schematic.jc import document as jc_document
from backend.services.schematic.jc import hb as jc_hb
from backend.services.schematic.jc import worker as jc_worker
from backend.services.schematic.scq import document as scq_document
from backend.services.schematic.skrf import catalog as skrf_catalog
from backend.services.schematic.skrf import document as skrf_document
from backend.services.schematic.skrf import hb as skrf_hb
from backend.services.schematic.skrf import modes as skrf_modes
from backend.services.schematic.skrf import qubit as skrf_qubit
from backend.services.schematic.skrf import resfit as skrf_resfit
from backend.services.schematic.skrf import solve as skrf_solve
from backend.services.tracker import tracked

router = APIRouter(prefix='/api/schematic', tags=['schematic'])
router.include_router(schematic_scq.router)


class DocRequest(BaseModel):
    doc: dict[str, Any]
    run: str | None = None  # the page's id of this analysis: what its Stop names (stopping.py)


class StopRequest(BaseModel):
    run: str | None = None  # the analysis to stop (also before it has started); none: every one of the engine running now
    runs: list[str] = []


class ModesRequest(BaseModel):
    doc: dict[str, Any]
    run: str | None = None
    component: str
    f_start_ghz: float | None = None
    f_stop_ghz: float | None = None


class PumpSweepRequest(BaseModel):
    doc: dict[str, Any]
    run: str | None = None
    start_dbm: float
    stop_dbm: float
    points: int = 21
    signal_ghz: float | None = None
    tone: int = 1


class SaveRequest(BaseModel):
    doc: dict[str, Any]
    directory: str | None = None


class PathRequest(BaseModel):
    path: str


class PickRequest(BaseModel):
    initial_dir: str | None = None


def _failed(exc: SchematicError) -> dict[str, Any]:
    """A problem in the schematic is a normal result (the page shows it and marks the component), not a failure."""
    return {'ok': False, 'error': str(exc), 'component': exc.component}


def _save(engine: str, normalize, req: SaveRequest) -> dict[str, Any]:
    try:
        return files.save(engine, req.doc, normalize, req.directory)
    except (ValueError, SchematicError) as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except OSError as exc:
        raise HTTPException(status_code=500, detail=f'Could not write the file: {exc}') from exc


def _documents(engine: str, directory: str | None) -> dict[str, Any]:
    try:
        return {'directory': directory or str(files.schematics_dir()), 'documents': files.list_documents(engine, directory)}
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


def _open(engine: str, normalize, req: PathRequest) -> dict[str, Any]:
    try:
        return files.load_document(engine, req.path, normalize)
    except (ValueError, OSError, SchematicError) as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


def _touchstone_info(path: str) -> dict[str, Any]:
    try:
        return skrf_solve.touchstone_info(path)
    except SchematicError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


# ------------------------------------------------------------------ scikit-rf

@router.get('/skrf/catalog')
def skrf_get_catalog() -> dict[str, Any]:
    return skrf_catalog.public()


@router.post('/skrf/solve')
@tracked('schematic.skrf.solve', 'S-parameters (scikit-rf)', 'schematic')
def skrf_solve_doc(req: DocRequest) -> dict[str, Any]:
    def work() -> dict[str, Any]:
        try:
            return skrf_solve.solve(req.doc)
        except SchematicError as exc:
            return _failed(exc)
    return stopping.stoppable('skrf', work, req.run)


@router.post('/skrf/modes')
@tracked('schematic.skrf.modes', 'Junction modes (scikit-rf)', 'schematic')
def skrf_junction_modes(req: ModesRequest) -> dict[str, Any]:
    def work() -> dict[str, Any]:
        try:
            return skrf_modes.junction_modes(
                req.doc, req.component,
                start=None if req.f_start_ghz is None else req.f_start_ghz * 1e9,
                stop=None if req.f_stop_ghz is None else req.f_stop_ghz * 1e9)
        except SchematicError as exc:
            return _failed(exc)
    return stopping.stoppable('skrf', work, req.run)


class HbRequest(BaseModel):
    doc: dict[str, Any]
    run: str | None = None
    component: str
    analysis: str = 'drive'  # 'drive': the tone is swept and measured; 'pumped': a pump holds the state, a weak signal is swept
    port: str | None = None  # the drive / pump port (the first port when not given)
    signal_port: str | None = None  # pumped: the port the signal comes in at
    pump_ghz: float | None = None  # pumped: the pump frequency
    power_dbm: float | None = None  # the drive / pump power when it is not swept (pumped: none is the pump off)
    dc_ua: float = 0.0  # the DC bias across the junction when it is not swept
    freq: dict[str, float]  # {start, stop (GHz), points}: the tone (drive) or the signal (pumped)
    sweep: dict[str, Any] | None = None  # {var: 'power' | 'dc' | 'none', start, stop, points} (dBm or uA)
    harmonics: int = 8
    sidebands: int = 3
    direction: str = 'up'  # drive: 'up', 'down' or 'both'


@router.post('/skrf/hb')
@tracked('schematic.skrf.hb', 'Harmonic balance (scikit-rf)', 'schematic')
def skrf_harmonic_balance(req: HbRequest) -> dict[str, Any]:
    """One junction of the circuit nonlinear, the rest as the S-parameter solve has it (services/schematic/skrf/hb.py):
    the large-signal response to a swept tone, or the small-signal response about a pumped state."""
    def work() -> dict[str, Any]:
        try:
            if req.analysis == 'drive':
                res = skrf_hb.drive(req.doc, req.component, port=req.port, freq=req.freq, power_dbm=req.power_dbm,
                                    dc_ua=req.dc_ua, sweep=req.sweep, harmonics=req.harmonics, direction=req.direction)
            elif req.analysis == 'pumped':
                if req.pump_ghz is None:
                    raise SchematicError('Give the pump frequency')
                res = skrf_hb.pumped(req.doc, req.component, pump_port=req.port, pump_ghz=req.pump_ghz,
                                     power_dbm=req.power_dbm, signal_port=req.signal_port, freq=req.freq, dc_ua=req.dc_ua,
                                     sweep=req.sweep, harmonics=req.harmonics, sidebands=req.sidebands)
            else:
                raise SchematicError(f"Unknown analysis {req.analysis!r} (drive or pumped)")
            return _finite(res)
        except SchematicError as exc:
            return _failed(exc)
    return stopping.stoppable('skrf', work, req.run)


class QubitRequest(BaseModel):
    doc: dict[str, Any]
    run: str | None = None
    component: str
    f_stop_ghz: float | None = None  # the top of the range: every mode below it is an oscillator, the ones above are left out


@router.post('/skrf/qubit')
@tracked('schematic.skrf.qubit', 'Qubit of a circuit (scikit-rf)', 'schematic')
def skrf_qubit_model(req: QubitRequest) -> dict[str, Any]:
    """The circuit as a transmon and oscillators (services/schematic/skrf/qubit.py), the scqubits document of it, and
    what scqubits finds: f01, anharmonicity, each resonator's dressed frequency and dispersive shift."""
    def work() -> dict[str, Any]:
        try:
            model = skrf_qubit.foster(req.doc, req.component, stop=None if req.f_stop_ghz is None else req.f_stop_ghz * 1e9)
            name = f"{req.doc.get('name') or 'schematic'}_{req.component}_qubit"
            scq_doc = skrf_qubit.scq_document(model, name)
            return {**model, 'scq_doc': scq_doc, 'summary': skrf_qubit.summary(model, scq_doc)}
        except SchematicError as exc:
            return _failed(exc)
    return stopping.stoppable('skrf', work, req.run)


class FitRequest(BaseModel):
    f_ghz: list[float]
    s_re: list[float]
    s_im: list[float]
    method: str = 'circle'  # 'circle' (Probst et al.), 'magnitude' (|S| only), 'conformal' (Chen et al.)
    kind: str = 'notch'  # 'notch' (S21) or 'reflection' (S11)
    center_ghz: float | None = None  # only the samples within width_ghz of it
    width_ghz: float | None = None


@router.post('/skrf/fit')
@tracked('schematic.skrf.fit', 'Resonator fit (scikit-rf)', 'schematic')
def skrf_fit(req: FitRequest) -> dict[str, Any]:
    """Fit one resonance of a trace (services/schematic/skrf/resfit.py): fr, Ql, ``|Qc|``, phi, Qi (and the environment)."""
    import numpy as np
    try:
        if not (len(req.f_ghz) == len(req.s_re) == len(req.s_im)):
            raise SchematicError('The frequencies and the trace must have the same length')
        f = np.asarray(req.f_ghz, float) * 1e9
        s = np.asarray(req.s_re, float) + 1j * np.asarray(req.s_im, float)
        center = None if req.center_ghz is None else req.center_ghz * 1e9
        width = None if req.width_ghz is None else req.width_ghz * 1e9
        return {'ok': True, **_finite(skrf_resfit.fit(f, s, req.method, req.kind, center, width))}
    except SchematicError as exc:
        return _failed(exc)


def _finite(v):
    """JSON has no inf / nan: they go as null (the internal Q of a lossless resonator is infinite)."""
    import math
    if isinstance(v, float):
        return v if math.isfinite(v) else None
    if isinstance(v, dict):
        return {k: _finite(x) for k, x in v.items()}
    if isinstance(v, list):
        return [_finite(x) for x in v]
    return v


@router.post('/skrf/stop')
def skrf_stop(req: StopRequest | None = None) -> dict[str, Any]:
    """Stop a scikit-rf solve (the page's Stop): its run, also one not started yet - else every one running now."""
    req = req or StopRequest()
    return {'stopped': stopping.stop('skrf', req.run, req.runs)}


@router.post('/skrf/pick-touchstone')
def skrf_pick_touchstone(req: PickRequest) -> dict[str, Any]:
    """Native dialog for a Touchstone file; resolves to its port count and frequency range (path null if canceled)."""
    start = file_dialog.existing_dir(req.initial_dir)
    try:
        path = file_dialog.pick_file('Open a Touchstone file', [('Touchstone', '*.s?p *.s??p'), ('All files', '*.*')], start)
    except Exception as exc:  # no display / Tk missing
        raise HTTPException(status_code=500, detail=f'Could not open a file dialog: {exc}') from exc
    if not path:
        return {'path': None}
    return _touchstone_info(path)


@router.post('/skrf/touchstone')
def skrf_touchstone(req: PathRequest) -> dict[str, Any]:
    return _touchstone_info(req.path)


@router.post('/skrf/save')
def skrf_save(req: SaveRequest) -> dict[str, Any]:
    return _save('skrf', skrf_document.normalize, req)


@router.get('/skrf/documents')
def skrf_documents(directory: str | None = None) -> dict[str, Any]:
    return _documents('skrf', directory)


@router.post('/skrf/documents/open')
def skrf_open_document(req: PathRequest) -> dict[str, Any]:
    return _open('skrf', skrf_document.normalize, req)


# ------------------------------------------------------------------ JosephsonCircuits

@router.get('/jc/catalog')
def jc_get_catalog() -> dict[str, Any]:
    return jc_catalog.public()


@router.get('/jc/status')
def jc_status() -> dict[str, Any]:
    """Whether JosephsonCircuits.jl (harmonic balance) is installed; nothing is started."""
    return jc_worker.status()


@router.post('/jc/solve')
@tracked('schematic.jc.solve', 'Harmonic balance (JosephsonCircuits)', 'schematic')
def jc_solve(req: DocRequest) -> dict[str, Any]:
    """Harmonic-balance S-parameters (gain, frequency conversion, quantum efficiency) of the schematic."""
    def work() -> dict[str, Any]:
        try:
            return jc_hb.solve_hb(req.doc)
        except jc_worker.Canceled:
            return dict(stopping.STOPPED)
        except SchematicError as exc:
            return _failed(exc)
    return stopping.stoppable('jc', work, req.run)


@router.post('/jc/stop')
def jc_stop(req: StopRequest | None = None) -> dict[str, Any]:
    """Stop the harmonic-balance run (or power sweep): one not started yet starts stopped; one in progress has its Julia
    process ended, started again by the next run (which then loads Julia again)."""
    req = req or StopRequest()
    waiting = stopping.stop('jc', req.run, req.runs)
    return {'stopped': bool(jc_worker.cancel() or waiting)}


@router.post('/jc/pump-sweep')
@tracked('schematic.jc.pump', 'Pump sweep (JosephsonCircuits)', 'schematic')
def jc_pump_sweep(req: PumpSweepRequest) -> dict[str, Any]:
    """S-parameters at one signal frequency against the power of a pump tone (saturation)."""
    def work() -> dict[str, Any]:
        try:
            return jc_hb.pump_sweep(req.doc, req.start_dbm, req.stop_dbm, req.points, req.signal_ghz, req.tone)
        except jc_worker.Canceled:
            return dict(stopping.STOPPED)
        except SchematicError as exc:
            return _failed(exc)
    return stopping.stoppable('jc', work, req.run)


@router.post('/jc/save')
def jc_save(req: SaveRequest) -> dict[str, Any]:
    return _save('jc', jc_document.normalize, req)


@router.get('/jc/documents')
def jc_documents(directory: str | None = None) -> dict[str, Any]:
    return _documents('jc', directory)


@router.post('/jc/documents/open')
def jc_open_document(req: PathRequest) -> dict[str, Any]:
    return _open('jc', jc_document.normalize, req)


# ------------------------------------------------------------------ scqubits (analyses in api/schematic_scq.py)

@router.post('/scq/save')
def scq_save(req: SaveRequest) -> dict[str, Any]:
    return _save('scq', scq_document.normalize, req)


@router.get('/scq/documents')
def scq_documents(directory: str | None = None) -> dict[str, Any]:
    return _documents('scq', directory)


@router.post('/scq/documents/open')
def scq_open_document(req: PathRequest) -> dict[str, Any]:
    return _open('scq', scq_document.normalize, req)
