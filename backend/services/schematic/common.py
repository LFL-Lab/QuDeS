"""Code shared by the Schematic tab's three engines.

The engines are ``skrf/`` (scikit-rf circuits), ``jc/`` (JosephsonCircuits.jl harmonic balance) and ``scq/``
(scqubits). Each owns its library of elements, its document format and its solver, and a document of one engine is
never read by another.

What they share is structure, not electrical knowledge: the error type, the sheet (components with named terminals
and wires between terminals), the node bookkeeping and the parameter reader. No engine's catalog is known here; the
callers pass their catalog definitions in.
"""
from __future__ import annotations

import copy
import math
import re
from collections.abc import Callable, Iterable
from typing import Any

from backend.services.schematic.units import QuantityError, parse_quantity

_ID = re.compile(r'^[A-Za-z][A-Za-z0-9_]*$')
_NAME = re.compile(r'^[A-Za-z0-9][A-Za-z0-9_\-]*$')
RESERVED_IDS = frozenset({'GND'})
ROTATIONS = (0, 90, 180, 270)
GND = ('', 'GND')  # the ground node's key

# Engine key -> the name the user sees.
_ENGINE_LABELS = {'skrf': 'scikit-rf', 'jc': 'JosephsonCircuits', 'scq': 'scqubits'}


class SchematicError(ValueError):
    """A problem the user can fix.

    Parameters
    ----------
    message : str
        The text shown to the user.
    component : str, optional
        Id of the component to highlight, if there is one.
    """

    def __init__(self, message: str, component: str | None = None):
        super().__init__(message)
        self.component = component


def text(value: Any) -> str:
    """Return a parameter value as the text stored in a document.

    Booleans become ``'true'``/``'false'``, whole floats lose their ``.0``, None becomes ``''`` and everything else is
    stripped text.
    """
    if isinstance(value, bool):
        return str(value).lower()
    if isinstance(value, float) and value.is_integer():
        return str(int(value))
    if value is None:
        return ''
    return str(value).strip()


def coord(value: Any, what: str) -> float:
    """Return `value` as a finite float.

    Raises
    ------
    SchematicError
        If `value` is not a number or not finite; `what` names it in the message.
    """
    try:
        number = float(value)
    except (TypeError, ValueError):
        raise SchematicError(f'{what} must be a number, got {value!r}') from None
    if not math.isfinite(number):
        raise SchematicError(f'{what} must be finite')
    return number


def check_name(doc: dict, default: str) -> str:
    """Return the document's name (or `default`), checked to be usable as a file name."""
    name = doc.get('name', default)
    if not isinstance(name, str) or not _NAME.match(name):
        raise SchematicError(f'Name {name!r} should be letters, digits, "_" or "-"')
    return name


def check_engine(doc: dict, engine: str, engine_optional: bool = False) -> None:
    """Check that `doc` belongs to `engine`.

    A document carries the engine it belongs to. Documents of another engine are refused, not translated.

    Parameters
    ----------
    doc : dict
        The document.
    engine : str
        The engine key (``'skrf'``, ``'jc'`` or ``'scq'``).
    engine_optional : bool
        Accept a document with no ``engine`` key.

    Raises
    ------
    SchematicError
        If the document names another engine or none.
    """
    found = doc.get('engine')
    if found is None and engine_optional:
        return
    if found == engine:
        return
    wanted = _ENGINE_LABELS[engine]
    if found in _ENGINE_LABELS:
        other = _ENGINE_LABELS[found]
        raise SchematicError(f'This is a {other} schematic; open it in the {other} engine, not in {wanted}')
    raise SchematicError(f'This schematic does not say it belongs to the {wanted} engine (engine: {found!r})')


def normalize_sheet(doc: dict, defs: dict[str, dict],
                    terminals_of: Callable[[str, dict], list[str]]) -> tuple[list[dict], list[dict]]:
    """Validate the components and wires of `doc` against one engine's catalog.

    Parameters
    ----------
    doc : dict
        The raw document with ``components`` and ``wires`` lists.
    defs : dict
        The engine's catalog, component type -> catalog entry.
    terminals_of : callable
        ``terminals_of(type, params)`` gives the terminal names of a component.

    Returns
    -------
    components, wires : list of dict
        Normalized copies. Every component holds all parameters of its type as text, missing ones at their default.

    Raises
    ------
    SchematicError
        On the first problem found.
    """
    by_id: dict[str, dict] = {}
    for raw in doc.get('components') or []:
        component = _normalize_component(raw, by_id, defs)
        by_id[component['id']] = component

    wires: list[dict] = []
    seen: set[str] = set()
    for raw in doc.get('wires') or []:
        if not isinstance(raw, dict):
            raise SchematicError('Each wire must be an object')
        wire_id = str(raw.get('id') or f'w{len(wires) + 1}')
        if wire_id in seen:
            raise SchematicError(f'Two wires are called {wire_id}')
        seen.add(wire_id)
        end_a = _endpoint(raw.get('a'), wire_id, by_id, terminals_of)
        end_b = _endpoint(raw.get('b'), wire_id, by_id, terminals_of)
        if end_a == end_b:
            raise SchematicError(f'Wire {wire_id} starts and ends on the same terminal', end_a['component'])
        route = 'vh' if raw.get('route') == 'vh' else 'hv'
        wires.append({'id': wire_id, 'a': end_a, 'b': end_b, 'route': route})
    return list(by_id.values()), copy.deepcopy(wires)


