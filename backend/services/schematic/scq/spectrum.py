"""Spectra, eigenvectors, matrix elements and the composite system's labeled spectrum.

The composite system goes through scqubits' HilbertSpace and ParameterSweep: spectrum lookup, dressed-state
composition, and the Lamb, ac-Stark and Kerr coefficients.
"""
from __future__ import annotations

# scqubits raises plain exceptions from its constructors and solvers, so they are reported, not caught by type.
# pylint: disable=broad-exception-caught
from typing import Any

import numpy as np

from backend.services.schematic.common import SchematicError
from backend.services.schematic.scq import blocks, runtime
from backend.services.schematic.scq.blocks import to_sparse
from backend.services.schematic.scq.model import Model, Sub

MAX_LEVELS_TABLE = 12      # levels shown in transition / matrix tables
MAX_LABELS = 300           # bare-state rows in the composite table
TOP_COMPONENTS = 6         # leading basis components listed per eigenvector

_MAX_DENSE_DIM = 3000      # largest dimension the dense routine is allowed to diagonalize
_EIGENVECTORS_SHOWN = 6    # eigenvectors of a subsystem whose components are listed
_COMPOSITION_LEVELS = 40   # dressed levels of the composite system whose composition is listed
_MIN_PROBABILITY = 1e-6    # components below this probability are left out
_OSCILLATOR_TYPES = ('oscillator', 'kerr_oscillator')


def target_of(model: Model, name: str | None) -> Sub | None:
    """Return the subsystem named `name`, or None for the whole composite system.

    The composite system is the default when there are several subsystems; with only one, that one is returned.
    """
    if not name or name == '__system__':
        if len(model.subs) == 1:
            return model.subs[0]
        return None
    return model.sub(name)


def evals_count(requested: Any, dim: int) -> int:
    """Return how many levels to compute for `requested`, capped below the dimension `dim`.

    Raises
    ------
    SchematicError
        If `requested` is not a whole number from 1 to ``runtime.MAX_EVALS``.
    """
    try:
        count = int(requested)
    except (TypeError, ValueError):
        raise SchematicError('The number of levels must be a whole number') from None
    if count < 1:
        raise SchematicError('Ask for at least one level')
    if count > runtime.MAX_EVALS:
        raise SchematicError(f'At most {runtime.MAX_EVALS} levels can be asked for at once')
    return min(count, max(dim - 1, 1))


def labeled_count(model: Model, n: int, labeling: str) -> int:
    """Return how many levels of the whole system to compute for `n` shown.

    scqubits' lexical (LX) labeling walks every eigenstate, so it needs the whole spectrum.

    Raises
    ------
    SchematicError
        If lexical labeling is asked for a system too large, or with the sparse routine.
    """
    if labeling != 'LX':
        return n
    if model.dim > runtime.MAX_EVALS:
        raise SchematicError(f'Lexical labeling needs all {model.dim} eigenstates of the system '
                             f"(at most {runtime.MAX_EVALS}); choose 'DE' or 'BE'")
    if model.doc.get('settings', {}).get('diag') == 'sparse':
        raise SchematicError('Lexical labeling needs every eigenstate, which the sparse routine cannot give; '
                             "choose the default or dense routine in the settings, or 'DE' or 'BE'")
    return model.dim


def dense_check(model: Model, sub: Sub | None) -> None:
    """Raise SchematicError if the dense routine is chosen for a subsystem (or the whole system) that is too large."""
    if model.doc.get('settings', {}).get('diag') != 'dense':
        return
    dim = int(sub.obj.hilbertdim()) if sub else model.dim
    if dim > _MAX_DENSE_DIM:
        raise SchematicError(f'Dense diagonalization of dimension {dim} is too large (limit {_MAX_DENSE_DIM}); '
                             'choose the default or sparse routine in the settings')


