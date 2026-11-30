"""Wavefunctions and potentials of the scqubits engine.

Three shapes are drawn: 1D curves with the potential and the energy levels, 2D maps (flux qubit, 0-π qubit, circuits
with two variables to show), and the transmon's wavefunction in the charge basis.
"""
from __future__ import annotations

# scqubits raises plain exceptions, so they are reported, not caught by type.
# pylint: disable=broad-exception-caught
from typing import Any

import numpy as np

from backend.services.schematic.common import SchematicError
from backend.services.schematic.scq import runtime, spectrum
from backend.services.schematic.scq.model import Model, Sub

MODES = {'real': np.real, 'imag': np.imag, 'abs': np.abs, 'abs-sqr': lambda a: np.abs(a) ** 2}
MAX_GRID = 600
MAX_GRID_2D = 220
MAX_STATES = 8

_MIN_GRID_POINTS = 5
_POTENTIAL_MAP_POINTS = 60      # about this many values per axis where a potential map is evaluated
_LEVEL_SPACING_FILL = 0.45      # a drawn wavefunction's peak reaches this fraction of the smallest level spacing
_PERIODIC_GRID_POINTS = 101     # default grid of a periodic circuit variable over -π..π
_EXTENDED_GRID_POINTS = 151     # default grid of an extended circuit variable
_EXTENDED_GRID_HALF_WIDTH = 6 * np.pi  # rad, default half range of an extended circuit variable


def _blank(value: Any) -> bool:
    """Whether a request field was left empty."""
    return value in (None, '')


def _mode(mode: str):
    """The function that turns amplitudes into the requested real quantity."""
    if mode not in MODES:
        raise SchematicError('The amplitude is real, imag, abs or abs-sqr')
    return MODES[mode]


def _which(which: Any, n_max: int) -> list[int]:
    """The requested state numbers, sorted, checked against the `n_max` levels."""
    items = which if isinstance(which, (list, tuple)) else [which]
    try:
        states = sorted({int(i) for i in items})
    except (TypeError, ValueError):
        raise SchematicError('The states to plot are whole numbers (0 is the ground state)') from None
    if not states or states[0] < 0:
        raise SchematicError('Choose states from 0 (the ground state) upwards')
    if len(states) > MAX_STATES:
        raise SchematicError(f'Plot at most {MAX_STATES} states at once')
    if states[-1] >= n_max:
        raise SchematicError(f'The subsystem has only {n_max} levels; choose lower states')
    return states


def _grid(lo: Any, hi: Any, pts: Any, default, limit: int):
    """A Grid1d from a minimum, maximum and number of points; blank fields come from the `default` grid."""
    lib = runtime.scq()
    if _blank(lo) and _blank(hi) and _blank(pts):
        return default
    try:
        minimum = float(default.min_val if _blank(lo) else lo)
        maximum = float(default.max_val if _blank(hi) else hi)
        points = int(default.pt_count if _blank(pts) else pts)
    except (TypeError, ValueError):
        raise SchematicError('The grid is a minimum, a maximum and a number of points') from None
    if not maximum > minimum or points < _MIN_GRID_POINTS or points > limit:
        raise SchematicError(f'The grid needs maximum > minimum and between 5 and {limit} points')
    return lib.Grid1d(minimum, maximum, points)


def _grid_of(grid: dict, default, limit: int):
    """The grid a request's ``{min, max, points}`` asks for (a blank one is taken from `default`)."""
    return _grid(grid.get('min'), grid.get('max'), grid.get('points'), default, limit)


