"""Fitting one resonance of a solved sweep: its frequency and quality factors (loaded Ql, coupling Qc, internal Qi).

The resonator model is for a notch port (hanger, ``|S21|`` dips) or a reflection port (S11). It includes the environment
of the measurement (amplitude a, phase alpha, cable delay tau) and the impedance mismatch phi of the diameter
correction method (DCM, Khalil et al., J. Appl. Phys. 111, 054510 (2012))::

    S(f) = a e^{i alpha} e^{-2 pi i f tau} [1 - k (Ql / |Qc|) e^{i phi} / (1 + 2 i Ql (f / fr - 1))],   k = 1 notch, 2 reflection
    1 / Qi = 1 / Ql - Re(1 / Qc) = 1 / Ql - cos(phi) / |Qc|

There are three ways to get the parameters.

* ``circle_fit`` follows Probst, Song, Bushev, Ustinov, Weides, "Efficient and robust analysis of complex scattering
  data under noise in microwave resonators", Rev. Sci. Instrum. 86, 024706 (2015), arXiv:1410.3365.
  The cable delay is the one that makes the data the best circle. An algebraic circle fit (Chernov
  and Lesort) has its center moved to the origin, the phase round it is fitted for fr and Ql, and the off-resonant
  point (a, alpha) is taken off. The normalized circle's diameter and tilt then give ``|Qc|`` and phi. It needs the
  complex data.
* ``magnitude_fit`` fits the same model's ``|S|^2`` to the magnitude alone, with no phase. The dip's depth and width give
  Ql and ``|Qc|``, and its asymmetry gives phi, including the sign, from which side is steeper. A linear baseline in
  ``|a|^2`` is the environment. The cable delay and alpha drop out of ``|S|``. It gives the same five numbers as the circle
  fit from a scalar measurement.
* ``conformal_map`` follows Chen, Perello, ..., Gao, "Efficient methods for extracting superconducting resonator loss
  in the single-photon regime", J. Appl. Phys. 137, 044401 (2025). With the environment, phi and ``|Qc|`` known (here
  from the circle fit), every sample maps on its own to w2 = (w e^{i phi} - cos phi) / ``|Qc|``, with w = 1 / (1 - z2).
  That is 1 / Qi + 2 i (f - fr) / fr, with no regression. 1/Qi is the mean of Re w2, each point being an estimate of
  it whose spread checks the model, and fr is where Im w2 crosses 0.

Frequencies are in Hz throughout, and `s` is the complex trace (S21 for a notch, S11 for a reflection).
"""
from __future__ import annotations

import math

import numpy as np
from scipy import optimize

from backend.services.schematic.common import SchematicError

KINDS = ('notch', 'reflection')

_EIGENVALUE_TOLERANCE = 1e-12  # relative; eigenvalues above -this x the largest count as non-negative
_TINY = 1e-30
_TINY_SQUARE = 1e-300
_DELAY_SEARCH_TURNS = 1.5     # the delay is searched over +- this many turns per span round the phase-slope guess
_UNEVEN_SPACING = 1e-3        # relative spread of the spacing above which a trace is resampled evenly
_MIN_RESAMPLE_POINTS = 401
_MAX_RESAMPLE_POINTS = 4001
_MIN_CIRCLE_POINTS = 10
_MIN_MAGNITUDE_POINTS = 8
_PHI_STARTS = (0.0, 0.4, -0.4, 1.0, -1.0)  # rad; the magnitude fit is started from each
_AMBIGUITY_MARGIN = 1.05      # a second solution this close in cost fits as well, within what the noise allows
_CONFORMAL_FALLBACK_POINTS = 21


def _k(kind: str) -> float:
    """The model's k: 1 for a notch, 2 for a reflection."""
    if kind not in KINDS:
        raise SchematicError('The resonator is "notch" (S21 dips) or "reflection" (S11)')
    if kind == 'notch':
        return 1.0
    return 2.0


def model(f, fr, ql, qc_abs, phi, a=1.0, alpha=0.0, tau=0.0, kind='notch'):
    """Return the resonator's S at `f` (Hz), as the module docstring gives it."""
    f = np.asarray(f, float)
    env = a * np.exp(1j * alpha) * np.exp(-2j * np.pi * f * tau)
    return env * (1 - _k(kind) * (ql / qc_abs) * np.exp(1j * phi) / (1 + 2j * ql * (f / fr - 1)))


