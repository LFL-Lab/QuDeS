"""Analytic surface participation of a thin-metal CPW or a pair of coplanar pads, by conformal mapping.

The metal is a zero-thickness sheet on the top surface of a substrate (permittivity eps_s) much thicker than the line,
with vacuum above. A CPW's ground is infinitely wide; a pad pair has no ground. With the metal edges at ``|x|`` = a and
``|x|`` = b on the surface (y = 0), the quasi-static field on the surface is, on both sides of it::

    |E(x)| = E0 / sqrt(|(x² - a²)(x² - b²)|)

It is normal to the surface on the metal and along it in the gaps, since the potential is the same function above and
below. With k = a/b and k'² = 1 - k², and normalized so that the slot integral of E is V:

- a CPW (a = w/2, b = w/2 + g, center at V, ground at 0) has E0 = V b / K(k');
- pads (a = s/2, b = s/2 + w, the two pads at +-V/2) have E0 = V b / (2 K(k)).

The stored energy per unit length is C V² / 2 with the textbook C = 2 eps0 (eps_s + 1) K(k)/K(k') for the CPW and
C = eps0 (eps_s + 1)/2 K(k')/K(k) for the pads.

A layer of thickness t and permittivity eps_i at an interface holds, per unit length (Wenner et al. 2011, Wang et al.
2015; the same forms Palace uses)::

    MA (metal top, vacuum side)       U = eps0 t / (2 eps_i) * int_metal E²      (D normal and continuous)
    MS (metal bottom, substrate side) U = eps0 eps_s² t / (2 eps_i) * int_metal E²
    SA (bare substrate top)           U = eps0 eps_i t / 2 * int_gaps E²         (E along the surface, continuous)

and p_i = U_i / (C V² / 2).

Notes
-----
int E² diverges logarithmically at every metal edge, so it is taken up to a cutoff distance ``edge_cutoff_um`` from
each edge. By default that is the thinnest interface layer's thickness: the thin-layer model stops holding within
about a layer thickness of an edge (Wenner et al. 2011), and the Palace cross-section (``palace_xsec.py``) cuts its
corner mesh at the same length. The result depends on the cutoff only through ln(cutoff).

The substrate's own bulk participation is eps_s / (eps_s + 1), the share of the field energy below the surface.
"""
from __future__ import annotations

import math

import numpy as np
from scipy import integrate
from scipy.constants import epsilon_0 as EPS0
from scipy.special import ellipk

KINDS = ('cpw', 'pads')
INTERFACES = ('ma', 'ms', 'sa')
# Placeholder values (3 nm, eps 10, tan delta 2e-3 at every interface); set your own.
DEFAULT_LAYER = {'thickness_nm': 3.0, 'eps_r': 10.0, 'tan_delta': 2e-3}
DEFAULT_SUBSTRATE_TAN = 1e-7

_NM_TO_M = 1e-9


class SurfaceLossError(ValueError):
    """An input the surface-loss model cannot use; the message is shown to the user."""


def _k(m: float) -> float:
    """K(k) for modulus k. scipy's ellipk takes the parameter m = k²."""
    return float(ellipk(m * m))


def _int_f2(a: float, b: float, lo: float, hi: float) -> float:
    """int_lo^hi dx / ``|(x² - a²)(x² - b²)|``; hi may be inf."""
    if hi <= lo:
        return 0.0
    value, _ = integrate.quad(lambda x: 1.0 / abs((x * x - a * a) * (x * x - b * b)), lo, hi, limit=400,
                              epsabs=0.0, epsrel=1e-10)
    return float(value)


def geometry(kind: str, width_um: float, gap_um: float) -> tuple[float, float]:
    """Return the metal edges (a, b) in um.

    Parameters
    ----------
    kind : str
        'cpw' or 'pads'.
    width_um : float
        The CPW's center conductor width, or each pad's width.
    gap_um : float
        The CPW's slot to ground, or the gap between the pads.

    Raises
    ------
    SurfaceLossError
        For an unknown kind or a non-positive width or gap.
    """
    if kind not in KINDS:
        raise SurfaceLossError(f'kind must be one of {", ".join(KINDS)}')
    if not (width_um > 0 and gap_um > 0):
        raise SurfaceLossError('the width and the gap must be positive')
    if kind == 'cpw':
        return width_um / 2, width_um / 2 + gap_um
    return gap_um / 2, gap_um / 2 + width_um


