"""Saved simulations: the runs the user chose to keep for a design ("Save simulation results"). They are never pruned.

The layout is::

    <tracker>/saved/<design>/<id>/entry.json     what was run, when, for which design, title, notes, the key results
                                 inputs.json     the run's settings (the build geometry only by its hash)
                                 results.json    the key results ticked in the Save dialog, whole
                                 document.json / script.py   the design as it was when it ran (its snapshots)
                                 files/          'results' mode: the result files ticked; 'full' mode: every file and
                                                 folder the run made (an AEDT project with its .aedtresults and exports,
                                                 a Palace or mesh folder) - copied in the background (entry.state)
                                 run.raw.json.gz 'full' mode: the run's complete request and answer

A 'full' save keeps everything needed to open or continue the simulation. A 'results' save keeps what is needed to
know what was run and what it gave, and to run it again, but not the raw solver files.
"""
from __future__ import annotations

import json
import os
import re
import shutil
import threading
import time
from pathlib import Path
from typing import Any

from backend.services import app_paths

from . import compact, keys, store
from .track import JOBS

MODES = ('full', 'results')
_copying: dict[str, threading.Thread] = {}

# Longest folder name made from a design name (characters).
_MAX_DESIGN_DIR_CHARS = 80
# How often a background copy writes its progress into the entry (seconds).
_PROGRESS_INTERVAL_S = 1
# A save still 'copying' this long after it started, with no copy thread in this process, was cut off (seconds).
_COPY_GRACE_S = 60
# Deepest nesting searched for build geometry to replace by its hash (_strip_geometry).
_GEOMETRY_MAX_DEPTH = 4
_SNAPSHOT_FILES = (('doc', 'document.json'), ('script', 'script.py'))


class SaveError(ValueError):
    """A save, update or delete that cannot be done, with the reason for the user."""


def saved_dir() -> Path:
    """Return the folder of the saved simulations, creating it if needed."""
    folder = app_paths.tracker_dir() / 'saved'
    folder.mkdir(parents=True, exist_ok=True)
    return folder


def _safe_name(name: str) -> str:
    """A design name made safe as a Windows folder name."""
    safe = re.sub(r'[\\/:*?"<>|\x00-\x1f]+', '_', name).strip(' .')
    return safe[:_MAX_DESIGN_DIR_CHARS] or 'design'


def _entry_dir(sid: str) -> Path:
    """The folder of a saved simulation.

    Raises
    ------
    SaveError
        When `sid` is not a well-formed id.
    FileNotFoundError
        When no saved simulation has that id.
    """
    if not re.match(r'^[A-Za-z0-9_-]{1,80}$', sid or ''):
        raise SaveError(f'Not a saved simulation id: {sid!r}')
    for folder in saved_dir().glob(f'*/{sid}'):
        if (folder / 'entry.json').is_file():
            return folder
    raise FileNotFoundError(sid)


def _write(d: Path, name: str, data: Any) -> None:
    """Write `data` as JSON to ``d / name`` through a temporary file."""
    tmp = d / f'{name}.tmp'
    tmp.write_text(json.dumps(data, indent=1, ensure_ascii=False, default=str), encoding='utf-8')
    os.replace(tmp, d / name)


def _size(p: Path) -> int:
    """The size of a file, or of every file in a folder (bytes); 0 when unreadable."""
    try:
        if p.is_file():
            return p.stat().st_size
        return sum(f.stat().st_size for f in p.rglob('*') if f.is_file())
    except OSError:
        return 0


def _run(rec_id: str) -> dict:
    """The unsaved record of a run, or a SaveError when it is gone."""
    rec = store.read(rec_id)
    if rec is None:
        raise SaveError('That run is no longer kept (unsaved runs go after 30 days).')
    return rec


def _outputs(rec: dict, raw: dict) -> Any:
    """The run's complete answer when it was kept, else the record's compact one."""
    if raw.get('outputs') is not None:
        return raw.get('outputs')
    return rec.get('outputs')


