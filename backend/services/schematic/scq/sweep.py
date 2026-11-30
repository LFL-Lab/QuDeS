"""Parameter sweeps of the scqubits engine.

The sweeps give the spectrum against one or two parameters, matrix elements, transitions of the composite system,
dispersion (the bandwidth of levels against ng or flux) and the dispersive coefficients against a parameter.

One subsystem is swept with scqubits' own ``get_spectrum_vs_paramvals`` and ``get_dispersion_vs_paramvals``. The
composite system is swept with ``ParameterSweep``, run in chunks along the first parameter so that the clock is
checked between them.
"""
from __future__ import annotations

# scqubits raises plain exceptions, so they are reported, not caught by type.
# pylint: disable=broad-exception-caught
from typing import Any, Callable

import numpy as np

from backend.services.schematic.common import SchematicError
from backend.services.schematic.scq import catalog, circuits, runtime, spectrum
from backend.services.schematic.scq.model import Model, Param, Sub

CHUNK_WORK = 3.0e5          # points x dimension solved between two looks at the clock
MAX_MATELEM_LEVELS = 8

_OSCILLATOR_TYPES = ('oscillator', 'kerr_oscillator')
_MAX_DISPERSION_POINTS = 120   # points along the swept parameter of a dispersion sweep
_MIN_SCAN_POINTS = 5           # points of the ng or flux scan of a dispersion sweep
_MAX_SCAN_POINTS = 200


def axis(model: Model, spec: Any, max_points: int) -> tuple[Param, np.ndarray]:
    """Return the parameter and the values of a sweep axis ``{id, start, stop, points}``.

    Raises
    ------
    SchematicError
        If the parameter is unknown, or the range or number of points is invalid.
    """
    if not isinstance(spec, dict):
        raise SchematicError('Choose the parameter to sweep')
    param = model.param(str(spec.get('id', '')))
    try:
        start, stop, points = float(spec['start']), float(spec['stop']), int(spec['points'])
    except (KeyError, TypeError, ValueError):
        raise SchematicError(f'{param.label}: give a start, a stop and a number of points') from None
    if not (np.isfinite(start) and np.isfinite(stop)) or start == stop:
        raise SchematicError(f'{param.label}: the start and stop must be different numbers')
    if points < 2:
        raise SchematicError(f'{param.label}: a sweep needs at least 2 points')
    if points > max_points:
        raise SchematicError(f'{param.label}: at most {max_points} points; {points} were asked for')
    return param, np.linspace(start, stop, points)


def param_info(param: Param) -> dict[str, str]:
    """Return a swept parameter as the results name it: ``{id, label, unit}``."""
    return {'id': param.id, 'label': param.label, 'unit': param.unit}


def _levels(model: Model, target: Sub | None, requested: Any) -> int:
    """How many levels to compute for one subsystem, or for the whole system when `target` is None."""
    dim = int(target.obj.hilbertdim()) + 1 if target else model.dim
    return spectrum.evals_count(requested, dim)


# ------------------------------------------------------------------ grids of eigenvalues

