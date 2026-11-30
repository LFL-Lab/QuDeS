"""The impedance of a junction drawn as a lumped port.

In the driven-modal design a junction can be a lumped port instead of a lumped RLC. A port needs an impedance, and
here it is the junction's own: its parallel Lj || Cj || Rj, the same three values the lumped RLC would get, seen at
the solution frequency::

    Y = 1 / (j w Lj) + j w Cj + 1 / Rj        Z = 1 / Y        w = 2 pi f

Without Rj there is no resistor term, and Cj = 0 means no capacitor. Z is complex. An ideal 10 nH inductor at 5 GHz is
0 + j314.16 ohm, for example, so AEDT is given the complex number rather than 50 ohm.

AEDT 2025 R2 reads a complex port impedance written as "R+Xj ohm", for example "50+10j ohm". It
rejects the forms "R+X*j", "R+X*I" and "(R+Xj)ohm" with "'j' is not a defined variable name".
"""
from __future__ import annotations

import math
import re

import numpy as np

# SI prefixes as Ansys reads them. Case matters for m and M, as in AEDT.
_PREFIX = {'': 1.0, 'a': 1e-18, 'f': 1e-15, 'p': 1e-12, 'n': 1e-9, 'u': 1e-6, 'µ': 1e-6, 'μ': 1e-6, 'm': 1e-3,
           'k': 1e3, 'K': 1e3, 'M': 1e6, 'meg': 1e6, 'Meg': 1e6, 'MEG': 1e6, 'G': 1e9}
_NUMBER = re.compile(r'^([-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?)\s*([A-Za-zµμΩ]*)$')
_BASE = {'H': ('H',), 'F': ('F',), 'ohm': ('ohm', 'Ohm', 'OHM', 'Ω')}
# Relative size below which a sum is treated as zero: a lossless LC at resonance, or a real part that is only rounding
# noise next to the reactance.
_ZERO_RELATIVE = 1e-9


def parse_quantity(text, base: str) -> float:
    """Read a value such as '10nH', '10 nH', '0.5 fF', '1kOhm' or '2e-9' in SI units.

    Parameters
    ----------
    text : str or number
        The value as typed. A bare number is in the base unit, and a prefix without the unit ('10n', '1k') is
        accepted.
    base : str
        'H', 'F' or 'ohm'.

    Returns
    -------
    float
        The value in henry, farad or ohm.

    Raises
    ------
    ValueError
        For anything that is not a number with an optional prefix and unit.
    """
    stripped = str(text if text is not None else '').strip()
    match = _NUMBER.match(stripped)
    if not match:
        raise ValueError(f'cannot read {text!r} as a value in {base}')
    number, suffix = float(match.group(1)), match.group(2)
    for unit in _BASE[base]:
        if suffix.endswith(unit):
            suffix = suffix[: -len(unit)]
            break
    if suffix not in _PREFIX:
        raise ValueError(f'cannot read {text!r} as a value in {base}')
    return number * _PREFIX[suffix]


def parallel_rlc_impedance(lj_h: float | None, cj_f: float, rj_ohm: float | None, freq_hz: float) -> complex:
    """Return the impedance of Lj || Cj || Rj at `freq_hz`, in ohm.

    Parameters
    ----------
    lj_h : float or None
        Inductance in H. None means no inductor, as for a plain 50 ohm termination.
    cj_f : float
        Capacitance in F. Zero means no capacitor.
    rj_ohm : float or None
        Resistance in ohm. None means no resistor.
    freq_hz : float
        The solution frequency in Hz.

    Raises
    ------
    ValueError
        When the inputs make no sense, or the parallel circuit is an open at that frequency: a lossless LC exactly at
        its resonance, or no element at all.
    """
    if not (freq_hz and freq_hz > 0):
        raise ValueError('the solution frequency must be positive')
    if lj_h is not None and not lj_h > 0:
        raise ValueError('Lj must be positive (leave it empty for no inductor)')
    if cj_f < 0:
        raise ValueError('Cj cannot be negative')
    if rj_ohm is not None and not rj_ohm > 0:
        raise ValueError('Rj must be positive (leave it empty for no resistor)')
    if lj_h is None and not cj_f and rj_ohm is None:
        raise ValueError('no Lj, Cj or Rj: the junction would be an open')
    w = 2 * math.pi * freq_hz
    terms = [(1 / (1j * w * lj_h)) if lj_h else 0, 1j * w * cj_f, (1 / rj_ohm) if rj_ohm else 0]
    y = sum(terms)
    scale = max(abs(t) for t in terms)
    if abs(y) <= _ZERO_RELATIVE * scale:
        raise ValueError(f'Lj and Cj are resonant at {freq_hz / 1e9:g} GHz, so the junction is an open there')
    return 1 / y


def inductance_h(lj) -> float | None:
    """Return a junction's Lj as typed, in henry, or None when it has no inductor (left empty, or 0)."""
    if not str(lj or '').strip():
        return None
    value_h = parse_quantity(lj, 'H')
    if value_h > 0:
        return value_h
    return None


def junction_impedance(lj, cj, rj, freq_ghz: float) -> complex:
    """Return the impedance of a junction row at the solution frequency, in ohm.

    Parameters
    ----------
    lj, cj, rj : str
        Lj, Cj and Rj as typed, such as '10nH', '2fF', '1kOhm' or ''. An empty or zero Lj or Rj means no inductor or
        resistor, and an empty Cj means 0 fF.
    freq_ghz : float
        The solution frequency in GHz.

    Raises
    ------
    ValueError
        As :func:`parse_quantity` and :func:`parallel_rlc_impedance`.
    """
    lj_h = inductance_h(lj)
    cj_f = parse_quantity(cj if str(cj or '').strip() else '0fF', 'F')
    rj_ohm = parse_quantity(rj, 'ohm') if str(rj or '').strip() else None
    return parallel_rlc_impedance(lj_h, cj_f, rj_ohm, float(freq_ghz) * 1e9)


def _num(x: float) -> str:
    """Format a number as plain decimal text: no exponent, at most 9 decimals, no trailing zeros."""
    text = np.format_float_positional(x, precision=9, trim='-')
    if text in ('-0', ''):
        return '0'
    return text


def impedance_text(z: complex) -> str:
    """Write a complex impedance in AEDT's form 'R+Xj ohm', or 'R-Xj ohm' for a negative reactance.

    A real part that is only rounding noise next to the reactance is written as 0.
    """
    resistance, reactance = z.real, z.imag
    if abs(resistance) < _ZERO_RELATIVE * abs(reactance):
        resistance = 0.0
    sign = '-' if reactance < 0 else '+'
    return f"{_num(resistance)}{sign}{_num(abs(reactance))}j ohm"