def field_integrals(kind: str, width_um: float, gap_um: float, cutoff_um: float) -> dict:
    """Integrate E² over the metal and over the gaps, each edge cut off at ``cutoff_um``.

    Returns
    -------
    dict
        'metal' and 'gaps': int E² per V² of line voltage, in 1/m (V²/m² times m). 'c_half_F_per_m': the
        capacitance per unit length for eps_s = 1, split so that C = c_half (eps_s + 1). 'a_um', 'b_um': the edges.

    Raises
    ------
    SurfaceLossError
        If the cutoff is not positive or not smaller than half the narrowest feature.
    """
    a, b = geometry(kind, width_um, gap_um)
    cutoff = float(cutoff_um)
    if not cutoff > 0:
        raise SurfaceLossError('the edge cutoff must be positive')
    narrow = min(a, (b - a) / 2)
    if cutoff >= narrow:
        raise SurfaceLossError(f'the edge cutoff ({cutoff:g} um) must be smaller than half the narrowest feature '
                               f'({narrow:g} um)')
    k = a / b
    kp = math.sqrt(1 - k * k)
    if kind == 'cpw':
        e0 = b / _k(kp)  # per volt, with x in um, so E is in V/um
        metal = _int_f2(a, b, 0, a - cutoff) + _int_f2(a, b, b + cutoff, math.inf)
        gaps = _int_f2(a, b, a + cutoff, b - cutoff)
        c_half = 2 * EPS0 * _k(k) / _k(kp)
    else:
        e0 = b / (2 * _k(k))
        metal = _int_f2(a, b, a + cutoff, b - cutoff)
        gaps = _int_f2(a, b, 0, a - cutoff) + _int_f2(a, b, b + cutoff, math.inf)
        c_half = EPS0 / 2 * _k(kp) / _k(k)
    # The factor 2 covers both halves of the line (x < 0 mirrors x > 0). f² is in um^-4, e0² in um² and dx in um, so
    # int E² dx is in V²/um, and 1e6 converts it to V²/m.
    scale = 2 * e0 * e0 * 1e6
    return {'metal': metal * scale, 'gaps': gaps * scale, 'c_half_F_per_m': c_half, 'a_um': a, 'b_um': b}


def _layer(layers: dict | None, name: str) -> dict:
    """One interface's layer values, the defaults filled in and each value checked."""
    layer = {**DEFAULT_LAYER, **((layers or {}).get(name) or {})}
    for key in ('thickness_nm', 'eps_r', 'tan_delta'):
        value = layer[key]
        if not _valid_layer_value(key, value):
            suffix = ' (above 0)' if key == 'eps_r' else ''
            raise SurfaceLossError(f'{name.upper()} {key}: give a non-negative number' + suffix)
        layer[key] = float(value)
    return layer


def _valid_layer_value(key: str, value) -> bool:
    """A finite non-negative number, and above zero for a permittivity."""
    try:
        number = float(value)
    except (TypeError, ValueError):
        return False
    if not math.isfinite(number) or number < 0:
        return False
    return not (key == 'eps_r' and number <= 0)


