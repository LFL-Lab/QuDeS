"""Non-uniform sweeps for the scikit-rf engine: refinement windows and the auto-refine pass.

A sweep is the even or logarithmic grid of its start, stop and points (or spacing), plus its refinement windows. Each
window is a dense stretch ``{center (GHz), span (MHz), points}``. They are all merged into one sorted set of
frequencies. Every frequency is solved on its own, so the points need not be evenly spaced. A window is always part of
the sweep it is in.

Auto-refine, the sweep's mode 'auto', first solves the sweep as it is. Each resonance found in it (``resonances()``)
then gets a Lorentzian-spaced window, ``kappas`` linewidths wide (the sweep's ``refine_width``, AUTO_KAPPAS by
default) and ``step_hz`` apart at the line (its ``refine_step``). Only those new frequencies are solved and merged in.
Without a step the window has AUTO_POINTS points instead. A line that a pass does not resolve is only known to lie
within one spacing. Its window is UNRESOLVED_SPAN spacings wide with AUTO_POINTS points, 250 times finer, and once a
pass resolves it the next pass puts the ``kappas`` window round it. A line 100 times narrower than the coarse spacing needs three passes, and one
10000 times narrower needs four (MAX_PASSES). A line already covered finely enough gets no window.

A resonance is where S changes fastest with frequency. The "speed" ``|dS/df|``, taken over all S-parameters together,
peaks there, and for a Lorentzian line its full width at half maximum is the linewidth kappa. A peak only a sample or
two wide is not resolved. Its kappa is then an upper bound, twice the spacing there, and its window is wide enough to
find it. A resonance much narrower than the spacing can fall between two points and not be seen at all, so the coarse
sweep has to be fine enough to show each line, or a manual window has to be put where it is.
"""
from __future__ import annotations

import math
from typing import Any

import numpy as np

from backend.services.schematic.common import SchematicError
from backend.services.schematic.units import QuantityError, parse_quantity

MODES = ('single', 'auto')
# An auto window spans this many linewidths: +-10 kappa holds the whole Lorentzian and background for a circle fit.
AUTO_KAPPAS = 20
AUTO_POINTS = 1001  # points in an auto window when no spacing is given, and in a window that looks for a line
# Auto-refine passes: the sweep, then windows until every line it shows is resolved and covered at the window's own spacing at the line.
MAX_PASSES = 4
UNRESOLVED_SPAN = 4  # a line not resolved yet gets a window of this many spacings, since f0 is known to within one
AUTO_MAX = 40  # at most this many auto windows, for the strongest resonances
CONTRAST = 8.0  # a resonance's speed peak stands this many times above the sweep's median speed
MERGE_HZ = 1e-3  # frequencies closer than this are one


SHAPES = ('even', 'lorentzian')
# The dip polish puts this many points across a spacing either side of the deepest sample, 10 times finer.
DIP_POINTS = 21
DIP_ROUNDS = 5  # at most this many polish rounds
DIP_SETTLED_DB = 0.1  # a dip whose depth changes less than this in a round is settled
DIP_FINEST_HZ = 0.1  # and none is polished finer than this

_MIN_PEAK_SAMPLES = 3     # a speed peak this many samples wide or more is resolved
_MIN_SWEEP_POINTS = 5     # fewer points than this show no resonances
_TINY_SPEED = 1e-30       # background speed used when the sweep's speed is zero everywhere
_SPAN_SHRINK = 0.99       # a window that would reach 0 Hz is shrunk to this fraction of twice its center


def lorentzian_points(center: float, span: float, kappa: float, n: int) -> np.ndarray:
    """Return `n` frequencies over center +- span / 2, spaced as a Lorentzian of linewidth `kappa` turns there.

    Notes
    -----
    The points are f = center + (kappa / 2) tan(theta) with theta evenly spaced. They are densest at the line, with
    spacing kappa / 2 * dtheta, thin out as 1 / (1 + (2 delta / kappa)^2) away from it, and lie evenly round the
    resonance circle.
    """
    theta_max = math.atan(span / kappa)  # (span / 2) / (kappa / 2)
    return center + kappa / 2 * np.tan(np.linspace(-theta_max, theta_max, n))


