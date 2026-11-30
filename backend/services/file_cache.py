"""A small least-recently-used cache for objects loaded from big files, such as a mesh or a fields file.

At most a few objects are kept and the least recently used is dropped first. Each key loads under its own lock, so
opening one result does not wait for another one to load, and two requests for the same file load it only once.
"""
from __future__ import annotations

import threading
from collections import OrderedDict
from typing import Any, Callable, Hashable


class LoadCache:
    """A thread-safe LRU cache whose keys are ``(name, version...)`` tuples.

    Parameters
    ----------
    max_entries : int
        How many loaded objects to keep.
    """

    def __init__(self, max_entries: int = 3):
        self.max_entries = max_entries
        self._items: OrderedDict[Hashable, Any] = OrderedDict()
        # Guards the two dicts only. It is never held while a file loads.
        self._lock = threading.Lock()
        self._loading: dict[Hashable, threading.Lock] = {}

    def get(self, key: tuple, load: Callable[[], Any]) -> Any:
        """Return the object for `key`, calling `load()` if it is not cached.

        Parameters
        ----------
        key : tuple
            ``(name, version...)``. A newer version of the same name replaces the older one.
        load : callable
            Builds the object. It runs outside the cache lock.
        """
        with self._lock:
            if key in self._items:
                self._items.move_to_end(key)
                return self._items[key]
            key_lock = self._loading.setdefault(key, threading.Lock())
        with key_lock:
            with self._lock:
                # Another request may have loaded it while this one waited for the key lock.
                if key in self._items:
                    self._items.move_to_end(key)
                    return self._items[key]
            try:
                value = load()
            except BaseException:
                with self._lock:
                    self._loading.pop(key, None)
                raise
            with self._lock:
                for stale in [k for k in self._items if k[0] == key[0]]:
                    self._items.pop(stale)
                self._items[key] = value
                while len(self._items) > self.max_entries:
                    self._items.popitem(last=False)
                self._loading.pop(key, None)
            return value

    def clear(self) -> None:
        """Drop every cached object."""
        with self._lock:
            self._items.clear()

    def __contains__(self, key) -> bool:
        return key in self._items

    def __len__(self) -> int:
        return len(self._items)
