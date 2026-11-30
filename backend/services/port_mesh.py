"""Fine meshing of port objects through mesh rules of kind 'port'.

A port object is anything that is an excitation or boundary sheet in the Ansys model: a drawn lumped port or wave port
(``ports.py``), or a junction (``junctions.py``). For a junction that is its sheet, or both sheets of a SQUID, whether
it is modeled as a lumped port or an RLC boundary. Selecting port objects in the viewer's Port mode and pressing Fine
mesh adds a rule::

    {kind: 'port', id, name, shapes: [[type, id]], length_um, length_edited, feature_um, label, local,
     left_um, right_um, above_um, below_um, window_preview}

The type is 'port' (``ports[].id``) or 'jj' (``jj_points[].id``, or ``'<circuit id>:<junction id>'`` for a junction of
a junction circuit). This is the only place a port or junction sheet gets a length mesh. Without a rule nothing is
meshed and AEDT meshes the sheet itself, adaptively.

``length_um`` is proposed from the object until the user edits it. For a port it is half the integration line
(``feature_um`` is the line's length). For a junction it is half its smaller side (``junctions.auto_mesh_um``, and
``feature_um`` is that side).

Only wave ports use ``local``, which is on by default. It restricts the mesh to a window of the port around its CPW,
from ``left_um`` left of the left-hand ground edge to ``right_um`` right of the right-hand one, and from ``below_um``
under the metal to ``above_um`` over it. The defaults are 6, 6, 2 and 2 um (``ports.MESH_WINDOW_DEFAULTS``).
``window_preview`` is that window along the port's edge in design units, for the viewer, and None otherwise.

For the builder, ``apply_to_ports(design)`` turns the rules into the per-port fields ``ansys_build.add_design_ports``
reads (``mesh_on``, ``mesh_um``, ``mesh_local``, the margins and ``mesh_window``). Junction sheets get their length
through ``junctions.layout`` (``mesh_jj_um``) from the same rules.
"""
from __future__ import annotations

import math

from backend.services import junctions, ports as ports_mod
from backend.services.geometry_export import um_per_unit

TYPES = ('port', 'jj')
FALLBACK_UM = 5.0  # mesh length of a port whose own size gives no proposal, in um

_MARGIN_KEYS = ('left_um', 'right_um', 'above_um', 'below_um')


def _margins(r: dict) -> dict:
    """The rule's wave-port window margins in um, with the defaults for blank ones."""
    margins = {}
    for key in _MARGIN_KEYS:
        default = ports_mod.MESH_WINDOW_DEFAULTS[f'mesh_{key}']
        value = r.get(key)
        if value is None or value == '':
            value = default
        margins[key] = float(value)
    return margins


def _drawn_port_object(port: dict, um: float) -> dict:
    """The object entry of a drawn lumped or wave port."""
    feature = None
    if port.get('line'):
        (ax, ay), (bx, by) = port['line']
        feature = round(math.hypot(bx - ax, by - ay) * um, 3)
    auto = ports_mod.auto_mesh_um(port, um)
    if not auto:
        auto = FALLBACK_UM
    return {'type': 'port', 'id': port['id'], 'name': port['name'], 'kind': port['kind'],
            'feature_um': feature, 'auto_um': round(auto, 3)}


def _junction_object(object_id: str, name: str, width_um: float, length_um: float) -> dict:
    """The object entry of a junction sheet of the given size in um."""
    return {'type': 'jj', 'id': object_id, 'name': name, 'kind': 'junction',
            'feature_um': round(min(width_um, length_um), 4),
            'auto_um': junctions.auto_mesh_um(width_um, length_um)['jj']}


