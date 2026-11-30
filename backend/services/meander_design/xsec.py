"""Per-unit-length L and C matrices of N parallel CPW traces, from two 2D electrostatic solves run with Palace.

Palace runs locally on this computer (``services/palace/local.py``); it models the finite substrate, the vacuum below
it and the metal thickness, at tens of seconds to minutes per cut. Without Palace no cross-section can be solved and
the module says so instead of falling back to another solver.

The cross-section is the thesis's: N thin traces on the substrate's top surface, each with its own width and gaps,
ground metal everywhere else on that surface (between traces too, where their gaps leave room), substrate below,
vacuum above and below. The electrostatic solve gives the Maxwell capacitance matrix of the traces per unit length,
once with the substrate (C) and once with everything vacuum (C0). Without dielectric the waves travel at c, so the
quasi-TEM inductance matrix follows from the vacuum one::

    L = μ0 ε0 C0⁻¹

which is what Q2D does too. Kinetic inductance is not in the field solve; add it to the diagonal of L.

Results are cached on disk (the app's user_data/meander_xsec_cache, one JSON per cross-section, keyed by the geometry,
the substrate and the solver settings), so a meander's cross-sections are solved once and then cost nothing.
"""
from __future__ import annotations

import hashlib
import json
import shutil
import tempfile
from dataclasses import asdict, dataclass, field
from pathlib import Path

import numpy as np
from scipy import constants

from backend.services import app_paths
from backend.services.palace import config as palace_config
from backend.services.palace import local, runner

CACHE_VERSION = 3
ROUND_UM = 1e-3
SIDE_MARGIN_UM = 1.0
CACHE_KEY_CHARS = 20
MESH_MIN_FRACTION = 15.0  # default element size at the metal: the smallest feature over this
MESH_MIN_FLOOR_UM = 0.05
MESH_GROW_FACTOR = 3  # default grading distance: this many times the widest gap or width


@dataclass(frozen=True)
class Trace:
    """One CPW trace of a cross-section (um)."""

    x_um: float  # center, across the line
    w_um: float  # width
    g_um: float  # gap to ground on each side


@dataclass
class CrossSection:
    """A 2D cut through N parallel traces and the box around them. Lengths are in um."""

    traces: list  # [Trace], any order
    substrate_um: float = 500.0
    eps_r: float = 11.45
    vacuum_above_um: float = 500.0
    vacuum_below_um: float = 500.0  # vacuum under the substrate, down to the grounded wall
    ground_um: float = 200.0  # ground beyond the outer gaps (the field is gone a few gaps into it)
    metal_um: float = 0.0  # metal thickness; 0: zero-thickness sheets
    order: int = 3  # finite-element order
    mesh_min_um: float | None = None  # element size at the metal; None: a fifteenth of the smallest feature
    mesh_grow_um: float | None = None  # distance over which elements grow to the far size; None: 3 x the widest gap
    solver: dict = field(default_factory=dict)  # extra Palace electrostatic settings (amr_iterations, ...)

    def sorted_traces(self) -> list[Trace]:
        """The traces left to right."""
        return sorted(self.traces, key=lambda t: t.x_um)

    def check(self):
        """Raise ValueError when the cross-section cannot be solved, with a message saying why."""
        ts = self.sorted_traces()
        if not ts:
            raise ValueError('a cross-section needs at least one trace')
        for t in ts:
            if t.w_um <= 0 or t.g_um <= 0:
                raise ValueError(f'trace at x={t.x_um} um: width and gap must be positive')
        for a, b in zip(ts, ts[1:]):
            if b.x_um - b.w_um / 2 <= a.x_um + a.w_um / 2:
                raise ValueError(f'traces at x={a.x_um} and x={b.x_um} um overlap')

    def key(self) -> str:
        """The cache key: a hash of the geometry relative to the leftmost trace, the box and the solver settings."""
        def snap(v):
            if v is None:
                return None
            return round(float(v) / ROUND_UM) * ROUND_UM

        ts = self.sorted_traces()
        x0 = ts[0].x_um
        body = {'v': CACHE_VERSION, 'traces': [[snap(t.x_um - x0), snap(t.w_um), snap(t.g_um)] for t in ts],
                'sub': snap(self.substrate_um), 'eps': round(self.eps_r, 6), 'above': snap(self.vacuum_above_um),
                'below': snap(self.vacuum_below_um), 'ground': snap(self.ground_um), 'metal': snap(self.metal_um),
                'order': self.order,
                'mesh': snap(self.mesh_min_um), 'grow': snap(self.mesh_grow_um), 'solver': self.solver}
        return hashlib.sha1(json.dumps(body, sort_keys=True).encode()).hexdigest()[:CACHE_KEY_CHARS]


