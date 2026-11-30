"""The scqubits engine's document: placed components, wires and the engine settings.

The format::

    {
      "engine": "scq",
      "name": "my_qubits",
      "settings": {"diag": "default"},      # diagonalization: scqubits' default, dense or sparse SciPy routines
      "components": [...], "wires": [...]   # as in the other engines, with this engine's element types
    }

Parameters stay text, as the user typed them, and the model builder reads the numbers. A document has to say it is a
scqubits one. A scikit-rf or JosephsonCircuits document, or one with no engine, is refused, never translated.
"""
from __future__ import annotations

import copy
from typing import Any

from backend.services.schematic import common
from backend.services.schematic.common import SchematicError
from backend.services.schematic.scq import catalog

__all__ = ['SchematicError', 'empty', 'normalize']


def empty() -> dict:
    """Return a new empty document with the default settings."""
    return {'engine': catalog.ENGINE, 'name': 'schematic', 'settings': copy.deepcopy(catalog.SETTINGS),
            'components': [], 'wires': []}


def _normalize_settings(raw: Any) -> dict:
    """The engine settings with every key present, the diagonalization method checked."""
    settings = common.normalize_dict(raw, catalog.SETTINGS, 'settings')
    if settings['diag'] not in catalog.DIAG_METHODS:
        raise SchematicError(f'settings.diag is one of {", ".join(catalog.DIAG_METHODS)}')
    return settings


def normalize(doc: Any) -> dict:
    """Return a validated copy of `doc` with every default filled in.

    Raises
    ------
    SchematicError
        If the document is not a valid scqubits schematic.
    """
    normalized = common.start_document(doc, catalog.ENGINE, empty)
    normalized['settings'] = _normalize_settings(doc.get('settings'))
    normalized['components'], normalized['wires'] = common.normalize_sheet(doc, catalog.COMPONENTS,
                                                                           catalog.terminals_of)
    return normalized
