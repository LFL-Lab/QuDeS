"""services/file_cache.py: few entries, least recently used dropped, a newer version replaces the old, loads per file."""
import threading
import time

import pytest

from backend.services.file_cache import LoadCache


def test_keeps_the_most_recent_and_replaces_older_versions():
    c = LoadCache(2)
    assert c.get(('a', 1), lambda: 'A1') == 'A1'
    assert c.get(('b', 1), lambda: 'B1') == 'B1'
    assert c.get(('a', 1), lambda: 'never') == 'A1'  # a hit, and now the most recent
    c.get(('c', 1), lambda: 'C1')  # b goes
    assert ('b', 1) not in c and ('a', 1) in c
    c.get(('a', 2), lambda: 'A2')  # the file changed
    assert ('a', 1) not in c and len(c) == 2


def test_one_file_loading_does_not_hold_up_another_and_loads_once():
    c = LoadCache(3)
    started = threading.Event()
    calls = []

    def slow():
        calls.append(1)
        started.set()
        time.sleep(0.3)
        return 'slow'

    t = threading.Thread(target=c.get, args=(('big', 1), slow))
    t.start()
    started.wait()
    t0 = time.monotonic()
    assert c.get(('small', 1), lambda: 'small') == 'small'
    assert time.monotonic() - t0 < 0.2
    assert c.get(('big', 1), slow) == 'slow'  # waits for the first load, does not load again
    t.join()
    assert calls == [1]


def test_a_failed_load_leaves_no_key_lock_behind():
    c = LoadCache(2)

    def broken():
        raise RuntimeError('unreadable')

    with pytest.raises(RuntimeError):
        c.get(('a', 1), broken)
    assert ('a', 1) not in c and not c._loading
    assert c.get(('a', 1), lambda: 'A1') == 'A1'
