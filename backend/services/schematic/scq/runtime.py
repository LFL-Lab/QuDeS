"""scqubits in-process: import it once with the settings a server needs, serialize the work, bound it, and turn
results into plain JSON.

Notes
-----
- ``import scqubits`` builds matplotlib. ``MPLBACKEND=Agg`` is set first so nothing ever opens a window, and progress
  bars and multiprocessing are switched off (``PROGRESSBAR_DISABLED``, ``NUM_CPUS = 1``).
- scqubits keeps global state (the central dispatch, the unit system), so only one request runs at a time
  (`locked`).
- qutip 5 returns SciPy sparse arrays, which scqubits 4.3 type-checks against sparse matrices. `_patch_sparse`
  replaces the converting helper with one that returns a matrix.
- scqubits' diagonalization routines read a sparse Qobj with ``Qobj.as_data()``, which qutip 5 does not have, so
  `_patch_diag` hands their caster SciPy data. Its sparse routines also return eigsh's order, which a composite system
  does not re-sort, so they are wrapped to sort it.
- Work is bounded by dimension caps, point caps and a wall-clock `Deadline` that the sweeps poll between points.
"""
from __future__ import annotations

import math
import os
import sys
import threading
import time
import warnings
from contextlib import contextmanager
from typing import Any

import numpy as np

from backend.services.schematic.common import SchematicError

MAX_DIM = 20000          # Hilbert-space dimension of one diagonalization
MAX_EVALS = 200          # eigenvalues asked of one diagonalization
MAX_SWEEP_POINTS = 400   # points of a one-parameter sweep
MAX_SWEEP_2D = 2500      # points of a two-parameter sweep
MAX_WORK = 4.0e6         # points x dimension over a whole sweep: bounds a request whatever its shape
TIME_LIMIT_S = 120.0     # wall-clock limit of one request, s

_lock = threading.RLock()
_scq = None


def _patch_sparse() -> None:
    """Make scqubits' Qobj-to-CSC helper return a sparse matrix, not the sparse array qutip 5 gives."""
    import scipy.sparse as sps

    def to_csc_matrix(qobj):
        return sps.csc_matrix(qobj.to('csr').data.as_scipy())

    for module in list(sys.modules.values()):
        if getattr(module, '__name__', '').startswith('scqubits') and hasattr(module, 'Qobj_to_scipy_csc_matrix'):
            module.Qobj_to_scipy_csc_matrix = to_csc_matrix


def _sorted_ascending(method):
    """Wrap a diagonalization routine so that it returns eigenvalues, and eigenvectors with them, in ascending order."""
    def run(matrix, evals_count, **kwargs):
        result = method(matrix, evals_count, **kwargs)
        if not isinstance(result, tuple):
            return np.sort(result)
        evals, evecs = result[0], result[1]
        order = np.argsort(evals)
        # An object array holds one eigenvector per entry; otherwise the eigenvectors are the columns.
        if isinstance(evecs, np.ndarray) and evecs.dtype == object:
            return evals[order], evecs[order]
        return evals[order], evecs[:, order]
    return run


def _patch_diag() -> None:
    """Adapt scqubits' diagonalization routines to qutip 5 (see the module notes)."""
    from qutip import Qobj
    from scqubits.core import diag

    cast = diag._cast_matrix  # pylint: disable=protected-access

    def cast_matrix(matrix, cast_to, force_cast=True):
        # Give scqubits what it would make of a Qobj itself, without the as_data() that qutip 5 lacks.
        if isinstance(matrix, Qobj):
            if cast_to == 'dense':
                matrix = matrix.full()
            else:
                matrix = matrix.to('csr').data.as_scipy()
        return cast(matrix, cast_to, force_cast)

    diag._cast_matrix = cast_matrix  # pylint: disable=protected-access

    for name in ('evals_scipy_sparse', 'esys_scipy_sparse'):
        diag.DIAG_METHODS[name] = _sorted_ascending(diag.DIAG_METHODS[name])


def scq():
    """Return the scqubits module, imported and configured on first use."""
    global _scq  # pylint: disable=global-statement
    if _scq is None:
        os.environ.setdefault('MPLBACKEND', 'Agg')
        # Silences its parameter-changed notices and pyparsing deprecations.
        warnings.filterwarnings('ignore', module=r'scqubits(\.|$)')
        import scqubits
        _patch_sparse()
        _patch_diag()
        scqubits.settings.PROGRESSBAR_DISABLED = True
        scqubits.settings.AUTORUN_SWEEP = False
        scqubits.settings.NUM_CPUS = 1
        scqubits.settings.T1_DEFAULT_WARNING = False
        scqubits.set_units('GHz')
        _scq = scqubits
    return _scq


def version() -> str:
    """Return the scqubits version."""
    return scq().__version__


@contextmanager
def locked():
    """Hold the scqubits lock for a request, with the units reset to GHz (they are global to the library)."""
    with _lock:
        lib = scq()
        if lib.get_units() != 'GHz':
            lib.set_units('GHz')
        yield lib


class Deadline:
    """A wall-clock limit that a sweep polls between points.

    Parameters
    ----------
    seconds : float
        The limit, counted from construction.
    """

    def __init__(self, seconds: float = TIME_LIMIT_S):
        self.limit = seconds
        self.start = time.monotonic()

    def check(self, what: str = 'The calculation') -> None:
        """Raise SchematicError, naming `what`, if the limit is over."""
        if time.monotonic() - self.start >= self.limit:
            raise SchematicError(f'{what} took longer than {self.limit:.0f} s and was stopped; use fewer points or '
                                 'levels, smaller cutoffs or a smaller Hilbert space')


# ------------------------------------------------------------------ JSON

def num(x: Any) -> float | None:
    """Return a float for JSON.

    A complex number gives its real part (the imaginary part is taken as negligible). NaN, infinity and None give None.
    """
    if x is None:
        return None
    real = complex(x).real
    if not math.isfinite(real):
        return None
    return float(real)


def reals(a: Any) -> list:
    """Return a (nested) array as nested lists of floats, None for non-finite entries; the imaginary part is dropped."""
    array = np.asarray(a)
    if np.iscomplexobj(array):
        array = array.real
    return _clean(array.astype(float).tolist())


def _clean(v):
    """Nested lists of floats with NaN and infinities replaced by None."""
    if isinstance(v, list):
        return [_clean(x) for x in v]
    if v != v or v in (float('inf'), float('-inf')):  # v != v only for NaN
        return None
    return float(v)


def complexes(a: Any) -> dict:
    """Return a (nested) complex array as ``{'re': ..., 'im': ...}`` nested lists."""
    array = np.asarray(a, dtype=complex)
    return {'re': _clean(array.real.tolist()), 'im': _clean(array.imag.tolist())}


# ------------------------------------------------------------------ guards

def check_dim(dim: int, what: str = 'The Hilbert space') -> None:
    """Raise SchematicError if Hilbert-space dimension `dim` is above `MAX_DIM`."""
    if dim > MAX_DIM:
        raise SchematicError(f'{what} has dimension {dim}, above the limit of {MAX_DIM}; '
                             'lower the cutoffs or truncated dimensions')


def check_work(points: int, dim: int, what: str = 'The sweep') -> None:
    """Raise SchematicError if a sweep of `points` points over dimension `dim` is above `MAX_WORK`."""
    if points * dim > MAX_WORK:
        raise SchematicError(f'{what} is too large: {points} points x dimension {dim} is above {MAX_WORK:.0e}; '
                             'use fewer points or a smaller space')