@dataclass
class Result:
    """The per-unit-length matrices of a solved cross-section."""

    C: np.ndarray  # F/m, Maxwell (negative off-diagonals), traces left to right
    C0: np.ndarray  # F/m, everything vacuum
    L: np.ndarray  # H/m
    x_um: list  # trace centers, left to right
    cached: bool = False

    def z0_eps(self):
        """Characteristic impedance (Ω) and effective permittivity of each trace alone, the others at 0 V."""
        z = np.sqrt(np.diag(self.L) / np.diag(self.C))
        eps = np.diag(self.C) / np.diag(self.C0)
        return z, eps


def cache_dir() -> Path:
    """The folder of the cross-section cache, created when missing."""
    folder = app_paths.user_data_dir() / 'meander_xsec_cache'
    folder.mkdir(parents=True, exist_ok=True)
    return folder


def _surface_spans(ts: list, left: float, right: float) -> list[tuple[int | None, float, float]]:
    """The metal on the surface from `left` to `right`, left to right, for traces sorted left to right.

    Each span is (trace index, a, b) for a trace and (None, a, b) for the ground between the gaps.
    """
    spans = []
    edge = left
    for i, t in enumerate(ts):
        a, b = t.x_um - t.w_um / 2, t.x_um + t.w_um / 2
        if a - t.g_um > edge:
            spans.append((None, edge, a - t.g_um))
        spans.append((i, a, b))
        edge = max(edge, b + t.g_um)
    spans.append((None, edge, right))
    return spans


def manifest(xs: CrossSection) -> dict:
    """The cross-section in the form runner.build_mode_mesh meshes.

    One sheet layer at z = 0, with ground filling the surface outside the trace gaps, shifted so the box starts at
    x = 0.
    """
    xs.check()
    ts = xs.sorted_traces()
    left = ts[0].x_um - ts[0].w_um / 2 - ts[0].g_um
    right = ts[-1].x_um + ts[-1].w_um / 2 + ts[-1].g_um
    ground_width = xs.ground_um
    x0 = left - ground_width
    shift = -x0
    spans = _surface_spans(ts, x0, right + ground_width)
    conductors = [{'net': f't{i + 1}', 'ground': False, 'intervals': [[a + shift, b + shift]]}
                  for i, a, b in spans if i is not None]
    ground = [[a + shift, b + shift] for i, a, b in spans if i is None]
    conductors.append({'net': 'ground', 'ground': True, 'intervals': ground})
    features = [t.w_um for t in ts] + [t.g_um for t in ts] + [b - a for a, b in ground]
    length = right + ground_width + shift
    near = xs.mesh_min_um or max(min(features) / MESH_MIN_FRACTION, MESH_MIN_FLOOR_UM)
    grow = xs.mesh_grow_um or MESH_GROW_FACTOR * max(max(t.g_um, t.w_um) for t in ts)
    layers = [{'layer': 1, 'sheet': xs.metal_um <= 0, 'thickness_um': max(xs.metal_um, 0.0),
               'z0_um': 0.0, 'z1_um': max(xs.metal_um, 0.0), 'conductors': conductors}]
    return {
        'kind': 'electrostatic',
        'cross_section': {'length_um': length, 'layers': layers},
        # The ground stops SIDE_MARGIN_UM short of the side walls: thick metal touching the wall crashes Palace.
        'domain': {'side_margin_um': SIDE_MARGIN_UM, 'vacuum_above_um': xs.vacuum_above_um,
                   'vacuum_below_um': xs.vacuum_below_um},
        'substrate': {'thickness_um': xs.substrate_um, 'permittivity': xs.eps_r},
        # Elements grow from the near size at the metal to the far size over `grow`. The far size is capped at grow
        # so the grading stays gentle however wide the box is.
        'mesh': {'min_um': near, 'max_um': grow, 'grow_um': grow},
        'nets': {'signals': [{'name': f't{i + 1}'} for i in range(len(ts))]},
        'solver': {'order': xs.order, 'amr_iterations': 0, 'amr_tolerance': 1e-3, 'linear_tolerance': 1e-12,
                   **xs.solver},
    }