def participation(kind: str, width_um: float, gap_um: float, eps_s: float, layers: dict | None = None,
                  edge_cutoff_um: float | None = None, substrate_tan_delta: float = DEFAULT_SUBSTRATE_TAN,
                  freq_ghz: float | None = None) -> dict:
    """Compute the participation and Q of each interface and of the substrate, the total Q and the T1 bound.

    Parameters
    ----------
    kind : str
        'cpw' or 'pads'.
    width_um, gap_um : float
        The geometry (see :func:`geometry`).
    eps_s : float
        The substrate's relative permittivity.
    layers : dict, optional
        ``{'ma' | 'ms' | 'sa': {'thickness_nm', 'eps_r', 'tan_delta'}}``; missing values take ``DEFAULT_LAYER``.
    edge_cutoff_um : float, optional
        The edge cutoff; by default the thinnest interface layer's thickness.
    substrate_tan_delta : float
        The substrate's bulk loss tangent.
    freq_ghz : float, optional
        The frequency for the T1 bound.

    Returns
    -------
    dict
        The inputs, the capacitance 'c_F_per_m', the rows 'interfaces' (each with its layer values, 'p' and 'q'),
        'p_surface', 'q_total', 'freq_ghz' and 't1_us' (None without a frequency).

    Raises
    ------
    SurfaceLossError
        For invalid inputs.
    """
    if not eps_s > 0:
        raise SurfaceLossError('the substrate permittivity must be positive')
    if edge_cutoff_um is None:
        thickness_nm, thinnest = min((_layer(layers, n)['thickness_nm'], n) for n in INTERFACES)
        if thickness_nm <= 0:
            raise SurfaceLossError(f'{thinnest.upper()} thickness_nm: give a thickness above 0, or an edge cutoff')
        edge_cutoff_um = thickness_nm * 1e-3
    integrals = field_integrals(kind, width_um, gap_um, edge_cutoff_um)
    c = integrals['c_half_F_per_m'] * (eps_s + 1)
    energy = c / 2  # J/m per V²
    rows = []
    for name in INTERFACES:
        layer = _layer(layers, name)
        thickness_m = layer['thickness_nm'] * _NM_TO_M
        if name == 'ma':
            u = EPS0 * thickness_m / (2 * layer['eps_r']) * integrals['metal']
        elif name == 'ms':
            u = EPS0 * eps_s ** 2 * thickness_m / (2 * layer['eps_r']) * integrals['metal']
        else:
            u = EPS0 * layer['eps_r'] * thickness_m / 2 * integrals['gaps']
        rows.append({'name': name, **layer, 'p': u / energy})
    rows.append({'name': 'substrate', 'eps_r': eps_s, 'tan_delta': float(substrate_tan_delta),
                 'p': eps_s / (eps_s + 1)})
    return _summary(rows, freq_ghz, {'kind': kind, 'width_um': width_um, 'gap_um': gap_um, 'eps_s': eps_s,
                                     'edge_cutoff_um': edge_cutoff_um, 'c_F_per_m': c})


def _summary(rows: list[dict], freq_ghz: float | None, extra: dict) -> dict:
    """Add each row's Q and the total from p and tan delta, and T1 = Q / (2 pi f)."""
    inverse_total = 0.0
    for row in rows:
        loss = row['p'] * row['tan_delta']
        row['q'] = 1 / loss if loss > 0 else None
        inverse_total += loss
    q_total = 1 / inverse_total if inverse_total > 0 else None
    t1 = None
    if q_total and freq_ghz:
        t1 = q_total / (2 * math.pi * freq_ghz * 1e9)
    surface = sum(r['p'] for r in rows if r['name'] in INTERFACES)
    return {**extra, 'interfaces': rows, 'p_surface': surface, 'q_total': q_total, 'freq_ghz': freq_ghz,
            't1_us': t1 * 1e6 if t1 else None}


def scan(kind: str, width_um: float, gap_um: float, eps_s: float, layers: dict | None = None,
         edge_cutoff_um: float | None = None, substrate_tan_delta: float = DEFAULT_SUBSTRATE_TAN,
         factors=None) -> list[dict]:
    """Scale the geometry up and down and report Q of each interface and the total against the width.

    Width and gap scale together while the cutoff stays fixed, which shows how much a bigger line buys. Factors whose
    geometry is invalid are skipped. The default factors run from 0.25 to 4 in 17 geometric steps.
    """
    if factors is None:
        factors = np.geomspace(0.25, 4.0, 17)
    points = []
    for factor in factors:
        try:
            result = participation(kind, width_um * factor, gap_um * factor, eps_s, layers, edge_cutoff_um,
                                   substrate_tan_delta)
        except SurfaceLossError:
            continue
        points.append({'factor': float(factor), 'width_um': width_um * factor, 'gap_um': gap_um * factor,
                       'q_total': result['q_total'], 'p_surface': result['p_surface'],
                       **{f"q_{i['name']}": i['q'] for i in result['interfaces']}})
    return points