def single_grid(model: Model, sub: Sub, axes: list[tuple[Param, np.ndarray]], n: int,
                dl: runtime.Deadline) -> np.ndarray:
    """Return the eigenvalues of one subsystem over the grid of parameter values, shape ``(*counts, n)``.

    A single axis on one of the subsystem's own attributes goes through scqubits' ``get_spectrum_vs_paramvals`` in
    chunks; anything else is diagonalized point by point. The parameters are put back to their base values afterward.
    """
    counts = [len(values) for _, values in axes]
    runtime.check_work(int(np.prod(counts)), int(sub.obj.hilbertdim()))
    spectrum.dense_check(model, sub)
    grid = np.full((*counts, n), np.nan)
    first, first_values = axes[0]
    if len(axes) == 1 and first.attr and first.touches and first.touches[0] is sub.obj:
        chunk = max(1, int(CHUNK_WORK // max(int(sub.obj.hilbertdim()), 1)))
        for start in range(0, len(first_values), chunk):
            dl.check('The sweep')
            data = sub.obj.get_spectrum_vs_paramvals(first.attr, first_values[start:start + chunk], evals_count=n,
                                                     subtract_ground=False, get_eigenstates=False, num_cpus=1)
            grid[start:start + chunk, :] = np.asarray(data.energy_table).real
        first.apply(first.base)
        return grid
    for index in np.ndindex(*counts):
        dl.check('The sweep')
        for (param, values), i in zip(axes, index):
            param.apply(float(values[i]))
        grid[index] = np.asarray(sub.obj.eigenvals(evals_count=n)).real
    for param, _ in axes:
        param.apply(param.base)
    return grid


def _update_function(axes: list[tuple[Param, np.ndarray]]):
    """The ``update_hilbertspace`` function of a ParameterSweep over these axes."""
    params = [p for p, _ in axes]

    def apply(*values):
        for param, value in zip(params, values):
            param.apply(float(value))

    if len(params) == 1:
        return lambda sweep, p0: apply(p0)
    return lambda sweep, p0, p1: apply(p0, p1)


def composite_sweeps(model: Model, axes: list[tuple[Param, np.ndarray]], n: int, dl: runtime.Deadline,
                     labeling: str = 'DE') -> list[tuple[int, Any]]:
    """Run ParameterSweep over the grid in chunks of the first axis.

    Returns
    -------
    list of (int, ParameterSweep)
        The first index of each chunk along the first axis, and its sweep.

    Notes
    -----
    scqubits' central dispatch is switched back on after each chunk, whatever happened, because a failed run can leave
    it off.
    """
    lib = runtime.scq()
    n = spectrum.labeled_count(model, n, labeling)
    counts = [len(values) for _, values in axes]
    runtime.check_work(int(np.prod(counts)), model.dim)
    spectrum.dense_check(model, None)
    rest = int(np.prod(counts[1:])) if len(counts) > 1 else 1
    chunk = max(1, int(CHUNK_WORK // max(model.dim * rest, 1)))
    update = _update_function(axes)
    chunks = []
    for start in range(0, counts[0], chunk):
        dl.check('The sweep')
        paramvals = {}
        for k, (_, values) in enumerate(axes):
            paramvals[f'p{k}'] = values[start:start + chunk] if k == 0 else values
        update_info = {f'p{k}': list(p.touches) for k, (p, _) in enumerate(axes)}
        sweep = lib.ParameterSweep(model.hs, paramvals, update_hilbertspace=update, evals_count=n,
                                   subsys_update_info=update_info, labeling_scheme=labeling,
                                   ignore_low_overlap=True, autorun=False)
        try:
            sweep.run()
        except Exception as exc:
            raise SchematicError(f'The composite sweep failed: {exc}') from None
        finally:
            lib.settings.DISPATCH_ENABLED = True
        chunks.append((start, sweep))
    for param, _ in axes:
        param.apply(param.base)
    return chunks


def composite_grid(chunks: list[tuple[int, Any]], n: int) -> np.ndarray:
    """Return the first `n` levels of the chunks' eigenvalues, joined (a lexical sweep computes them all)."""
    return np.concatenate([np.asarray(sweep['evals']).real[..., :n] for _, sweep in chunks], axis=0)


# ------------------------------------------------------------------ derived quantities

def avoided_crossings(x: np.ndarray, evals: np.ndarray, limit: int = 6) -> list[dict]:
    """Return the smallest gaps between neighboring levels over a 1D sweep, smallest first.

    Each entry is ``{'levels': [k, k + 1], 'gap': ..., 'at': x}``, at most `limit` of them.
    """
    rows = []
    for k in range(evals.shape[1] - 1):
        gap = evals[:, k + 1] - evals[:, k]
        if np.all(np.isnan(gap)):
            continue
        i = int(np.nanargmin(gap))
        rows.append({'levels': [k, k + 1], 'gap': float(gap[i]), 'at': float(x[i])})
    return sorted(rows, key=lambda r: r['gap'])[:limit]


def series(evals: np.ndarray, subtract: bool) -> list[dict]:
    """Return one curve per level, relative to the ground level when `subtract` is set."""
    base = evals[:, :1] if subtract else 0.0
    return [{'level': k, 'y': runtime.reals((evals - base)[:, k])} for k in range(evals.shape[1])]


def _pair_coefficient(model: Model, i: int, j: int, oscillators: set[int]) -> tuple[str, Callable]:
    """The name of the dispersive coefficient of subsystems i <= j and how to read it from one sweep."""
    sub_a, sub_b = model.subs[i], model.subs[j]
    if (i in oscillators) != (j in oscillators):
        qubit, oscillator = (i, j) if i not in oscillators else (j, i)
        return (f'ac-Stark χ {model.subs[qubit].id}-{model.subs[oscillator].id} (1 photon)',
                lambda sweep: np.asarray(sweep['chi'][qubit, oscillator])[..., 1])
    if i in oscillators and j in oscillators and i != j:
        return f'cross-Kerr {sub_a.id}-{sub_b.id}', lambda sweep: np.asarray(sweep['kerr'][i, j])
    if i == j and i in oscillators:
        return f'self-Kerr {sub_a.id}', lambda sweep: np.asarray(sweep['kerr'][i, i])
    if i == j:
        return f'self-Kerr {sub_a.id} (levels 1,2)', lambda sweep: np.asarray(sweep['kerr'][i, i])[..., 1, 2]
    return f'cross-Kerr {sub_a.id}-{sub_b.id} (1,1)', lambda sweep: np.asarray(sweep['kerr'][i, j])[..., 1, 1]


def _dispersive_series(model: Model, chunks: list[tuple[int, Any]]) -> list[dict]:
    """ac-Stark shifts (qubit level 1, one photon), Kerr coefficients and Lamb shifts against the swept parameter.

    A pair for which scqubits defines no coefficient ends the list; what was found before it is kept.
    """
    oscillators = {i for i, s in enumerate(model.subs) if s.type in _OSCILLATOR_TYPES}
    found = []

    def join(get) -> np.ndarray:
        return np.concatenate([np.atleast_1d(np.asarray(get(sweep)).real) for _, sweep in chunks], axis=0)

    def lamb_level_1(i: int) -> Callable:
        return lambda sweep: np.asarray(sweep['lamb'][i])[..., 1]

    try:
        for i, sub_a in enumerate(model.subs):
            found.append({'name': f'Lamb shift of {sub_a.id} level 1', 'y': runtime.reals(join(lamb_level_1(i)))})
            for j in range(i, len(model.subs)):
                name, get = _pair_coefficient(model, i, j, oscillators)
                found.append({'name': name, 'y': runtime.reals(join(get))})
    except Exception:
        pass
    return found


# ------------------------------------------------------------------ entry points

def spectrum_sweep(model: Model, target: str | None, params: list, n: Any, *, subtract_ground: bool = False,
                   labeling: str = 'DE', dispersive: bool = True) -> dict[str, Any]:
    """Return the eigenvalues against one parameter, a curve per level.

    For the composite system the dispersive coefficients against the parameter come with it, unless `dispersive` is
    off. The smallest gaps between neighboring levels are listed as ``avoided``.
    """
    sub = spectrum.target_of(model, target)
    deadline = runtime.Deadline()
    axes = [axis(model, params[0], runtime.MAX_SWEEP_POINTS)]
    count = _levels(model, sub, n)
    x = axes[0][1]
    if sub:
        evals = single_grid(model, sub, axes, count, deadline)
    else:
        chunks = composite_sweeps(model, axes, count, deadline, labeling)
        evals = composite_grid(chunks, count)
    result = {'target': sub.id if sub else '__system__', 'param': param_info(axes[0][0]),
              'x': runtime.reals(x), 'levels': evals.shape[1], 'series': series(evals, subtract_ground),
              'subtract_ground': subtract_ground, 'avoided': avoided_crossings(x, evals)}
    if not sub and dispersive:
        result['dispersive'] = _dispersive_series(model, chunks)
    return result


def map_sweep(model: Model, target: str | None, params: list, quantity: dict, labeling: str = 'DE') -> dict[str, Any]:
    """Return a quantity of the spectrum on a two-parameter grid, as ``z[y][x]``.

    Parameters
    ----------
    quantity : dict
        ``type`` is ``'level'`` (E_i - E0), ``'transition'`` (E_j - E_i) or ``'anharmonicity'`` (E2 - 2E1 + E0), with
        the levels ``i`` and ``j``.
    """
    if len(params) != 2:
        raise SchematicError('A two-parameter sweep needs two parameters')
    sub = spectrum.target_of(model, target)
    deadline = runtime.Deadline()
    side = int(np.sqrt(runtime.MAX_SWEEP_2D))
    axes = [axis(model, params[0], side), axis(model, params[1], side)]
    if axes[0][0].id == axes[1][0].id:
        raise SchematicError('Choose two different parameters')
    if len(axes[0][1]) * len(axes[1][1]) > runtime.MAX_SWEEP_2D:
        raise SchematicError(f'At most {runtime.MAX_SWEEP_2D} points in a two-parameter sweep')
    quantity = quantity or {}
    kind = str(quantity.get('type', 'transition'))
    i, j = int(quantity.get('i', 0)), int(quantity.get('j', 1))
    if kind == 'level':
        need = i + 1
    elif kind == 'transition':
        need = max(i, j) + 1
    elif kind == 'anharmonicity':
        need = 3
    else:
        raise SchematicError("The quantity is a level energy, a transition energy or the anharmonicity")
    count = _levels(model, sub, need)
    if count < need:
        raise SchematicError(f'That quantity needs {need} levels but the system has only {count}')
    if sub:
        evals = single_grid(model, sub, axes, count, deadline)
    else:
        evals = composite_grid(composite_sweeps(model, axes, count, deadline, labeling), count)
    if kind == 'level':
        z = evals[..., i] - evals[..., 0]
        label = f'E{i} - E0'
    elif kind == 'transition':
        z = evals[..., j] - evals[..., i]
        label = f'E{j} - E{i}'
    else:
        z = evals[..., 2] - 2 * evals[..., 1] + evals[..., 0]
        label = 'anharmonicity E2 - 2E1 + E0'
    # evals is indexed [first param][second param]; the map is drawn z[y = second][x = first].
    return {'target': sub.id if sub else '__system__', 'x': runtime.reals(axes[0][1]),
            'y': runtime.reals(axes[1][1]), 'z': runtime.reals(z.T),
            'xparam': param_info(axes[0][0]), 'yparam': param_info(axes[1][0]), 'quantity': label}


def matelem_sweep(model: Model, target: str | None, params: list, operator: str, n: Any) -> dict[str, Any]:
    """Return ``|⟨i|A|j⟩|`` against a parameter for the first `n` eigenstates of one subsystem (at most 8)."""
    sub = spectrum.target_of(model, target)
    if sub is None:
        raise SchematicError('Matrix elements against a parameter are computed for one subsystem: '
                             'choose a qubit or a circuit')
    deadline = runtime.Deadline()
    param, x = axis(model, params[0], runtime.MAX_SWEEP_POINTS)
    count = min(_levels(model, sub, n), MAX_MATELEM_LEVELS)
    runtime.check_work(len(x), int(sub.obj.hilbertdim()))
    spectrum.dense_check(model, sub)
    op = spectrum.sub_operator(sub, operator)
    tables = []
    for value in x:
        deadline.check('The sweep')
        param.apply(float(value))
        _, evecs = spectrum.sub_eigensys(sub, count)
        tables.append(np.abs(evecs.conj().T @ (spectrum.to_sparse(op) @ evecs)))
    param.apply(param.base)
    return {'target': sub.id, 'operator': operator, 'param': param_info(param), 'x': runtime.reals(x),
            'levels': count, 'abs': runtime.reals(np.array(tables))}


def dispersion_sweep(model: Model, target: str | None, params: list, dispersion: str, transition: Any = (0, 1),
                     point_count: Any = 40) -> dict[str, Any]:
    """Return the bandwidth of a transition against a parameter while `dispersion` runs over 0..1.

    This is the charge dispersion (`dispersion` an offset charge) or the flux dispersion (a flux), from scqubits'
    ``get_dispersion_vs_paramvals`` with `point_count` points over the period.
    """
    sub = spectrum.target_of(model, target)
    if sub is None:
        raise SchematicError('Dispersion belongs to one subsystem: choose a qubit or a circuit')
    param, x = axis(model, params[0], _MAX_DISPERSION_POINTS)
    available = model_dispersion(sub)
    if dispersion not in available:
        raise SchematicError(f"{sub.id} has no dispersion against {dispersion or 'that parameter'} "
                             f"(choose from {', '.join(available) or 'none'})")
    try:
        i, j = (int(transition[0]), int(transition[1]))
        points = int(point_count)
    except (TypeError, ValueError, IndexError):
        raise SchematicError('The transition is two level numbers, for example 0 and 1') from None
    dim = int(sub.obj.hilbertdim())
    if i == j or min(i, j) < 0 or max(i, j) >= dim or not _MIN_SCAN_POINTS <= points <= _MAX_SCAN_POINTS:
        raise SchematicError('Choose two different levels of the subsystem, and between 5 and 200 points for the scan')
    runtime.check_work(len(x) * points, dim)
    spectrum.dense_check(model, sub)
    if not param.attr or not param.touches or param.touches[0] is not sub.obj:
        raise SchematicError('Choose a parameter of the subsystem itself to sweep')
    deadline = runtime.Deadline()
    deadline.check()
    data = sub.obj.get_dispersion_vs_paramvals(dispersion, param.attr, x, transitions=(i, j), point_count=points,
                                               num_cpus=1)
    bandwidths = np.abs(np.asarray(data.dispersion, dtype=float))[:, 0]
    param.apply(param.base)
    reference = {p.id: p.base for p in model.params.values() if p.owner == sub.id}
    return {'target': sub.id, 'param': param_info(param), 'dispersion': dispersion, 'x': runtime.reals(x),
            'transition': [i, j], 'dispersion_values': runtime.reals(bandwidths), 'reference': reference}


def model_dispersion(sub: Sub) -> list[str]:
    """Return the parameters a subsystem has a dispersion against (offset charges and fluxes)."""
    if sub.kind == 'block':
        return list(catalog.SUBSYSTEMS[sub.type]['dispersion'])
    names = circuits.exogenous(sub.obj)
    return [*names['flux'], *names['offset']]


def _state(raw: Any, what: str, names: list[str], dims: list[int]):
    """A bare state as typed: None, a dressed index (int), or one level per subsystem (tuple)."""
    if raw in (None, '', []):
        return None
    if isinstance(raw, int) and not isinstance(raw, bool):
        return raw
    try:
        levels = tuple(int(i) for i in raw)
    except (TypeError, ValueError):
        raise SchematicError(f'{what} is one level number per subsystem ({", ".join(names)})') from None
    if len(levels) != len(names) or any(i < 0 or i >= d for i, d in zip(levels, dims)):
        raise SchematicError(f'{what} needs one level per subsystem ({", ".join(names)}), '
                             f'each below its truncated dimension {dims}')
    return levels


def _as_key(label):
    """A state label from scqubits as a hashable key: an int stays, anything else becomes a tuple."""
    if isinstance(label, int):
        return label
    return tuple(label)


def _as_json(key):
    """A state key as JSON: a tuple becomes a list."""
    if isinstance(key, tuple):
        return list(key)
    return key


def transitions_sweep(model: Model, params: list, n: Any, *, initial: Any = None, final: Any = None,
                      subsystems: Any = None, sidebands: bool = False, photon_number: Any = 1,
                      make_positive: bool = False, labeling: str = 'DE') -> dict[str, Any]:
    """Return the transition energies of the composite system against a parameter.

    This is scqubits' ``ParameterSweep.transitions`` from a bare initial state, optionally to a final one, for
    `photon_number`-photon transitions.

    Raises
    ------
    SchematicError
        If the model has one subsystem only, a state or the photon number is invalid, or scqubits fails.
    """
    if model.hs is None:
        raise SchematicError('Transitions of labeled states need at least two subsystems; use the spectrum sweep '
                             'for one')
    deadline = runtime.Deadline()
    axes = [axis(model, params[0], runtime.MAX_SWEEP_POINTS)]
    count = spectrum.evals_count(n, model.dim)
    x = axes[0][1]
    chunks = composite_sweeps(model, axes, count, deadline, labeling)
    names = [s.id for s in model.subs]
    dims = [s.dim for s in model.subs]
    initial_state = _state(initial, 'The initial state', names, dims)
    final_state = _state(final, 'The final state', names, dims)
    try:
        photons = int(photon_number)
    except (TypeError, ValueError):
        raise SchematicError('The photon number is a whole number') from None
    if photons < 1:
        raise SchematicError('The photon number is at least 1')
    active = [model.sub(s).obj for s in subsystems] if subsystems else None
    merged: dict[tuple, np.ndarray] = {}
    for start, sweep in chunks:
        size = len(sweep['evals'])
        try:
            labels, arrays = sweep[:].transitions(as_specdata=False, subsystems=active, initial=initial_state,
                                                  final=final_state, sidebands=bool(sidebands),
                                                  photon_number=photons, make_positive=bool(make_positive))
        except Exception as exc:
            raise SchematicError(f'Transitions could not be extracted: {exc}') from None
        for label, energies in zip(labels, arrays):
            key = (_as_key(label[0]), _as_key(label[1]))
            curve = merged.setdefault(key, np.full(len(x), np.nan))
            curve[start:start + size] = np.asarray(energies, dtype=float).reshape(-1)[:size]
    rows = [{'initial': _as_json(key[0]), 'final': _as_json(key[1]), 'y': runtime.reals(curve)}
            for key, curve in merged.items()]
    return {'param': param_info(axes[0][0]), 'x': runtime.reals(x), 'subsystems': names,
            'transitions': rows, 'photon_number': photons}
