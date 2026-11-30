"""Recording runs.

``@tracked(...)`` on an endpoint that runs a simulation writes an unsaved record when the call starts and fills it in
when it ends. An endpoint that only starts a background job names how to follow the job (a :class:`Job`). A watcher
thread then polls the job and fills the record in when it ends, whether or not a page is open.

Besides its compact summary, each record keeps the complete request and answer (``store.write_raw``) and the files the
run made (``raw_files``). That is what a full save (``saved.py``) copies. Unsaved records are deleted after
``RETENTION_DAYS`` (``store.prune``).

The tracker never breaks a run. Anything it fails at is logged, and the endpoint goes on as it would without it.
"""
from __future__ import annotations

import functools
import logging
import os
import threading
import time
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Callable

from fastapi import HTTPException

from backend.services import actor, workspace

from . import compact, designs, store

log = logging.getLogger(__name__)

CATEGORIES = {
    'schematic': 'Schematic',
    'estimate': 'Fast estimate',
    'em': 'Full EM',
    'post': 'Post-processing',
    'check': 'Design check',
}
FINAL = ('done', 'failed', 'cancelled', 'interrupted')
POLL_S = 3.0

# Most files listed in a record's 'files' (its raw_files keep them all).
_MAX_LISTED_FILES = 20
# Longest error text kept in a record (characters).
_MAX_ERROR_CHARS = 4000


@dataclass
class Job:
    """How to follow the background job an endpoint started, from what the endpoint returned.

    Attributes
    ----------
    name : str
        The job kind, the key of ``JOBS``.
    poll : callable
        ``poll(key)`` gives the job's status now, or None when it is gone.
    key : callable
        ``key(out)`` gives what names this job, kept in the record.
    state : callable
        ``state(status)`` gives one of running, done, failed or ``cancelled``. That is the stored value; the page
        shows it as Canceled.
    result, error : callable
        Give what to keep from the final status.
    files : callable
        Gives the files and folders the job made, which a full save copies.
    resumable : bool
        The job outlives this process (an HPC job), so a record left running is followed again after a restart.
    """

    name: str
    poll: Callable[[Any], dict | None]
    key: Callable[[dict], Any]
    state: Callable[[dict], str]
    result: Callable[[dict], Any] = lambda st: st.get('result')
    error: Callable[[dict], Any] = lambda st: st.get('error')
    files: Callable[[dict], list[str]] = lambda st: []
    resumable: bool = False


@dataclass
class _Watch:
    """A job being followed for one record."""

    rec_id: str
    job: Job
    key: Any
    extra: dict = field(default_factory=dict)


JOBS: dict[str, Job] = {}
_watches: dict[str, _Watch] = {}
_wlock = threading.Lock()
_thread: threading.Thread | None = None


def enabled() -> bool:
    """Return False when ``QUDES_NO_TRACKER`` turns the tracker off."""
    return not os.environ.get('QUDES_NO_TRACKER')


def register(job: Job) -> Job:
    """Register how to follow a kind of background job, and return it."""
    JOBS[job.name] = job
    return job


def _app_version() -> str | None:
    try:
        from backend.api.system import app_version

        return app_version()
    except Exception:  # noqa: BLE001
        return None


def _snap_script(design: dict) -> str | None:
    """Keep the Simulate script the run used as a snapshot, since it can change on disk afterwards."""
    script = design.get('script')
    if not script:
        return None
    try:
        return store.snapshot(Path(script).read_text(encoding='utf-8'))
    except (OSError, UnicodeDecodeError):
        return None


def _begin(kind: str, label: str, category: str, source: str, kwargs: dict) -> dict | None:
    """Write the record of a run that starts, or return None when that fails."""
    try:
        store.prune_soon()
        if callable(source):
            source = source(kwargs)
        design = designs.resolve(source, kwargs)
        inputs, snapshots = compact.inputs(kwargs)
        if source == 'simulate' and design.get('script'):
            sha = _snap_script(design)
            if sha:
                snapshots['script'] = sha
        rec = {
            'id': store.new_id(), 'kind': kind, 'label': label, 'category': category,
            'design': design, 'status': 'running', 'started_at': time.time(), 'finished_at': None, 'elapsed_s': None,
            'inputs': inputs, 'outputs': None, 'error': None, 'files': compact.files(inputs, {'file': design.get('file')}), 'raw_files': [],
            'snapshots': snapshots, 'job': None, 'saved': [], 'workspace': workspace.current(), 'pid': os.getpid(),
            'actor': actor.current(),  # the user, or the assistant through its tools (services/actor.py)
            'app_version': _app_version(),
        }
        store.write(rec)
        store.write_raw(rec['id'], {'inputs': {k: compact.raw(v) for k, v in kwargs.items()}, 'outputs': None})
        return rec
    except Exception:  # noqa: BLE001
        log.exception('tracker: could not record the start of %s', kind)
        return None


def _end(rec: dict | None, status: str, outputs: Any = None, error: Any = None, files: list[str] | None = None) -> None:
    """Fill in the record of a run that ended: status, timing, outputs, error and files."""
    if not rec:
        return
    try:
        now = time.time()
        current = store.read(rec['id']) or rec
        named = compact.files(outputs)
        listed = list(dict.fromkeys([*(current.get('files') or []), *(files or []), *named]))[:_MAX_LISTED_FILES]
        raw_files = list(dict.fromkeys([*(files or []), *named, *(current.get('files') or [])]))
        store.write_raw(rec['id'], {'inputs': (store.read_raw(rec['id']) or {}).get('inputs'),
                                    'outputs': compact.raw(outputs)})
        store.update(rec['id'], status=status, finished_at=now, elapsed_s=round(now - current['started_at'], 2),
                     outputs=compact.fit(outputs) if outputs is not None else None,
                     error=None if error is None else str(error)[:_MAX_ERROR_CHARS], files=listed, raw_files=raw_files)
    except Exception:  # noqa: BLE001
        log.exception('tracker: could not record the end of %s', rec.get('kind'))