def lorentzian_count(span: float, kappa: float, step: float) -> int:
    """Return the points of a Lorentzian-spaced window whose spacing at the line is `step` or finer."""
    return int(math.ceil(2 * math.atan(span / kappa) * kappa / 2 / step)) + 1


def spacing_at(w: np.ndarray, f: float) -> float:
    """Return the spacing of the sorted frequencies `w` at `f`."""
    k = int(np.clip(np.searchsorted(w, f), 1, len(w) - 1))
    return float(w[k] - w[k - 1])


def windows_of(raw: Any) -> list[dict]:
    """Return the sweep's refinement windows as stored, checked for shape only.

    The windows are ``[{center, span, points[, shape, kappa]}]`` with text values. A window's points are 'even', the
    default, or 'lorentzian': spaced as a line of linewidth `kappa` (MHz) at its center turns (``lorentzian_points``).

    Raises
    ------
    SchematicError
        If `raw` is not a list of objects, or a window's shape is unknown.
    """
    if raw in (None, ''):
        return []
    if not isinstance(raw, list):
        raise SchematicError('The refinement windows must be a list')
    windows = []
    for k, stored in enumerate(raw):
        if not isinstance(stored, dict):
            raise SchematicError(f'Refinement window {k + 1} must be an object {{center, span, points}}')
        window = {key: str(stored.get(key, '')).strip() for key in ('center', 'span', 'points')}
        shape = str(stored.get('shape') or 'even').strip()
        if shape not in SHAPES:
            raise SchematicError(f'Refinement window {k + 1}: its points are "even" or "lorentzian"')
        if shape == 'lorentzian':
            window.update(shape=shape, kappa=str(stored.get('kappa', '')).strip())
        windows.append(window)
    return windows


def window_freqs(windows: list[dict]) -> list[np.ndarray]:
    """Return the frequencies (Hz) of each window.

    Raises
    ------
    SchematicError
        If a value does not parse, a window has no span or fewer than 2 points, reaches below 0 Hz, or is Lorentzian
        without a positive linewidth.
    """
    freqs = []
    for k, window in enumerate(windows):
        label = f'Refinement window {k + 1}'
        try:
            center = parse_quantity(window['center'], 'GHz', f'{label} center')
            span = parse_quantity(window['span'], 'MHz', f'{label} span')
            n = int(parse_quantity(window['points'], '', f'{label} points'))
        except QuantityError as exc:
            raise SchematicError(str(exc)) from None
        if not (span > 0 and n >= 2):
            raise SchematicError(f'{label} needs a span above 0 and at least 2 points')
        if center - span / 2 <= 0:
            raise SchematicError(f'{label} reaches below 0 Hz')
        if window.get('shape') != 'lorentzian':
            freqs.append(np.linspace(center - span / 2, center + span / 2, n))
            continue
        try:
            kappa = parse_quantity(window.get('kappa', ''), 'MHz', f'{label} linewidth')
        except QuantityError as exc:
            raise SchematicError(str(exc)) from None
        if not kappa > 0:
            raise SchematicError(f'{label} needs a linewidth above 0 for Lorentzian spacing')
        freqs.append(lorentzian_points(center, span, kappa, n))
    return freqs


def merged(*parts: np.ndarray) -> np.ndarray:
    """Return one sorted set of frequencies (Hz) from `parts`, with points closer than MERGE_HZ taken once."""
    f = np.sort(np.concatenate([np.asarray(p, dtype=float) for p in parts if len(p)]))
    if len(f) < 2:
        return f
    keep = np.concatenate([[True], np.diff(f) > MERGE_HZ])
    return f[keep]


def _background_speed(speed: np.ndarray, df: np.ndarray) -> float:
    """The median speed over frequency, each step weighted by its width.

    It is taken over frequency rather than over samples because a refined sweep has most of its samples on its lines.
    """
    order = np.argsort(speed)
    cumulative = np.cumsum(df[order])
    floor = float(speed[order][np.searchsorted(cumulative, cumulative[-1] / 2)])
    if np.isfinite(floor) and floor > 0:
        return floor
    floor = float(np.mean(speed))
    if not floor:
        floor = _TINY_SPEED
    return floor


def _is_peak(speed: np.ndarray, i: int, threshold: float) -> bool:
    """Whether sample `i` is a local maximum of `speed` above `threshold`."""
    value = speed[i]
    if not value > threshold:
        return False
    if i > 0 and not value >= speed[i - 1]:
        return False
    if i < len(speed) - 1 and not value > speed[i + 1]:
        return False
    return True


