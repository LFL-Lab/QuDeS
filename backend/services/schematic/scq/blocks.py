"""The predefined subsystems of the sheet as scqubits objects, and how their operators are reached."""
from __future__ import annotations

import inspect
from typing import Any, Callable

import numpy as np

from backend.services.schematic.common import SchematicError
from backend.services.schematic.scq import catalog, runtime, values

# Parameters that describe the phase grid; scqubits takes them together as one Grid1d.
_GRID_KEYS = ('grid_min', 'grid_max', 'grid_pts')
# Optional parameters that scqubits wants left out, not passed as None, when blank.
_OMIT_WHEN_BLANK = ('ECS', 'l_osc')


def read_params(comp: dict) -> dict[str, Any]:
    """Return every parameter of block `comp` as a number (None for a blank optional one)."""
    spec = catalog.SUBSYSTEMS[comp['type']]
    return {s['key']: values.read(s, comp['params'].get(s['key'], s['default']), comp['id']) for s in spec['params']}


def make_block(comp: dict, diag: str):
    """Build the scqubits object of block `comp`, named by the block's id.

    Parameters
    ----------
    comp : dict
        A normalized component of a subsystem type.
    diag : str
        The diagonalization setting (see ``catalog.diag_options``); applied when the class accepts it.

    Returns
    -------
    obj, vals
        The scqubits object and the parameter values it was built from.

    Raises
    ------
    SchematicError
        If a value is invalid; scqubits validates in its constructors and its message is passed on.
    """
    lib = runtime.scq()
    spec = catalog.SUBSYSTEMS[comp['type']]
    vals = read_params(comp)
    cls = getattr(lib, spec['cls'])
    kwargs = {key: value for key, value in vals.items() if key not in _GRID_KEYS}
    if 'grid_pts' in vals:
        if vals['grid_max'] <= vals['grid_min']:
            raise SchematicError(f"{comp['id']}: the φ grid maximum must be above its minimum", comp['id'])
        kwargs['grid'] = lib.Grid1d(vals['grid_min'], vals['grid_max'], vals['grid_pts'])
    for key in _OMIT_WHEN_BLANK:
        if key in kwargs and kwargs[key] is None:
            del kwargs[key]
    if comp['type'] == 'generic_qubit':
        kwargs.pop('truncated_dim', None)
    accepted = inspect.signature(cls.__init__).parameters
    methods = catalog.diag_options(diag)
    if 'evals_method' in accepted:
        kwargs |= methods
    try:
        obj = cls(id_str=comp['id'], **kwargs)
    except SchematicError:
        raise
    except Exception as exc:
        raise SchematicError(f"{comp['id']}: {exc}", comp['id']) from None
    return obj, vals


def to_sparse(op) -> Any:
    """Return an operator (scqubits callable, Qobj, array or sparse matrix) as a SciPy CSC matrix."""
    import qutip as qt  # pylint: disable=import-outside-toplevel
    import scipy.sparse as sps  # pylint: disable=import-outside-toplevel
    if callable(op) and not isinstance(op, qt.Qobj):
        op = op()
    if isinstance(op, qt.Qobj):
        return sps.csc_matrix(op.to('csr').data.as_scipy())
    return sps.csc_matrix(op)


def eigenbasis_callable(fetch: Callable) -> Callable:
    """Wrap an operator in the form scqubits' HilbertSpace calls.

    Called with no argument, the wrapper returns the operator in the subsystem's own basis. Given ``energy_esys`` (the
    bare eigensystem), it returns the same operator between the bare eigenstates, which is what a ParameterSweep asks
    for.
    """
    def operator(energy_esys=None):
        op = fetch()
        if not energy_esys:
            return op
        evecs = np.asarray(energy_esys[1])
        return evecs.conj().T @ (to_sparse(op) @ evecs)
    return operator


def operator_fn(obj, name: str) -> Callable:
    """Return a callable giving operator `name` of a block.

    scqubits wants operators that depend on parameters in this form. ``'a_plus_adag'`` is the field operator
    ``a + a†`` built from the block's ladder operators.
    """
    if name == 'a_plus_adag':
        return eigenbasis_callable(lambda: obj.annihilation_operator() + obj.creation_operator())
    return getattr(obj, name)


def check_operator(comp_type: str, name: str, owner: str) -> None:
    """Raise SchematicError, naming component `owner`, if `name` is not an operator of block type `comp_type`."""
    names = [o['name'] for o in catalog.SUBSYSTEMS[comp_type]['operators']]
    if name not in names:
        raise SchematicError(
            f"{owner}: {name or 'an operator'} is not an operator of this block (choose from {', '.join(names)})",
            owner)
