"""GDS 4 Fab routes: open or create a GDS or OASIS layout, look at a cell, edit it, undo and save.

Edits cover layers, shapes, booleans, cells, instances, layer metadata, the corner cut-out, junction circuits and the
GDS grid. The work is in ``services/gdsfab.py``; these
routes only translate requests and errors.
"""
from __future__ import annotations

from typing import Any

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel

from backend.services import file_dialog, gdsfab
from backend.services.gdsfab import GdsError

router = APIRouter(prefix='/api/gdsfab', tags=['gdsfab'])

FILETYPES = [('GDS / OASIS layouts', '*.gds *.gds2 *.oas *.oasis')]


def _guard(fn, *args, **kwargs):
    """Call a gdsfab function and turn a GdsError into a 400."""
    try:
        return fn(*args, **kwargs)
    except GdsError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


class PickRequest(BaseModel):
    initial_dir: str | None = None
    name: str | None = None


@router.post('/pick-open')
def pick_open(req: PickRequest) -> dict:
    """Native dialog for a layout to open."""
    start = file_dialog.existing_dir(req.initial_dir)
    try:
        return {'path': file_dialog.pick_file('Open a GDS / OASIS layout', FILETYPES, start)}
    except Exception as exc:  # no display, or Tk is missing
        raise HTTPException(status_code=500, detail=f'Could not open a file dialog: {exc}') from exc


@router.post('/pick-save')
def pick_save(req: PickRequest) -> dict:
    """Native dialog for the path to save a layout to."""
    start = file_dialog.existing_dir(req.initial_dir)
    try:
        return {'path': file_dialog.pick_save_file('Save the layout as', FILETYPES, start, req.name or 'layout.gds')}
    except Exception as exc:
        raise HTTPException(status_code=500, detail=f'Could not open a file dialog: {exc}') from exc


class NewRequest(BaseModel):
    name: str = 'TOP'
    dbu: float = 0.001


@router.post('/new')
def new(req: NewRequest) -> dict:
    """Create an empty layout with one top cell."""
    return _guard(gdsfab.new, req.name, req.dbu).describe()


class OpenRequest(BaseModel):
    path: str


@router.post('/open')
def open_file(req: OpenRequest) -> dict:
    """Open a GDS or OASIS file."""
    return _guard(gdsfab.open_file, req.path).describe()


# This route comes before /{doc_id} so that 'junction-templates' is never read as a document id.
@router.get('/junction-templates')
def junction_templates() -> dict:
    """Return the junction templates (``services/jj_circuit.py``) and their settings in um.

    Every setting is empty (None). No size is filled in, so the Junction tool asks the user for each.
    """
    from backend.services import jj_circuit

    labels = {'single': 'Single junction', 'squid': 'SQUID (two pads)'}
    return {name: {'label': labels.get(name, name), 'settings': jj_circuit.defaults(name)}
            for name in jj_circuit.TEMPLATES}


@router.get('/{doc_id}')
def describe(doc_id: str) -> dict:
    """Describe an open layout."""
    doc = _guard(gdsfab.get, doc_id)
    with doc.lock:
        return doc.describe()


@router.get('/{doc_id}/view')
def view(doc_id: str, cell: str) -> dict:
    """The shapes of one cell for the canvas."""
    doc = _guard(gdsfab.get, doc_id)
    with doc.lock:
        return _guard(doc.view, cell)


@router.delete('/{doc_id}')
def close(doc_id: str) -> dict:
    """Close an open layout without saving."""
    gdsfab.close(doc_id)
    return {'ok': True}


class SaveRequest(BaseModel):
    path: str | None = None


@router.post('/{doc_id}/save')
def save(doc_id: str, req: SaveRequest) -> dict:
    """Save a layout to its file, or to ``path``.

    The answer includes ``unchanged`` and ``backup``, which say whether anything was written and where the replaced
    file went.
    """
    doc = _guard(gdsfab.get, doc_id)
    with doc.lock:
        path = _guard(doc.save, req.path)
        return {**doc.describe(), 'saved': str(path), **doc.last_save}


def _history(doc_id: str, step) -> dict:
    """Undo or redo (`step`: Doc.undo / Doc.redo): the document described, and whether anything changed."""
    doc = _guard(gdsfab.get, doc_id)
    with doc.lock:
        changed = step(doc)
        return {**doc.describe(), 'changed': changed}


@router.post('/{doc_id}/undo')
def undo(doc_id: str) -> dict:
    """Undo the last edit."""
    return _history(doc_id, gdsfab.Doc.undo)


@router.post('/{doc_id}/redo')
def redo(doc_id: str) -> dict:
    """Redo the last undone edit."""
    return _history(doc_id, gdsfab.Doc.redo)


# The edits /op accepts. Each names the Doc method that performs it; the request's args are that method's arguments.
OPS = frozenset({
    'layer_add', 'layer_delete', 'layer_meta', 'layer_renumber', 'delete', 'transform', 'draw', 'boolean', 'cell_add',
    'cell_rename', 'cell_delete', 'instance_add', 'flatten', 'corner_cutout', 'junction_add', 'junction_preview',
    'circuit_shapes', 'circuit_add', 'circuit_delete', 'grid_set',
})


class OpRequest(BaseModel):
    op: str
    args: dict[str, Any] = {}


@router.post('/{doc_id}/op')
def op(doc_id: str, req: OpRequest) -> dict:
    """Apply one edit, {op, args}, and describe the document again afterwards."""
    doc = _guard(gdsfab.get, doc_id)
    if req.op not in OPS:
        raise HTTPException(status_code=400, detail=f'Unknown operation "{req.op}".')
    with doc.lock:
        try:
            result = getattr(doc, req.op)(**req.args)
        except TypeError as exc:  # a missing or unexpected argument
            raise HTTPException(status_code=400, detail=f'Bad arguments for {req.op}: {exc}') from exc
        except GdsError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        return {**doc.describe(), 'result': result}