def _sync_status(out: Any) -> tuple[str, Any]:
    """Whether a run that answered worked, and its error.

    The Schematic and Modules endpoints answer ``ok: false`` instead of raising, and ``stopped`` when canceled.
    """
    if isinstance(out, dict):
        if out.get('stopped'):
            return 'cancelled', out.get('error')
        if out.get('ok') is False:
            return 'failed', out.get('error') or 'failed'
    return 'done', None


def tracked(kind: str, label: str, category: str, *, source: str | Callable[[dict], str] = 'context', job: Job | None = None,
            skip: Callable[[dict], bool] | None = None):
    """Decorate an endpoint so that every call is recorded as a run of `kind`.

    Parameters
    ----------
    kind : str
        The run kind, such as 'estimate.transmon-targets'.
    label : str
        The run's name in the tracker list.
    category : str
        A key of ``CATEGORIES``.
    source : str or callable
        Where the run's design comes from (see ``designs.resolve``). A callable gets the endpoint's keyword arguments
        and returns it, for an endpoint that takes its design from more than one place (``designs.or_gdsfab``).
    job : Job, optional
        For an endpoint that only starts a background job: how to follow it.
    skip : callable, optional
        ``skip(kwargs)`` is true for calls that are not a run, such as a listing.
    """
    def decorator(fn):
        @functools.wraps(fn)
        def wrapper(*args, **kwargs):
            if not enabled() or (skip and _safe(skip, kwargs)):
                return fn(*args, **kwargs)
            rec = _begin(kind, label, category, source, kwargs)
            try:
                out = fn(*args, **kwargs)
            except HTTPException as exc:
                _end(rec, 'failed', error=exc.detail)
                raise
            except Exception as exc:
                _end(rec, 'failed', error=f'{type(exc).__name__}: {exc}')
                raise
            if job is None:
                status, error = _sync_status(out)
                _end(rec, status, outputs=out, error=error)
            elif rec:
                _follow(rec, job, out)
            return out
        return wrapper
    return decorator


def _safe(fn, *args) -> Any:
    """Call `fn`, giving None instead of raising."""
    try:
        return fn(*args)
    except Exception:  # noqa: BLE001
        return None


def saw_doc(doc: Any) -> None:
    """Tell the tracker which Design tab document was just built (``designs.saw_doc``), never raising."""
    if enabled():
        _safe(designs.saw_doc, doc)


# Background jobs

def _follow(rec: dict, job: Job, out: Any) -> None:
    """Start following the background job a run's endpoint started."""
    try:
        key = job.key(out if isinstance(out, dict) else {})
        store.update(rec['id'], job={'name': job.name, 'key': key})
        with _wlock:
            _watches[rec['id']] = _Watch(rec['id'], job, key)
        _ensure_thread()
    except Exception:  # noqa: BLE001
        log.exception('tracker: could not follow the job of %s', rec.get('kind'))


def _ensure_thread() -> None:
    """Start the watcher thread unless it runs already."""
    global _thread
    with _wlock:
        if _thread and _thread.is_alive():
            return
        _thread = threading.Thread(target=_watch_loop, daemon=True, name='tracker-watch')
        _thread.start()


def _watch_loop() -> None:
    while True:
        time.sleep(POLL_S)
        with _wlock:
            todo = list(_watches.values())
        for watch in todo:
            check(watch)


def check(w: _Watch) -> None:
    """Poll one job once. When it has ended, fill its record in and stop following it.

    A job its poller no longer knows is recorded as interrupted.
    """
    status = _safe(w.job.poll, w.key)
    if status is None:
        state = 'interrupted'
    else:
        state = _safe(w.job.state, status) or 'running'
    if state == 'running':
        return
    with _wlock:
        _watches.pop(w.rec_id, None)
    rec = store.read(w.rec_id)
    if not rec:
        return
    if not status:
        _end(rec, state, outputs=None, error='The job was no longer known to the app (restarted?)', files=[])
        return
    made = [str(p) for p in (_safe(w.job.files, status) or []) if p and Path(p).exists()]
    _end(rec, state, outputs=_safe(w.job.result, status), error=_safe(w.job.error, status),
         files=[*made, *compact.files(status)])


def _alive(pid: Any) -> bool:
    """Whether a process exists. True when that cannot be told, so a run is not wrongly marked interrupted."""
    try:
        import psutil

        return psutil.pid_exists(int(pid))
    except Exception:  # noqa: BLE001
        return True


def reconcile(records: list[dict]) -> None:
    """Settle the records left running.

    An HPC job outlives the app, so it is followed again. A run whose process ended without finishing it was
    interrupted, because the backend restarted.
    """
    for rec in records:
        if rec.get('status') != 'running' or rec['id'] in _watches:
            continue
        job_ref = rec.get('job') or {}
        job = JOBS.get(job_ref.get('name'))
        if job and job.resumable:
            with _wlock:
                _watches[rec['id']] = _Watch(rec['id'], job, job_ref.get('key'))
            _ensure_thread()
        elif rec.get('pid') != os.getpid() and not _alive(rec.get('pid')):
            store.update(rec['id'], status='interrupted', error='The app stopped before this run finished.')
            rec['status'] = 'interrupted'
