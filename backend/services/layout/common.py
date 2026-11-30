"""Helpers shared by the layout engines.

Nothing here imports a layout library, so every engine process and the backend itself can use it. The helpers sort
components into palette categories, read a cell function's signature into the parameters the Design tab can edit, turn
the UI's values back into call arguments, and format ports and script lines the same way for every engine.
"""
from __future__ import annotations

import enum
import inspect
import re
from typing import Any, Callable

UM_PER_MM = 1000.0

# Palette category -> words that put a component in it, checked in this order against the lowercased name.
_CATEGORIES = (
    ('Imported', ('imported_polygons',)),
    ('Qubits', ('transmon', 'flipmon', 'fluxonium', 'unimon', 'xmon', 'qubit')),
    ('Resonators', ('resonator',)),
    ('Couplers', ('coupler', 'tee')),
    ('Junctions', ('junction', 'squid')),
    ('Capacitors & inductors', ('capacitor', 'inductor', 'snspd')),
    ('Waveguides', ('straight', 'bend', 'open', 'short', 'taper', 'launcher', 'nxn', 'spiral', 'generic_path')),
    ('Test chips', ('test_chip', 'chip_edge')),
)
HIDDEN_SUFFIXES = ('_all_angle',)
HIDDEN_NAMES = {'transform_component'}


def category_of(name: str) -> str:
    """Return the palette category of a component name, or ``'Other'``."""
    low = name.lower()
    for label, words in _CATEGORIES:
        if any(w in low for w in words):
            return label
    return 'Other'


def is_listed(name: str) -> bool:
    """Return whether a library name is shown in the palette (not private, not a hidden helper)."""
    return not name.startswith('_') and name not in HIDDEN_NAMES and not name.endswith(HIDDEN_SUFFIXES)


def _is_number_pair(value: Any) -> bool:
    """Return whether `value` is a tuple or list of exactly two numbers (booleans excluded)."""
    if not isinstance(value, (tuple, list)) or len(value) != 2:
        return False
    return all(isinstance(v, (int, float)) and not isinstance(v, bool) for v in value)


def _param_kind(default: Any) -> str | None:
    """Return the UI type of a parameter from its default, or None when the UI cannot edit it."""
    # A layer such as LAYER.M1_DRAW is an int underneath, but it is not a number to edit.
    if isinstance(default, enum.Enum):
        return None
    if isinstance(default, bool):
        return 'boolean'
    if isinstance(default, int):
        return 'integer'
    if isinstance(default, float):
        return 'number'
    if isinstance(default, str):
        return 'string'
    if _is_number_pair(default):
        return 'pair'
    return None


def editable_params(fn: Callable) -> list[dict]:
    """List the parameters of `fn` that the UI can edit.

    Those are the parameters with a plain default: a number, a flag, a text or a pair of numbers. Specs of other
    components, layers and cross-sections keep their defaults.

    Parameters
    ----------
    fn : callable
        A cell function or component class.

    Returns
    -------
    list of dict
        ``{'name', 'type', 'default'}`` per parameter, plus ``'choices'`` for a ``Literal`` text parameter (type
        ``'choice'``). Empty when the signature cannot be read.
    """
    try:
        sig = inspect.signature(fn)
    except (TypeError, ValueError):
        return []
    params = []
    for name, p in sig.parameters.items():
        if p.kind in (p.VAR_POSITIONAL, p.VAR_KEYWORD) or p.default is p.empty:
            continue
        kind = _param_kind(p.default)
        choices = _literal_choices(p.annotation)
        if kind == 'string' and choices:
            # A parameter typed Literal['a', 'b', ...] is one of those values: a drop-down in the Design tab.
            params.append({'name': name, 'type': 'choice', 'choices': choices, 'default': p.default})
        elif kind:
            default = list(p.default) if kind == 'pair' else p.default
            params.append({'name': name, 'type': kind, 'default': default})
    return params


def _literal_choices(annotation: Any) -> list[str] | None:
    """Return the values of a ``Literal['a', 'b']`` annotation, or None.

    The Literal may also sit inside ``Optional`` or a union, or be written as a string annotation.
    """
    import typing

    if isinstance(annotation, str):
        match = re.fullmatch(r"(?:typing\.)?Literal\[(.*)\]", annotation.strip())
        if not match:
            return None
        quoted = re.findall(r"'([^']*)'|\"([^\"]*)\"", match.group(1))
        return [single or double for single, double in quoted] or None
    if typing.get_origin(annotation) is typing.Literal:
        values = typing.get_args(annotation)
        if values and all(isinstance(v, str) for v in values):
            return list(values)
        return None
    for arg in typing.get_args(annotation) or ():
        found = _literal_choices(arg)
        if found:
            return found
    return None