def _q(ql, qc_abs, phi):
    """Qi from Ql, ``|Qc|`` and phi; infinite when 1/Qi is not positive."""
    inv = 1 / ql - math.cos(phi) / qc_abs
    if inv > 0:
        return 1 / inv
    return math.inf


# ------------------------------------------------------------------ the circle fit (Probst et al. 2015)

def fit_circle(z: np.ndarray) -> tuple[complex, float]:
    """Return the circle through the points `z` as (center, radius).

    This is the algebraic fit of Chernov and Lesort, as Probst et al. use it. It takes the moments of
    (``|z|^2``, x, y, 1) and the constraint matrix of Pratt's fit, and keeps the generalized eigenvector of the smallest
    non-negative eigenvalue.

    Raises
    ------
    SchematicError
        If the points make no circle or lie on a line.
    """
    x, y = z.real, z.imag
    zz = x * x + y * y
    moments = np.array([[np.dot(zz, zz), np.dot(zz, x), np.dot(zz, y), zz.sum()],
                        [np.dot(x, zz), np.dot(x, x), np.dot(x, y), x.sum()],
                        [np.dot(y, zz), np.dot(y, x), np.dot(y, y), y.sum()],
                        [zz.sum(), x.sum(), y.sum(), float(len(z))]])
    constraint = np.array([[0, 0, 0, -2], [0, 1, 0, 0], [0, 0, 1, 0], [-2, 0, 0, 0]], float)
    eigenvalues, eigenvectors = np.linalg.eig(np.linalg.solve(constraint, moments))
    eigenvalues = np.real(eigenvalues)
    floor = -_EIGENVALUE_TOLERANCE * abs(eigenvalues).max()
    order = [i for i in np.argsort(eigenvalues) if eigenvalues[i] > floor]
    if not order:
        raise SchematicError('The points make no circle')
    A, B, C, D = np.real(eigenvectors[:, order[0]])
    if abs(A) < _TINY:
        raise SchematicError('The points lie on a line, not a circle')
    xc, yc = -B / (2 * A), -C / (2 * A)
    r = math.sqrt(max(xc * xc + yc * yc - D / A, 0.0))
    return complex(xc, yc), r


def _circle_residual(z) -> float:
    """How far the points `z` are from their fitted circle, relative to its radius squared."""
    center, r = fit_circle(z)
    return float(np.sum((np.abs(z - center) - r) ** 2)) / max(r * r, _TINY_SQUARE)


def fit_delay(f: np.ndarray, z: np.ndarray, grid: int = 301) -> float:
    """Return the cable delay tau (s) that makes z e^{2 pi i f tau} the best circle.

    Probst et al. remove it before the circle fit.

    Notes
    -----
    The slope of the phase over the whole span is a first guess, off by at most a turn of the resonance over the
    span (1 / span). The circle residual against tau has side minima, so it is searched on a grid over +-1.5 / span
    round the guess, and the best grid point is refined. This is done on the trace resampled evenly over its span,
    because a sweep refined round the line, densest at its dip, would weight the slope and the residual by where the
    points are.
    """
    if len(f) > 2 and np.ptp(np.diff(f)) > _UNEVEN_SPACING * np.mean(np.diff(f)):
        f_even = np.linspace(f[0], f[-1], min(max(len(f), _MIN_RESAMPLE_POINTS), _MAX_RESAMPLE_POINTS))
        z = np.interp(f_even, f, z.real) + 1j * np.interp(f_even, f, z.imag)
        f = f_even
    phase = np.unwrap(np.angle(z))
    tau0 = -np.polyfit(f, phase, 1)[0] / (2 * np.pi)
    span = f[-1] - f[0]
    if span <= 0:
        return float(tau0)

    def residual(tau):
        return _circle_residual(z * np.exp(2j * np.pi * f * tau))

    taus = tau0 + np.linspace(-_DELAY_SEARCH_TURNS, _DELAY_SEARCH_TURNS, grid) / span
    residuals = []
    for tau in taus:
        try:
            residuals.append(residual(tau))
        except SchematicError:
            residuals.append(np.inf)
    k = int(np.argmin(residuals))
    step = taus[1] - taus[0]
    sol = optimize.minimize_scalar(residual, bounds=(taus[k] - step, taus[k] + step),
                                   method='bounded', options={'xatol': step * 1e-6})
    if sol.fun <= residuals[k]:
        return float(sol.x)
    return float(taus[k])


