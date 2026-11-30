"""What the SQuADDS panel can ask for: the systems, the targets each takes and the distance metrics.

This module is light on purpose, with no pandas and no SQuADDS: the API serves it with the status, and the worker
validates queries against it.
"""
from __future__ import annotations

import math
from typing import Any

# target key -> label, unit, default (a 4 GHz qubit read out by a 6.2 GHz resonator)
TARGETS: dict[str, dict[str, Any]] = {
    'qubit_frequency_GHz': {'label': 'Qubit frequency', 'symbol': 'f_q', 'unit': 'GHz', 'default': 4.0},
    'anharmonicity_MHz': {'label': 'Anharmonicity', 'symbol': 'alpha', 'unit': 'MHz', 'default': -200.0},
    'cavity_frequency_GHz': {'label': 'Resonator frequency', 'symbol': 'f_r', 'unit': 'GHz', 'default': 6.2},
    'kappa_kHz': {'label': 'Resonator linewidth', 'symbol': 'kappa', 'unit': 'kHz', 'default': 120.0},
    'g_MHz': {'label': 'Qubit-resonator coupling', 'symbol': 'g', 'unit': 'MHz', 'default': 70.0},
}

SYSTEMS: dict[str, dict[str, Any]] = {
    'qubit_cavity': {
        'label': 'Qubit + quarter-wave resonator',
        'targets': ['qubit_frequency_GHz', 'anharmonicity_MHz', 'cavity_frequency_GHz', 'kappa_kHz', 'g_MHz'],
        'interpolates': True,
        'places': 'a TransmonCross, a CoupledLineTee and the meandered resonator between them',
    },
    'qubit': {
        'label': 'Qubit only',
        'targets': ['qubit_frequency_GHz', 'anharmonicity_MHz'],
        'interpolates': False,
        'places': 'a TransmonCross with its readout claw',
    },
    'cavity': {
        'label': 'Quarter-wave resonator only',
        'targets': ['cavity_frequency_GHz', 'kappa_kHz'],
        'interpolates': False,
        'places': 'a CoupledLineTee and the meandered resonator, ending on a TransmonCross that carries the claw',
    },
}

METRICS = ('Euclidean', 'Manhattan', 'Chebyshev')
MAX_RESULTS = 50
_POSITIVE_TARGETS = ('qubit_frequency_GHz', 'cavity_frequency_GHz', 'kappa_kHz', 'g_MHz')


class QueryError(ValueError):
    """A query the database cannot answer as asked (unknown system, a missing or non-numeric target, ...)."""


def _target_values(system: str, targets: dict) -> dict[str, float]:
    """The system's targets read as finite floats and checked for their sign."""
    values = {}
    for key in SYSTEMS[system]['targets']:
        raw = targets.get(key)
        try:
            value = float(raw)
        except (TypeError, ValueError):
            raise QueryError(f'{TARGETS[key]["label"]} ({key}) must be a number, got {raw!r}') from None
        if not math.isfinite(value):
            raise QueryError(f'{TARGETS[key]["label"]} ({key}) must be finite')
        values[key] = value
    for key in _POSITIVE_TARGETS:
        if key in values and values[key] <= 0:
            raise QueryError(f'{TARGETS[key]["label"]} must be above 0')
    if 'anharmonicity_MHz' in values and values['anharmonicity_MHz'] >= 0:
        raise QueryError('A transmon\'s anharmonicity is negative (e.g. -200 MHz)')
    return values


def check_query(system: Any, targets: Any, num_top: Any = 5, metric: Any = 'Euclidean') -> tuple[str, dict, int, str]:
    """Validate a query.

    Returns
    -------
    tuple
        ``(system, {target: float}, num_top, metric)``, with exactly the system's targets.

    Raises
    ------
    QueryError
        For an unknown system or metric, a missing, non-numeric or out-of-range target, or a number of designs
        outside 1..``MAX_RESULTS``.
    """
    if system not in SYSTEMS:
        raise QueryError(f'Unknown system {system!r}; choose one of {", ".join(SYSTEMS)}')
    if not isinstance(targets, dict):
        raise QueryError('targets must be an object of target values')
    values = _target_values(system, targets)
    try:
        n = int(num_top)
    except (TypeError, ValueError):
        raise QueryError(f'The number of designs must be a whole number, got {num_top!r}') from None
    if not 1 <= n <= MAX_RESULTS:
        raise QueryError(f'The number of designs must be between 1 and {MAX_RESULTS}')
    if metric not in METRICS:
        raise QueryError(f'Unknown metric {metric!r}; choose one of {", ".join(METRICS)}')
    return system, values, n, metric


def describe() -> dict:
    """For the panel: the systems, the targets with their units and defaults, the metrics and the result limit."""
    return {'systems': [{'id': k, **v} for k, v in SYSTEMS.items()], 'targets': TARGETS, 'metrics': list(METRICS),
            'max_results': MAX_RESULTS}
