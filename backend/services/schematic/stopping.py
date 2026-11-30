"""The Stop button of the Schematic tab, for analyses that run in this process (scikit-rf, scqubits).

An analysis runs in the thread of its request. ``stoppable(engine, work, run)`` runs it there and notes the thread,
and ``stop(engine, run)`` raises `Stopped` in that thread through CPython's ``PyThreadState_SetAsyncExc``. The
exception is raised at the next Python instruction, so a sweep or a loop over frequencies stops at its next step, while
one long NumPy or SciPy call finishes first. The work unwinds as from any exception, so locks are released, and the
request answers ``{'ok': False, 'stopped': True, 'error': 'Stopped'}``.

``run`` is the page's id of one analysis (one press of Analyze). A Stop pressed right after Analyze can reach the
backend before its analysis has started. The run is then remembered as stopped and starts stopped. A Stop without a
run stops every analysis of the engine running now.

The JosephsonCircuits engine runs in a Julia process of its own, and Stop also ends that process (see jc/worker.py).
"""
from __future__ import annotations

import ctypes
import threading
from collections import deque
from typing import Any, Callable

STOPPED = {'ok': False, 'stopped': True, 'error': 'Stopped', 'component': None}
REMEMBERED = 256  # how many runs stopped before they started are remembered


class Stopped(BaseException):
    """Raised in an analysis's thread by `stop`.

    It derives from BaseException, not Exception, so it passes through the analyses' own ``except Exception``
    handlers (which report a solver failing on an odd circuit as a result), as KeyboardInterrupt does.
    """


_lock = threading.Lock()
_running: dict[str, dict[int, str | None]] = {}  # engine -> {thread ident: its run}
_asked: set[int] = set()  # threads that were sent Stopped and have not finished yet
_stopped_runs: deque[str] = deque(maxlen=REMEMBERED)  # runs stopped, also before they started


def _send(ident: int, exc: type[BaseException] | None) -> None:
    """Raise `exc` asynchronously in thread `ident`; None cancels a pending one."""
    ctypes.pythonapi.PyThreadState_SetAsyncExc(ctypes.c_ulong(ident), ctypes.py_object(exc) if exc else None)


def stoppable(engine: str, work: Callable[[], dict[str, Any]], run: str | None = None) -> dict[str, Any]:
    """Run `work()` so that ``stop(engine[, run])`` can stop it.

    Parameters
    ----------
    engine : str
        The engine key.
    work : callable
        The analysis; returns its result.
    run : str, optional
        The page's id of this analysis.

    Returns
    -------
    dict
        What `work` returned, or a copy of `STOPPED` if it was stopped (also when its run was stopped before it
        started).
    """
    ident = threading.get_ident()
    try:
        try:
            with _lock:
                if run and run in _stopped_runs:
                    return dict(STOPPED)
                _running.setdefault(engine, {})[ident] = run
            return work()
        finally:
            # Unregister whatever happens. A Stop arriving during this block raises again, so retry until done.
            while True:
                try:
                    with _lock:
                        _running.get(engine, {}).pop(ident, None)
                        asked = ident in _asked
                        _asked.discard(ident)
                    break
                except Stopped:
                    continue
            # A Stop that came as the work ended must not go off later in whatever this thread does next.
            if asked:
                _send(ident, None)
    except Stopped:
        return dict(STOPPED)


def stop(engine: str, run: str | None = None, runs: list[str] | None = None) -> int:
    """Stop analyses of `engine`.

    Parameters
    ----------
    engine : str
        The engine key.
    run, runs : str, list of str, optional
        The runs to stop. They are remembered, so a run that has not started yet starts stopped. Without any,
        every analysis of the engine running now is stopped.

    Returns
    -------
    int
        How many running analyses were stopped.
    """
    wanted = {r for r in [run, *(runs or [])] if r}
    with _lock:
        for wanted_run in wanted:
            if wanted_run not in _stopped_runs:
                _stopped_runs.append(wanted_run)
        idents = [ident for ident, its_run in _running.get(engine, {}).items()
                  if not wanted or its_run in wanted or its_run is None]
        for ident in idents:
            _asked.add(ident)
            _send(ident, Stopped)
    return len(idents)


def running(engine: str) -> int:
    """Return how many analyses of `engine` are running now."""
    with _lock:
        return len(_running.get(engine, {}))
