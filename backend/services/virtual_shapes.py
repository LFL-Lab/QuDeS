"""Selectable stand-ins for geometry that is not a Qiskit Metal shape.

Open ends, junction wires and junction circuits are real geometry in the Ansys model, but they live in their own lists
of the design payload (``open_ends``, ``jj_wires``, ``jj_circuits``) rather than in ``design['shapes']``. To fine-mesh
them like anything else (select them with the Gap or Metal tool, press Fine mesh, edit the rule in the Fine mesh list)
they are presented as shapes:

- An open end becomes a GAP shape with component ``'open end'`` and the open end's name as element. Its region is the
  ground-plane cutout minus any metal in it, which is what the vacuum fill is made of.
- A junction wire becomes a METAL shape with component ``'jj'`` and the wire's name as element. Its polygon is the wire
  as simulated, with a SQUID's loop included and the junction gaps cut out. This is the metal AEDT gets from the
  layer-less junction wire import.
- A simulated junction circuit also becomes a METAL shape with component ``'jj'``, named after the circuit. Its polygon
  is the circuit's metal (pads, bars, leads and loop arms) with the junction boxes cut out.

These shapes are computed from the design each time. They are never stored and never exported to GDS by themselves,
because the geometry is already exported through ``open_ends`` and ``jj_wires``. Their ids start at `BASE_ID` so that a
selection (a list of shape ids) cannot confuse them with real shapes, and boolean edits refuse them because
`geometry_edit` only knows real ids. Fine-mesh rules refer to them by (component, element) like any shape, so a rule
survives a reload of the script as long as the open end or wire still exists.

`shapes` returns the design's real shapes followed by these. The payload sent to the viewer carries them separately as
``virtual_shapes``.
"""
from __future__ import annotations

import hashlib
import json

from backend.services import junctions

# First id of a virtual shape. Real shape ids are counted from 0 and never get this high.
BASE_ID = 1_000_000
OPEN_END = 'open end'
JJ_WIRE = 'jj'

_cache: dict[str, list[dict]] = {}
# Number of designs whose virtual shapes are kept; the oldest entry is dropped first.
_MAX_CACHE = 16


def is_virtual_id(shape_id) -> bool:
    """True when `shape_id` belongs to a virtual shape. Ids that are not integers are never virtual."""
    try:
        return int(shape_id) >= BASE_ID
    except (TypeError, ValueError):
        return False


def _signature(design: dict) -> str:
    """Hash of the parts of the design the virtual shapes depend on, used as the cache key."""
    key = json.dumps([design.get('units'), design.get('open_ends') or [], design.get('jj_wires') or [],
                      design.get('jj_points') or [], design.get('jj_circuits') or []], sort_keys=True, default=str)
    return hashlib.sha1(key.encode()).hexdigest()


def _junction_metal(stub: dict) -> dict:
    """Junction metal geometry by wire or circuit id, or an empty dict if the layout fails.

    A preview problem must never break the page, so every exception is swallowed here.
    """
    try:
        return junctions.layout(stub)['metal']
    except Exception:
        return {}


def build(design: dict) -> list[dict]:
    """Compute the virtual shapes of a design.

    Parameters
    ----------
    design : dict
        The exported design payload.

    Returns
    -------
    list of dict
        One shape dict per open end, junction wire and simulated junction circuit that has geometry, with ids counted
        up from `BASE_ID`. The list is cached by `_signature` and shared between calls, so callers must not mutate it.
    """
    signature = _signature(design)
    cached = _cache.get(signature)
    if cached is not None:
        return cached
    from backend.services.geometry_export import encode_polygons

    virtual: list[dict] = []

    def add(component, element, layer, chip, subtract, polygons, tag):
        virtual.append({'id': BASE_ID + len(virtual), 'component': component, 'element': element, 'kind': 'poly',
                        'layer': int(layer), 'chip': chip, 'subtract': subtract, 'helper': False,
                        'polygons': polygons, 'lines': [], 'virtual': tag})

    for open_end in design.get('open_ends') or []:
        if not open_end.get('polygon'):
            continue
        add(OPEN_END, open_end.get('name') or open_end.get('id') or 'open end', open_end.get('layer') or 1,
            open_end.get('chip') or 'main', True, [open_end['polygon']], 'open_end')

    if design.get('jj_wires'):
        # Only the wire metal is needed, not the ground lookup, so a stub design is enough.
        stub = {'units': design.get('units'), 'jj_wires': design['jj_wires'],
                'jj_points': design.get('jj_points') or [], 'ground': []}
        metal = _junction_metal(stub)
        for wire in design['jj_wires']:
            geometry = metal.get(wire['id'])
            if geometry is None or geometry.is_empty or geometry.area <= 0:
                continue
            add(JJ_WIRE, wire.get('name') or wire['id'], wire.get('layer') or 1, wire.get('chip') or 'main', False,
                encode_polygons(geometry), 'jj_wire')

    circuits = [circuit for circuit in design.get('jj_circuits') or [] if circuit.get('simulate')]
    if circuits:
        stub = {'units': design.get('units'), 'jj_circuits': circuits, 'ground': []}
        metal = _junction_metal(stub)
        for circuit in circuits:
            geometry = metal.get(circuit['id'])
            if geometry is None or geometry.is_empty or geometry.area <= 0:
                continue
            add(JJ_WIRE, circuit.get('name') or circuit['id'], circuit.get('layer') or 1, circuit.get('chip') or 'main', False,
                encode_polygons(geometry), 'jj_circuit')

    if len(_cache) >= _MAX_CACHE:
        _cache.pop(next(iter(_cache)))
    _cache[signature] = virtual
    return virtual


def shapes(design: dict) -> list[dict]:
    """The design's real shapes followed by its virtual ones."""
    return list(design.get('shapes') or []) + build(design)


def keys(design: dict) -> set[tuple[str, str]]:
    """(component, element) of every virtual shape: what a fine-mesh rule may name besides real shapes."""
    return {(shape['component'], shape['element']) for shape in build(design)}