def basis_label(sub: Sub, k: int) -> str:
    """Return what basis state `k` of a block's own basis is, e.g. ``'n = -2'`` for a transmon."""
    params = sub.params
    type_ = sub.type
    if type_ in ('transmon', 'tunable_transmon'):
        return f"n = {k - params['ncut']}"
    if type_ in ('fluxonium', 'oscillator', 'kerr_oscillator'):
        return f'|{k}>'
    if type_ == 'flux_qubit':
        charge_states = 2 * params['ncut'] + 1
        return f"(n1, n2) = ({k // charge_states - params['ncut']}, {k % charge_states - params['ncut']})"
    if type_ == 'zeropi':
        charge_states = 2 * params['ncut'] + 1
        return f"φ#{k // charge_states}, nθ = {k % charge_states - params['ncut']}"
    if type_ == 'generic_qubit':
        return '|e>' if k else '|g>'
    return f'#{k}'


def sub_operator(sub: Sub, name: str):
    """Return the callable of operator `name` of a subsystem; raises SchematicError if it has none by that name."""
    known = [o['name'] for o in sub.operators]
    if name not in known:
        raise SchematicError(f'{name or "An operator"} is not an operator of {sub.id}')
    if sub.kind == 'block':
        return blocks.operator_fn(sub.obj, name)
    return blocks.eigenbasis_callable(lambda: sub.obj.get_operator_by_name(name))


def sub_eigensys(sub: Sub, n: int):
    """Return the first `n` eigenvalues (real) and eigenvectors (columns of an array) of a subsystem."""
    try:
        evals, evecs = sub.obj.eigensys(evals_count=n)
    except Exception as exc:
        raise SchematicError(f'{sub.id}: the diagonalization failed ({exc})', sub.parts[0]) from None
    if hasattr(evecs, 'full'):
        evecs = evecs.full()
    return np.asarray(evals).real, np.asarray(evecs)


def _top(vec: np.ndarray, label, count: int = TOP_COMPONENTS) -> list[dict]:
    """The `count` largest components of an eigenvector, with their basis labels and probabilities."""
    probabilities = np.abs(vec) ** 2
    order = np.argsort(probabilities)[::-1][:count]
    return [{'index': int(i), 'label': label(int(i)), 'prob': float(probabilities[i])}
            for i in order if probabilities[i] > _MIN_PROBABILITY]


def single(model: Model, sub: Sub, n: int) -> dict[str, Any]:
    """Return the spectrum of one subsystem.

    It holds the eigenvalues, the transition table, the 0-1 frequency, the anharmonicity and the leading components of
    each eigenvector, all energies in GHz.
    """
    dense_check(model, sub)
    n = evals_count(n, int(sub.obj.hilbertdim()) + 1)
    evals, evecs = sub_eigensys(sub, n)
    relative = evals - evals[0]
    table_size = min(len(evals), MAX_LEVELS_TABLE)
    transitions = [[float(evals[j] - evals[i]) for j in range(table_size)] for i in range(table_size)]
    if sub.kind == 'block':
        def label(k):
            return basis_label(sub, k)
    else:
        def label(k):
            return f'#{k}'
    return {
        'kind': 'subsystem', 'target': sub.id, 'cls': sub.info.get('cls'), 'dim': int(sub.obj.hilbertdim()),
        'evals': runtime.reals(evals), 'relative': runtime.reals(relative), 'transitions': runtime.reals(transitions),
        'e01': float(relative[1]) if len(relative) > 1 else None,
        'anharmonicity': float(relative[2] - 2 * relative[1]) if len(relative) > 2 else None,
        'components': [_top(evecs[:, k], label) for k in range(min(evecs.shape[1], _EIGENVECTORS_SHOWN))],
    }


def _sweep(model: Model, n: int, labeling: str = 'DE'):
    """A one-point ParameterSweep of the composite system, run; it gives scqubits' labeled spectrum lookup."""
    lib = runtime.scq()
    hs = model.hs
    sweep = lib.ParameterSweep(hs, {'point': np.array([0.0])}, update_hilbertspace=lambda point: None, evals_count=n,
                               subsys_update_info={'point': []}, labeling_scheme=labeling, autorun=False,
                               ignore_low_overlap=True)
    sweep.run()
    return sweep


def _arr(x) -> np.ndarray:
    """The first entry of a non-empty sweep result as an array (the sweep has one point), else `x` itself."""
    if hasattr(x, '__getitem__') and np.size(x) > 0:
        return np.asarray(x[0])
    return np.asarray(x)