def _half_crossing(speed: np.ndarray, midpoints: np.ndarray, half: float, inside: int, outside: int) -> float:
    """Where the speed crosses `half`, between samples `inside` and `outside`, interpolated linearly."""
    if outside < 0 or outside >= len(speed):
        return midpoints[inside]
    if speed[inside] != speed[outside]:
        t = (speed[inside] - half) / (speed[inside] - speed[outside])
    else:
        t = 0.5
    return midpoints[inside] + t * (midpoints[outside] - midpoints[inside])


def _peak_resonance(speed: np.ndarray, midpoints: np.ndarray, df: np.ndarray, i: int, floor: float) -> dict:
    """The resonance of the speed peak at sample `i`: its f0, kappa, whether it is resolved, strength and spacing."""
    peak = speed[i]
    half = peak / 2
    lo = i
    while lo > 0 and speed[lo - 1] > half:
        lo -= 1
    hi = i
    while hi < len(speed) - 1 and speed[hi + 1] > half:
        hi += 1

    width = (_half_crossing(speed, midpoints, half, hi, hi + 1)
             - _half_crossing(speed, midpoints, half, lo, lo - 1))
    resolved = hi - lo + 1 >= _MIN_PEAK_SAMPLES
    local = df[max(i - 1, 0):i + 2].max()
    if resolved and width > 0:
        kappa = width
    else:
        kappa = 2 * local

    # The peak lies between its samples, at the top of a parabola through the three around it.
    f0 = midpoints[i]
    if 0 < i < len(speed) - 1:
        a, b, c = speed[i - 1], speed[i], speed[i + 1]
        den = a - 2 * b + c
        if den < 0:
            f0 = midpoints[i] + 0.5 * (a - c) / den * (midpoints[i + 1] - midpoints[i - 1]) / 2
    return {'f0': float(f0), 'kappa': float(kappa), 'resolved': bool(resolved), 'strength': float(peak / floor),
            'spacing': float(local)}


def resonances(f: np.ndarray, s: np.ndarray, max_count: int = AUTO_MAX) -> list[dict]:
    """Return the resonances of a solved sweep, the strongest first.

    Parameters
    ----------
    f : ndarray
        Frequencies (Hz).
    s : ndarray
        S-parameters, shape (points, n, n).
    max_count : int
        At most this many resonances.

    Returns
    -------
    list of dict
        ``{f0 (Hz), kappa (Hz), resolved, strength, spacing (Hz)}`` for each line. A peak inside another, stronger
        one's linewidth is the same resonance and is dropped.
    """
    if len(f) < _MIN_SWEEP_POINTS:
        return []
    ds = np.diff(s, axis=0).reshape(len(f) - 1, -1)
    df = np.diff(f)
    speed = np.sqrt((np.abs(ds) ** 2).sum(axis=1)) / df  # per Hz, between samples
    midpoints = (f[1:] + f[:-1]) / 2
    floor = _background_speed(speed, df)

    found = []
    for i in range(len(speed)):
        if _is_peak(speed, i, CONTRAST * floor):
            found.append(_peak_resonance(speed, midpoints, df, i, floor))
    found.sort(key=lambda r: -r['strength'])

    kept: list[dict] = []
    for candidate in found:
        if all(abs(candidate['f0'] - k['f0']) > max(k['kappa'], candidate['kappa']) for k in kept):
            kept.append(candidate)
        if len(kept) >= max_count:
            break
    return kept


def _is_covered(covered: list[np.ndarray], f0: float, span: float, at_line: float) -> bool:
    """Whether a solved window already spans half of `span` round `f0` at a spacing of at most twice `at_line`."""
    for w in covered:
        if len(w) > 1 and w[0] <= f0 - span / 4 and w[-1] >= f0 + span / 4 and spacing_at(w, f0) <= 2 * at_line:
            return True
    return False


