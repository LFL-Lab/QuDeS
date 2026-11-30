"""Routes of the Simulation Tracker (``services/tracker``).

The tracker keeps two tiers. Unsaved runs are every run of the app, kept for 30 days. Saved simulations are filed by
design.
"""
from __future__ import annotations

import re
from typing import Any

from fastapi import APIRouter, HTTPException, Query
from pydantic import BaseModel

from backend.services import tracker, workspace
from backend.services.tracker import saved

router = APIRouter(prefix='/api/tracker', tags=['tracker'])

# The result numbers a row shows first are those whose key has a word (the parts between underscores) of this kind.
_HEADLINE_WORD = re.compile(r'freq\w*|ghz|mhz|f0\d*|f|q|kappa\w*|alpha|chi\w*|anharm\w*|t1|t2|cap\w*|ff|c|ind|induct\w*|'
                            r'nh|ph|l|ej|ec|el|lj|participation\w*|epr|loss\w*|s11|s21|mutual\w*|phi\w*', re.I)
# The record fields a list row carries; the full record comes from /runs/{id}.
_LIGHT = ('id', 'kind', 'label', 'category', 'design', 'status', 'started_at', 'finished_at', 'elapsed_s', 'error',
          'files', 'job', 'saved', 'workspace', 'actor')

_MAX_LEAF_DEPTH = 5       # nesting levels searched for result numbers
_MAX_LEAVES = 200         # numbers collected before the search stops
_MAX_LIST_LENGTH = 4      # longer lists are data series, not headline results
_SECONDS_PER_DAY = 86400


def _leaves(v: Any, path: str = '', depth: int = 0, out: list | None = None) -> list:
    """Collect the numbers of a nested answer as (dotted path, value) pairs.

    Placeholders for clipped data ('_list', '_omitted', '_snapshot') and long lists are skipped.
    """
    out = [] if out is None else out
    if depth > _MAX_LEAF_DEPTH or len(out) > _MAX_LEAVES:
        return out
    if isinstance(v, dict):
        if '_list' in v or '_omitted' in v or '_snapshot' in v:
            return out
        for key, value in v.items():
            _leaves(value, f'{path}.{key}' if path else str(key), depth + 1, out)
    elif isinstance(v, list) and len(v) <= _MAX_LIST_LENGTH:
        for index, value in enumerate(v):
            _leaves(value, f'{path}[{index}]', depth + 1, out)
    elif isinstance(v, (int, float)) and not isinstance(v, bool):
        out.append((path, v))
    return out


def _is_headline_key(path: str) -> bool:
    """Whether the last key of a dotted path has a word that names a result quantity (`elapsed_s` and `model` do not)."""
    key = re.sub(r'\[\d+\]$', '', path.rsplit('.', 1)[-1])
    return any(_HEADLINE_WORD.fullmatch(word) for word in key.split('_'))


def headline(rec: dict, n: int = 4) -> list[dict]:
    leaves = _leaves(rec.get('outputs'))
    result_like = [leaf for leaf in leaves if _is_headline_key(leaf[0])]
    picked = result_like or leaves
    return [{'key': key, 'value': value} for key, value in picked[:n]]


def _light(rec: dict) -> dict:
    """The list row of a record: the light fields, the headline numbers and when it expires (epoch seconds)."""
    expires_at = (rec.get('started_at') or 0) + tracker.RETENTION_DAYS * _SECONDS_PER_DAY
    return {**{field: rec.get(field) for field in _LIGHT}, 'headline': headline(rec), 'expires_at': expires_at}


def _get(rec_id: str) -> dict:
    """Read a record; a 400 for a bad id, a 404 when it is no longer kept."""
    try:
        rec = tracker.store.read(rec_id)
    except tracker.RecordError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    if rec is None:
        raise HTTPException(status_code=404, detail='That run is no longer kept.')
    return rec


def _design_key(d: dict | None) -> str:
    """The design name a run is filed under, or the tracker's unassigned name."""
    return str((d or {}).get('name') or tracker.UNASSIGNED)


def _saved_guard(fn, *args, **kw):
    """Call a saved-simulation function and turn its errors into HTTP errors."""
    try:
        return fn(*args, **kw)
    except FileNotFoundError as exc:
        raise HTTPException(status_code=404, detail='No such saved simulation.') from exc
    except (saved.SaveError, tracker.RecordError) as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


# Overview