def objects(design: dict) -> dict[tuple[str, str], dict]:
    """Every port object of the design.

    Returns
    -------
    dict
        (type, id) -> ``{'type', 'id', 'name', 'kind', 'feature_um', 'auto_um'}``. The kind is 'wave', 'lumped' or
        'junction'. ``auto_um`` is the proposed mesh length and ``feature_um`` the size it is half of, both in um.
    """
    found: dict[tuple[str, str], dict] = {}
    um = um_per_unit(design)
    for port in design.get('ports') or []:
        found[('port', port['id'])] = _drawn_port_object(port, um)
    wires = {wire['id']: wire for wire in design.get('jj_wires') or []}
    for point in design.get('jj_points') or []:
        wire = wires.get(point['wire'])
        # A point always has its wire after normalize; its own length stands in otherwise.
        width = wire['width_um'] if wire else point['length_um']
        found[('jj', point['id'])] = _junction_object(point['id'], point['name'], width, point['length_um'])
    # Each junction of a junction circuit is a port object of its own. This holds while the circuit is not simulated
    # too, so turning it off and on keeps its rules.
    for circuit in design.get('jj_circuits') or []:
        for junction in circuit.get('junctions') or []:
            object_id = f"{circuit['id']}:{junction['id']}"
            found[('jj', object_id)] = _junction_object(object_id, junction['name'], junction['width_um'],
                                                        junction['length_um'])
    return found


_WHAT = {'wave': 'wave port', 'lumped': 'lumped port', 'junction': 'junction'}


def describe(design: dict, rule: dict) -> dict:
    """What a port rule is about in the current design.

    Names follow renames of the port or junction.

    Returns
    -------
    dict
        ``{'object_kind', 'label', 'auto_um'}``. The kind is 'wave', 'lumped', 'junction', or None when none of the
        rule's objects exists any more. The label reads like 'wave port: W1'.
    """
    known = objects(design)
    found = [known[tuple(key)] for key in rule['shapes'] if tuple(key) in known]
    if not found:
        return {'object_kind': None, 'label': rule.get('label'), 'auto_um': None}
    first = found[0]
    names = ', '.join(entry['name'] for entry in found)
    plural = 's' if len(found) > 1 else ''
    return {'object_kind': first['kind'], 'label': f"{_WHAT[first['kind']]}{plural}: {names}",
            'auto_um': first['auto_um']}


def _picked_key(item) -> tuple[str, str]:
    """(type, id) of a picked object given as [type, id] or {'type', 'id'}."""
    if isinstance(item, dict):
        return str(item['type']), str(item['id'])
    return str(item[0]), str(item[1])


def propose(design: dict, picked: list) -> list[dict]:
    """One rule per picked port object, sized from the object.

    Parameters
    ----------
    design : dict
        The design.
    picked : list
        The picked objects as ``[[type, id], ...]`` or ``[{'type', 'id'}, ...]``. Duplicates and unknown objects are
        skipped.

    Raises
    ------
    MeshRuleError
        When nothing usable was picked.
    """
    from backend.services.mesh_rules import MeshRuleError

    known = objects(design)
    rules, seen = [], set()
    for item in picked or []:
        key = _picked_key(item)
        if key in seen or key not in known:
            continue
        seen.add(key)
        entry = known[key]
        draft = {'shapes': [list(key)], 'length_um': entry['auto_um'], 'length_edited': False,
                 'feature_um': entry['feature_um'], 'label': f"{_WHAT[entry['kind']]}: {entry['name']}"}
        rules.append(normalize_rule(draft, 0, f"mesh_{entry['name']}", [list(key)], entry['auto_um']))
    if not rules:
        raise MeshRuleError('Select wave ports, lumped ports or junctions (Port mode) to fine-mesh.')
    return rules


def normalize_rule(r: dict, i: int, name: str, shapes: list, length: float) -> dict:
    """The stored form of a port rule (see the module docstring).

    Parameters
    ----------
    r : dict
        The rule as given.
    i : int
        The rule's position, for messages.
    name : str
        The rule's name.
    shapes : list
        Its [type, id] objects.
    length : float
        Its mesh length in um.

    Raises
    ------
    MeshRuleError
        For an unknown object type or a negative window size.
    """
    from backend.services.mesh_rules import DEFAULT_BAND_UM, MeshRuleError

    for object_type, _ in shapes:
        if object_type not in TYPES:
            raise MeshRuleError(f"Mesh rule {i + 1}: unknown port object type {object_type!r}.")
    margins = _margins(r)
    if any(value < 0 for value in margins.values()):
        raise MeshRuleError(f'Mesh rule {i + 1}: the mesh window sizes cannot be negative.')
    label = r.get('label') or 'port: ' + ', '.join(object_id for _, object_id in shapes)
    return {'kind': 'port', 'id': str(r.get('id') or f'm{i + 1}'), 'name': name, 'shapes': shapes,
            'length_um': length, 'length_edited': bool(r.get('length_edited')), 'feature_um': r.get('feature_um'),
            'label': label, 'local': bool(r.get('local', True)), **margins,
            # The common rule fields, so every consumer can treat all rules alike.
            'band': False, 'band_um': DEFAULT_BAND_UM, 'band_mesh_um': None, 'band_mesh_edited': False,
            'band_steps': [], 'band_extend_um': 0.0, 'band_extends': [], 'band_joins': [],
            'subdivide': False, 'pieces': [], 'cuts': [], 'overrides': []}