def run_files(rec: dict) -> list[str]:
    """Return the existing files and folders the run made.

    These are the ones noted when it ended, plus, for a finished job, the ones its job reports now (an HPC job's
    results are brought back after it ends). A path inside a folder already listed is left out.
    """
    paths = list(rec.get('raw_files') or [])
    job_ref = rec.get('job') or {}
    job = JOBS.get(job_ref.get('name'))
    if job and rec.get('status') in ('done', 'failed', 'cancelled'):
        try:
            status = job.poll(job_ref.get('key'))
            if status:
                paths += [str(p) for p in job.files(status)]
        except Exception:  # noqa: BLE001 - the job is gone: what was noted is what there is
            pass
    listed = []
    for raw_path in dict.fromkeys(paths):
        path = Path(raw_path)
        if path.exists() and not any(path.is_relative_to(Path(o)) for o in listed if Path(o).is_dir()):
            listed.append(str(path))
    return listed


def preview(rec_id: str) -> dict:
    """Return what the Save dialog shows: the run, the key results to tick, and the files a full save copies.

    Warnings say when an AEDT project is still open, when the run has not finished, or when its complete answer was
    too large to keep.
    """
    rec = _run(rec_id)
    raw = store.read_raw(rec_id) or {}
    paths = run_files(rec)
    files = [{'path': p, 'folder': Path(p).is_dir(), 'bytes': _size(Path(p))} for p in paths]
    warnings = []
    for p in paths:
        if p.lower().endswith('.aedt') and Path(f'{p}.lock').exists():
            warnings.append(f'{Path(p).name} is open in AEDT (a .lock file exists): close it first for a complete copy.')
    if rec.get('status') == 'running':
        warnings.append('This run has not finished yet.')
    if raw.get('_omitted'):
        warnings.append('Its complete answer was too large to keep; the summary is kept.')
    outputs = _outputs(rec, raw)
    return {
        'run': {k: rec.get(k) for k in ('id', 'kind', 'label', 'category', 'design', 'status', 'started_at',
                                        'elapsed_s', 'error')},
        'candidates': [{k: v for k, v in c.items() if k != 'value'}
                       for c in keys.candidates(rec['kind'], outputs, paths, raw.get('inputs'))],
        'files': files,
        'full_bytes': sum(f['bytes'] for f in files),
        'warnings': warnings,
        'saved': rec.get('saved') or [],
    }


def _strip_geometry(v: Any, depth: int = 0) -> Any:
    """The run's request with each build ('design') replaced by its hash (``compact._ref``)."""
    if not isinstance(v, dict):
        return v
    stripped = {}
    for k, x in v.items():
        if k == 'design' and isinstance(x, dict) and depth < _GEOMETRY_MAX_DEPTH:
            stripped[k] = compact._ref(x)
        else:
            stripped[k] = _strip_geometry(x, depth + 1)
    return stripped


def _write_snapshots(d: Path, rec: dict) -> None:
    """Write the design as it was when the run ran (its document and script snapshots) into the save."""
    snapshots = rec.get('snapshots') or {}
    for role, name in _SNAPSHOT_FILES:
        snap = store.read_snapshot(snapshots[role]) if snapshots.get(role) else None
        if not snap:
            continue
        if snap['kind'] == 'text':
            text = snap['value']
        else:
            text = json.dumps(snap['value'], indent=1, ensure_ascii=False)
        (d / name).write_text(text, encoding='utf-8')


def _plan_copies(d: Path, mode: str, rec_id: str, paths: list[str], results: list[dict]) -> list[tuple[Path, Path]]:
    """Decide what the save copies into its ``files`` folder, each to a unique destination name.

    A full save copies every file and folder the run made, and its raw request and answer at once. A results save
    copies the ticked result files.
    """
    taken: set[str] = set()

    def destination(src: Path, rel: str | None = None) -> Path:
        name = rel or src.name
        base, number = name, 1
        while name.lower() in taken:
            number += 1
            name = f'{Path(base).stem}_{number}{Path(base).suffix}'
        taken.add(name.lower())
        return d / 'files' / name

    if mode == 'full':
        if store._raw_path(rec_id).exists():
            shutil.copy2(store._raw_path(rec_id), d / 'run.raw.json.gz')
        return [(Path(p), destination(Path(p))) for p in paths]
    return [(Path(c['path']), destination(Path(c['path']), c['label'])) for c in results if c['type'] == 'file']