def _normalize_component(raw: Any, by_id: dict[str, dict], defs: dict[str, dict]) -> dict:
    """One validated component of the sheet; `by_id` holds the components read so far."""
    if not isinstance(raw, dict):
        raise SchematicError('Each component must be an object')
    component_id = str(raw.get('id', ''))
    type_ = raw.get('type')
    if type_ not in defs:
        raise SchematicError(f'{component_id or "A component"} has an unknown type {type_!r}')
    if not _ID.match(component_id) or component_id in RESERVED_IDS:
        raise SchematicError(
            f'Component name {component_id!r} should start with a letter and use letters, digits and "_"')
    if component_id in by_id:
        raise SchematicError(f'Two components are called {component_id}', component_id)
    raw_params = raw.get('params') or {}
    if not isinstance(raw_params, dict):
        raise SchematicError(f'{component_id}: params must be an object', component_id)
    rotation = int(coord(raw.get('rotation', 0), f'{component_id} rotation')) % 360
    if rotation not in ROTATIONS:
        raise SchematicError(f'{component_id}: rotation must be 0, 90, 180 or 270', component_id)
    return {
        'id': component_id, 'type': type_,
        'x': coord(raw.get('x', 0), f'{component_id} x'), 'y': coord(raw.get('y', 0), f'{component_id} y'),
        'rotation': rotation, 'mirror': bool(raw.get('mirror', False)),
        'params': {p['key']: text(raw_params.get(p['key'], p['default'])) for p in defs[type_]['params']},
    }


def _endpoint(raw: Any, wire_id: str, by_id: dict[str, dict], terminals_of) -> dict:
    """One end of a wire, checked to name an existing component and one of its terminals."""
    if not isinstance(raw, dict) or not raw.get('component') or raw.get('terminal') in (None, ''):
        raise SchematicError(f'Wire {wire_id} needs a component and a terminal at each end')
    component_id, terminal = str(raw['component']), str(raw['terminal'])
    if component_id not in by_id:
        raise SchematicError(f'Wire {wire_id} goes to {component_id}, which is not in the schematic')
    component = by_id[component_id]
    if terminal not in terminals_of(component['type'], component['params']):
        raise SchematicError(f'Wire {wire_id}: {component_id} has no terminal {terminal!r}', component_id)
    return {'component': component_id, 'terminal': terminal}


def start_document(doc: Any, engine: str, empty: Callable[[], dict], engine_optional: bool = False) -> dict:
    """Run the first steps every engine's ``normalize`` shares.

    Parameters
    ----------
    doc : Any
        The raw document; it has to be an object of `engine`.
    engine : str
        The engine key.
    empty : callable
        Returns the engine's empty document.
    engine_optional : bool
        Accept a document with no ``engine`` key.

    Returns
    -------
    dict
        The engine's empty document with the checked name, for the engine to fill in its own sections and the sheet.
    """
    if not isinstance(doc, dict):
        raise SchematicError('A schematic must be an object')
    check_engine(doc, engine, engine_optional)
    normalized = empty()
    normalized['name'] = check_name(doc, normalized['name'])
    return normalized


def normalize_dict(raw: Any, spec: dict[str, Any], what: str) -> dict[str, str]:
    """Return `raw` as an object with exactly the keys of `spec`, each as text.

    Missing keys take the value in `spec`. `what` names the object in the error message.
    """
    raw = raw or {}
    if not isinstance(raw, dict):
        raise SchematicError(f'{what} must be an object')
    return {key: text(raw.get(key, default)) for key, default in spec.items()}


def public_components(defs: dict[str, dict], types: Iterable[str]) -> list[dict]:
    """Return the catalog entries `types` as the catalog endpoint sends them, without the internal fields."""
    public = []
    for type_ in types:
        entry = defs[type_]
        public.append({'type': type_, 'label': entry['label'], 'category': entry['category'],
                       'prefix': entry['prefix'], 'terminals': entry['terminals'],
                       'description': entry['description'], 'params': entry['params']})
    return public


# ------------------------------------------------------------------ numbers

def _param_spec(c: dict, defs: dict[str, dict], key: str) -> dict:
    """The catalog entry of parameter `key` of component `c`."""
    return next(p for p in defs[c['type']]['params'] if p['key'] == key)