def _wave_with_rule(port: dict, rule: dict) -> dict:
    """The wave port with the rule's local-window fields."""
    margins = _margins(rule)
    return {**port, 'mesh_local': bool(rule.get('local', True)), 'mesh_left_um': margins['left_um'],
            'mesh_right_um': margins['right_um'], 'mesh_above_um': margins['above_um'],
            'mesh_below_um': margins['below_um']}


def window_preview(design: dict, rule: dict):
    """A wave-port rule's local mesh window along the port's edge, as [[x, y], [x, y]] in design units, else None."""
    ports = {port['id']: port for port in design.get('ports') or []}
    for object_type, object_id in rule['shapes']:
        port = ports.get(object_id) if object_type == 'port' else None
        if port and port['kind'] == 'wave' and rule.get('local', True):
            try:
                return ports_mod.mesh_window(design, _wave_with_rule(port, rule))
            except Exception:  # a preview never blocks an edit
                return None
    return None


def rule_of(design: dict, type_: str, id_: str) -> dict | None:
    """The design's port rule that covers the object ``(type_, id_)``, or None."""
    for rule in design.get('mesh_rules') or []:
        if rule.get('kind') == 'port' and [type_, id_] in [list(key) for key in rule['shapes']]:
            return rule
    return None


def apply_to_ports(design: dict) -> list[dict]:
    """The design's ports with the fields the builder meshes by, taken from the rules.

    Every port gets ``mesh_on`` (whether a rule exists) and ``mesh_um``. Wave ports with a rule also get
    ``mesh_local``, the margins and ``mesh_window``. A port without a rule is not meshed (``mesh_on`` False).
    """
    meshed_ports = []
    for port in design.get('ports') or []:
        rule = rule_of(design, 'port', port['id'])
        bare = {key: value for key, value in port.items() if not key.startswith('mesh_')}
        if rule is None:
            meshed_ports.append({**bare, 'mesh_on': False, 'mesh_um': None})
            continue
        bare.update({'mesh_on': True, 'mesh_um': float(rule['length_um'])})
        if port['kind'] == 'wave':
            bare = _wave_with_rule(bare, rule)
            bare['mesh_window'] = ports_mod.mesh_window(design, bare)
        meshed_ports.append(bare)
    return meshed_ports


def prune(design: dict, rules: list[dict]) -> list[dict]:
    """The rules without references to things that no longer exist.

    Those are port objects (a deleted port or junction), open ends and junction wires (virtual shapes). A rule left
    with nothing is dropped. References to real shapes are left alone, since boolean edits keep their own bookkeeping.
    """
    from backend.services import virtual_shapes

    existing_objects = set(objects(design))
    virtual = virtual_shapes.keys(design)
    virtual_kinds = {virtual_shapes.OPEN_END, virtual_shapes.JJ_WIRE}
    kept_rules = []
    for rule in rules or []:
        if rule.get('kind') == 'port':
            keep = [key for key in rule['shapes'] if tuple(key) in existing_objects]
        else:
            keep = [key for key in rule['shapes'] if key[0] not in virtual_kinds or tuple(key) in virtual]
        if not keep:
            continue
        if len(keep) != len(rule['shapes']):
            kept_rules.append({**rule, 'shapes': keep})
        else:
            kept_rules.append(rule)
    return kept_rules
