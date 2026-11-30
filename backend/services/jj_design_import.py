"""Junction circuits from a Design-tab build, which `geometry_export.export_design` adds as the design's ``jj_circuits``.

Two things in a Design-tab build stand for a junction.

``JunctionCircuit`` (backend/services/layout/metal_internal/junction_circuit.py) has a ``template`` (``'single'``,
``'squid'`` or ``'custom'``), ``settings`` in um, a hand-drawn ``spec`` for ``'custom'``, a base-metal ``layer``,
``pos_x``/``pos_y`` and an ``orientation``. Its circuit frame is in um, with the origin at the component's position,
turned by its orientation. It becomes a circuit with ``simulate`` on, with the id ``'design:<component name>'``.

A junction connection (layout/engine_metal.py, layout/metal_junction.py) is a junction class of the design tool drawn
between two pins, with leads to it. What was drawn is kept in the design's metadata. ``qudes_junctions`` holds each
junction's middle, the way its line runs pin to pin, its length along that line and its width across, in design units.
``qudes_junction_leads`` holds each connection's lead paths and width. It becomes a circuit with ``simulate`` on: the
leads are wires of their width, and each junction is a sheet joining them, as long as the junction drawn (along its
line) and as wide as the leads (or as the junction drawn, without leads). That lumped junction takes the place of the
junction's own drawing. Its id is ``'design:<connection id>_jj'`` and its name the connection's id, so its junction is
``'<connection id>_jj'``.

Each circuit has source ``'design'``. The fixed id lets a rebuilt design match the circuit again and keep the user's
simulate toggle (see ``design_loader._merge_circuits``). The junctions' own drawings (kind ``'junction'``) stay out of
every simulation because the circuit stands for them.

Option values are what Qiskit Metal stores: strings such as ``'20um'``, or numbers in design units. A ``parse`` callable
turns one into design units. The build passes ``QDesign.parse_value``; otherwise `simple_parser` provides one.
"""
from __future__ import annotations

import json
import math
import re

from backend.services import jj_circuit as jc
from backend.services import junctions

CIRCUIT_CLASS = 'JunctionCircuit'
# Length of one unit in um.
UNIT_UM = jc.UNIT_UM
# A number with an optional unit suffix, such as '20um', '-1.5e-3 mm' or '7'.
_NUM = re.compile(r'^\s*([-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?)\s*([a-zA-Z]*)\s*$')
# How deep a design variable may refer to another before parsing gives up (guards against cycles).
_MAX_VARIABLE_DEPTH = 8


def simple_parser(units: str, variables: dict | None = None):
    """Build a parser from option values to design units, for when no QDesign is at hand.

    Parameters
    ----------
    units : str
        The design's length unit (``'mm'`` if empty).
    variables : dict, optional
        Design variables by name. A value that names one is read through it.

    Returns
    -------
    callable
        ``parse(value)`` returning a float in design units. It accepts a number with a length unit, a bare number
        (already in design units) or the name of a design variable holding one, and raises ``ValueError`` otherwise.
    """
    per_um = 1.0 / UNIT_UM.get(units or 'mm', 1e3)
    variables = variables or {}

    def parse(value, depth=0):
        if isinstance(value, (bool, int, float)):
            return float(value)
        text = str(value).strip()
        match = _NUM.match(text)
        if match:
            unit = match.group(2).lower()
            if not unit:
                return float(match.group(1))
            if unit in UNIT_UM:
                return float(match.group(1)) * UNIT_UM[unit] * per_um
        if text in variables and depth < _MAX_VARIABLE_DEPTH:
            return parse(variables[text], depth + 1)
        raise ValueError(f'cannot read {value!r} as a length')
    return parse


def _opt(options: dict, key: str, default=None):
    """An option's value, with `default` for a missing, ``None`` or empty-string value."""
    value = options.get(key, default)
    if value is None or value == '':
        return default
    return value


def _json_option(value, empty):
    """An option that may be stored as JSON text. Blank text gives `empty`; other values pass through."""
    if not isinstance(value, str):
        return value
    if not value.strip():
        return empty
    return json.loads(value)