def _thin(axis: np.ndarray) -> np.ndarray:
    """About 60 values of a grid axis (every k-th one), where a potential map is evaluated."""
    return axis[:: max(1, len(axis) // _POTENTIAL_MAP_POINTS)]


def _scale(evals: np.ndarray, curves: np.ndarray) -> float:
    """The factor that draws the wavefunctions on their energy levels without overlapping the next level."""
    peak = float(np.max(np.abs(curves))) or 1.0
    gap = float(np.min(np.diff(evals))) if len(evals) > 1 else 1.0
    if gap > 0:
        return _LEVEL_SPACING_FILL * gap / peak
    return 1.0 / peak


def _curves_1d(x: np.ndarray, pot, evals, ys: list[np.ndarray], which: list[int], xlabel: str,
               basis: str) -> dict[str, Any]:
    """The result of a 1D plot: each state's curve, alone and drawn on its energy level, and the potential."""
    curves = np.array(ys)
    scale = _scale(evals[which], curves)
    states = [{'index': w, 'energy': float(evals[w]), 'y': runtime.reals(y),
               'offset': runtime.reals(evals[w] + scale * y)} for w, y in zip(which, curves)]
    return {'dim': 1, 'basis': basis, 'x': runtime.reals(x), 'xlabel': xlabel,
            'potential': None if pot is None else runtime.reals(pot),
            'states': states, 'scale': scale}


def _standard_sign(a: np.ndarray) -> np.ndarray:
    """The wavefunction with its global phase chosen so that the largest amplitude is real and positive."""
    i = int(np.argmax(np.abs(a)))
    if abs(a[i]) > 0:
        return a * (np.conj(a[i]) / abs(a[i]))
    return a


def wavefunctions(model: Model, target: str | None, which: Any, mode: str = 'abs-sqr', *, basis: str = 'phi',
                  grid: dict | None = None, variables: Any = None) -> dict[str, Any]:
    """Return the wavefunctions of one subsystem.

    A block with one variable gives 1D curves with its potential (or, for a transmon with `basis` ``'charge'``, in the
    charge basis), a block with two variables a 2D map of one state, and a circuit either, by `variables`.

    Parameters
    ----------
    model : Model
        The built model.
    target : str or None
        The subsystem id.
    which : int or list of int
        The states, at most `MAX_STATES`.
    mode : str
        ``'real'``, ``'imag'``, ``'abs'`` or ``'abs-sqr'``.
    basis : str
        ``'phi'`` or ``'charge'``.
    grid : dict, optional
        ``{min, max, points}`` of the phase grid.
    variables : int or list of int, optional
        The one or two circuit variables to show.
    """
    sub = spectrum.target_of(model, target)
    if sub is None:
        raise SchematicError('Wavefunctions belong to one subsystem: choose a qubit or a circuit, not the whole system')
    spectrum.dense_check(model, sub)
    mode_function = _mode(mode)
    grid = grid or {}
    if sub.kind == 'circuit':
        return _circuit_wave(sub, which, mode, basis, grid, variables)
    dimensions = {'phi1d': 1, 'phi2d': 2}.get(sub.info.get('wave'))
    if dimensions is None:
        raise SchematicError(f'{sub.id} ({sub.info.get("cls")}) has no wavefunction in scqubits; its spectrum, '
                             'matrix elements and sweeps are available')
    obj = sub.obj
    states = _which(which, int(sub.dim))
    evals, evecs = spectrum.sub_eigensys(sub, max(states) + 1)
    if dimensions == 1:
        return _wave_1d(sub, obj, states, evals, evecs, mode_function, basis, grid)
    return _wave_2d(sub, obj, states, (evals, evecs), mode, grid)


def _wave_1d(sub: Sub, obj, states: list[int], evals, evecs, modefn, basis: str, grid: dict) -> dict[str, Any]:
    """1D wavefunctions of a block, in the phase basis or (transmons only) in the charge basis."""
    esys = (evals, evecs)
    if basis == 'charge':
        if sub.type not in ('transmon', 'tunable_transmon'):
            raise SchematicError('The charge-basis wavefunction is available for the transmon and tunable transmon')
        ys, x = [], None
        for state in states:
            wavefunction = obj.numberbasis_wavefunction(esys, which=state)
            x = np.asarray(wavefunction.basis_labels)
            ys.append(modefn(_standard_sign(np.asarray(wavefunction.amplitudes))))
        return _curves_1d(x, None, evals, ys, states, 'n', 'charge')
    phi_grid = _grid_of(grid, obj._default_grid, MAX_GRID)  # pylint: disable=protected-access
    x = phi_grid.make_linspace()
    ys = []
    for state in states:
        wavefunction = obj.wavefunction(esys, which=state, phi_grid=phi_grid)
        ys.append(modefn(_standard_sign(np.asarray(wavefunction.amplitudes))))
    return _curves_1d(x, obj.potential(x), evals, ys, states, 'φ', 'phi')


def _wave_2d(sub: Sub, obj, states: list[int], esys, mode: str, grid: dict) -> dict[str, Any]:
    """The 2D wavefunction of one state of a zero-pi or flux qubit, with a coarse map of its potential."""
    if len(states) != 1:
        raise SchematicError('A two-dimensional wavefunction is drawn one state at a time')
    default_grid = _grid_of(grid, obj._default_grid, MAX_GRID_2D)  # pylint: disable=protected-access
    state = states[0]
    if sub.type == 'zeropi':
        wavefunction = obj.wavefunction(esys, which=state, theta_grid=default_grid)
        amplitudes = np.asarray(wavefunction.amplitudes)  # [θ][φ]
        spec = wavefunction.gridspec
        phi = np.linspace(spec.min_vals[0], spec.max_vals[0], int(spec.pt_counts[0]))
        theta = np.linspace(spec.min_vals[1], spec.max_vals[1], int(spec.pt_counts[1]))
        z = amplitudes if amplitudes.shape == (len(theta), len(phi)) else amplitudes.T
        x, y, xlabel, ylabel = phi, theta, 'φ', 'θ'
        pot_x, pot_y = _thin(phi), _thin(theta)
        pot = np.asarray(obj.potential(*np.meshgrid(pot_x, pot_y)))
    else:
        # Flux qubit: amplitudes[i][j] = ψ(φ1_i, φ2_j).
        wavefunction = obj.wavefunction(esys, which=state, phi_grid=default_grid)
        amplitudes = np.asarray(wavefunction.amplitudes)
        x = y = default_grid.make_linspace()
        z = amplitudes.T
        xlabel, ylabel = 'φ1', 'φ2'
        thinned = _thin(x)
        mesh_x, mesh_y = np.meshgrid(thinned, thinned)
        pot = np.asarray(obj.potential(mesh_x, mesh_y))
        pot_x = pot_y = thinned
    z = MODES[mode](z)
    return {'dim': 2, 'x': runtime.reals(x), 'y': runtime.reals(y), 'xlabel': xlabel, 'ylabel': ylabel,
            'z': runtime.reals(z), 'state': state, 'energy': float(esys[0][state]), 'mode': mode,
            'potential': {'x': runtime.reals(pot_x), 'y': runtime.reals(pot_y), 'z': runtime.reals(pot)}}


def _shown_variables(variables: Any, dynamic: list[int]) -> list[int]:
    """The one or two circuit variables to show, sorted; the first two dynamic ones if none are named."""
    items = variables if isinstance(variables, (list, tuple)) else [variables]
    shown = [int(v) for v in items if not _blank(v)]
    if not shown:
        shown = dynamic[:2]
    if not 1 <= len(shown) <= 2 or any(v not in dynamic for v in shown):
        raise SchematicError(f'Choose one or two of the circuit variables {dynamic} (periodic or extended) to show')
    return sorted(set(shown))


def _variable_grid(lib, circuit, var: int, grid: dict, points: int | None):
    """The plotting grid of one circuit variable: -π..π if periodic, else the circuit's or the requested range."""
    if var in circuit.var_categories['periodic']:
        count = points or _PERIODIC_GRID_POINTS
        if count < _MIN_GRID_POINTS or count > MAX_GRID:
            raise SchematicError(f'The grid needs between 5 and {MAX_GRID} points')
        return lib.Grid1d(-np.pi, np.pi, count)
    if circuit.ext_basis == 'discretized':
        variable_grid = circuit.discretized_grids_dict_for_vars()[var]
    else:
        minimum = -_EXTENDED_GRID_HALF_WIDTH if _blank(grid.get('min')) else float(grid['min'])
        maximum = _EXTENDED_GRID_HALF_WIDTH if _blank(grid.get('max')) else float(grid['max'])
        variable_grid = lib.Grid1d(minimum, maximum, points or _EXTENDED_GRID_POINTS)
    if variable_grid.pt_count > MAX_GRID_2D * 4:
        raise SchematicError('That grid is too fine to plot')
    return variable_grid


def _circuit_wave(sub: Sub, which: Any, mode: str, basis: str, grid: dict, variables: Any) -> dict[str, Any]:
    """Wavefunctions of a circuit over one variable (curves) or two (a map of one state)."""
    lib = runtime.scq()
    c = sub.obj
    categories = c.var_categories
    dynamic = sorted(set(categories['periodic']) | set(categories['extended']))
    shown = _shown_variables(variables, dynamic)
    states = _which(which, int(sub.dim))
    if len(shown) == 2 and len(states) != 1:
        raise SchematicError('A two-dimensional wavefunction is drawn one state at a time')
    evals, evecs = spectrum.sub_eigensys(sub, max(states) + 1)
    to_phi = basis != 'charge'
    points = None if _blank(grid.get('points')) else int(grid['points'])
    grids: dict[int, Any] = {}
    axes: dict[int, np.ndarray] = {}
    for var in shown:
        grids[var] = _variable_grid(lib, c, var, grid, points)
        axes[var] = grids[var].make_linspace()
    ys = []
    for state in states:
        try:
            data = c.generate_wf_plot_data(which=state, mode=mode, var_indices=tuple(shown),
                                           eigensys=(evals, evecs), change_discrete_charge_to_phi=to_phi,
                                           grids_dict=grids)
        except Exception as exc:
            raise SchematicError(f'{sub.id}: the wavefunction could not be built ({exc})', sub.parts[0]) from None
        ys.append(np.asarray(data))

    if len(shown) == 1:
        var = shown[0]
        on_phase_axis = to_phi or var not in categories['periodic']
        if on_phase_axis:
            x = axes[var]
        else:
            x = np.arange(len(ys[0])) - len(ys[0]) // 2
        pot = None
        if on_phase_axis:
            try:
                others = {f'θ{o}': 0.0 for o in dynamic if o != var}
                pot = np.asarray(c.potential_energy(**{f'θ{var}': axes[var]}, **others))
            except Exception:
                pot = None
        xlabel = f'θ{var}' if to_phi else f'n{var}'
        return _curves_1d(x, pot, evals, [np.real(y) for y in ys], states, xlabel, 'phi' if to_phi else 'charge')

    var_a, var_b = shown
    z = ys[0].T  # data is [a][b]; the heatmap is z[y = b][x = a]
    pot = None
    try:
        thinned_a = _thin(axes[var_a])
        thinned_b = _thin(axes[var_b])
        others = {f'θ{o}': 0.0 for o in dynamic if o not in shown}
        pot_z = np.asarray(c.potential_energy(**{f'θ{var_a}': thinned_a, f'θ{var_b}': thinned_b}, **others))
        pot = {'x': runtime.reals(thinned_a), 'y': runtime.reals(thinned_b), 'z': runtime.reals(pot_z)}
    except Exception:
        pot = None
    return {'dim': 2, 'x': runtime.reals(axes[var_a]), 'y': runtime.reals(axes[var_b]), 'xlabel': f'θ{var_a}',
            'ylabel': f'θ{var_b}', 'z': runtime.reals(z), 'state': states[0], 'energy': float(evals[states[0]]),
            'mode': mode, 'potential': pot}


def potential(model: Model, target: str | None, grid: dict | None = None) -> dict[str, Any]:
    """Return the potential energy of one subsystem alone, for the blocks with one variable."""
    sub = spectrum.target_of(model, target)
    if sub is None or sub.kind != 'block' or sub.info.get('wave') != 'phi1d':
        raise SchematicError('The potential is drawn for the transmon, tunable transmon and fluxonium '
                             '(and with the wavefunctions of the others)')
    phi_grid = _grid_of(grid or {}, sub.obj._default_grid, MAX_GRID)  # pylint: disable=protected-access
    x = phi_grid.make_linspace()
    return {'x': runtime.reals(x), 'potential': runtime.reals(sub.obj.potential(x)), 'xlabel': 'φ'}