def system(model: Model, n: int, labeling: str = 'DE') -> dict[str, Any]:
    """Return the spectrum of the composite system.

    It holds the dressed energies with their bare labels, the composition of the lowest dressed states, the table from
    bare to dressed states and the Lamb, ac-Stark and Kerr coefficients.

    Parameters
    ----------
    model : Model
        The built model.
    n : int
        Number of levels.
    labeling : str
        scqubits' labeling scheme: ``'DE'`` (dressed energy), ``'LX'`` (lexical) or ``'BE'`` (bare energy).
    """
    dense_check(model, None)
    if labeling not in ('DE', 'LX', 'BE'):
        raise SchematicError("The labeling scheme is 'DE' (dressed energy), 'LX' (lexical) or 'BE' (bare energy)")
    n = evals_count(n, model.dim)
    try:
        sweep = _sweep(model, labeled_count(model, n, labeling), labeling)
    except SchematicError:
        raise
    except Exception as exc:
        raise SchematicError(f'The composite system could not be diagonalized: {exc}') from None
    evals = np.asarray(sweep['evals'][0]).real[:n]
    names = [s.id for s in model.subs]
    levels = [_dressed_level(sweep, k, evals) for k in range(len(evals))]
    rows = _bare_rows(model, sweep, evals)
    return {
        'kind': 'system', 'target': '__system__', 'subsystems': names, 'dims': [s.dim for s in model.subs],
        'dim': model.dim, 'evals': runtime.reals(evals), 'relative': runtime.reals(evals - evals[0]),
        'levels': levels, 'by_bare': rows, 'labeling': labeling, **dispersive(model, sweep),
    }


def _dressed_level(sweep, k: int, evals: np.ndarray) -> dict[str, Any]:
    """Dressed level `k` with its bare label and, for the lowest levels, its composition."""
    try:
        bare = tuple(int(i) for i in sweep.bare_index(k, param_indices=(0,)))
    except Exception:  # the state could not be labeled
        bare = None
    try:
        if k < _COMPOSITION_LEVELS:
            components = sweep.dressed_state_components(k, components_count=TOP_COMPONENTS, param_npindices=(0,))
        else:
            components = {}
    except Exception:
        components = {}
    return {'index': k, 'energy': float(evals[k]), 'relative': float(evals[k] - evals[0]),
            'bare': list(bare) if bare else None,
            'components': [{'bare': [int(i) for i in label], 'prob': float(p)}
                           for label, p in components.items() if p > _MIN_PROBABILITY]}


def _bare_rows(model: Model, sweep, evals: np.ndarray) -> list[dict]:
    """Up to MAX_LABELS bare states with their dressed index and energy, sorted by dressed index."""
    rows = []
    for label in np.ndindex(*[s.dim for s in model.subs]):
        dressed = sweep.dressed_index(tuple(int(i) for i in label), param_npindices=(0,))
        if dressed is None:
            continue
        dressed = int(dressed)
        energy = float(evals[dressed]) if dressed < len(evals) else None
        rows.append({'bare': [int(i) for i in label], 'dressed': dressed, 'energy': energy})
        if len(rows) >= MAX_LABELS:
            break
    rows.sort(key=lambda r: r['dressed'])
    return rows


def dispersive(model: Model, sweep) -> dict[str, Any]:
    """Return the Lamb shifts, ac-Stark shifts and Kerr coefficients as scqubits' ParameterSweep defines them.

    ac-Stark shifts are given per qubit-oscillator pair; self- and cross-Kerr for every other pair. ``dispersive`` is
    None when the sweep cannot give them.
    """
    qubits = [i for i, s in enumerate(model.subs) if s.type not in _OSCILLATOR_TYPES]
    oscillators = [i for i, s in enumerate(model.subs) if s.type in _OSCILLATOR_TYPES]
    try:
        lamb, chi, kerr = sweep['lamb'], sweep['chi'], sweep['kerr']
    except Exception:
        return {'dispersive': None}
    result: dict[str, Any] = {'lamb': {}, 'ac_stark': [], 'kerr': []}
    for i, sub in enumerate(model.subs):
        result['lamb'][sub.id] = runtime.reals(_arr(lamb[i]))
    for i, sub_a in enumerate(model.subs):
        for j, sub_b in enumerate(model.subs):
            if i > j:
                continue
            qubit_and_oscillator = (i in qubits and j in oscillators) or (j in qubits and i in oscillators)
            if qubit_and_oscillator:
                qubit, oscillator = (i, j) if i in qubits else (j, i)
                data = _arr(chi[qubit, oscillator])
                if data.size:
                    result['ac_stark'].append({'qubit': model.subs[qubit].id,
                                               'oscillator': model.subs[oscillator].id,
                                               'by_photon': runtime.reals(data)})
            else:
                data = _arr(kerr[i, j])
                if data.size:
                    result['kerr'].append({'a': sub_a.id, 'b': sub_b.id,
                                           'osc': i in oscillators and j in oscillators,
                                           'values': runtime.reals(data)})
    return {'dispersive': result}