def _kept_as_is(key: str, value) -> bool:
    """Whether a setting is taken as it is rather than read as a length.

    Words (triangle_sides), the cut-out ('none' or its points), empty settings and numbers are kept as they are.
    """
    if key in jc.TEXT or key in jc.RINGS:
        return True
    return value is None or value == '' or isinstance(value, (bool, int, float, list, dict))


def circuit_of(comp: dict, parse, scale: float) -> dict:
    """Convert a JunctionCircuit component to a circuit dict, not yet normalized.

    Parameters
    ----------
    comp : dict
        The component as exported, with its ``options``.
    parse : callable
        Option value to design units, used for settings given with a unit such as ``'2um'``.
    scale : float
        Length of one design unit in um.

    Returns
    -------
    dict
        ``template``, ``settings`` (in um, empty for 'custom') and ``spec``.
    """
    o = comp.get('options') or {}
    template = str(_opt(o, 'template', 'custom')).strip().lower()
    spec = _json_option(o.get('spec'), None)
    if spec is not None and not isinstance(spec, dict):
        raise ValueError('spec must be an object')
    raw_settings = _json_option(o.get('settings') or {}, {})
    if not isinstance(raw_settings, dict):
        raise ValueError('settings must be an object')
    settings = {}
    for key, value in raw_settings.items():
        if _kept_as_is(key, value):
            settings[key] = value
            continue
        try:
            settings[key] = float(value)
        except (TypeError, ValueError):
            settings[key] = round(parse(value) * scale, 9)
    if template == 'custom':
        settings = {}
    return {'template': template, 'settings': settings, 'spec': spec}


def _lead_wires(lead: dict, scale: float) -> list[dict]:
    """Return a connection's lead paths as circuit wires, in um. A lead without a width gives no wires."""
    lead_width = float(lead.get('width') or 0.0) * scale
    wires = []
    for index, points in enumerate(lead.get('paths') or []):
        if len(points) < 2 or lead_width <= 0:
            continue
        wires.append({'id': f'lead{index + 1}',
                      'points': [[round(float(x) * scale, 9), round(float(y) * scale, 9)] for x, y in points],
                      'width': round(lead_width, 9)})
    return wires


def connection_circuits(design: dict, records: dict | None, leads: dict | None) -> list[dict]:
    """Return the junction connections of a build as circuit dicts, not yet normalized.

    Parameters
    ----------
    design : dict
        The exported design, with its ``units`` and ``components``.
    records : dict or None
        The design's ``metadata['qudes_junctions']``: junction component name -> {connection, class, x, y, angle,
        length, width, layer, chip}, in design units.
    leads : dict or None
        The design's ``metadata['qudes_junction_leads']``: connection id -> {owner, paths, width}.

    Returns
    -------
    list of dict
        One circuit per connection, in the design's own frame (um, ``at`` the origin). The lead paths are wires, and
        each junction is a wire as long as the junction, along its line, as wide as the leads (or as the junction,
        without leads), with the junction on it filling that wire.

    Raises
    ------
    ValueError
        When a junction drawn has no length or no width along its line.
    """
    scale = UNIT_UM.get(design.get('units') or 'mm', 1e3)
    names = {c.get('name') for c in design.get('components') or []}
    by_connection: dict[str, list] = {}
    for comp, record in sorted((records or {}).items()):
        if comp in names and record.get('connection'):
            by_connection.setdefault(str(record['connection']), []).append((comp, record))
    circuits = []
    for connection_id, drawn in by_connection.items():
        lead = (leads or {}).get(connection_id) or {}
        lead_width = float(lead.get('width') or 0.0) * scale
        wires = _lead_wires(lead, scale)
        # Decided before the loop below adds each junction's own wire to the list.
        has_leads = bool(wires)
        spots = []
        for index, (comp, record) in enumerate(drawn):
            length = float(record['length']) * scale
            across = lead_width if has_leads else float(record['width']) * scale
            if length <= 0 or across <= 0:
                raise ValueError(f'{comp}: the junction drawn has no length or no width along its line')
            angle = math.radians(float(record['angle']))
            cx, cy = float(record['x']) * scale, float(record['y']) * scale
            half_x, half_y = math.cos(angle) * length / 2, math.sin(angle) * length / 2
            wire_id = f'bridge{index + 1}'
            wires.append({'id': wire_id,
                          'points': [[round(cx - half_x, 9), round(cy - half_y, 9)],
                                     [round(cx + half_x, 9), round(cy + half_y, 9)]],
                          'width': round(across, 9)})
            # The sheet is the junction's box: taper, finger and gap together are as long as the junction drawn, and
            # as wide as its wire.
            third = round(length / 3, 9)
            spots.append({'id': 'jj' if index == 0 else f'jj{index + 1}', 'wire': wire_id,
                          'at': [round(cx, 9), round(cy, 9)], 'angle': round(float(record['angle']) % 360, 9),
                          'width': round(across, 9), 'taper_length': third, 'finger_length': third,
                          'gap': round(length - 2 * third, 9)})
        first, first_record = drawn[0]
        circuits.append({'id': f'design:{connection_id}_jj', 'name': connection_id, 'template': 'custom',
                         'settings': {}, 'spec': {'pads': [], 'wires': wires, 'junctions': spots},
                         'at': [0.0, 0.0], 'angle': 0.0, 'layer': int(first_record.get('layer') or 1),
                         'chip': first_record.get('chip') or 'main', 'simulate': True, 'source': 'design',
                         'component': first, 'component_class': str(first_record.get('class') or '')})
    return circuits


