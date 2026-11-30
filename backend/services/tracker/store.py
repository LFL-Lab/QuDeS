"""The Simulation Tracker's records on disk.

The layout is::

    <tracker>/runs/<id>.json        an unsaved run: what ran, for which design, its inputs, its results (compact.py), its
                                    files; deleted after RETENTION_DAYS (prune) - saving it (saved.py) keeps a copy
    <tracker>/runs/<id>.raw.json.gz the run's complete request and answer, for a full save
    <tracker>/snapshots/<sha>.json  an input kept whole once by its content (a Design tab document, a Simulate script)
    <tracker>/context.json          per workspace: the design last built in the Design tab and the pinned design

These are plain files, written whole and atomically. Several backend processes (the HPC host) can write records at
once, and a record can be read, fixed or deleted by hand while the app runs.
"""
from __future__ import annotations

import gzip
import hashlib
import json
import logging
import os
import re
import threading
import time
import uuid
from pathlib import Path
from typing import Any

from backend.services import app_paths

log = logging.getLogger(__name__)
RETENTION_DAYS = 30
MAX_RAW_BYTES = 200_000_000
_lock = threading.RLock()
# File name -> (mtime, record), so that all_records() reads only the files that changed.
_cache: dict[str, tuple[float, dict]] = {}
_ID = re.compile(r'^[A-Za-z0-9_-]{1,80}$')
_SHA = re.compile(r'^[0-9a-f]{64}$')

_DAY_S = 86400
# Unreferenced snapshots and stale temporary files are removed once they are this old (seconds), so a write that is
# still in progress is never touched.
_STALE_FILE_AGE_S = _DAY_S
# prune_soon() runs prune() at most this often (seconds).
_PRUNE_INTERVAL_S = 3600
# gzip compression level of the raw files.
_RAW_COMPRESS_LEVEL = 5


class RecordError(ValueError):
    """A record or snapshot id that is not well formed."""


def runs_dir() -> Path:
    """Return the folder of the unsaved runs, creating it if needed."""
    folder = app_paths.tracker_dir() / 'runs'
    folder.mkdir(parents=True, exist_ok=True)
    return folder


def snapshots_dir() -> Path:
    """Return the folder of the content-addressed snapshots, creating it if needed."""
    folder = app_paths.tracker_dir() / 'snapshots'
    folder.mkdir(parents=True, exist_ok=True)
    return folder


def new_id() -> str:
    """Return a new record id: the local start time plus a random suffix, so ids sort by time."""
    return time.strftime('%Y%m%d-%H%M%S') + '-' + uuid.uuid4().hex[:6]


def _path(rec_id: str) -> Path:
    """The record file of an id, refusing ids that could name another path."""
    if not _ID.match(rec_id or ''):
        raise RecordError(f'Not a record id: {rec_id!r}')
    return runs_dir() / f'{rec_id}.json'


def _temp_path(path: Path) -> Path:
    """A temporary file beside `path`, unique to this process and thread."""
    return path.with_name(f'{path.name}.{os.getpid()}.{threading.get_ident()}.tmp')


def _write_json(path: Path, data: Any) -> None:
    """Write `data` as JSON through a temporary file, so a reader never sees half of it."""
    tmp = _temp_path(path)
    tmp.write_text(json.dumps(data, indent=1, ensure_ascii=False, allow_nan=False), encoding='utf-8')
    os.replace(tmp, path)


def write(rec: dict) -> dict:
    """Write a record whole and return it."""
    with _lock:
        _write_json(_path(rec['id']), rec)
    return rec


def read(rec_id: str) -> dict | None:
    """Return a record, or None when it is missing or unreadable."""
    try:
        return json.loads(_path(rec_id).read_text(encoding='utf-8'))
    except (OSError, ValueError):
        return None


def update(rec_id: str, **fields) -> dict | None:
    """Set fields of a record and return it, or None when it is missing."""
    with _lock:
        rec = read(rec_id)
        if rec is None:
            return None
        rec.update(fields)
        return write(rec)


def delete(rec_id: str) -> bool:
    """Delete a record and its raw file. Return False when the record did not exist."""
    with _lock:
        _raw_path(rec_id).unlink(missing_ok=True)
        try:
            _path(rec_id).unlink()
        except FileNotFoundError:
            return False
        _cache.pop(f'{rec_id}.json', None)
    return True


def _raw_path(rec_id: str) -> Path:
    return _path(rec_id).with_suffix('.raw.json.gz')


def write_raw(rec_id: str, data: Any) -> None:
    """Write the run's complete request and answer (``compact.raw``), gzipped beside its record.

    Data larger than ``MAX_RAW_BYTES`` is replaced by a note saying it was left out.
    """
    text = json.dumps(data, ensure_ascii=False, default=str)
    if len(text) > MAX_RAW_BYTES:
        text = json.dumps({'_omitted': f'{len(text)} bytes - too large to keep', 'inputs': None, 'outputs': None})
    path = _raw_path(rec_id)
    tmp = _temp_path(path)
    with gzip.open(tmp, 'wt', encoding='utf-8', compresslevel=_RAW_COMPRESS_LEVEL) as f:
        f.write(text)
    os.replace(tmp, path)