@router.get('/designs')
def designs() -> dict:
    """The designs with saved simulations (name, count, last saved), how many unsaved runs there are, the designs
    the unsaved runs were for, the pinned design."""
    by_design: dict[str, dict] = {}
    for entry in saved.entries():
        summary = by_design.setdefault(entry['design'].lower(), {'name': entry['design'], 'saved': 0, 'last_at': 0})
        summary['saved'] += 1
        summary['last_at'] = max(summary['last_at'], entry.get('saved_at') or 0)
    records = tracker.records()
    return {'designs': sorted(by_design.values(), key=lambda summary: -summary['last_at']),
            'unsaved': len(records), 'running': sum(rec.get('status') == 'running' for rec in records),
            'run_designs': sorted({_design_key(rec.get('design')) for rec in records}),
            'pinned': tracker.pinned(), 'categories': tracker.CATEGORIES, 'retention_days': tracker.RETENTION_DAYS}


class PinRequest(BaseModel):
    name: str | None = None


@router.post('/pin')
def pin(req: PinRequest) -> dict:
    """Runs that name no design of their own (a schematic, a picked file) go with this one; none: unpin."""
    tracker.pin(req.name)
    return {'pinned': tracker.pinned()}


# Unsaved runs

@router.get('/runs')
def runs(design: str | None = None, limit: int = 2000) -> list[dict]:
    """List the unsaved runs, optionally of one design; ``limit`` is clamped to 1..10000."""
    records = tracker.records()
    if design:
        records = [rec for rec in records if _design_key(rec.get('design')).lower() == design.lower()]
    return [_light(rec) for rec in records[:max(1, min(limit, 10000))]]


@router.get('/runs/latest')
def latest(kind: list[str] = Query(default=[]), job: str | None = None) -> dict | None:
    """The last run of one of these kinds in this workspace (browser tab), which is what a page's Save button saves.

    With ``job``, it is instead the run of that background job (an HPC job's id), in any tab.
    """
    current_workspace = workspace.current()
    for rec in tracker.records():
        if kind and rec.get('kind') not in kind:
            continue
        if job is not None:
            if str((rec.get('job') or {}).get('key')) == job:
                return _light(rec)
        elif rec.get('workspace', current_workspace) == current_workspace:
            return _light(rec)
    return None


@router.get('/runs/{rec_id}')
def run(rec_id: str) -> dict:
    """The full record of one run."""
    return _get(rec_id)


@router.delete('/runs/{rec_id}', status_code=204)
def delete_run(rec_id: str) -> None:
    """Delete one unsaved run."""
    _get(rec_id)
    tracker.store.delete(rec_id)


@router.get('/runs/{rec_id}/save-preview')
def save_preview(rec_id: str) -> dict:
    """The Save dialog: the run, its key results to tick, the files a full save copies and their size."""
    return _saved_guard(saved.preview, rec_id)


class SaveRequest(BaseModel):
    mode: str  # 'full' | 'results'
    design: str
    title: str = ''
    notes: str = ''
    keys: list[str] | None = None  # the key results ticked; none: the default ones


@router.post('/runs/{rec_id}/save')
def save_run(rec_id: str, req: SaveRequest) -> dict:
    """Save a run under a design, in full or as its key results only."""
    return _saved_guard(saved.save, rec_id, req.mode, req.design, req.title, req.notes, req.keys)


@router.get('/snapshots/{sha}')
def snapshot(sha: str) -> dict:
    """A snapshot a run refers to, by its hash."""
    try:
        snap = tracker.store.read_snapshot(sha)
    except tracker.RecordError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    if snap is None:
        raise HTTPException(status_code=404, detail='That snapshot is gone.')
    return snap


# Saved simulations

@router.get('/saved')
def saved_list(design: str | None = None) -> list[dict]:
    """List the saved simulations, optionally of one design."""
    entries = saved.entries()
    if design:
        entries = [entry for entry in entries if entry['design'].lower() == design.lower()]
    return entries


@router.get('/saved/{sid}')
def saved_get(sid: str) -> dict:
    """One saved simulation."""
    return _saved_guard(saved.get, sid)


class SavedPatch(BaseModel):
    title: str | None = None
    notes: str | None = None
    design: str | None = None  # file it under another design (the folder stays where it is)


@router.patch('/saved/{sid}')
def saved_patch(sid: str, req: SavedPatch) -> dict:
    """Change a saved simulation's title, notes or design."""
    if req.design is not None and not req.design.strip():
        raise HTTPException(status_code=400, detail='Name the design.')
    return _saved_guard(saved.update, sid, title=req.title, notes=req.notes,
                        design=req.design.strip() if req.design else None)


@router.delete('/saved/{sid}', status_code=204)
def saved_delete(sid: str) -> None:
    """Delete a saved simulation."""
    _saved_guard(saved.delete, sid)


@router.get('/saved/{sid}/snapshot/{name}')
def saved_snapshot(sid: str, name: str) -> dict:
    """The text of one snapshot file of a saved simulation."""
    return {'name': name, 'text': _saved_guard(saved.read_snapshot, sid, name)}