def _solve_once(man: dict, eps_r: float, folder: Path, np_: int | None) -> np.ndarray:
    """The capacitance matrix (F/m) with substrate permittivity `eps_r`; 1.0 makes everything vacuum."""
    folder.mkdir(parents=True, exist_ok=True)
    groups = runner.build_mode_mesh(man, folder / 'mesh.msh')
    volumes = {n: groups[n][0] for n in ('substrate', 'vacuum') if n in groups}
    terminals = {s['name']: [groups[f"conductor_{s['name']}"][0]] for s in man['nets']['signals']}
    grounds = [groups[n][0] for n in ('conductor_ground', 'wall') if n in groups]
    cfg = palace_config.electrostatic({**man, 'substrate': {**man['substrate'], 'permittivity': eps_r}},
                                      mesh_file='mesh.msh', volume_tags=volumes, ground_tags=grounds,
                                      terminal_tags=terminals)
    cfg['Solver']['Electrostatic']['Save'] = 0
    # In 2D Palace reports C times its reference length Lc, the out-of-plane depth being one Lc. With Lc = 1 m (in
    # mesh units of um) the matrix is in F/m.
    cfg['Model']['Lc'] = 1.0 / palace_config.L0_M
    post = local.run(folder, cfg, np_)
    names = [s['name'] for s in man['nets']['signals']]
    return np.array(runner.parse_terminal_c(post / 'terminal-C.csv', names)['matrix_F'])


def view(xs: CrossSection) -> dict:
    """What the page draws of a 2D cut, and everything its answer depends on besides the geometry.

    The result holds the traces; the metal on the chip's surface as {conductor (0 ground, i the i-th trace from the
    left), face (always 0), x0_um, x1_um}; the dielectrics; and Palace's settings. Palace meshes the box with its own
    finite elements, which are not drawn; their sizes are given. x runs across the line (um), as the traces' x_um.
    """
    xs.check()
    ts = xs.sorted_traces()
    left = ts[0].x_um - ts[0].w_um / 2 - ts[0].g_um - xs.ground_um
    right = ts[-1].x_um + ts[-1].w_um / 2 + ts[-1].g_um + xs.ground_um

    def r(v):
        return round(float(v), 4)

    metal = [{'conductor': 0 if i is None else i + 1, 'face': 0, 'x0_um': r(a), 'x1_um': r(b)}
             for i, a, b in _surface_spans(ts, left, right)]
    out = {'method': 'palace', 'traces': [{'x_um': r(t.x_um), 'w_um': r(t.w_um), 'g_um': r(t.g_um)} for t in ts],
           'metal': metal, 'eps_lower': xs.eps_r, 'eps_upper': 1.0, 'gap_um': None, 'above': None}
    man = manifest(xs)
    if xs.metal_um > 0:
        metal_text = f'{xs.metal_um:g} µm thick'
    else:
        metal_text = 'zero-thickness sheets'
    out['settings'] = {'method': '2D finite elements (Palace)', 'order': xs.order,
                       'mesh_min_um': r(man['mesh']['min_um']), 'mesh_grow_um': r(man['mesh']['grow_um']),
                       'thickness_um': xs.substrate_um, 'vacuum_below_um': xs.vacuum_below_um,
                       'vacuum_above_um': r(man['domain']['vacuum_above_um']), 'ground_past_gaps_um': xs.ground_um,
                       'metal': metal_text, 'eps_r': xs.eps_r}
    return out