def fit_phase(f: np.ndarray, zc: np.ndarray, fr0: float, ql0: float) -> tuple[float, float, float]:
    """Return (theta0, Ql, fr) of the phase round the circle's center.

    `zc` are the points with the circle's center moved to the origin, and the phase is fitted as
    theta(f) = theta0 + 2 arctan(2 Ql (1 - f / fr)), starting from three branches of theta0.

    Raises
    ------
    SchematicError
        If no start converges.
    """
    theta = np.unwrap(np.angle(zc))

    def residual(p):
        theta0, ql, fr = p
        return theta - (theta0 + 2 * np.arctan(2 * ql * (1 - f / fr)))

    k = int(np.argmin(np.abs(f - fr0)))
    best = None
    for theta_start in (theta[k], theta[k] + np.pi, theta[k] - np.pi):
        try:
            sol = optimize.least_squares(residual, [theta_start, ql0, fr0], x_scale=[1, ql0, fr0 / ql0], method='lm')
        except ValueError:
            continue
        if best is None or sol.cost < best.cost:
            best = sol
    if best is None:
        raise SchematicError('The phase round the circle could not be fitted')
    theta0, ql, fr = best.x
    return float(theta0), float(abs(ql)), float(fr)


def _first_guess(f, s):
    """fr where ``|S|`` is furthest from its median (the dip or the peak), and Ql from the width of that feature."""
    mag = np.abs(s)
    deviation = np.abs(mag - np.median(mag))
    k = int(np.argmax(deviation))
    half = deviation[k] / 2
    lo, hi = k, k
    while lo > 0 and deviation[lo] > half:
        lo -= 1
    while hi < len(f) - 1 and deviation[hi] > half:
        hi += 1
    width = max(f[hi] - f[lo], (f[-1] - f[0]) / max(len(f), 2))
    return float(f[k]), float(f[k] / width)


def circle_fit(f, s, kind: str = 'notch', tau: float | None = None) -> dict:
    """Fit the complex trace `s` at `f` (Hz) with Probst et al.'s circle fit.

    Parameters
    ----------
    f, s : array_like
        Frequencies (Hz) and the complex trace.
    kind : str
        'notch' or 'reflection'.
    tau : float, optional
        The cable delay (s) if known. It is fitted when not given.

    Returns
    -------
    dict
        The fitted parameters (see ``_result``) with their ``errors``, the normalized ``circle`` and the
        ``normalized`` trace.

    Raises
    ------
    SchematicError
        If there are fewer than 10 points, the kind is unknown, or a fit step fails.
    """
    f = np.asarray(f, float)
    s = np.asarray(s, complex)
    if len(f) < _MIN_CIRCLE_POINTS:
        raise SchematicError('A circle fit needs at least 10 points round the resonance')
    k = _k(kind)
    if tau is None:
        tau = fit_delay(f, s)
    else:
        tau = float(tau)
    z = s * np.exp(2j * np.pi * f * tau)
    fr0, ql0 = _first_guess(f, z)
    zc, r = fit_circle(z)
    theta0, ql, fr = fit_phase(f, z - zc, fr0, ql0)
    beta = theta0 + np.pi  # the off-resonant point, opposite the resonance on the circle
    off_resonant = zc + r * np.exp(1j * beta)
    a, alpha = abs(off_resonant), float(np.angle(off_resonant))
    z_normalized = z / off_resonant
    center_normalized, r_normalized = zc / off_resonant, r / a
    phi = -math.asin(max(-1.0, min(1.0, center_normalized.imag / r_normalized)))
    # For a notch the diameter 2 rn is Ql / |Qc|; for a reflection it is 2 Ql / |Qc|.
    qc_abs = ql / (2 * r_normalized) * k
    result = _result(f, s, fr, ql, qc_abs, phi, a, alpha, tau, kind, 'circle')
    result['errors'] = _complex_errors(f, s, [fr, ql, qc_abs, phi, a, alpha, tau], kind)
    result['circle'] = {'center_re': float(center_normalized.real), 'center_im': float(center_normalized.imag),
                        'radius': float(r_normalized)}
    result['normalized'] = {'re': z_normalized.real.tolist(), 'im': z_normalized.imag.tolist()}
    return result