def from_components(design: dict, parse=None, records: dict | None = None, leads: dict | None = None) -> tuple[list[dict], list[str]]:
    """Collect the junction circuits of an exported design.

    Parameters
    ----------
    design : dict
        What `export_design` returns, with its ``components``, ``units``, ``variables``, ``chips`` and ``shapes``.
    parse : callable, optional
        Option value to design units. Defaults to `simple_parser` for the design's units and variables.
    records, leads : dict, optional
        The design's junction connections, see `connection_circuits`.

    Returns
    -------
    tuple of (list of dict, list of str)
        The normalized circuits of its JunctionCircuit components and its junction connections, and notes about what
        was left out, saying why.
    """
    scale = UNIT_UM.get(design.get('units') or 'mm', 1e3)
    parse = parse or simple_parser(design.get('units') or 'mm', design.get('variables'))
    circuits, notes, taken = [], [], set()
    entries = []
    for comp in design.get('components') or []:
        if comp.get('class_name') != CIRCUIT_CLASS:
            continue
        o = comp.get('options') or {}
        try:
            circuit = circuit_of(comp, parse, scale)
            at = [round(parse(_opt(o, 'pos_x', 0)), 9), round(parse(_opt(o, 'pos_y', 0)), 9)]
            angle = float(parse(_opt(o, 'orientation', 0)))
            layer = int(float(parse(_opt(o, 'layer', 1))))
        except (ValueError, TypeError, KeyError, jc.CircuitError) as exc:
            notes.append(f"{comp.get('name')}: {exc}")
            continue
        if not math.isfinite(angle):
            notes.append(f"{comp.get('name')}: its orientation is not a number")
            continue
        entries.append({**circuit, 'id': f"design:{comp['name']}", 'name': comp['name'], 'at': at, 'angle': angle,
                        'layer': layer, 'chip': o.get('chip') or 'main', 'simulate': True,
                        'source': 'design', 'component': comp['name'], 'component_class': CIRCUIT_CLASS})
    if records:
        try:
            entries += connection_circuits(design, records, leads)
        except (ValueError, TypeError, KeyError) as exc:
            notes.append(f'Junction connections: {exc}')
    for entry in entries:
        try:
            (normalized,) = junctions.normalize_circuits([entry], design, taken=taken)
        except junctions.JunctionError as exc:
            notes.append(str(exc))
            continue
        taken.update(junction['name'] for junction in normalized['junctions'])
        circuits.append(normalized)
    return circuits, notes