def quantity(c: dict, defs: dict[str, dict], key: str, *, positive: bool = False, nonneg: bool = False) -> float:
    """Return parameter `key` of component `c` in SI units.

    A bare number is read in the parameter's display unit (see ``units.parse_quantity``).

    Parameters
    ----------
    c : dict
        A normalized component.
    defs : dict
        The engine's catalog.
    key : str
        The parameter key.
    positive, nonneg : bool
        Require the value to be > 0, or >= 0.

    Raises
    ------
    SchematicError
        If the value is empty, unreadable or out of range; it names the component.
    """
    spec = _param_spec(c, defs, key)
    what = f"{c['id']} {spec['label'].lower()}"
    raw = c['params'].get(key, '')
    if str(raw).strip() == '':
        raise SchematicError(f'{what} is empty', c['id'])
    try:
        value = parse_quantity(raw, spec['unit'], what)
    except QuantityError as exc:
        raise SchematicError(str(exc), c['id']) from None
    if positive and value <= 0:
        raise SchematicError(f'{what} must be positive', c['id'])
    if nonneg and value < 0:
        raise SchematicError(f'{what} cannot be negative', c['id'])
    return value


def choice(c: dict, defs: dict[str, dict], key: str) -> str:
    """Return parameter `key` of component `c`, which has to be one of the options its catalog entry lists."""
    spec = _param_spec(c, defs, key)
    value = c['params'].get(key, '').strip().lower()
    options = [option['value'] if isinstance(option, dict) else option for option in spec['options']]
    if value not in options:
        raise SchematicError(f"{c['id']} {spec['label'].lower()} is one of {', '.join(options)}", c['id'])
    return value


# ------------------------------------------------------------------ nodes

def port_numbers(ports: list[dict]) -> list[dict]:
    """Return the port components ordered by port number.

    Ports without a number get the lowest free numbers, in drawing order.

    Raises
    ------
    SchematicError
        If a number is not a whole number, is below 1, or is used twice.
    """
    owner_of: dict[int, str] = {}
    for port in ports:
        raw = port['params'].get('num', '').strip()
        if not raw:
            continue
        try:
            number = int(float(raw))
        except ValueError:
            raise SchematicError(f"{port['id']} port number must be a whole number", port['id']) from None
        if number < 1:
            raise SchematicError(f"{port['id']} port number must be 1 or more", port['id'])
        if number in owner_of:
            raise SchematicError(f"{port['id']} and {owner_of[number]} are both port {number}", port['id'])
        owner_of[number] = port['id']

    next_free = 1
    for port in ports:
        if port['params'].get('num', '').strip():
            continue
        while next_free in owner_of:
            next_free += 1
        owner_of[next_free] = port['id']

    number_of = {port_id: number for number, port_id in owner_of.items()}
    return sorted(ports, key=lambda port: number_of[port['id']])


def _find(parent: dict, x):
    """Root of `x` in the union-find forest `parent`, halving the path on the way."""
    while parent[x] != x:
        parent[x] = parent[parent[x]]
        x = parent[x]
    return x


def find_root(parent: dict, x):
    """Return the root of `x` in the union-find forest `parent` (path halving).

    An `x` not seen yet becomes a root of its own.
    """
    parent.setdefault(x, x)
    return _find(parent, x)


def net_map(doc: dict, terminals_of: Callable[[str, dict], list[str]]) -> dict[tuple[str, str], tuple]:
    """Map every (component, terminal) to its node key.

    All ground symbols share one node, which is also reachable as ``GND``.
    """
    parent: dict = {GND: GND}
    for c in doc['components']:
        for terminal in terminals_of(c['type'], c['params']):
            parent[(c['id'], terminal)] = (c['id'], terminal)
    for c in doc['components']:
        if c['type'] == 'ground':
            parent[_find(parent, (c['id'], 'g'))] = _find(parent, GND)
    for wire in doc['wires']:
        end_a = (wire['a']['component'], wire['a']['terminal'])
        end_b = (wire['b']['component'], wire['b']['terminal'])
        parent[_find(parent, end_a)] = _find(parent, end_b)
    nodes = {key: _find(parent, key) for key in parent if key != GND}
    return nodes | {GND: _find(parent, GND)}


def visible_from(seeds: set, elements: list[tuple[str, list[tuple]]], gnd: tuple) -> set[str]:
    """Return the ids of the elements a signal from the `seeds` nodes reaches without passing through ground.

    Parameters
    ----------
    seeds : set
        Node keys the signal starts from (the ports).
    elements : list of (id, nodes)
        Each element with the node of each terminal.
    gnd : tuple
        The ground node key.

    Notes
    -----
    What no port can see has no effect on a port, and a solver can choke on it, so the callers drop it.
    """
    reached = set(seeds) - {gnd}
    alive: set[str] = set()
    changed = True
    while changed:
        changed = False
        for element_id, keys in elements:
            live = {key for key in keys if key != gnd}
            if element_id not in alive and live & reached:
                alive.add(element_id)
                reached |= live
                changed = True
    return alive
