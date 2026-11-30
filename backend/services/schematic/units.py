"""Reading numbers typed in the Schematic tab, such as "10nH", "4 fF", "5e-12", "2.5G" or "50".

Every parameter has a display unit (``nH``, ``um``, ``GHz`` and so on). A bare number is read in that unit, so typing
``10`` in an inductance field that shows nH means 10 nH. An explicit suffix overrides it (``0.01uH``). Results are in
SI units.
"""
from __future__ import annotations

import math
import re

PREFIXES = {'a': 1e-18, 'f': 1e-15, 'p': 1e-12, 'n': 1e-9, 'u': 1e-6, 'µ': 1e-6, 'μ': 1e-6, 'm': 1e-3,
            'k': 1e3, 'K': 1e3, 'M': 1e6, 'G': 1e9, 'T': 1e12}
# Longest first: "Hz" before "H", "ohm/m" and "ohm" before "m", "H/m" before "H".
_BASES = ('Hz', 'ohm/m', 'ohm', 'H/m', 'F/m', 'S/m', 'F', 'H', 'A', 'S', 'm', 's')
_NUMBER = re.compile(r'^\s*([+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?)\s*([^\d\s].*?)?\s*$')
# Frequency suffixes in any letter case. RF engineers type "ghz" and mean giga, not milli.
_FREQUENCY_SCALES = {'hz': 1.0, 'khz': 1e3, 'mhz': 1e6, 'ghz': 1e9, 'thz': 1e12}


class QuantityError(ValueError):
    """A typed value that cannot be read as a number in the expected unit."""


def split_unit(unit: str) -> tuple[float, str | None]:
    """Split a display unit into its SI prefix scale and base unit.

    Examples: ``'nH'`` gives ``(1e-9, 'H')`` and ``'ohm'`` gives ``(1.0, 'ohm')``. Units that take no SI prefix, such
    as ``'dB/m'``, ``'deg'`` or ``''``, give ``(1.0, None)``.
    """
    unit = unit.strip()
    for base in _BASES:
        if unit == base:
            return 1.0, base
        if unit.endswith(base) and unit[:-len(base)] in PREFIXES:
            return PREFIXES[unit[:-len(base)]], base
    return 1.0, None


def _suffix_scale(suffix: str, base: str) -> float | None:
    """The SI scale a typed `suffix` means for base unit `base`, or None if it does not fit."""
    spelled = suffix.replace('Ω', 'ohm').replace('Ohm', 'ohm').replace('OHM', 'ohm').replace('ohms', 'ohm')
    if spelled == base:
        return 1.0
    if base == 'Hz' and spelled.lower() in _FREQUENCY_SCALES:
        return _FREQUENCY_SCALES[spelled.lower()]
    if spelled.endswith(base) and spelled[:-len(base)] in PREFIXES:
        return PREFIXES[spelled[:-len(base)]]
    # A bare prefix, such as "10n" for an inductance or "5G" for a frequency.
    if spelled in PREFIXES:
        return PREFIXES[spelled]
    return None


def parse_quantity(value, unit: str, what: str = 'value') -> float:
    """Read `value` (a number or text) in the dimension of `unit` and return it in SI units.

    Parameters
    ----------
    value : int, float or str
        What the user typed. A bare number is read in `unit`.
    unit : str
        The parameter's display unit.
    what : str
        Names the value in error messages.

    Raises
    ------
    QuantityError
        If the value cannot be read, has a unit of the wrong dimension, or is not finite.
    """
    scale, base = split_unit(unit)
    if isinstance(value, bool):
        raise QuantityError(f'{what}: {value!r} is not a number')
    if isinstance(value, (int, float)):
        result = float(value) * scale
    else:
        result = _parse_text(str(value), unit, what, scale, base)
    if not math.isfinite(result):
        raise QuantityError(f'{what}: must be finite')
    return result


def _parse_text(value: str, unit: str, what: str, scale: float, base: str | None) -> float:
    """`parse_quantity` for typed text."""
    match = _NUMBER.match(value)
    if not match:
        in_unit = f' in {unit}' if unit else ''
        raise QuantityError(f'{what}: cannot read {value.strip()!r} as a number' + in_unit)
    number, suffix = float(match.group(1)), (match.group(2) or '').strip()
    if not suffix:
        return number * scale
    if base is None:
        unit_note = f' ({unit})' if unit else ''
        raise QuantityError(f'{what}: {value.strip()!r} should be a plain number' + unit_note)
    suffix_scale = _suffix_scale(suffix, base)
    if suffix_scale is None:
        raise QuantityError(f'{what}: unknown unit {suffix!r} (expected {unit})')
    return number * suffix_scale


def parse_complex(value, what: str = 'value') -> complex:
    """Read a real or complex number typed as ``0.5``, ``0.3+0.4j``, ``-0.2-0.1i``, ``j`` or ``1e-2j``.

    Raises
    ------
    QuantityError
        If the value cannot be read or is not finite.
    """
    if isinstance(value, bool):
        raise QuantityError(f'{what}: {value!r} is not a number')
    if isinstance(value, (int, float, complex)):
        result = complex(value)
    else:
        typed = str(value).strip().replace(' ', '').replace('i', 'j').replace('J', 'j')
        if typed in ('j', '+j'):
            typed = '1j'
        elif typed == '-j':
            typed = '-1j'
        try:
            result = complex(typed)
        except ValueError:
            raise QuantityError(
                f'{what}: cannot read {str(value).strip()!r} as a number (use 0.5 or 0.3+0.4j)') from None
    if not (math.isfinite(result.real) and math.isfinite(result.imag)):
        raise QuantityError(f'{what}: must be finite')
    return result