def analyze(model: Model, target: str | None, n: int, labeling: str = 'DE') -> dict[str, Any]:
    """Return the spectrum of subsystem `target` (`single`) or of the whole system (`system`)."""
    sub = target_of(model, target)
    if sub:
        return single(model, sub, n)
    return system(model, n, labeling)


# ------------------------------------------------------------------ operators

def operator_matrix(model: Model, sub: Sub, name: str, n: int) -> dict[str, Any]:
    """Return ⟨i|A|j⟩ of operator `name` of one subsystem between its first `n` eigenstates."""
    dense_check(model, sub)
    n = evals_count(n, int(sub.obj.hilbertdim()) + 1)
    evals, evecs = sub_eigensys(sub, n)
    from scqubits.core.qubit_base import QubitBaseClass  # pylint: disable=import-outside-toplevel
    if sub.kind == 'block' and name != 'a_plus_adag' and isinstance(sub.obj, QubitBaseClass):
        table = np.asarray(sub.obj.matrixelement_table(name, evecs=evecs, evals_count=n))
    else:
        op = to_sparse(sub_operator(sub, name))
        table = evecs.conj().T @ (op @ evecs)
    return {'kind': 'subsystem', 'target': sub.id, 'operator': name, 'evals': runtime.reals(evals),
            'matrix': runtime.complexes(table), 'abs': runtime.reals(np.abs(table))}


def dressed_operator(model: Model, sub: Sub, name: str, n: int, labeling: str = 'DE') -> dict[str, Any]:
    """Return a subsystem operator in the dressed eigenbasis of the whole system.

    This uses scqubits' ``HilbertSpace.op_in_dressed_eigenbasis``.
    """
    dense_check(model, None)
    n = evals_count(n, model.dim)
    hs = model.hs
    try:
        hs.generate_lookup(ordering=labeling)
        matrix = hs.op_in_dressed_eigenbasis((to_sparse(sub_operator(sub, name)), sub.obj), truncated_dim=n)
    except Exception as exc:
        raise SchematicError(f'The operator could not be expressed in the dressed basis: {exc}') from None
    table = np.asarray(matrix.full())
    if 'evals' in hs._data:  # pylint: disable=protected-access
        all_evals = hs['evals'][0]
    else:
        all_evals = hs.eigenvals(n)
    evals = np.asarray(all_evals).real[:n]
    return {'kind': 'system', 'target': '__system__', 'subsystem': sub.id, 'operator': name,
            'evals': runtime.reals(evals), 'matrix': runtime.complexes(table), 'abs': runtime.reals(np.abs(table))}


def matrix_elements(model: Model, target: str | None, operator: str, n: int, labeling: str = 'DE') -> dict[str, Any]:
    """Return the matrix elements of an operator.

    `operator` is an operator name for one subsystem, or ``'Q1:n_operator'`` (subsystem:operator) for the composite
    system, where it is expressed in the dressed basis.
    """
    if target in (None, '', '__system__') and len(model.subs) > 1:
        if ':' not in operator:
            raise SchematicError('For the whole system choose the subsystem and the operator')
        sub_id, name = operator.split(':', 1)
        return dressed_operator(model, model.sub(sub_id), name, n, labeling)
    sub = target_of(model, target)
    return operator_matrix(model, sub, operator.split(':', 1)[-1], n)
