"""The scikit-rf engine's document: placed components and the wires between their terminals.

::

    {
      "engine": "skrf",
      "name": "my_circuit",
      "substrate": {"h": "500", "eps_r": "11.45", "t": "200", "tand": "1e-7"},     # for CPW / microstrip lines
      "sweep": {"start": "1", "stop": "10", "points": "10001", "scale": "linear",  # GHz
                "solver": "hybrid",  # or "circuit": scikit-rf's Circuit alone
                "by": "points", "step": "0.9", "mode": "single",  # also "by": "step"; see catalog.SWEEP_DEFAULT
                "refine_step": "200", "refine_width": "20", "windows": [...]},
      "components": [
        {"id": "P1", "type": "port", "x": 0, "y": 0, "rotation": 0, "mirror": false,
         "params": {"num": "1", "z0": "50"}}
      ],
      "wires": [
        {"id": "w1", "a": {"component": "P1", "terminal": "p"}, "b": {"component": "R1", "terminal": "1"},
         "route": "hv"}                                  # "hv" / "vh": which way the drawn wire bends
      ]
    }

A wire joins two terminals. Terminals joined by wires, directly or through other wires, are one electrical node, and
every ground symbol is the same node. Parameters stay text, as the user typed them, and the solver reads the numbers.

A document with no "engine" field is read as scikit-rf, and a harmonic-balance ("hb") section it carries is dropped.
A JosephsonCircuits document is refused.
"""
from __future__ import annotations

from typing import Any

from backend.services.schematic import common
from backend.services.schematic.common import SchematicError
from backend.services.schematic.skrf import catalog, refine

__all__ = ['SchematicError', 'empty', 'normalize']


def _substrate_defaults() -> dict:
    return {p['key']: p['default'] for p in catalog.SUBSTRATE_PARAMS}


def empty() -> dict:
    """Return a new, empty scikit-rf document with the default substrate and sweep."""
    return {
        'engine': catalog.ENGINE,
        'name': 'schematic',
        'substrate': _substrate_defaults(),
        'sweep': dict(catalog.SWEEP_DEFAULT),
        'components': [],
        'wires': [],
    }


def normalize(doc: Any) -> dict:
    """Return a validated copy of `doc` with every default filled in.

    Raises
    ------
    SchematicError
        If the document, its sweep settings, components or wires are invalid.
    """
    normalized = common.start_document(doc, catalog.ENGINE, empty, engine_optional=True)
    normalized['substrate'] = common.normalize_dict(doc.get('substrate'), _substrate_defaults(), 'substrate')

    raw_sweep = doc.get('sweep')
    if not isinstance(raw_sweep, dict):
        raw_sweep = {}
    sweep = common.normalize_dict(doc.get('sweep'), catalog.SWEEP_DEFAULT, 'sweep')
    normalized['sweep'] = sweep
    # Dense stretches that are always part of the sweep.
    sweep['windows'] = refine.windows_of(raw_sweep.get('windows'))
    if sweep['mode'] not in refine.MODES:
        raise SchematicError('The analysis is "single" (one pass) or "auto" (auto-refine round the resonances)')
    if sweep['scale'] not in ('linear', 'log'):
        raise SchematicError('The sweep scale is "linear" or "log"')
    if sweep['by'] not in catalog.SWEEP_BY:
        raise SchematicError('The sweep is set by "points" (how many) or "step" (their spacing)')
    if sweep['solver'] not in catalog.SOLVERS:
        raise SchematicError('The solver is "hybrid" (node by node) or "circuit" (scikit-rf\'s Circuit)')

    normalized['components'], normalized['wires'] = common.normalize_sheet(doc, catalog.COMPONENTS,
                                                                           catalog.terminals_of)
    return normalized