def solve(xs: CrossSection, use_cache: bool = True, np_: int | None = None, keep: Path | None = None) -> Result:
    """L, C and C0 of the cross-section, from the disk cache or two local Palace runs.

    Parameters
    ----------
    xs : CrossSection
        The cut.
    use_cache : bool, optional
        Read a cached result when there is one.
    np\\_ : int, optional
        MPI processes for Palace.
    keep : pathlib.Path, optional
        Keep the Palace run folders here instead of a temporary folder.

    Returns
    -------
    Result

    Raises
    ------
    ValueError
        When the cross-section is invalid (CrossSection.check).
    RuntimeError
        When a Palace run fails; the message names the cut and its cache key.
    """
    xs.check()
    xs_sorted = xs.sorted_traces()
    path = cache_dir() / f'{xs.key()}.json'
    if use_cache and path.is_file():
        data = json.loads(path.read_text())
        return Result(np.array(data['C']), np.array(data['C0']), np.array(data['L']), [t.x_um for t in xs_sorted],
                      cached=True)
    man = manifest(xs)
    if not keep:
        # In the app's temp folder: a run killed before its finally is swept by app_paths.clean_temp.
        app_paths.temp_dir().mkdir(parents=True, exist_ok=True)
    work = Path(keep) if keep else Path(tempfile.mkdtemp(prefix='xsec_', dir=app_paths.temp_dir()))
    try:
        c = _solve_once(man, xs.eps_r, work / 'substrate', np_)
        c0 = _solve_once(man, 1.0, work / 'vacuum', np_)
    except Exception as exc:
        # Name the cut and what failed: the mesher and Palace can say little about it.
        raise RuntimeError(f'the cross-section of {len(xs_sorted)} trace(s) at x = '
                           f'{", ".join(f"{t.x_um:g}" for t in xs_sorted)} um (cache key {xs.key()}) did not solve: '
                           f'{type(exc).__name__}: {exc}') from exc
    finally:
        if not keep:
            shutil.rmtree(work, ignore_errors=True)
    c, c0 = 0.5 * (c + c.T), 0.5 * (c0 + c0.T)
    L = constants.mu_0 * constants.epsilon_0 * np.linalg.inv(c0)
    path.write_text(json.dumps({'cross_section': {**asdict(xs), 'traces': [asdict(t) for t in xs_sorted]},
                                'C': c.tolist(), 'C0': c0.tolist(), 'L': L.tolist(), 'units': 'SI per meter'},
                               indent=1))
    return Result(c, c0, L, [t.x_um for t in xs_sorted])


def cpw_conformal(w_um: float, g_um: float, eps_r: float):
    """(C, C0) per meter of a thin CPW on an infinitely thick substrate with infinite ground, in closed form.

    Parameters
    ----------
    w_um, g_um : float
        Trace width and gap (um).
    eps_r : float
        Substrate permittivity.

    Returns
    -------
    tuple of float
        (C, C0) in F/m.
    """
    from scipy.special import ellipk

    k = w_um / (w_um + 2 * g_um)
    ratio = ellipk(k ** 2) / ellipk(1 - k ** 2)
    c0 = 4 * constants.epsilon_0 * ratio
    return c0 * (eps_r + 1) / 2, c0


__all__ = ['Trace', 'CrossSection', 'Result', 'solve', 'view', 'cpw_conformal', 'cache_dir', 'manifest']