def save(rec_id: str, mode: str, design: str, title: str = '', notes: str = '', picked: list[str] | None = None) -> dict:
    """Save a run under a design.

    Parameters
    ----------
    rec_id : str
        The unsaved run.
    mode : str
        'full' or 'results' (see the module docstring).
    design : str
        The design to save it under.
    title, notes : str
        Shown in the Tracker. The title defaults to the run's label.
    picked : list of str, optional
        The candidate keys ticked in the Save dialog. The default is the candidates ticked to start with.

    Returns
    -------
    dict
        The new entry. Its files are copied in the background while 'state' is 'copying'.

    Raises
    ------
    SaveError
        For an unknown mode, a missing design name, or a run that is gone.
    """
    if mode not in MODES:
        raise SaveError("Save 'full' or 'results'.")
    design = (design or '').strip()
    if not design:
        raise SaveError('Name the design to save it under.')
    rec = _run(rec_id)
    raw = store.read_raw(rec_id) or {}
    paths = run_files(rec)
    outputs = _outputs(rec, raw)
    found = keys.candidates(rec['kind'], outputs, paths, raw.get('inputs'))
    if picked is not None:
        chosen = set(picked)
    else:
        chosen = {c['key'] for c in found if c['default']}
    results = [c for c in found if c['key'] in chosen]

    sid = store.new_id()
    d = saved_dir() / _safe_name(design) / sid
    d.mkdir(parents=True)
    (d / 'files').mkdir()
    _write_snapshots(d, rec)
    if raw.get('inputs') is not None:
        kept_inputs = _strip_geometry(raw.get('inputs'))
    else:
        kept_inputs = rec.get('inputs')
    _write(d, 'inputs.json', kept_inputs)
    _write(d, 'results.json', {c['key']: c.get('value', {'file': c.get('label')}) for c in results if c['type'] != 'file'})

    copies = _plan_copies(d, mode, rec_id, paths, results)
    entry = {
        'id': sid, 'design': design, 'title': (title or '').strip() or rec.get('label'), 'notes': notes or '',
        'mode': mode, 'saved_at': time.time(), 'state': 'copying' if copies else 'done', 'error': None,
        'copied_bytes': 0, 'total_bytes': sum(_size(s) for s, _ in copies),
        'run': {k: rec.get(k) for k in ('id', 'kind', 'label', 'category', 'design', 'status', 'started_at',
                                        'finished_at', 'elapsed_s', 'error', 'app_version', 'workspace')},
        'results': [{k: c.get(k) for k in ('key', 'type', 'preview', 'label', 'unit', 'defined')} for c in results],
        'files': [{'src': str(s), 'dest': str(t.relative_to(d)), 'folder': s.is_dir()} for s, t in copies],
        'snapshots': [n for n in ('document.json', 'script.py') if (d / n).exists()],
    }
    _write(d, 'entry.json', entry)
    store.update(rec_id, saved=[*(rec.get('saved') or []), {'id': sid, 'mode': mode, 'design': design}])
    if copies:
        thread = threading.Thread(target=_copy, args=(d, copies), daemon=True, name=f'tracker-save-{sid}')
        _copying[sid] = thread
        thread.start()
    return entry


