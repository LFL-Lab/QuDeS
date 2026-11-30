"""The Schematic page's Stop: an analysis running in this process (scikit-rf, scqubits) is stopped at its next Python step
(stopping.py); the JosephsonCircuits run is stopped by ending its Julia process (jc/worker.py)."""
import queue
import threading
import time

import pytest

from backend.services.schematic import stopping
from backend.services.schematic.jc import worker as jc_worker


def _loop(started: threading.Event, steps: list) -> dict:
    started.set()
    for i in range(400):  # 20 s at most
        steps.append(i)
        time.sleep(0.05)
    return {'ok': True}


def test_a_running_analysis_is_stopped_and_answers_stopped():
    started, steps, out = threading.Event(), [], {}
    t = threading.Thread(target=lambda: out.update(r=stopping.stoppable('scq', lambda: _loop(started, steps))))
    t.start()
    assert started.wait(5)
    time.sleep(0.2)
    assert stopping.running('scq') == 1
    assert stopping.stop('scq') == 1
    t.join(5)
    assert not t.is_alive() and out['r'] == {'ok': False, 'stopped': True, 'error': 'Stopped', 'component': None}
    assert len(steps) < 100 and stopping.running('scq') == 0


def test_stop_only_stops_its_own_engine_and_nothing_running_is_nothing_stopped():
    assert stopping.stop('skrf') == 0
    started, steps, out = threading.Event(), [], {}
    t = threading.Thread(target=lambda: out.update(r=stopping.stoppable('skrf', lambda: _loop(started, steps))))
    t.start()
    assert started.wait(5)
    assert stopping.stop('scq') == 0
    time.sleep(0.2)
    assert t.is_alive()
    stopping.stop('skrf')
    t.join(5)
    assert out['r']['stopped']


def test_the_analysis_own_except_exception_does_not_swallow_the_stop():
    started = threading.Event()

    def guarded():
        try:
            return _loop(started, [])
        except Exception:  # noqa: BLE001 - what the engines do with a failing solver
            return {'ok': False, 'error': 'swallowed'}

    out = {}
    t = threading.Thread(target=lambda: out.update(r=stopping.stoppable('scq', guarded)))
    t.start()
    assert started.wait(5)
    stopping.stop('scq')
    t.join(5)
    assert out['r']['stopped']


def test_a_stop_that_comes_as_it_ends_does_not_go_off_later_in_the_thread():
    # the work is done before the stop is delivered: the thread goes on with something else, untouched
    out, later = {}, []

    def run():
        out['r'] = stopping.stoppable('scq', lambda: (stopping.stop('scq'), {'ok': True})[1])
        for i in range(20):
            later.append(i)
            time.sleep(0.01)

    t = threading.Thread(target=run)
    t.start()
    t.join(5)
    assert later == list(range(20))
    assert out['r'] in ({'ok': True}, dict(stopping.STOPPED))


class _Proc:
    """A Julia process that never answers until it is killed."""

    def __init__(self, lines: queue.Queue):
        self.lines, self.dead = lines, False

    def poll(self):
        return -9 if self.dead else None

    def kill(self):
        self.dead = True
        self.lines.put(None)

    class stdin:  # noqa: N801
        write = staticmethod(lambda s: None)
        flush = staticmethod(lambda: None)


def test_cancel_ends_the_julia_process_and_the_waiting_run_answers_canceled():
    w = jc_worker._Worker()
    w.proc = _Proc(w.lines)
    out = {}

    def run():
        try:
            w.request({'op': 'solve'}, timeout=20)
        except jc_worker.Canceled as exc:
            out['e'] = exc

    t = threading.Thread(target=run)
    t.start()
    time.sleep(0.3)
    assert w.cancel() is True
    t.join(5)
    assert isinstance(out.get('e'), jc_worker.Canceled) and w.proc is None
    assert w.cancel() is False  # nothing running


def test_the_stop_endpoints_answer_how_many_they_stopped():
    from fastapi.testclient import TestClient

    from backend.main import app
    c = TestClient(app)
    for engine in ('skrf', 'scq', 'jc'):
        r = c.post(f'/api/schematic/{engine}/stop')
        assert r.status_code == 200 and r.json()['stopped'] in (0, False)


def test_a_stop_that_comes_before_its_run_starts_is_remembered():
    # Stop pressed right after Analyze: the stop request is handled before the solve has begun
    assert stopping.stop('skrf', 'run-early') == 0
    ran = []
    assert stopping.stoppable('skrf', lambda: ran.append(1) or {'ok': True}, 'run-early') == stopping.STOPPED
    assert ran == []  # it never started
    assert stopping.stoppable('skrf', lambda: {'ok': True}, 'run-later') == {'ok': True}  # another run is not affected


def test_a_stop_for_one_run_leaves_another_running():
    started, out = {'a': threading.Event(), 'b': threading.Event()}, {}
    ts = {k: threading.Thread(target=lambda k=k: out.update({k: stopping.stoppable('scq', lambda: _loop(started[k], []), f'run-{k}')}))
          for k in 'ab'}
    for t in ts.values():
        t.start()
    assert started['a'].wait(5) and started['b'].wait(5)
    assert stopping.stop('scq', 'run-a') == 1
    ts['a'].join(5)
    assert out['a']['stopped'] and ts['b'].is_alive()
    stopping.stop('scq', runs=['run-b'])
    ts['b'].join(5)
    assert out['b']['stopped']


def test_the_endpoints_take_the_run_a_stop_names():
    from fastapi.testclient import TestClient

    from backend.main import app
    from backend.tests.unit.test_schematic_skrf_refine import notch
    c = TestClient(app)
    assert c.post('/api/schematic/skrf/stop', json={'run': 'r1'}).json() == {'stopped': 0}
    assert c.post('/api/schematic/skrf/solve', json={'doc': notch(points='11'), 'run': 'r1'}).json()['stopped'] is True
    assert c.post('/api/schematic/skrf/solve', json={'doc': notch(points='11'), 'run': 'r2'}).json()['ok'] is True
    assert c.post('/api/schematic/scq/stop', json={'runs': ['q1']}).status_code == 200
    assert c.post('/api/schematic/jc/stop', json={'run': 'j1'}).json() == {'stopped': False}