# ------------------------------------------------------------------ the magnitude fit

def _magnitude_shape(p, f):
    """The model's ``|S|^2`` with a linear background, for parameters (fr, Ql, x, phi, ``|a|^2``, slope)."""
    fr, ql, x, phi, a2, slope = p
    response = 1 - x * np.exp(1j * phi) / (1 + 2j * ql * (f / fr - 1))
    return a2 * (1 + slope * (f - fr) / fr) * np.abs(response) ** 2


def magnitude_fit(f, s_or_mag, kind: str = 'notch') -> dict:
    """Fit the model's ``|S|^2`` to the magnitude alone.

    A complex `s_or_mag` is reduced to its magnitude. The fit gives fr, Ql, ``|Qc|``, phi, and a background
    ``|a|^2`` (1 + slope (f - fr) / fr). It is fitted as x = k Ql / ``|Qc|``, the dip's depth, by least squares in ``|S|^2``,
    started from the dip's position, width and depth and from a few values of phi, since its sign comes from the
    asymmetry.

    Raises
    ------
    SchematicError
        If there are fewer than 8 points, the kind is unknown, or no start converges.

    Notes
    -----
    A reflection's ``|S11|`` cannot tell an under-coupled resonator (x < 1) from an over-coupled one (x > 1), since
    ``|1 - x|`` is the same for x = 1 -+ d. It is fitted both ways, and when both fit as well, both are given
    (``ambiguous``, ``alternative``). The phase, or knowing which side of critical coupling it is on, decides. A notch
    has no such pair, since its dip is 1 - Ql/Qc.
    """
    f = np.asarray(f, float)
    m = np.abs(np.asarray(s_or_mag))
    if len(f) < _MIN_MAGNITUDE_POINTS:
        raise SchematicError('A magnitude fit needs at least 8 points round the resonance')
    k = _k(kind)
    p2 = m ** 2
    fr0, ql0 = _first_guess(f, m)
    edge = max(2, len(f) // 10)
    base = float(np.median(np.r_[p2[:edge], p2[-edge:]]))
    scale = max(base, _TINY_SQUARE)
    if base > 0:
        smin = math.sqrt(max(0.0, min(1.0, float(np.min(p2)) / base)))
    else:
        smin = 0.5

    def residual(p):
        return (_magnitude_shape(p, f) - p2) / scale

    # (start, lower bound, upper bound) of x on each side of critical coupling.
    if kind == 'notch':
        sides = [(1 - smin, 1e-6, 10.0)]
    else:
        sides = [(1 - smin, 1e-6, 1.0), (1 + smin, 1.0, 100.0)]
    found = []
    for x0, xlo, xhi in sides:
        best = None
        for phi0 in _PHI_STARTS:
            start = [fr0, ql0, min(max(x0, xlo * 1.001 + 1e-6), xhi * 0.999), phi0, base, 0.0]
            lo = [f[0], 1.0, xlo, -math.pi / 2 + 1e-6, 0.0, -np.inf]
            hi = [f[-1], np.inf, xhi, math.pi / 2 - 1e-6, np.inf, np.inf]
            try:
                sol = optimize.least_squares(residual, start, bounds=(lo, hi),
                                             x_scale=[fr0 / ql0, ql0, 0.1, 0.1, base or 1, 1.0],
                                             ftol=1e-14, xtol=1e-14, gtol=1e-14, max_nfev=2000)
            except ValueError:
                continue
            if best is None or sol.cost < best.cost:
                best = sol
        if best is not None:
            found.append(best)
    if not found:
        raise SchematicError('The magnitude could not be fitted')
    found.sort(key=lambda sol: sol.cost)
    best = found[0]
    fr, ql, x, phi, a2, slope = best.x
    qc_abs = k * ql / x
    result = _result(f, None, fr, ql, qc_abs, phi, math.sqrt(max(a2, 0)), None, None, kind, 'magnitude')
    result['background_slope'] = float(slope)
    errors = _errors(best, len(f))
    if errors is not None:
        named = {'fr': errors[0], 'ql': errors[1], 'phi': errors[3]}
        # Propagated through |Qc| = k Ql / x.
        named['qc'] = float(qc_abs * math.sqrt((errors[1] / ql) ** 2 + (errors[2] / x) ** 2))
        result['errors'] = {**named, 'qi': _qi_error(ql, qc_abs, phi, named)}
    result['rms_residual'] = float(np.sqrt(np.mean((best.fun * scale) ** 2)) / scale)
    result['fit_mag'] = np.sqrt(np.maximum(_magnitude_shape(best.x, f), 0)).tolist()
    if kind == 'reflection':
        result['overcoupled'] = bool(x > 1)
        if len(found) > 1:
            other = found[1]
            if other.cost <= best.cost * _AMBIGUITY_MARGIN + _TINY:
                qc_other = k * other.x[1] / other.x[2]
                result['ambiguous'] = True
                result['alternative'] = {'fr': float(other.x[0]), 'ql': float(other.x[1]), 'qc': float(qc_other),
                                         'phi': float(other.x[3]), 'qi': float(_q(other.x[1], qc_other, other.x[3])),
                                         'overcoupled': bool(other.x[2] > 1)}
    return result


def _complex_errors(f, s, p, kind):
    """One-sigma errors of fr, Ql, ``|Qc|``, phi and Qi for the circle fit, which gives none of its own.

    They come from the full complex model's Jacobian at the fitted parameters and the residual's variance.
    """
    scale = np.array([p[0] / p[1], p[1], p[2], 0.1, p[4] or 1, 0.1, 1e-9])

    def residual(q):
        fitted = model(f, *(q * scale), kind=kind)
        difference = fitted - s
        return np.r_[difference.real, difference.imag]

    q0 = np.array(p, float) / scale
    try:
        sol = optimize.least_squares(residual, q0, method='lm', max_nfev=1)
        scaled_errors = _errors(sol, 2 * len(f))
    except (ValueError, np.linalg.LinAlgError):
        return None
    if scaled_errors is None:
        return None
    errors = [v * sc for v, sc in zip(scaled_errors, scale)]
    named = dict(zip(('fr', 'ql', 'qc', 'phi'), errors[:4]))
    named['qi'] = _qi_error(p[1], p[2], p[3], named)
    named['tau'] = errors[6]
    return named


def _errors(sol, n):
    """One-sigma errors of a least-squares solution, from its Jacobian and residual variance."""
    jacobian = sol.jac
    dof = max(1, n - jacobian.shape[1])
    try:
        cov = np.linalg.pinv(jacobian.T @ jacobian) * (2 * sol.cost / dof)
    except np.linalg.LinAlgError:
        return None
    return [float(math.sqrt(v)) if v >= 0 else math.nan for v in np.diag(cov)]


def _qi_error(ql, qc, phi, e):
    """Propagated error of Qi = 1 / (1/Ql - cos(phi)/``|Qc|``), with the errors taken as independent."""
    qi = _q(ql, qc, phi)
    if not math.isfinite(qi):
        return math.nan
    d_ql = qi ** 2 / ql ** 2
    d_qc = qi ** 2 * math.cos(phi) / qc ** 2
    d_phi = qi ** 2 * math.sin(phi) / qc
    return float(math.sqrt((d_ql * e['ql']) ** 2 + (d_qc * e['qc']) ** 2 + (d_phi * e['phi']) ** 2))


# ------------------------------------------------------------------ the conformal map (Chen et al. 2025)

def _conformal_samples(f: np.ndarray, ref: dict, span_kappas: float) -> np.ndarray:
    """Boolean mask of the samples within `span_kappas` linewidths of fr, or the 21 nearest when fewer than 3 are."""
    near = np.abs(f - ref['fr']) <= span_kappas * ref['fr'] / ref['ql']
    if near.sum() < 3:
        nearest = np.argsort(np.abs(f - ref['fr']))[:min(len(f), _CONFORMAL_FALLBACK_POINTS)]
        near = np.isin(np.arange(len(f)), nearest)
    return near


def conformal_map(f, s, kind: str = 'notch', ref: dict | None = None, span_kappas: float = 1.0) -> dict:
    """Map each sample on its own to w2 = 1/Qi + 2i (f - fr)/fr.

    Parameters
    ----------
    f, s : array_like
        Frequencies (Hz) and the complex trace.
    kind : str
        'notch' or 'reflection'.
    ref : dict, optional
        A circle fit's result, giving the environment (a, alpha, tau), phi and ``|Qc|``. One is made when not given.
        Chen et al. take them from a fit at high power.
    span_kappas : float
        Samples within this many linewidths of fr are used.

    Returns
    -------
    dict
        fr, Qi, 1/Qi with its spread and error, Ql, and the mapped points.

    Notes
    -----
    1/Qi is the mean of Re w2 over the samples used. Each is an estimate of it, and their spread checks the model. fr
    is where a line through Im w2 crosses 0.
    """
    f = np.asarray(f, float)
    s = np.asarray(s, complex)
    k = _k(kind)
    if not ref:
        ref = circle_fit(f, s, kind)
    a, alpha, tau, phi, qc = ref['a'], ref['alpha'], ref['tau'], ref['phi'], ref['qc']
    z2 = s * np.exp(2j * np.pi * f * tau) / (a * np.exp(1j * alpha))
    with np.errstate(all='ignore'):
        w = k / (1 - z2)  # for a reflection, (1 - z2) / 2 is the notch's
        w2 = (w * np.exp(1j * phi) - math.cos(phi)) / qc
    near = _conformal_samples(f, ref, span_kappas)
    count = near.sum()
    re = w2.real[near]
    inv_qi = float(np.mean(re))
    if count > 1:
        sd = float(np.std(re, ddof=1))
        inv_qi_err = sd / math.sqrt(count)
    else:
        sd = math.nan
        inv_qi_err = math.nan
    slope, intercept = np.polyfit(f[near], w2.imag[near], 1)
    if slope:
        fr = float(-intercept / slope)
    else:
        fr = ref['fr']
    if inv_qi > 0:
        qi = 1 / inv_qi
    else:
        qi = math.inf
    if inv_qi + math.cos(phi) / qc > 0:
        ql = 1 / (inv_qi + math.cos(phi) / qc)
    else:
        ql = math.inf
    return {
        'method': 'conformal', 'kind': kind, 'fr': fr, 'qi': qi, 'inv_qi': inv_qi,
        'inv_qi_std': sd, 'inv_qi_err': inv_qi_err,
        'points': int(count), 'qc': qc, 'phi': phi, 'ql': ql,
        'w2_re': w2.real.tolist(), 'w2_im': w2.imag.tolist(), 'used': near.tolist(),
        'ref': {key: ref[key] for key in ('fr', 'ql', 'qc', 'phi', 'a', 'alpha', 'tau')},
    }


# ------------------------------------------------------------------ shared

def _result(f, s, fr, ql, qc_abs, phi, a, alpha, tau, kind, method) -> dict:
    """The fitted parameters as the results give them, with the fitted trace when the complex data `s` is given."""
    qi = _q(ql, qc_abs, phi)
    if math.cos(phi):
        qc_real = float(qc_abs / math.cos(phi))
    else:
        qc_real = math.inf
    result = {'method': method, 'kind': kind, 'fr': float(fr), 'ql': float(ql), 'qc': float(qc_abs),
              'phi': float(phi), 'qc_real': qc_real, 'qi': float(qi), 'kappa': float(fr / ql), 'a': float(a)}
    if alpha is not None:
        result.update(alpha=float(alpha), tau=float(tau))
    if s is not None:
        fitted = model(f, fr, ql, qc_abs, phi, a, alpha, tau, kind)
        result['fit_re'] = fitted.real.tolist()
        result['fit_im'] = fitted.imag.tolist()
        result['rms_residual'] = float(np.sqrt(np.mean(np.abs(fitted - s) ** 2)) / max(a, _TINY_SQUARE))
    return result


def fit(f, s, method: str = 'circle', kind: str = 'notch', center: float | None = None, width: float | None = None) -> dict:
    """Fit one resonance with `method` ('circle', 'magnitude' or 'conformal').

    Only the samples within `width` / 2 of `center` (a window `width` Hz wide) are used, or all of them when either is not given.

    Raises
    ------
    SchematicError
        If the method is unknown or the fit fails.
    """
    f = np.asarray(f, float)
    s = np.asarray(s, complex)
    if center is not None and width:
        keep = np.abs(f - center) <= width / 2
        f, s = f[keep], s[keep]
    order = np.argsort(f)
    f, s = f[order], s[order]
    if method == 'circle':
        return circle_fit(f, s, kind)
    if method == 'magnitude':
        return magnitude_fit(f, s, kind)
    if method == 'conformal':
        return conformal_map(f, s, kind)
    raise SchematicError('The fit is "circle", "magnitude" or "conformal"')