def read_raw(rec_id: str) -> dict | None:
    """Return the run's complete request and answer, or None when missing or unreadable."""
    try:
        with gzip.open(_raw_path(rec_id), 'rt', encoding='utf-8') as f:
            return json.loads(f.read())
    except (OSError, ValueError, EOFError):
        return None


def _remove_if_older(path: Path, now: float, age_s: float) -> None:
    """Remove a file last changed more than `age_s` before `now`, ignoring errors."""
    try:
        if now - path.stat().st_mtime > age_s:
            path.unlink()
    except OSError:
        pass


def prune(days: float = RETENTION_DAYS, now: float | None = None) -> int:
    """Delete the unsaved records older than `days`, and the snapshots no record names.

    A run that is still going stays. Saved simulations (``saved.py``) keep their own copies and are never pruned.
    Temporary files left by a process that stopped mid-write are removed too.

    Returns
    -------
    int
        How many records were deleted.
    """
    now = time.time() if now is None else now
    gone = 0
    kept_snapshots: set[str] = set()
    for rec in all_records():
        old = now - (rec.get('started_at') or now) > days * _DAY_S
        if old and rec.get('status') != 'running':
            gone += delete(rec['id'])
        else:
            kept_snapshots.update((rec.get('snapshots') or {}).values())
    for path in snapshots_dir().glob('*.json'):
        try:
            if path.stem not in kept_snapshots and now - path.stat().st_mtime > _STALE_FILE_AGE_S:
                path.unlink()
        except OSError:
            pass
    for path in runs_dir().glob('*.tmp'):
        _remove_if_older(path, now, _STALE_FILE_AGE_S)
    return gone


_last_prune = 0.0


def prune_soon() -> None:
    """Run :func:`prune` in a background thread, at most once an hour."""
    global _last_prune
    if time.time() - _last_prune < _PRUNE_INTERVAL_S:
        return
    _last_prune = time.time()
    threading.Thread(target=lambda: _quiet(prune), daemon=True, name='tracker-prune').start()


def _quiet(fn) -> None:
    """Call `fn`, logging instead of raising."""
    try:
        fn()
    except Exception:  # noqa: BLE001
        log.exception('tracker: pruning failed')


def all_records() -> list[dict]:
    """Return every record, newest first.

    Files are read only when their mtime changed since the last call. Files that are not records, or are half written
    by hand, are skipped.
    """
    found = []
    with _lock:
        seen = set()
        for path in runs_dir().glob('*.json'):
            seen.add(path.name)
            try:
                mtime = path.stat().st_mtime
            except OSError:
                continue
            cached = _cache.get(path.name)
            if cached and cached[0] == mtime:
                found.append(cached[1])
                continue
            try:
                rec = json.loads(path.read_text(encoding='utf-8'))
            except (OSError, ValueError):
                continue
            if isinstance(rec, dict) and rec.get('id'):
                _cache[path.name] = (mtime, rec)
                found.append(rec)
        for name in set(_cache) - seen:
            _cache.pop(name, None)
    found.sort(key=lambda r: r.get('started_at') or 0, reverse=True)
    return found


def snapshot(value: Any) -> str:
    """Keep `value` once by its content and return its sha256.

    Parameters
    ----------
    value
        Anything JSON-able, or the text of a file. Text is kept as it is; other values as canonical JSON.
    """
    is_text = isinstance(value, str)
    if is_text:
        text = value
    else:
        text = json.dumps(value, sort_keys=True, ensure_ascii=False, default=str)
    sha = hashlib.sha256(text.encode('utf-8')).hexdigest()
    path = snapshots_dir() / f'{sha}.json'
    if not path.exists():
        _write_json(path, {'kind': 'text' if is_text else 'json', 'value': value if is_text else json.loads(text)})
    return sha


def read_snapshot(sha: str) -> dict | None:
    """Return a snapshot, or None when it is missing or unreadable.

    Raises
    ------
    RecordError
        When `sha` is not a sha256 hex digest.
    """
    if not _SHA.match(sha or ''):
        raise RecordError(f'Not a snapshot id: {sha!r}')
    try:
        return json.loads((snapshots_dir() / f'{sha}.json').read_text(encoding='utf-8'))
    except (OSError, ValueError):
        return None


def read_context() -> dict:
    """Return the per-workspace context (last built and pinned designs), or {} when missing or unreadable."""
    try:
        data = json.loads((app_paths.tracker_dir() / 'context.json').read_text(encoding='utf-8'))
        return data if isinstance(data, dict) else {}
    except (OSError, ValueError):
        return {}


def write_context(data: dict) -> None:
    """Write the per-workspace context."""
    with _lock:
        app_paths.tracker_dir().mkdir(parents=True, exist_ok=True)
        _write_json(app_paths.tracker_dir() / 'context.json', data)