def coerce_params(fn: Callable, params: dict) -> dict:
    """Turn the UI's parameter values into call arguments for `fn`.

    Pairs become tuples of floats, integers stay integers, and every other value takes its parameter's type.

    Raises
    ------
    ValueError
        For a name `fn` has no editable parameter of, or a pair that is not two numbers.
    """
    known = {p['name']: p for p in editable_params(fn)}
    arguments = {}
    for name, value in (params or {}).items():
        spec = known.get(name)
        if spec is None:
            raise ValueError(f'Unknown parameter {name!r}')
        kind = spec['type']
        if kind == 'pair':
            if not (isinstance(value, (list, tuple)) and len(value) == 2):
                raise ValueError(f'{name} must be two numbers')
            arguments[name] = (float(value[0]), float(value[1]))
        elif kind == 'integer':
            arguments[name] = int(value)
        elif kind == 'number':
            arguments[name] = float(value)
        elif kind == 'boolean':
            arguments[name] = bool(value)
        else:
            arguments[name] = str(value)
    return arguments


def first_line(doc: str | None) -> str:
    """Return the first line of a docstring with its whitespace collapsed, or ``''``."""
    if not doc:
        return ''
    line = doc.strip().splitlines()[0].strip()
    return re.sub(r'\s+', ' ', line)


def with_sides(params: list[dict], choices: dict | None, blocked: dict | None = None) -> list[dict]:
    """Mark the parameters that choose the sides of an attachment as type ``'sides'``.

    The Design tab shows them as check boxes, while the value stays text such as ``'east,north'``.

    Parameters
    ----------
    params : list of dict
        The editable parameters, as from :func:`editable_params`.
    choices : dict or None
        ``QUDES_CHOICES`` of a Component Builder file: ``{option: [side, ...]}``.
    blocked : dict or None
        ``QUDES_BLOCKED`` in the same form: the sides an option cannot be on, shown grayed out.

    Returns
    -------
    list of dict
        `params` with the side options replaced by copies carrying ``'choices'`` and, when there are any,
        ``'blocked'``.
    """
    if not choices:
        return params
    blocked = blocked or {}

    def sides(param):
        marked = {**param, 'type': 'sides', 'choices': list(choices[param['name']])}
        if blocked.get(param['name']):
            marked['blocked'] = list(blocked[param['name']])
        return marked

    return [sides(p) if p['name'] in choices else p for p in params]


def library_entry(name: str, fn: Callable) -> dict:
    """Return the palette entry of one component: name, category, doc line, editable parameters and source file."""
    return {'name': name, 'category': category_of(name), 'doc': first_line(getattr(fn, '__doc__', None)),
            'params': editable_params(fn), 'source': source_file(fn)}


def source_file(obj: Any) -> str | None:
    """Return the file a component's class or cell function is defined in, or None.

    Decorators and ``functools.partial`` wrappers are looked through. The Design tab's palette pictures are made again
    when that file changes (thumbnails.py).
    """
    try:
        while hasattr(obj, 'func') and not inspect.isfunction(obj) and not inspect.isclass(obj):  # functools.partial
            obj = obj.func
        path = inspect.getsourcefile(inspect.unwrap(obj))
        return str(path) if path else None
    except (TypeError, OSError, ValueError):
        return None


def port_dict(name: str, x_um: float, y_um: float, angle: float, width_um: float) -> dict:
    """Return a port in design units (mm), as the UI draws and connects it.

    Parameters
    ----------
    name : str
        The port name.
    x_um, y_um : float
        The port position (um).
    angle : float
        The direction the port faces (degrees), reduced to [0, 360).
    width_um : float
        The port width (um).
    """
    return {'name': str(name), 'x': round(x_um / UM_PER_MM, 7), 'y': round(y_um / UM_PER_MM, 7),
            'angle': round(float(angle) % 360, 3), 'width': round(width_um / UM_PER_MM, 7)}


def new_names(before: set[str], after) -> list[str]:
    """Return the names in `after` that are not in `before`, in the order of `after`."""
    return [n for n in after if n not in before]


def connection_states(doc: dict) -> dict[str, dict]:
    """Return the state of every connection of a normalized document, all fine until a build step says otherwise."""
    return {c['id']: {'id': c['id'], 'kind': c['kind'], 'ok': True, 'error': None} for c in doc['connections']}


def chip_lines(doc: dict) -> list[str]:
    """Return the lines of a generated layout script that give the simulation the chip size.

    The etch bias, the foundry and the GDS grid are added when the document has them.
    """
    from backend.services import gds_grid

    lines = ['# Chip size for the simulation (mm)',
             f"QUDES_CHIP = {{'size_x': {doc['chip']['size_x']:g}, 'size_y': {doc['chip']['size_y']:g}}}"]
    if doc.get('etch_bias'):
        lines.append(f"QUDES_ETCH_BIAS = {doc['etch_bias']:g}  # um: every edge of the metal is taken back this far")
    if doc.get('foundry') and doc['foundry'] != 'none':
        lines.append(f"QUDES_FOUNDRY = {doc['foundry']!r}  # the foundry it is made for")
    grid = gds_grid.script_line(doc)
    if grid:
        lines.append(grid)
    return lines
