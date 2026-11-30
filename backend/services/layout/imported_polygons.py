"""The component the GDS import falls back on: geometry that is not in a tool's library, kept as polygons.

``imported_polygons`` (``ImportedPolygons`` in Qiskit Metal) has a single parameter, ``shapes``, which holds JSON text:

    {"shapes": [{"role": "1/0", "polygons": [[hull, hole, ...], ...]}, ...]}

A ring is ``[[x, y], ...]`` in micrometers, relative to where the component is placed. ``role`` is the layer's role as
everywhere in the app: ``"n/0"`` is metal of layer n, ``"n/1"`` its cut-out, and ``"helper:L/D"`` geometry that is drawn
but not simulated (GDS layer L, datatype D). The component has no ports. The gdswell and gdsfactory cells leave out
a helper on layers 1 to 9 (datatype 0 or 1), since ``export_layout`` reads those layers as metal.

gdswell and gdsfactory builds use the functions below. The engine makes the cell with :func:`make_cell`, and the
generated script carries the same source (:func:`source`). Qiskit Metal's version is one of the app's own parts,
``metal_internal/imported_polygons.py``.
"""
from __future__ import annotations

import json

NAME = 'imported_polygons'
METAL_NAME = 'ImportedPolygons'
DOC = 'Polygons kept as they were drawn (created by the GDS import for geometry the library does not have).'
# Role prefix of geometry that is drawn but not simulated.
_HELPER_PREFIX = 'helper:'


def entry(name: str = NAME) -> dict:
    """Return the palette entry of the component, under `name`."""
    return {'name': name, 'category': 'Imported', 'doc': DOC,
            'params': [{'name': 'shapes', 'type': 'string', 'default': '{}'}]}


def parse(text: str) -> list[dict]:
    """Read the ``shapes`` parameter text.

    Returns
    -------
    list of dict
        ``{'layer': int, 'datatype': int, 'polygons': [[ring, hole, ...], ...]}`` per shape entry.

    Raises
    ------
    ValueError
        When the text is not JSON or a role is not ``"n/d"`` or ``"helper:L/D"``.
    """
    try:
        data = json.loads(text or '{}')
    except ValueError as exc:
        raise ValueError(f'shapes is not valid JSON: {exc}') from None
    layers = []
    for item in data.get('shapes', []):
        role = str(item.get('role', ''))
        if role.startswith(_HELPER_PREFIX):
            layer, _, datatype = role[len(_HELPER_PREFIX):].partition('/')
        else:
            layer, _, datatype = role.partition('/')
        try:
            layers.append({'layer': int(layer), 'datatype': int(datatype or 0), 'polygons': item.get('polygons') or []})
        except ValueError:
            raise ValueError(f'unknown shape role {role!r}') from None
    return layers


# The cell function in each tool's form. These texts are copied into generated scripts as they are.
GDSWELL_SOURCE = '''
import json as _json

import klayout.db as _kdb


@gw.cell
def imported_polygons(shapes: str = '{}') -> gw.Cell:
    """Polygons kept as they were drawn (created by the QuDeS GDS import)."""
    c = gw.Cell()
    for item in _json.loads(shapes).get('shapes', []):
        role = item['role']
        layer, _, datatype = (role[7:] if role.startswith('helper:') else role).partition('/')
        if role.startswith('helper:') and 1 <= int(layer) <= 9 and int(datatype or 0) in (0, 1):
            continue  # export_layout reads these layers as metal, so geometry that is not simulated stays out of them
        index = c.layer(gw.Layer(int(layer), int(datatype or 0)))
        for rings in item['polygons']:
            poly = _kdb.DPolygon([_kdb.DPoint(x, y) for x, y in rings[0]])
            for hole in rings[1:]:
                poly.insert_hole([_kdb.DPoint(x, y) for x, y in hole])
            c.kdb.shapes(index).insert(poly)
    return c
'''

GDSFACTORY_SOURCE = '''
import json as _json

import klayout.db as _kdb


@gf.cell
def imported_polygons(shapes: str = '{}') -> gf.Component:
    """Polygons kept as they were drawn (created by the QuDeS GDS import)."""
    c = gf.Component()
    for item in _json.loads(shapes).get('shapes', []):
        role = item['role']
        layer, _, datatype = (role[7:] if role.startswith('helper:') else role).partition('/')
        if role.startswith('helper:') and 1 <= int(layer) <= 9 and int(datatype or 0) in (0, 1):
            continue  # export_layout reads these layers as metal, so geometry that is not simulated stays out of them
        shapes_of_layer = c.shapes(c.kcl.layout.layer(int(layer), int(datatype or 0)))
        for rings in item['polygons']:
            poly = _kdb.DPolygon([_kdb.DPoint(x, y) for x, y in rings[0]])
            for hole in rings[1:]:
                poly.insert_hole([_kdb.DPoint(x, y) for x, y in hole])
            shapes_of_layer.insert(poly)
    return c
'''


def source(tool: str) -> str:
    """Return the cell function's source for a generated `tool` script (``'gdswell'`` or ``'gdsfactory'``)."""
    return GDSWELL_SOURCE if tool == 'gdswell' else GDSFACTORY_SOURCE


def make_cell(tool: str):
    """Define the cell function for the engine to use. The generated script gets the same text, see :func:`source`."""
    namespace: dict = {}
    if tool == 'gdswell':
        import gdswell as gw

        namespace['gw'] = gw
    else:
        import gdsfactory as gf

        namespace['gf'] = gf
    exec(source(tool), namespace)  # noqa: S102 - our own constant
    return namespace['imported_polygons']
