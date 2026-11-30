"""Design endpoints: pick a Qiskit Metal script, run it, serve its geometry."""
from __future__ import annotations

from pathlib import Path
from typing import Any

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel

from backend.services import design_loader, design_states, file_dialog, geometry_edit, junctions, mesh_rules, open_ends
from backend.services import ports as ports_mod
from backend.services import region as region_mod

router = APIRouter(prefix='/api/design', tags=['design'])

SAMPLE_SCRIPT = Path(__file__).resolve().parent.parent / 'samples' / 'practice_chip.py'


class PickFileResponse(BaseModel):
    # None when the user canceled the dialog.
    path: str | None


class SampleResponse(BaseModel):
    # The practice chip the Tutorials tab offers (backend/samples/practice_chip.py).
    path: str


class LoadRequest(BaseModel):
    path: str


class LoadResponse(BaseModel):
    ok: bool
    script_path: str
    # 'metal' (Qiskit Metal) or 'layout' (gdswell / gdsfactory) - see services/script_kind.py.
    script_kind: str | None = None
    error: str | None = None
    warning: str | None = None
    # Informational, e.g. which edits a Reload carried over.
    notice: str | None = None
    traceback: str | None = None
    log: str = ''
    elapsed_s: float | None = None
    loaded_at: float | None = None
    timings: dict[str, float] | None = None
    can_undo: bool = False
    can_redo: bool = False
    # Simulation region (see services/region.py). When set, `design` is the
    # region as simulated and `full_design` the whole (edited) chip.
    region: dict[str, Any] | None = None
    region_error: str | None = None
    full_design: dict[str, Any] | None = None
    # A cut made inside an objects region: that region, which its cut lines are drawn on.
    region_base: dict[str, Any] | None = None
    # Geometry payload from services/geometry_export.py - kept loosely typed;
    # its shape is pinned down by the backend tests instead.
    design: dict[str, Any] | None = None


@router.post('/pick-file', response_model=PickFileResponse)
def pick_file() -> PickFileResponse:
    try:
        return PickFileResponse(path=file_dialog.pick_python_file())
    except Exception as exc:  # e.g. no display / Tk unavailable
        raise HTTPException(status_code=500, detail=f'Could not open file dialog: {exc}') from exc


@router.get('/sample', response_model=SampleResponse)
def sample() -> SampleResponse:
    path = SAMPLE_SCRIPT
    if not path.is_file():
        raise HTTPException(status_code=404, detail='The practice design is not installed')
    return SampleResponse(path=str(path))


def _edit(fn, invalid, *args):
    """``fn(*args)`` on the loaded design: no design loaded is a 409, `invalid` (the edit's own error type) a 400."""
    try:
        return fn(*args)
    except design_loader.NoDesignLoaded as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc
    except invalid as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@router.post('/load', response_model=LoadResponse)
def load(req: LoadRequest) -> LoadResponse:
    try:
        result = design_loader.load(req.path)
    except design_loader.InvalidScriptPath as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    return LoadResponse(**result)


class BooleanRequest(BaseModel):
    # 'unite' | 'subtract' | 'ground' (merge into the ground plane). Order
    # matters for subtract: ids[0] is the target,
    # the rest are tools.
    op: str
    ids: list[int]
    keep_tools: bool = False


class EditResponse(LoadResponse):
    # Shape created by the operation (so the UI can select it); None for undo/redo.
    new_shape_id: int | None = None


@router.post('/boolean', response_model=EditResponse)
def boolean(req: BooleanRequest) -> EditResponse:
    result, new_id = _edit(design_loader.apply_boolean, geometry_edit.EditError, req.op, req.ids, req.keep_tools)
    return EditResponse(**result, new_shape_id=new_id)


@router.post('/undo', response_model=EditResponse)
def undo() -> EditResponse:
    return EditResponse(**_edit(design_loader.undo, ()))


@router.post('/redo', response_model=EditResponse)
def redo() -> EditResponse:
    return EditResponse(**_edit(design_loader.redo, ()))


class JunctionsRequest(BaseModel):
    # Drawn junction wiring (services/junctions.py): the full list each time.
    wires: list[dict[str, Any]] = []
    points: list[dict[str, Any]] = []
    # Junction circuits (jj_circuits): the full list, or None to keep them as they are.
    circuits: list[dict[str, Any]] | None = None


@router.post('/junctions', response_model=EditResponse)
def set_junctions(req: JunctionsRequest) -> EditResponse:
    return EditResponse(**_edit(design_loader.set_junctions, junctions.JunctionError, req.model_dump()))


class FitCircuitRequest(BaseModel):
    template: str  # 'single' | 'squid'
    at: list[float]  # the click, design units
    angle: float = 0.0  # degrees: the way the junction points (island -> ground)
    settings: dict[str, Any] = {}
    layer: int | None = None


@router.post('/junction-circuits/fit')
def fit_junction_circuit(req: FitCircuitRequest) -> dict:
    """A junction-circuit template placed from a click in a metal gap: its settings (with what was found there, such
    as the metal gap), its origin `at` and its angle, for a circuit to add with POST /junctions."""
    return _edit(design_loader.fit_circuit, junctions.JunctionError, req.template, req.at, req.angle, req.settings,
                 req.layer)


class MeshRulesRequest(BaseModel):
    # Fine-mesh rules (services/mesh_rules.py): the full list each time.
    rules: list[dict[str, Any]] = []


