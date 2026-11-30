"""Control the OpenBLAS thread count of numpy and SciPy, for code that solves many small dense systems.

numpy and SciPy each ship their own copy of OpenBLAS. Its default of one thread per core makes batched solves of
small systems, with a few hundred unknowns, much slower while the machine is busy with other work: the threads wait
on one another for cores, and each solve is too small to gain from them. One thread per solve avoids that. Large
single factorizations, such as a dense matrix of thousands of unknowns, are better left on all threads.

The thread count is global to the process and requests run in threads, so the one-thread sections are counted. The
first section in sets the count, and the last one out restores what was there, so two overlapping sections do not
leave it at one thread.
"""
from __future__ import annotations

import ctypes
import functools
import threading
from contextlib import contextmanager
from pathlib import Path

import numpy as np

_LIBS: list | None = None
_lock = threading.Lock()
_depth = 0
_saved: list[tuple] = []


def _find(folder: Path, prefixes: tuple[str, ...]):
    """Return ``[(set, get)]`` thread functions of the OpenBLAS libraries in `folder` that export a prefixed pair."""
    found = []
    for dll in sorted(folder.glob('*openblas*')):
        try:
            lib = ctypes.CDLL(str(dll))
        except OSError:
            continue
        for prefix in prefixes:
            if hasattr(lib, f'{prefix}set_num_threads') and hasattr(lib, f'{prefix}get_num_threads'):
                found.append((getattr(lib, f'{prefix}set_num_threads'), getattr(lib, f'{prefix}get_num_threads')))
                break
    return found


def _libs() -> list:
    """Return the thread functions of numpy's OpenBLAS (numpy.libs) and SciPy's (scipy.libs), where found."""
    global _LIBS
    if _LIBS is None:
        site = Path(np.__file__).resolve().parent.parent
        found = _find(site / 'numpy.libs', ('openblas_', 'scipy_openblas_'))
        found += _find(site / 'scipy.libs', ('scipy_openblas_', 'openblas_'))
        _LIBS = found
    return _LIBS


@contextmanager
def threads(n: int = 1):
    """Run the block with numpy's and SciPy's OpenBLAS on `n` threads.

    The previous counts come back when the last such block ends. Where the libraries are not found this does nothing.

    Parameters
    ----------
    n : int
        The thread count inside the block.
    """
    global _depth, _saved
    libs = _libs()
    if not libs:
        yield
        return
    with _lock:
        if _depth == 0:
            _saved = [(set_threads, get_threads()) for set_threads, get_threads in libs]
            for set_threads, _ in libs:
                set_threads(int(n))
        _depth += 1
    try:
        yield
    finally:
        with _lock:
            _depth -= 1
            if _depth == 0:
                for set_threads, previous in _saved:
                    set_threads(previous)


def one_thread(fn):
    """Decorate `fn` so it runs with numpy's and SciPy's OpenBLAS on one thread."""
    @functools.wraps(fn)
    def wrapper(*args, **kwargs):
        with threads(1):
            return fn(*args, **kwargs)
    return wrapper