def auto_windows(found: list[dict], covered: list[np.ndarray], step_hz: float | None = None,
                 kappas: float = AUTO_KAPPAS) -> list[dict]:
    """Return a window round each resonance, as ``{center, span, points[, shape, kappa]}`` text plus ``kappa_mhz``.

    Parameters
    ----------
    found : list of dict
        Resonances from ``resonances``.
    covered : list of ndarray
        Frequencies (Hz) of the windows already solved.
    step_hz : float, optional
        Spacing (Hz) at the line of a resolved line's window. AUTO_POINTS points are used when it is not given.
    kappas : float
        Width of a resolved line's window, in linewidths.

    Notes
    -----
    A resolved line's window is `kappas` linewidths wide and Lorentzian-spaced, so the dip is sampled as finely as
    asked and the rest of the line with what it needs. A line not resolved yet gets UNRESOLVED_SPAN spacings with
    AUTO_POINTS points, evenly, to find it rather than to fit it. A line a window already covers gets none, so a kappa
    estimated a little differently does not ask for the same window again.
    """
    windows = []
    for r in found:
        if r['resolved']:
            span = kappas * r['kappa']
            if step_hz:
                points = lorentzian_count(span, r['kappa'], step_hz)
                at_line = step_hz
            else:
                points = AUTO_POINTS
                at_line = r['kappa'] / 2 * 2 * math.atan(span / r['kappa']) / (points - 1)
        else:
            span = UNRESOLVED_SPAN * r.get('spacing', r['kappa'] / 2)
            points = AUTO_POINTS
            at_line = span / (points - 1)
        if _is_covered(covered, r['f0'], span, at_line):
            continue
        if r['f0'] - span / 2 <= 0:
            span = 2 * r['f0'] * _SPAN_SHRINK
        window = {'center': _g(r['f0'] / 1e9), 'span': _g(span / 1e6), 'points': str(points)}
        if r['resolved']:
            window.update(shape='lorentzian', kappa=_g(r['kappa'] / 1e6))
        windows.append({**window, 'kappa_mhz': r['kappa'] / 1e6, 'resolved': r['resolved']})
    return windows


def dip_trace(s: np.ndarray) -> np.ndarray:
    """Return ``|S21|``, or ``|S11|`` for one port: the trace in which a line makes its dip."""
    if s.shape[1] > 1:
        return np.abs(s[:, 1, 0])
    return np.abs(s[:, 0, 0])


def dips(f: np.ndarray, s: np.ndarray, found: list[dict]) -> list[dict]:
    """Return the bottom of each resolved line's dip, the deepest sample within a linewidth of it.

    Each is ``{f (Hz), db, k (its index), spacing (Hz, to its neighbors)}``, or None for a line with no dip sampled
    round it.
    """
    trace = dip_trace(s)
    bottoms = []
    for r in found:
        if r['resolved']:
            near = np.nonzero(np.abs(f - r['f0']) <= r['kappa'])[0]
        else:
            near = []
        if len(near) < 3:
            bottoms.append(None)
            continue
        k = int(near[np.argmin(trace[near])])
        if k == 0 or k == len(f) - 1:
            bottoms.append(None)
            continue
        with np.errstate(divide='ignore'):
            if trace[k] > 0:
                db = float(20 * np.log10(trace[k]))
            else:
                db = -math.inf
        bottoms.append({'f': float(f[k]), 'db': db, 'k': k, 'spacing': float(max(f[k + 1] - f[k], f[k] - f[k - 1]))})
    return bottoms


def dip_points(f: np.ndarray, s: np.ndarray, found: list[dict], settled: set[int] = frozenset()) -> np.ndarray:
    """Return the frequencies (Hz) of one round of the dip polish.

    Each resolved line not in `settled` (indices into `found`) gets DIP_POINTS frequencies across a spacing either
    side of the deepest sample of its dip, pinning the bottom to a tenth of the spacing there. A dip already
    DIP_FINEST_HZ fine gets none.
    """
    rounds = []
    for i, dip in enumerate(dips(f, s, found)):
        if dip is None or i in settled or dip['spacing'] <= DIP_FINEST_HZ:
            continue
        k = dip['k']
        rounds.append(np.linspace(f[k - 1], f[k + 1], DIP_POINTS))
    if rounds:
        return np.concatenate(rounds)
    return np.array([])


def _g(v: float) -> str:
    """A number as text to 12 significant digits, which puts a center to well under 1 Hz."""
    if math.isfinite(v):
        return f'{v:.12g}'
    return ''