class ProposeMeshRequest(BaseModel):
    # Shapes (Metal / Gap mode; virtual ones included) or port objects ([[type, id], ...]; Port mode).
    shape_ids: list[int] = []
    objects: list[list[str]] = []


@router.post('/mesh-rules', response_model=EditResponse)
def set_mesh_rules(req: MeshRulesRequest) -> EditResponse:
    return EditResponse(**_edit(design_loader.set_mesh_rules, mesh_rules.MeshRuleError, req.rules))


@router.post('/mesh-rules/propose')
def propose_mesh_rule(req: ProposeMeshRequest) -> list[dict]:
    """Fine-mesh rules for the selected shapes - one per metal body, each
    length sized from that body's geometry - or for the selected port objects."""
    return _edit(design_loader.propose_mesh_rule, mesh_rules.MeshRuleError, req.shape_ids, req.objects)


class PortsRequest(BaseModel):
    # Driven-modal ports (services/ports.py): the full list each time.
    ports: list[dict[str, Any]] = []


class ProposePortRequest(BaseModel):
    kind: str  # 'edge' (lumped port from a metal edge) | 'wave'
    edge: list[list[float]]
    at: list[float] | None = None
    layer: int | None = None
    source: str = 'metal'  # the picked edge: 'metal' or 'chip' (the chip outline)


@router.post('/ports', response_model=EditResponse)
def set_ports(req: PortsRequest) -> EditResponse:
    return EditResponse(**_edit(design_loader.set_ports, ports_mod.PortError, req.ports))


@router.post('/ports/propose')
def propose_port(req: ProposePortRequest) -> dict:
    """A port from a picked edge, sized from the geometry around it."""
    return _edit(design_loader.propose_port, ports_mod.PortError, req.kind, req.edge, req.at, req.layer, req.source)


class OpenEndsRequest(BaseModel):
    # Open-end ground cutouts (services/open_ends.py): the full list each time.
    ends: list[dict[str, Any]] = []


class ProposeOpenEndRequest(BaseModel):
    edge: list[list[float]]
    layer: int | None = None


@router.post('/open-ends', response_model=EditResponse)
def set_open_ends(req: OpenEndsRequest) -> EditResponse:
    return EditResponse(**_edit(design_loader.set_open_ends, open_ends.OpenEndError, req.ends))


@router.post('/open-ends/propose')
def propose_open_end(req: ProposeOpenEndRequest) -> dict:
    """Outward side and gap-sized length/margin for a picked metal edge."""
    return _edit(design_loader.propose_open_end, open_ends.OpenEndError, req.edge, req.layer)


class RegionRequest(BaseModel):
    # None / {"method": "full"} = whole chip.
    region: dict[str, Any] | None = None


@router.post('/region', response_model=LoadResponse)
def set_region(req: RegionRequest) -> LoadResponse:
    return LoadResponse(**_edit(design_loader.set_region, region_mod.RegionError, req.region))


@router.get('/current', response_model=LoadResponse | None)
def current() -> LoadResponse | None:
    result = design_loader.current()
    return LoadResponse(**result) if result else None


@router.post('/clear', status_code=204)
def clear() -> None:
    design_loader.clear()


# --- Saved states (services/design_states.py) --------------------------------

class SaveStateRequest(BaseModel):
    name: str
    note: str = ''
    # The simulation settings the browser has for this script (all tabs).
    settings: dict[str, Any] | None = None


class LoadStateResponse(BaseModel):
    design: LoadResponse
    settings: dict[str, Any] | None = None
    script_changed: bool = False


def _loaded() -> dict:
    cur = design_loader.current()
    if not cur or not cur.get('ok'):
        raise HTTPException(status_code=409, detail='No design is loaded.')
    return cur


@router.get('/states')
def list_states() -> list[dict]:
    """Saved states of the loaded script, newest first."""
    return design_states.list_states(_loaded()['script_path'])


@router.post('/states')
def save_state(req: SaveStateRequest) -> dict:
    cur = _loaded()
    raw = design_loader.snapshot()  # whole edited chip + region spec, not the region view
    try:
        return design_states.save(cur['script_path'], req.name, raw, req.settings, req.note)
    except design_states.StateError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except OSError as exc:
        raise HTTPException(status_code=400, detail=f'Could not save the state: {exc}') from exc


@router.post('/states/{state_id}/load', response_model=LoadStateResponse)
def load_state(state_id: str) -> LoadStateResponse:
    script = _loaded()['script_path']
    try:
        rec = design_states.read(script, state_id)
        changed = bool(rec.get('script_sha256')) and rec['script_sha256'] != design_states.script_hash(script)
        note = f"Loaded saved state \"{rec['name']}\"" + (
            ' - the script has changed since it was saved; this is the geometry as it was then '
            '(Reload to run the current script).' if changed else '.')
        result = design_loader.restore(rec['result'], note)
    except design_states.StateError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    except (ValueError, KeyError) as exc:
        raise HTTPException(status_code=400, detail=f'Could not load the state: {exc}') from exc
    return LoadStateResponse(design=LoadResponse(**result), settings=rec.get('settings'), script_changed=changed)


@router.delete('/states/{state_id}', status_code=204)
def delete_state(state_id: str) -> None:
    try:
        design_states.delete(_loaded()['script_path'], state_id)
    except design_states.StateError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
