"""The layout engine processes (services/layout/manager.py): a host does one thing at a time, so the page's builds must never wait behind
the background measuring jobs, and the engines are started side by side and ahead of the first visit to the Design tab.
"""
import threading
import time

from backend.services.layout import manager


class FakeHost:
    in_flight = 0
    max_in_flight = 0
    lock = threading.Lock()

    def __init__(self, name):
        self.name = name
        self.calls = []

    def call(self, engine, op, args=None, timeout=0):
        self.calls.append((engine, op))
        if op == 'status':
            with FakeHost.lock:
                FakeHost.in_flight += 1
                FakeHost.max_in_flight = max(FakeHost.max_in_flight, FakeHost.in_flight)
            time.sleep(0.2)
            with FakeHost.lock:
                FakeHost.in_flight -= 1
            return {'available': True, 'version': f'{engine} 1', 'note': None}
        return {'op': op, 'host': self.name}


def _fake_hosts(monkeypatch):
    hosts = {n: FakeHost(n) for n in ('main', 'layout', 'main_aux', 'layout_aux')}
    monkeypatch.setattr(manager, '_hosts', hosts)
    manager._cache.clear()
    return hosts


def test_builds_and_measuring_use_different_processes(monkeypatch):
    hosts = _fake_hosts(monkeypatch)
    assert manager._call('metal', 'build')['host'] == 'main'
    assert manager._call('gdsfactory', 'build')['host'] == 'layout'
    assert manager._call('metal', 'sensitivity')['host'] == 'main_aux'
    assert manager._call('gdswell', 'ruler_params')['host'] == 'layout_aux'
    assert manager._call('metal', 'library')['host'] == 'main'
    assert [c[1] for c in hosts['main'].calls] == ['build', 'library']


def test_the_engines_are_asked_for_their_status_side_by_side(monkeypatch):
    _fake_hosts(monkeypatch)
    FakeHost.in_flight = FakeHost.max_in_flight = 0
    out = manager.status(refresh=True)
    assert set(out) == set(manager.ENGINE_HOST)
    assert all(v['available'] for v in out.values())
    # the hosts are asked at the same time, not one after the other
    assert FakeHost.max_in_flight >= 2


def test_warming_up_loads_every_library_and_starts_the_second_processes(monkeypatch):
    hosts = _fake_hosts(monkeypatch)
    manager.warm()
    assert {c[1] for h in ('main', 'layout') for c in hosts[h].calls} >= {'status', 'library'}
    assert hosts['main_aux'].calls and hosts['layout_aux'].calls
    assert all(op == 'status' for h in ('main_aux', 'layout_aux') for _, op in hosts[h].calls)


def test_warming_up_never_raises(monkeypatch):
    def boom(*a, **k):
        raise RuntimeError('no engine')

    monkeypatch.setattr(manager, 'status', boom)
    manager.warm()  # a head start only: the first real request reports the problem


def test_the_aux_processes_are_stopped_with_the_others(monkeypatch):
    stopped = []

    class H:
        def stop(self):
            stopped.append(1)

    monkeypatch.setattr(manager, '_hosts', {n: H() for n in ('main', 'layout', 'main_aux', 'layout_aux')})
    manager.shutdown()
    assert len(stopped) == 4
