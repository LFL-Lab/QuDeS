"""The JosephsonCircuits engine's document: placed components, wires and the harmonic-balance setup.

The format::

    {
      "engine": "jc",
      "name": "my_jpa",
      "hb": {                                  # see catalog.HB_DEFAULT
        "signal": {"start": "4.5", "stop": "5", "points": "101"},   # GHz
        "pumps": [{"freq": "4.75001", "port": "1", "power": "-100"}],   # GHz, port number, dBm
        "dc": {"port": "1", "current": "0"},                      # uA
        "npump": "12", "nmod": "6", "mixing": "four"
      },
      "components": [...], "wires": [...]      # as in the scikit-rf document, with this engine's element types
    }

Parameters stay text, as the user typed them, and the solver reads the numbers. A document has to say it is a
JosephsonCircuits one. A scikit-rf document, or one with no engine, is refused, never translated.
"""
from __future__ import annotations

import copy
from typing import Any

from backend.services.schematic import common
from backend.services.schematic.common import SchematicError
from backend.services.schematic.jc import catalog

__all__ = ['SchematicError', 'empty', 'normalize']


def empty() -> dict:
    """Return a new empty document with the default harmonic-balance setup."""
    return {
        'engine': catalog.ENGINE,
        'name': 'schematic',
        'hb': copy.deepcopy(catalog.HB_DEFAULT),
        'components': [],
        'wires': [],
    }


def _normalize_hb(raw: Any) -> dict:
    """The harmonic-balance setup with every key present, as text."""
    defaults = catalog.HB_DEFAULT
    if raw is None:
        raw = {}
    if not isinstance(raw, dict):
        raise SchematicError('hb must be an object')
    setup: dict[str, Any] = {}
    for key in ('signal', 'dc'):
        section = raw.get(key) or {}
        if not isinstance(section, dict):
            raise SchematicError(f'hb.{key} must be an object')
        setup[key] = {k: common.text(section.get(k, v)) for k, v in defaults[key].items()}
    pumps = raw.get('pumps', defaults['pumps'])
    if not isinstance(pumps, list) or any(not isinstance(pump, dict) for pump in pumps):
        raise SchematicError('hb.pumps must be a list of pump tones')
    if len(pumps) > catalog.MAX_PUMPS:
        raise SchematicError(f'The harmonic-balance analysis supports up to {catalog.MAX_PUMPS} pump tones')
    setup['pumps'] = [{k: common.text(pump.get(k, v)) for k, v in catalog.HB_PUMP.items()} for pump in pumps]
    for key in ('npump', 'nmod'):
        setup[key] = common.text(raw.get(key, defaults[key]))
    setup['mixing'] = common.text(raw.get('mixing', defaults['mixing']))
    if setup['mixing'] not in catalog.HB_MIXING:
        raise SchematicError(f'hb.mixing is one of {", ".join(catalog.HB_MIXING)}')
    return setup


def normalize(doc: Any) -> dict:
    """Return a validated copy of `doc` with every default filled in.

    Raises
    ------
    SchematicError
        If the document is not a valid JosephsonCircuits schematic.
    """
    normalized = common.start_document(doc, catalog.ENGINE, empty)
    normalized['hb'] = _normalize_hb(doc.get('hb'))
    normalized['components'], normalized['wires'] = common.normalize_sheet(doc, catalog.COMPONENTS,
                                                                           catalog.terminals_of)
    return normalized