def _copy(d: Path, copies: list[tuple[Path, Path]]) -> None:
    """Copy a save's files in the background, writing the progress and the outcome into its entry.

    AEDT lock files are left out. On a failure, what was copied stays and the entry says what went wrong.
    """
    copied_bytes = 0
    last_note = time.time()

    def note(n: int) -> None:
        nonlocal copied_bytes, last_note
        copied_bytes += n
        if time.time() - last_note > _PROGRESS_INTERVAL_S:
            last_note = time.time()
            _patch(d, copied_bytes=copied_bytes)

    def copy_file(src: str, dst: str) -> None:
        shutil.copy2(src, dst)
        note(os.path.getsize(dst))

    try:
        for src, dst in copies:
            dst.parent.mkdir(parents=True, exist_ok=True)
            if src.is_dir():
                shutil.copytree(src, dst, copy_function=copy_file, ignore=shutil.ignore_patterns('*.lock'))
            else:
                copy_file(str(src), str(dst))
        _patch(d, state='done', copied_bytes=copied_bytes)
    except Exception as exc:  # noqa: BLE001
        _patch(d, state='failed', error=f'{type(exc).__name__}: {exc}', copied_bytes=copied_bytes)
    finally:
        _copying.pop(d.name, None)


_plock = threading.Lock()


def _patch(d: Path, **fields) -> dict:
    """Set fields of a save's entry.json and return the entry."""
    with _plock:
        entry = json.loads((d / 'entry.json').read_text(encoding='utf-8'))
        entry.update(fields)
        _write(d, 'entry.json', entry)
        return entry


# entry.json path -> ((mtime_ns, size), parsed entry), so an entry is parsed again only when it changed.
_ENTRIES: dict[str, tuple[tuple[int, int], dict]] = {}


def _read_entry(p: Path) -> dict:
    """A copy of a parsed entry.json, from the cache when the file did not change."""
    stat = p.stat()
    stamp = (stat.st_mtime_ns, stat.st_size)
    cached = _ENTRIES.get(str(p))
    if cached and cached[0] == stamp:
        return dict(cached[1])
    entry = json.loads(p.read_text(encoding='utf-8'))
    if not isinstance(entry, dict):
        raise ValueError('not an entry')
    _ENTRIES[str(p)] = (stamp, entry)
    return dict(entry)


def entries() -> list[dict]:
    """Return every saved simulation, newest first.

    The Tracker page asks every few seconds while something runs, so each entry.json is parsed again only when it
    changed. A save left 'copying' by an app that stopped is shown as failed.
    """
    found = []
    for path in saved_dir().glob('*/*/entry.json'):
        try:
            entry = _read_entry(path)
        except (OSError, ValueError):
            continue
        if (entry.get('state') == 'copying' and entry['id'] not in _copying
                and time.time() - entry.get('saved_at', 0) > _COPY_GRACE_S):
            entry['state'] = 'failed'
            entry['error'] = entry.get('error') or 'The app stopped before the files were all copied.'
        entry['folder'] = str(path.parent)
        found.append(entry)
    found.sort(key=lambda e: e.get('saved_at') or 0, reverse=True)
    return found


def get(sid: str) -> dict:
    """Return a saved simulation's entry with its folder, result values and inputs."""
    d = _entry_dir(sid)
    entry = json.loads((d / 'entry.json').read_text(encoding='utf-8'))
    entry['folder'] = str(d)
    try:
        entry['result_values'] = json.loads((d / 'results.json').read_text(encoding='utf-8'))
    except (OSError, ValueError):
        entry['result_values'] = {}
    try:
        entry['inputs'] = json.loads((d / 'inputs.json').read_text(encoding='utf-8'))
    except (OSError, ValueError):
        entry['inputs'] = None
    return entry


def update(sid: str, **fields) -> dict:
    """Set the given fields of a saved simulation (None values are ignored) and return it."""
    d = _entry_dir(sid)
    _patch(d, **{k: v for k, v in fields.items() if v is not None})
    return get(sid)


def delete(sid: str) -> None:
    """Delete a saved simulation, and its design's folder once that is empty.

    Raises
    ------
    SaveError
        While its files are still being copied.
    """
    d = _entry_dir(sid)
    if sid in _copying:
        raise SaveError('Its files are still being copied: wait until that has finished.')
    shutil.rmtree(d)
    try:
        d.parent.rmdir()
    except OSError:
        pass


def read_snapshot(sid: str, name: str) -> str:
    """Return a saved simulation's document.json or script.py text."""
    if name not in ('document.json', 'script.py'):
        raise SaveError(f'No such file: {name}')
    return (_entry_dir(sid) / name).read_text(encoding='utf-8')
