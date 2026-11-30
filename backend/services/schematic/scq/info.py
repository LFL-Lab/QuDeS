"""What the scqubits engine reports about itself, and its unit converters.

`about` gives the versions and the settings in force. `frequency` converts between GHz, K, eV and ns, and
`circuit_energy` between a capacitance, inductance or critical current and the energy scqubits works with.
"""
from __future__ import annotations

import math
from typing import Any

from backend.services.schematic.common import SchematicError
from backend.services.schematic.scq import catalog, runtime

H = 6.62607015e-34  # Planck constant, J s
KB = 1.380649e-23  # Boltzmann constant, J/K
E = 1.602176634e-19  # elementary charge, C
PHI0 = H / (2 * E)  # flux quantum, Wb

FREQUENCY_UNITS = {'GHz': 1.0, 'MHz': 1e-3, 'kHz': 1e-6, 'Hz': 1e-9}


def about() -> dict[str, Any]:
    """Return the library versions, units, scqubits settings and limits in force."""
    import numpy  # pylint: disable=import-outside-toplevel
    import qutip  # pylint: disable=import-outside-toplevel
    import scipy  # pylint: disable=import-outside-toplevel
    lib = runtime.scq()
    settings = lib.settings
    return {
        'scqubits': runtime.version(), 'qutip': qutip.__version__, 'scipy': scipy.__version__,
        'numpy': numpy.__version__,
        'units': lib.get_units(), 'time_unit': 'ns',
        'settings': {'PROGRESSBAR_DISABLED': bool(settings.PROGRESSBAR_DISABLED),
                     'NUM_CPUS': int(settings.NUM_CPUS),
                     'AUTORUN_SWEEP': bool(settings.AUTORUN_SWEEP)},
        'limits': {**catalog.LIMITS, 'time_limit_s': runtime.TIME_LIMIT_S},
        'note': 'Energies are in GHz (h = 1) and times in ns; everything is computed on the server, one request at a time.',
    }


def _positive(v: Any, what: str) -> float:
    """`v` as a positive finite float."""
    try:
        number = float(v)
    except (TypeError, ValueError):
        raise SchematicError(f'{what}: {v!r} is not a number') from None
    if not math.isfinite(number) or number <= 0:
        raise SchematicError(f'{what} must be a positive number')
    return number


def frequency(value: Any, unit: str) -> dict[str, float]:
    """Convert a frequency or energy to every unit the page shows.

    Parameters
    ----------
    value : Any
        A positive number.
    unit : str
        Its unit: ``GHz``, ``MHz``, ``kHz``, ``Hz``, ``K``, ``eV``, ``ns`` (a period) or ``rad/ns``.

    Returns
    -------
    dict
        The value in GHz, MHz, kHz, Hz, K and eV, and as ``period_ns`` and ``omega_rad_per_ns``.
    """
    v = _positive(value, 'The value')
    if unit in FREQUENCY_UNITS:
        ghz = v * FREQUENCY_UNITS[unit]
    elif unit == 'K':
        ghz = KB * v / H * 1e-9
    elif unit == 'eV':
        ghz = E * v / H * 1e-9
    elif unit == 'ns':
        ghz = 1.0 / v
    elif unit == 'rad/ns':
        ghz = v / (2 * math.pi)
    else:
        raise SchematicError(f'Unknown unit {unit!r}; use GHz, MHz, kHz, Hz, K, eV, ns or rad/ns')
    return {'GHz': ghz, 'MHz': ghz * 1e3, 'kHz': ghz * 1e6, 'Hz': ghz * 1e9,
            'K': ghz * 1e9 * H / KB, 'eV': ghz * 1e9 * H / E,
            'period_ns': 1.0 / ghz, 'omega_rad_per_ns': 2 * math.pi * ghz}


def circuit_energy(kind: str, value: Any) -> dict[str, float]:
    """Convert a circuit element to its scqubits energy in GHz, or back.

    Parameters
    ----------
    kind : str
        ``'capacitance'`` (fF), ``'inductance'`` (nH) or ``'current'`` (critical current, nA) give EC, EL or EJ in GHz
        through scqubits' own conversion. ``'EC'``, ``'EL'`` or ``'EJ'`` (GHz) give C in fF, L in nH or Ic in nA.
    value : Any
        A positive number in the unit of `kind`.

    Notes
    -----
    The conversions back are ``C = e² / (2 EC)``, ``L = Φ0² / ((2π)² EL)`` and ``Ic = 2π EJ / Φ0``, with the energies
    as ``h f``.
    """
    from scqubits.core.circuit_input import convert_value_to_GHz  # pylint: disable=import-outside-toplevel
    v = _positive(value, 'The value')
    if kind == 'capacitance':
        ghz = convert_value_to_GHz(v, ('f', 'F'))
        return {'EC_GHz': ghz, 'from': 'C in fF'}
    if kind == 'inductance':
        return {'EL_GHz': convert_value_to_GHz(v, ('n', 'H')), 'from': 'L in nH'}
    if kind == 'current':
        return {'EJ_GHz': convert_value_to_GHz(v, ('n', 'A')), 'from': 'Ic in nA'}
    if kind == 'EC':
        return {'C_fF': E**2 / (2 * v * 1e9 * H) * 1e15}
    if kind == 'EL':
        return {'L_nH': PHI0**2 / (v * 1e9 * H * (2 * math.pi) ** 2) * 1e9}
    if kind == 'EJ':
        return {'Ic_nA': v * 1e9 * H * 2 * math.pi / PHI0 * 1e9}
    raise SchematicError("Convert a 'capacitance', 'inductance', 'current' (to GHz) or an 'EC', 'EL', 'EJ' (from GHz)")
