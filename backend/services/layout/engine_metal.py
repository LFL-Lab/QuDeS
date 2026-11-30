"""Design-tab engine on Qiskit Metal (``qiskit_metal.qlibrary``).

The engine runs in the app's own Python environment, inside engine_host.py.

Metal has no "connect these two pins" placement call, so a *snap* connection is solved here. The child is built once at
the origin to read where its pin sits locally, then given the ``pos_x``, ``pos_y`` and ``orientation`` that bring that
pin onto the parent's pin, facing it (normals opposite). A *route* connection is a Metal route component between the two
pins, exactly as in a hand-written Metal script: the Design tab's own RouteWaypoints (route_waypoints.py) for a path or
meander, or Metal's RoutePathfinder or RouteStraight.

Metal cannot mirror a component or cut through another component's metal. Both are done here after the components are
drawn (metal_mirror.py, metal_cut.py), and the generated script carries the same code.
"""
from __future__ import annotations

import copy
import importlib
import inspect
import math
import os
import pkgutil
from typing import Any

from backend.services import gds_grid
from backend.services.layout import document as docmod
from backend.services.layout import edge_anchor, metal_custom, metal_cut, metal_junction, metal_mirror, route_waypoints
from backend.services.layout.common import category_of, connection_states, first_line, source_file, with_sides

NAME = 'metal'
LABEL = 'Qiskit Metal'
# Where a path or meander route can end in a round socket (route_waypoints.RouterMeanderSocket).
SOCKET_ENDS = ('none', 'start', 'end', 'both')
SOCKET_CLASS = 'RouterMeanderSocket'

ROUTE_STYLES = {
    # A straight route bent through waypoints (the connection's `anchors`, in mm), with no total length.
    'path': ('backend.services.layout.route_waypoints', 'RouteWaypoints'),
    # The same route with a meander put into its longest piece to reach `total_length`, so its pieces can be moved and
    # locked too.
    'meander': ('backend.services.layout.route_waypoints', 'RouteWaypoints'),
    'pathfinder': ('qiskit_metal.qlibrary.tlines.pathfinder', 'RoutePathfinder'),
    'straight': ('qiskit_metal.qlibrary.tlines.straight_path', 'RouteStraight'),
}
# Options the document owns (placement), which are not editable as component params.
_PLACEMENT = {'pos_x', 'pos_y', 'orientation'}
_SKIP_MODULE_PARTS = ('core', 'base')  # Metal library modules named core or base hold abstract classes, so they are skipped.
_SKIP_CLASSES = {'MyQComponent'}
_PIN_TOL_MM = 1e-6

_classes: dict[str, type] | None = None


def _qlibrary_classes() -> dict[str, type]:
    """Return every concrete QComponent in qiskit_metal.qlibrary by class name, without routes (those are connections)."""
    global _classes
    if _classes is not None:
        return _classes
    os.environ.setdefault('QISKIT_METAL_HEADLESS', '1')
    import qiskit_metal.qlibrary as lib
    from qiskit_metal.qlibrary.core import QComponent, QRoute

    found: dict[str, type] = {}
    for mod in pkgutil.walk_packages(lib.__path__, prefix=lib.__name__ + '.'):
        if any(part in mod.name.split('.') for part in _SKIP_MODULE_PARTS):
            continue
        try:
            module = importlib.import_module(mod.name)
        except Exception:  # noqa: BLE001 - a component with a missing optional dependency is just not offered
            continue
        for name, obj in vars(module).items():
            if (inspect.isclass(obj) and issubclass(obj, QComponent) and obj is not QComponent
                    and obj.__module__ == module.__name__ and not issubclass(obj, QRoute)
                    and not name.startswith('_') and name not in _SKIP_CLASSES):
                found[name] = obj
    _classes = found
    return found


def _all_classes() -> dict[str, type]:
    """Return the Metal library plus the user's custom components. A custom class replaces a library one of the same name."""
    return {**_qlibrary_classes(), **metal_custom.load()[0]}


def library_warnings() -> list[str]:
    """Custom component files that could not be loaded, for the Design tab to show."""
    return metal_custom.load()[2]


def status() -> dict:
    """Return whether Qiskit Metal imports, with its version or the reason it does not."""
    try:
        import qiskit_metal

        return {'available': True, 'version': f'qiskit-metal {qiskit_metal.__version__}', 'note': None}
    except Exception as exc:  # noqa: BLE001
        return {'available': False, 'version': None, 'note': f'qiskit_metal not importable: {exc}'}


# Metal options that are text but take one of a few values get a drop-down in the Design tab instead of a text box. Metal
# writes its flags (subtract, helper, ...) as the text 'True' or 'False', and cap_style is a shapely cap style.
_BOOL_TEXT = ['True', 'False']
_CHOICES = {'cap_style': ['round', 'flat', 'square']}


def _choices_of(key: str, value: Any) -> list[str] | None:
    """Return the drop-down choices of a text option, or None when it is free text."""
    if isinstance(value, str) and value.strip().lower() in ('true', 'false'):
        return _BOOL_TEXT
    if key in _CHOICES and isinstance(value, str):
        return _CHOICES[key]
    return None


def _as_choice(value: str, choices: list[str]) -> str:
    """Return the default as one of the choices (Metal's 'true' is 'True')."""
    return next((c for c in choices if c.lower() == value.strip().lower()), value)


def _scalar_kind(v: Any) -> str | None:
    """Return the Design tab's param type of a plain option value, or None when it is not a scalar."""
    if isinstance(v, bool):
        return 'boolean'
    if isinstance(v, int):
        return 'integer'
    if isinstance(v, float):
        return 'number'
    if isinstance(v, str):
        return 'string'
    return None


# Metal gives a qubit a connector (a claw, for the cross) only for each entry of connection_pads, which starts empty, so a
# freshly placed cross would be a bare plus. These start with one pad so the claw is there, and {} removes it again.
_STARTER_PADS = {'TransmonCross': {'a': {'connector_location': '0'}}}


def _params_of(cls: type) -> list[dict]:
    """Return the Design tab's params of a Metal component class.

    Metal options are strings with units ('500um'). Nested option groups (connection_pads, ...) are JSON. A class can
    add to what the Design tab knows of its options: QUDES_SELECT names an option's choices, QUDES_LIST_OPTIONS the
    lists that are params, and QUDES_PARAM_INFO anything else about an option (a junction circuit's settings for each
    of its templates, say).
    """
    out = []
    defaults = dict(getattr(cls, 'default_options', {}) or {})
    for key, value in defaults.items():
        if key in _PLACEMENT or key.startswith('_'):
            continue
        kind = _scalar_kind(value)
        choices = (getattr(cls, 'QUDES_SELECT', None) or {}).get(key) or _choices_of(key, value)
        if choices:
            out.append({'name': key, 'type': 'choice', 'choices': choices, 'default': _as_choice(str(value), choices)})
        elif kind:
            out.append({'name': key, 'type': kind, 'default': value})
        elif isinstance(value, dict) or (isinstance(value, list) and key in getattr(cls, 'QUDES_LIST_OPTIONS', ())):
            # Nested option groups, and the lists a component names (a custom junction's paths).
            out.append({'name': key, 'type': 'json', 'default': _plain(value)})
    if '_default_connection_pads' in defaults:
        # A qubit has pins only for the pads the user lists. pad_defaults is what each pad gets for the options it
        # does not list: the claw sizes the UI can then edit.
        out.append({'name': 'connection_pads', 'type': 'json', 'default': copy.deepcopy(_STARTER_PADS.get(cls.__name__, {})),
                    'pad_defaults': _plain(defaults['_default_connection_pads'])})
    info = getattr(cls, 'QUDES_PARAM_INFO', None) or {}
    for entry in out:
        if entry['name'] in info:
            entry.update(_plain(info[entry['name']]))
    return with_sides(out, getattr(cls, 'QUDES_CHOICES', None), getattr(cls, 'QUDES_BLOCKED', None))


def _plain(value: Any) -> Any:
    """Return an option value as plain JSON data, anything that is not text or a number as its text."""
    if isinstance(value, dict):
        return {k: _plain(v) for k, v in value.items()}
    if isinstance(value, (list, tuple)):
        return [_plain(v) for v in value]
    if isinstance(value, (str, int, float, bool)) or value is None:
        return value
    return str(value)


def _category(cls: type) -> str:
    """Return the palette category of a component class, from its qlibrary folder.

    The app's own parts (metal_internal) say where they belong with ``QUDES_CATEGORY``.
    """
    if getattr(cls, 'QUDES_CATEGORY', None):
        return cls.QUDES_CATEGORY
    if not cls.__module__.startswith('qiskit_metal'):
        return metal_custom.CATEGORY
    parts = cls.__module__.split('.')
    folder = parts[2] if len(parts) > 2 else ''
    return {'qubits': 'Qubits', 'couplers': 'Couplers', 'terminations': 'Terminations', 'lumped': 'Lumped elements',
            'sample_shapes': 'Shapes', 'tlines': 'Waveguides', 'interconnects': 'Interconnects'}.get(
        folder, category_of(cls.__name__))


def library() -> list[dict]:
    """Return the palette entries of every component this engine can place, sorted by category and name."""
    entries = []
    for name, cls in _all_classes().items():
        entry = {'name': name, 'category': _category(cls), 'doc': first_line(cls.__doc__), 'params': _params_of(cls),
                 'source': source_file(cls)}
        if name == 'ImportedPolygons':
            # The GDS import's and flux holes' own component (metal_internal), not offered to place by hand.
            entry['internal'] = True
        # What a junction connection offers: its junction classes, and the cut-outs the user has defined.
        if is_junction_class(cls):
            entry['junction'] = True
        if getattr(cls, 'QUDES_CUTOUT', False):
            entry['cutout'] = True
        # What Smooth connect offers as the route's taper: the user's taper classes, or why one cannot be used.
        taper = taper_spec(cls)
        if taper:
            entry['taper'] = taper
        entries.append(entry)
    return sorted(entries, key=lambda e: (e['category'], e['name']))


# --- route tapers (Smooth connect) -----------------------------------------
# A route taper is a component of the user's that says QUDES_TAPER = True: Smooth connect puts one between a route and each
# pin of another CPW size, its start pin snapped onto that pin with the pin's trace width and gap, the route running from
# its end pin with the route's. Its options for these have the names below, or the ones it maps them to in
# QUDES_TAPER_OPTIONS ({role: option}); its pins are 'start' and 'end', or what QUDES_TAPER_PINS ({'start': .., 'end': ..}) says.
TAPER_OPTIONS = ('trace_width_start', 'trace_gap_start', 'trace_width_end', 'trace_gap_end', 'length')
TAPER_PINS = ('start', 'end')


def _class_of(classes: dict, name: str) -> type:
    """The component class of that name. An unknown one raises KeyError."""
    cls = classes.get(name)
    if cls is None:
        raise KeyError(f'Unknown component {name!r}')
    return cls


def taper_spec(cls: type) -> dict | None:
    """What Smooth connect needs of a taper class: {'options': {role: option}, 'pins': {'start': pin, 'end': pin}}, or
    {'problem': why it cannot be used}; None when the class is not a taper."""
    if not getattr(cls, 'QUDES_TAPER', False):
        return None
    options = {role: role for role in TAPER_OPTIONS}
    options.update({str(k): str(v) for k, v in dict(getattr(cls, 'QUDES_TAPER_OPTIONS', None) or {}).items() if k in TAPER_OPTIONS})
    pins = {end: end for end in TAPER_PINS}
    pins.update({str(k): str(v) for k, v in dict(getattr(cls, 'QUDES_TAPER_PINS', None) or {}).items() if k in TAPER_PINS})
    defaults: dict = {}
    for base in reversed(cls.__mro__):
        defaults.update(dict(getattr(base, 'default_options', None) or {}))
    missing = [options[role] for role in TAPER_OPTIONS if options[role] not in defaults]
    if missing:
        return {'problem': f'{cls.__name__} says QUDES_TAPER = True but has no option {", ".join(missing)} (its default_options need '
                           'the trace width and gap at each end and the length, or QUDES_TAPER_OPTIONS naming the options that hold them)'}
    return {'options': options, 'pins': pins}


def route_params() -> list[dict]:
    """Return the route options the Design tab offers for this engine."""
    return [
        {'name': 'style', 'type': 'choice', 'choices': list(ROUTE_STYLES), 'default': 'path', 'label': 'Route style'},
        {'name': 'meander_mode', 'type': 'choice', 'choices': ['length', 'free', 'edited'], 'default': 'length',
         'label': 'Meander (meander only): to a total length; free (a number of runs, whatever length that makes); or edited (the points as '
                  'they are: the Design tab moves the unlocked U-turns to keep the total length when a piece is moved)'},
        {'name': 'total_length', 'type': 'string', 'default': '4mm', 'label': 'Total length, including the leads and the connecting CPWs'},
        {'name': 'meander_count', 'type': 'string', 'default': '4', 'label': 'Number of meander runs (free meander only)'},
        {'name': 'meander_height', 'type': 'string', 'default': '1mm', 'label': 'Meander height, side to side (free meander only)'},
        {'name': 'meander_spacing', 'type': 'string', 'default': '200um', 'label': 'Spacing between meanders (meander only)'},
        {'name': 'meander_asymmetry', 'type': 'string', 'default': '0um', 'label': 'Meander asymmetry (meander only; shifts the meanders sideways)'},
        {'name': 'slanted', 'type': 'boolean', 'default': False,
         'label': 'Slanted line (path only): the straight line between the pins, at any angle, instead of right angles'},
        {'name': 'fillet', 'type': 'string', 'default': '40um', 'label': 'Fillet radius (every corner; set one corner on the canvas)'},
        {'name': 'start_lead', 'type': 'string', 'default': '40um', 'label': 'Lead out of the first pin (straight; the fillet radius unless set)'},
        {'name': 'end_lead', 'type': 'string', 'default': '40um', 'label': 'Lead out of the second pin (straight; the fillet radius unless set)'},
        {'name': 'trace_width', 'type': 'string', 'default': '', 'label': "Trace width (empty: the design's cpw_width, 10um)"},
        {'name': 'trace_gap', 'type': 'string', 'default': '', 'label': "Gap to the ground on each side (empty: the design's cpw_gap, 6um)"},
        {'name': 'socket', 'type': 'choice', 'choices': list(SOCKET_ENDS), 'default': 'none',
         'label': 'Route ending (path and meander): a round socket centered on the pin - at the start, the end or both (RouterMeanderSocket)'},
        {'name': 'socket_radius', 'type': 'string', 'default': '50um', 'label': "Socket radius (any size, whatever the trace's width)"},
        {'name': 'socket_fillet', 'type': 'string', 'default': '10um', 'label': 'Socket fillet: where the trace meets the socket (no sharp corner)'},
    ]


# --- build -----------------------------------------------------------------

def _new_design(doc: dict):
    """Return an empty DesignPlanar of the document's chip, with the design-wide settings in its metadata."""
    from qiskit_metal import designs

    design = designs.DesignPlanar()
    design.overwrite_enabled = True
    design.chips.main.size.size_x = f"{doc['chip']['size_x']:g}mm"
    design.chips.main.size.size_y = f"{doc['chip']['size_y']:g}mm"
    if doc.get('etch_bias'):
        # Every edge of the metal is taken back this far (etch_bias.py).
        design.metadata['qudes_etch_bias_um'] = float(doc['etch_bias'])
    if doc.get('foundry') and doc['foundry'] != 'none':
        # The foundry it is made for, with its chip and DRC rule set.
        design.metadata['qudes_foundry'] = doc['foundry']
    if doc.get(gds_grid.KEY):
        # The GDS grid its geometry is written on (gds_grid.py).
        design.metadata[gds_grid.METADATA_KEY] = list(doc[gds_grid.KEY])
    if _substrate(doc):
        design.metadata['qudes_substrate'] = _substrate(doc)
    return design


def _substrate(doc: dict) -> dict | None:
    """Return the chip's substrate as set in the Design tab, ``{thickness_mm, material}``, for Simulate's defaults.

    It is given for a stack of one chip only. A chip script of a larger stack gets its stack line instead. Returns None
    otherwise.
    """
    stack = doc.get('stack') or []
    if len(stack) != 1:
        return None
    return {'thickness_mm': float(stack[0]['thickness']), 'material': str(stack[0]['material'])}


def _options(inst: dict, cls: type, x: float, y: float, rotation: float) -> dict:
    """Return the Metal options of an instance placed at (x, y) mm and `rotation` degrees, refusing unknown options."""
    opts = {'pos_x': f'{x:.9g}mm', 'pos_y': f'{y:.9g}mm', 'orientation': f'{rotation:.9g}'}
    known = {p['name'] for p in _params_of(cls)}
    if cls.__name__ in _STARTER_PADS and 'connection_pads' not in inst['params']:
        opts['connection_pads'] = copy.deepcopy(_STARTER_PADS[cls.__name__])
    for key, value in inst['params'].items():
        if key not in known:
            raise ValueError(f'Unknown option {key!r}')
        opts[key] = copy.deepcopy(value)
    return opts


def _pin_dict(pin: dict) -> dict:
    """Return a Metal pin as ``{x, y, angle, width, gap}``, in the design's units and degrees."""
    nx, ny = float(pin['normal'][0]), float(pin['normal'][1])
    return {'x': float(pin['middle'][0]), 'y': float(pin['middle'][1]),
            'angle': math.degrees(math.atan2(ny, nx)) % 360, 'width': float(pin.get('width') or 0.0),
            'gap': float(pin.get('gap') or 0.0)}


def _ports_of(comp) -> list[dict]:
    """Return a built component's pins as the Design tab's ports."""
    out = []
    for name, pin in comp.pins.items():
        d = _pin_dict(pin)
        out.append({'name': str(name), 'x': round(d['x'], 7), 'y': round(d['y'], 7),
                    'angle': round(d['angle'], 3) % 360, 'width': round(d['width'], 7), 'gap': round(d['gap'], 7)})
    return out


def _rotate(x: float, y: float, deg: float) -> tuple[float, float]:
    """Return (x, y) turned by `deg` degrees about the origin."""
    r = math.radians(deg)
    return x * math.cos(r) - y * math.sin(r), x * math.sin(r) + y * math.cos(r)


def _element_polygons(design, comp, element: str, label: str):
    """Return the poly rows of one drawn element of a component and their rings in mm, ``(rows, rings, unit)``.

    `unit` is one mm in the design's units. Raises KeyError naming `label` when the element has no polygon.
    """
    poly = design.qgeometry.tables.get('poly')
    rows = poly[(poly['component'] == comp.id) & (poly['name'] == element)] if poly is not None and not poly.empty else []
    if len(rows) == 0:
        raise KeyError(f"{label} has no drawn polygon {element!r}")
    unit = design.parse_value('1mm')
    rings = []
    for _i, row in rows.iterrows():
        for g in getattr(row['geometry'], 'geoms', [row['geometry']]):
            rings.append([[(x / unit, y / unit) for x, y in g.exterior.coords]]
                         + [[(x / unit, y / unit) for x, y in hole.coords] for hole in g.interiors])
    return rows, rings, unit


def _probe_edge(design, probe, spec: dict) -> dict:
    """Return a child's own edge (edge_anchor spec) as a pin of it in its own frame (mm), facing out of its polygon."""
    _rows, rings, _unit = _element_polygons(design, probe, spec['element'], probe.name.replace('_probe_', ''))
    (x, y), (nx, ny), _w = edge_anchor.point(rings, spec)
    return {'x': x, 'y': y, 'angle': math.degrees(math.atan2(ny, nx)) % 360}


def _snap_pose(design, cls: type, inst: dict, child_port: str, parent_pin: dict, gap: float = 0.0, face: str = 'touch',
               child_edge: dict | None = None) -> tuple[float, float, float]:
    """Return the ``(x, y, orientation)`` that puts `child_port` of a `cls` on `parent_pin`, normals opposed.

    A mirrored instance's pin is taken as mirrored, y flipped before the turn. An attachment may set `gap`, how far off
    the parent pin along its facing (mm), `face` 'flush' to face the same way, or `child_edge` (edge_anchor spec), the
    child's own edge it is held by instead of a pin.
    """
    probe_name = f"_probe_{inst['id']}"
    probe = cls(design, probe_name, options=_options(inst, cls, 0.0, 0.0, 0.0))
    try:
        if child_edge is not None:
            local = _probe_edge(design, probe, child_edge)
        else:
            # Metal's Dict gives an empty Dict for a missing key instead of raising, so check the name first.
            if child_port not in probe.pins:
                raise KeyError(f'{inst["component"]} has no pin {child_port!r} (pins: {", ".join(probe.pins)})')
            local = _pin_dict(probe.pins[child_port])
    finally:
        design.delete_component(probe_name)
    if inst.get('mirror'):
        local = {**local, 'y': -local['y'], 'angle': (-local['angle']) % 360}
    p = _pin_dict(parent_pin)
    target = (p['angle'] + (0.0 if face == 'flush' else 180.0)) % 360
    phi = (target - local['angle']) % 360
    rx, ry = _rotate(local['x'], local['y'], phi)
    a = math.radians(p['angle'])
    px, py = p['x'] + gap * math.cos(a), p['y'] + gap * math.sin(a)
    return px - rx, py - ry, phi


def _edge_pin(design, comp, pose: dict, spec: dict, inside: bool | None) -> dict:
    """Return a pin on an edge of `comp`, in the design's units, as a Metal pin dict.

    `spec` gives the edge in the component's own frame (edge_anchor.py) and `pose` where the component was put (mm).
    The pin faces out of the edge's polygon. With `inside` set, the pin is for a child that goes inside metal (a
    cut-out through it), so it faces out of the metal: the edge's way on metal, into the polygon on a gap. None keeps
    the polygon's own outward way.
    """
    rows, rings, unit = _element_polygons(design, comp, spec['element'], comp.name)
    at = edge_anchor.anchor(rings, pose, spec)
    nx, ny = at['normal']
    # A snap turns the child's pin against the parent's, so a cut-out goes into the metal with its pin out of it.
    if inside is not None and inside != bool(rows.iloc[0]['subtract']):
        nx, ny = -nx, -ny
    mx, my = at['middle']
    return {'middle': (mx * unit, my * unit), 'normal': (nx, ny), 'width': at['width'] * unit}


_PARSING_CACHED = False


def _cache_unit_parsing() -> None:
    """Remember Metal's parsing of option strings.

    Metal turns every option string ('15um') into a number with pint, again for every component of every build, which
    takes about a fifth of the time of a build. The answer depends on the string alone, so it can be cached.
    """
    global _PARSING_CACHED
    if _PARSING_CACHED:
        return
    import functools

    from qiskit_metal.toolbox_metal import parsing

    plain = parsing._parse_string_to_float
    cached = functools.lru_cache(maxsize=8192)(plain)

    def parse(expr):
        try:
            return cached(expr)
        except TypeError:  # not hashable: nothing to remember it by
            return plain(expr)

    parsing._parse_string_to_float = parse
    _PARSING_CACHED = True


def build(doc: dict) -> dict:
    """Build a layout document with Qiskit Metal.

    Parameters
    ----------
    doc : dict
        The Design tab's document (document.py).

    Returns
    -------
    dict
        ``ok``, the exported ``design``, each built instance's pose, ports and ``info``, per-instance ``errors``, the
        state of every connection and the equivalent ``script``. A component or connection that fails is reported,
        and the rest of the chip is still built.
    """
    from backend.services.geometry_export import export_design

    _cache_unit_parsing()
    doc = docmod.normalize(doc)
    classes = _all_classes()
    design = _new_design(doc)

    comps: dict[str, Any] = {}
    poses: dict[str, dict] = {}
    errors: dict[str, str] = {}
    conn_state = connection_states(doc)
    conn_by_id = {c['id']: c for c in doc['connections']}
    by_id = docmod.instance_by_id(doc)
    steps = docmod.placement_order(doc)
    moved = {s['child'] for s in steps}

    def place(inst: dict, x: float, y: float, rotation: float):
        cls = _class_of(classes, inst['component'])
        comps[inst['id']] = cls(design, inst['id'], options=_options(inst, cls, x, y, rotation))
        if inst.get('mirror'):
            # Metal has no mirroring, so the drawn component is reflected across its own x axis.
            metal_mirror.qudes_mirror(design, comps[inst['id']], *_mm_xy(design, x, y), rotation)
        poses[inst['id']] = {'x': x, 'y': y, 'rotation': rotation, 'mirror': bool(inst.get('mirror'))}

    for inst in doc['instances']:
        if inst['id'] in moved:
            continue
        try:
            place(inst, inst['x'], inst['y'], inst['rotation'])
        except Exception as exc:  # noqa: BLE001 - one bad instance must not blank the chip
            errors[inst['id']] = f'{type(exc).__name__}: {exc}'

    placed_by: dict[str, str] = {}
    for step in steps:
        cid, child = step['connection'], by_id[step['child']]
        parent = comps.get(step['parent'])
        if parent is None:
            conn_state[cid].update(ok=False, error='An instance of this connection could not be built')
            continue
        try:
            if conn_by_id[cid]['params'].get('mirror'):
                raise ValueError('Qiskit Metal components cannot be mirrored')
            params = conn_by_id[cid]['params']
            child_edge = params.get('child_edge')
            if edge_anchor.is_edge_port(step['parent_port']):
                # A child held by its own edge goes by the parent edge's own facing (touch or flush). A child held by a
                # pin faces out of the metal it goes into.
                pin = _edge_pin(design, parent, poses[step['parent']], params['edge'],
                                inside=None if child_edge is not None else getattr(classes.get(child['component']), 'QUDES_CUTS_METAL', False))
                conn_state[cid]['edge'] = {'x': round(pin['middle'][0], 7), 'y': round(pin['middle'][1], 7), 'width': round(pin['width'], 7)}
            elif step['parent_port'] not in parent.pins:
                raise KeyError(f"{parent.name} has no pin {step['parent_port']!r} (pins: {', '.join(parent.pins)})")
            else:
                pin = parent.pins[step['parent_port']]
            gap = float(params.get('gap') or 0.0)
            x, y, phi = _snap_pose(design, _class_of(classes, child['component']), child, step['child_port'], pin, gap=gap,
                                   face=params.get('face') or 'touch', child_edge=child_edge)
            place(child, x, y, phi)
            placed_by[step['child']] = cid
            # Where it is held, and the way the gap goes, for the Design tab's junction and ruler tools.
            p = _pin_dict(pin)
            conn_state[cid]['hold'] = {'x': round(p['x'], 7), 'y': round(p['y'], 7), 'angle': round(p['angle'], 4), 'gap': gap}
        except Exception as exc:  # noqa: BLE001
            errors[step['child']] = f'{type(exc).__name__}: {exc}'
            conn_state[cid].update(ok=False, error=f'{type(exc).__name__}: {exc}')

    route_specs = []
    for conn in docmod.routes(doc):
        a, b = comps.get(conn['a']['instance']), comps.get(conn['b']['instance'])
        if a is None or b is None:
            conn_state[conn['id']].update(ok=False, error='An instance of this connection could not be built')
            continue
        try:
            cls_name, opts = _build_route(design, conn, a, b, conn_state[conn['id']])
            route_specs.append((conn['id'], cls_name, opts))
        except Exception as exc:  # noqa: BLE001
            conn_state[conn['id']].update(ok=False, error=f'{type(exc).__name__}: {str(exc)[:300]}')

    junction_specs = []
    for conn in docmod.junctions(doc):
        try:
            junction_specs.append((conn['id'], _junction(design, classes, comps, conn, conn_state[conn['id']])))
        except Exception as exc:  # noqa: BLE001
            # Remove what it drew before it stopped, so no half a junction is left on the chip.
            drawn = [n for n in design.components if n.startswith((f"{conn['id']}_jj", f"{conn['id']}_cut_"))]
            for name in drawn:
                design.delete_component(name)
            for key in ('qudes_junctions', 'qudes_junction_leads'):
                records = design.metadata.get(key) or {}
                stale = [k for k, v in records.items() if k == conn['id'] or v.get('connection') == conn['id']]
                for k in stale:
                    design.metadata[key].pop(k)
            if isinstance(exc, ValueError):
                said = str(exc)
            else:
                said = f'{type(exc).__name__}: {exc}'
            conn_state[conn['id']].update(ok=False, error=said[:400])

    junction_cutters = [name for _cid, spec in junction_specs for name in spec['cutters']]
    # A cut-out goes through the qubit metal it sits on, not only the ground: QUDES_CUTS_METAL classes and a junction
    # connection's cut-outs.
    metal_cut.qudes_cut_metal(design, also=junction_cutters)
    exported = export_design(design)
    cutters = {iid for iid, comp in comps.items() if getattr(type(comp), 'QUDES_CUTS_METAL', False)} | set(junction_cutters)
    for s in exported['shapes']:
        # The Design tab draws these cut-outs over the metal, since they go through it, not under it.
        if s['subtract'] and s['component'] in cutters:
            s['cuts_metal'] = True
    return {
        'ok': True,
        'design': exported,
        'instances': {iid: _instance_report(comp, poses[iid], placed_by.get(iid)) for iid, comp in comps.items()},
        'errors': errors,
        'connections': list(conn_state.values()),
        'script': _script(doc, poses, route_specs, junction_specs),
    }


def _instance_report(comp, pose: dict, placed_by: str | None) -> dict:
    """Return what the build reports of one placed component.

    A component's ``qudes_info`` is what it tells the Design tab about what it drew, such as a junction circuit's spec.
    """
    report = {**pose, 'ports': _ports_of(comp), 'placed_by': placed_by}
    if getattr(comp, 'qudes_info', None):
        report['info'] = _plain(comp.qudes_info)
    return report


def _build_route(design, conn: dict, a, b, state: dict) -> tuple[str, dict]:
    """Draw one route connection between the built components `a` and `b`, and return its class name and options.

    `state` is the connection's state in the build's report. It gets the route's guide points, whether it overlaps
    itself, and its lengths in mm.
    """
    cp = conn['params'] or {}
    style = cp.get('style') or 'path'
    if style not in ROUTE_STYLES:
        raise ValueError(f'Unknown route style {style!r}')
    module, cls_name = ROUTE_STYLES[style]
    socket = cp.get('socket') or 'none'
    if socket not in SOCKET_ENDS:
        raise ValueError(f'Unknown route ending {socket!r} (one of {", ".join(SOCKET_ENDS)})')
    if socket != 'none':
        if style not in ('path', 'meander'):
            raise ValueError('a socket ending is for a path or meander route')
        cls_name = SOCKET_CLASS  # the same route with the socket, in the same module
    route_cls = getattr(importlib.import_module(module), cls_name)
    opts = {'pin_inputs': {'start_pin': {'component': conn['a']['instance'], 'pin': conn['a']['port']},
                           'end_pin': {'component': conn['b']['instance'], 'pin': conn['b']['port']}},
            'fillet': cp.get('fillet') or '40um'}
    # The CPW's size, when it is not the design's (an imported route, say).
    for key in ('trace_width', 'trace_gap'):
        if cp.get(key):
            opts[key] = cp[key]
    if style == 'meander':
        _add_meander_options(opts, cp, a, b, conn, state)
    if style == 'path' and cp.get('slanted'):
        opts['slanted'] = True
    if socket != 'none':
        opts['socket'] = {'end': socket, 'radius': cp.get('socket_radius') or '50um', 'fillet': cp.get('socket_fillet') or '10um'}
    if style in ('path', 'meander'):
        _add_waypoint_options(design, opts, cp, socket)
    # Metal fills in its defaults in place, so it gets a copy.
    route = route_cls(design, f"{conn['id']}_route", options=copy.deepcopy(opts))
    guide = getattr(route, 'guide_points', None)
    if guide:
        # The route as drawn, lead tip to lead tip (mm). The Design tab edits a meander piece by piece along it.
        state['guide'] = [[round(x, 6), round(y, 6)] for x, y in guide]
    if getattr(route, 'clear', True) is False:
        # No way round kept it off itself.
        state['overlaps'] = True
    length = _route_length_mm(design, route)
    if length is not None:
        # Along the middle of the trace: the route pin to pin, leads and rounded corners included, and the trace of a
        # coupled line tee it carries on from, which is part of the same line.
        tee = _secondary_length(a, conn['a']['port']) + _secondary_length(b, conn['b']['port'])
        state.update(length_mm=round(length + tee, 7), route_length_mm=round(length, 7), tee_length_mm=round(tee, 7))
    return cls_name, opts


def _add_meander_options(opts: dict, cp: dict, a, b, conn: dict, state: dict) -> None:
    """Add a meander route's options to `opts`.

    In 'edited' mode the points already are the meander, so nothing is added to them and the total length is 0. A
    coupled line tee's secondary trace is part of the line, so it counts towards the total length.
    """
    free = cp.get('meander_mode') == 'free'
    edited = cp.get('meander_mode') == 'edited'
    if edited:
        opts['total_length'] = '0mm'
    else:
        opts['total_length'] = cp.get('total_length') or '4mm'
    opts['meander'] = {'spacing': cp.get('meander_spacing') or '200um', 'asymmetry': cp.get('meander_asymmetry') or '0um',
                       'asymmetry_locked': bool(cp.get('asymmetry_locked')),
                       'free': free, 'count': _count(cp.get('meander_count')), 'height': cp.get('meander_height') or '1mm'}
    extra = _secondary_length(a, conn['a']['port']) + _secondary_length(b, conn['b']['port'])
    if extra > 0:
        opts['extra_length'] = f'{extra:.6f}mm'
        state['extra_length'] = round(extra, 6)


def _add_waypoint_options(design, opts: dict, cp: dict, socket: str) -> None:
    """Add a path or meander route's waypoints, last piece length and leads to `opts`.

    A lead is the straight run out of a pin before the first corner. It is as long as the fillet unless set, since
    anything shorter leaves a sharp turn. Out of a socket, the lead runs straight past the socket, its gap and its
    fillet, because a corner inside it would cut through its gap.
    """
    opts['waypoints'] = _anchors(cp.get('anchors'))
    last = cp.get('last_piece_length')
    if last is not None:
        if not (isinstance(last, (int, float)) and not isinstance(last, bool) and math.isfinite(last) and last > 0):
            raise ValueError('last_piece_length must be a number of millimeters above 0')
        opts['last_piece_length'] = f'{float(last)}mm'
    ends = (('start_straight', 'start'), ('end_straight', 'end'))
    opts['lead'] = {k: cp.get(f'{w}_lead') or opts['fillet'] for k, w in ends}
    if socket != 'none':
        clear = sum(design.parse_value(v) for v in (opts['socket']['radius'], cp.get('trace_gap') or 'cpw_gap',
                                                        opts['socket']['fillet'], opts['fillet']))
        for k, w in ends:
            if socket in (w, 'both') and design.parse_value(opts['lead'][k]) < clear:
                opts['lead'][k] = f'{clear:.9g}mm'


# --- junction connections ----------------------------------------------------------------------------------------------------
# A junction connection draws a junction class of the library, or a custom component with QUDES_JUNCTION = True, in the
# gap between its two pins. Straight leads (or paths drawn by hand) run from each pin to it, and when the user picks one,
# a cut-out component of their own sits at each pin. metal_junction.py draws the junction and the leads.

# The way a library junction bridges a gap: its two electrodes lie on its x axis. Any other class bridges along the
# longer side of its outline.
JUNCTION_AXES = {'SQUID_LOOP': 'x', 'SNAIL': 'x', 'BridgeFreeJunction': 'x'}
LEAD_MODES = ('straight', 'drawn', 'none')
TURNS = (0.0, 90.0, 180.0, 270.0)


def is_junction_class(cls: type) -> bool:
    """Whether a class is a junction class.

    That is one of Metal's own (jj_manhattan, jj_dolan, SQUID_LOOP, SNAIL, BridgeFreeJunction), found by its module
    and name, or a custom component that says ``QUDES_JUNCTION = True``.
    """
    if getattr(cls, 'QUDES_JUNCTION', False):
        return True
    if not cls.__module__.startswith('qiskit_metal.qlibrary'):
        return False
    name = f"{cls.__module__.rsplit('.', 1)[-1]} {cls.__name__}".lower()
    return any(word in name for word in ('jj', 'junction', 'squid', 'snail'))


def junction_axis(cls: type) -> str:
    """Return the axis a junction class bridges a gap along: 'x', 'y', or 'long' (the longer side of its outline)."""
    axis = getattr(cls, 'QUDES_JUNCTION_AXIS', None) or JUNCTION_AXES.get(cls.__name__, 'long')
    return axis if axis in ('x', 'y', 'long') else 'long'


def junction_name(cid: str, k: int = 0) -> str:
    """Return the name of the drawn junction `k` of junction connection `cid`."""
    return f'{cid}_jj' if k == 0 else f'{cid}_jj{k + 1}'


def cutout_name(cid: str, side: str) -> str:
    """Return the name of the cut-out at end `side` ('a' or 'b') of junction connection `cid`."""
    return f'{cid}_cut_{side}'


def _length(design, raw: Any, what: str) -> float | None:
    """Return a length the user typed ('2um', '0.002mm', a design variable) in design units, or None when empty."""
    if raw is None or str(raw).strip() == '':
        return None
    try:
        length = float(design.parse_value(str(raw).strip()))
    except Exception as exc:  # noqa: BLE001
        raise ValueError(f'{what} must be a length such as 2um, not {raw!r}') from exc
    if not math.isfinite(length):
        raise ValueError(f'{what} must be a length such as 2um, not {raw!r}')
    return length


def _first_pin(design, cls: type, inst: dict) -> str:
    """Return the pin of a cut-out component where the lead starts, which is its first pin."""
    probe_name = f"_probe_{inst['id']}"
    probe = cls(design, probe_name, options=_options(inst, cls, 0.0, 0.0, 0.0))
    try:
        pins = list(probe.pins)
    finally:
        design.delete_component(probe_name)
    if not pins:
        raise ValueError(f"the cut-out {inst['component']} has no pin: give it one where the lead starts")
    return str(pins[0])


def _strip_end(metal, start, u, reach: float, width: float) -> float:
    """Return how far a lead `width` wide can run from `start` along `u`, up to `reach`, before it meets the junction.

    That is where the lead first touches the junction's metal, else where the metal's outline begins along the way.
    """
    from shapely.geometry import Polygon

    sx, sy = start
    vx, vy = -u[1], u[0]
    h = width / 2
    strip = Polygon([(sx + vx * h, sy + vy * h), (sx - vx * h, sy - vy * h),
                     (sx + u[0] * reach - vx * h, sy + u[1] * reach - vy * h), (sx + u[0] * reach + vx * h, sy + u[1] * reach + vy * h)])
    hit = strip.intersection(metal)
    target = hit if not hit.is_empty else metal
    coords = [c for g in getattr(target, 'geoms', [target]) for c in getattr(getattr(g, 'exterior', g), 'coords', [])]
    if not coords:
        return 0.0
    return max(0.0, min((x - sx) * u[0] + (y - sy) * u[1] for x, y in coords))


def _junction_metal(design, comp):
    """Return a placed junction's metal, its junction-table polygons, in design units."""
    from shapely.geometry import Polygon
    from shapely.ops import unary_union

    table = design.qgeometry.tables.get('junction')
    if table is None or table.empty:
        return Polygon()
    rows = table[(table['component'] == comp.id) & ~table['helper'].astype(bool)]
    shapes = []
    for _i, row in rows.iterrows():
        g = row['geometry']
        if not hasattr(g, 'exterior') and not hasattr(g, 'geoms'):
            w = float(row.get('width') or 0.0)
            g = g.buffer(w / 2, cap_style=2) if w > 0 else Polygon()
        shapes.append(g)
    return unary_union(shapes) if shapes else Polygon()


def _junction(design, classes: dict, comps: dict, conn: dict, state: dict) -> dict:
    """Build junction connection `conn` (see the section's note) and return what the script needs.

    Returns
    -------
    dict
        ``{'cutouts': [(name, class, options)], 'junctions': [(name, class, options, placement)],
        'leads': {...} | None, 'cutters': [names]}``.

    Notes
    -----
    What it cannot do yet (no junction class, no lead width, pins that do not face each other) goes into `state` as
    its error.
    """

    params = dict(conn['params'] or {})
    cid = conn['id']
    cls_name = str(params.get('junction_class') or '').strip()
    if not cls_name:
        raise ValueError('Choose the junction class: a junction drawing of the design tool (jj_manhattan, jj_dolan, ...) or your own')
    cls = classes.get(cls_name)
    if cls is None:
        raise ValueError(f'The junction class {cls_name!r} is not in the component library')
    unit = design.parse_value('1mm')
    out = {'cutouts': [], 'junctions': [], 'leads': None, 'cutters': []}

    ends = []
    for end in (conn['a'], conn['b']):
        comp = comps.get(end['instance'])
        if comp is None:
            raise ValueError('An instance of this connection could not be built')
        if end['port'] not in comp.pins:
            raise ValueError(f'{end["instance"]} has no pin {end["port"]!r}')
        ends.append(comp.pins[end['port']])

    # A cut-out of the user's own at each pin. Its pin sits on the connection's, facing the same way (out of the
    # metal), so the cut-out goes into the metal behind it. The lead starts on its pin.
    cut_cls_name = str(params.get('cutout_class') or '').strip()
    if cut_cls_name:
        cut_cls = classes.get(cut_cls_name)
        if cut_cls is None:
            raise ValueError(f'The cut-out {cut_cls_name!r} is not in the component library')
        cut_params = dict(params.get('cutout') or {})
        placed = []
        for side, pin in zip(('a', 'b'), ends):
            inst = {'id': cutout_name(cid, side), 'component': cut_cls_name, 'params': cut_params}
            port = _first_pin(design, cut_cls, inst)
            x, y, phi = _snap_pose(design, cut_cls, inst, port, pin, face='flush')
            opts = _options(inst, cut_cls, x, y, phi)
            comp = cut_cls(design, inst['id'], options=copy.deepcopy(opts))
            out['cutouts'].append((inst['id'], cut_cls_name, opts))
            out['cutters'].append(inst['id'])
            placed.append(comp.pins[port])
        ends = placed

    pa, pb = (_pin_dict(p) for p in ends)
    dx, dy = pb['x'] - pa['x'], pb['y'] - pa['y']
    gap = math.hypot(dx, dy)
    if gap < 1e-9:
        raise ValueError('the two pins are on the same spot: there is no gap for the junction to bridge')
    u = (dx / gap, dy / gap)
    angle = math.degrees(math.atan2(dy, dx))
    facing = all(math.cos(math.radians(p['angle'] - a)) > 0.5 for p, a in ((pa, angle), (pb, angle + 180)))
    state['metal_gap_um'] = round(gap / unit * 1000, 4)
    # The frame the drawn paths and junction spots are in (um): its origin in the middle of the gap, x from the first
    # pin to the second.
    mx, my = pa['x'] + dx / 2, pa['y'] + dy / 2
    state['frame'] = {'x': round(mx / unit, 9), 'y': round(my / unit, 9), 'rotation': round(angle, 6)}

    try:
        turn = float(params.get('turn') or 0) % 360
    except (TypeError, ValueError):
        turn = -1.0
    if turn not in TURNS:
        raise ValueError('turn the junction by 0, 90, 180 or 270 degrees')
    mode = str(params.get('leads') or 'straight')
    if mode not in LEAD_MODES:
        raise ValueError(f'the leads are one of {", ".join(LEAD_MODES)}')
    width = _length(design, params.get('lead_width'), 'The lead width') if mode != 'none' else None
    if width is not None and width <= 0:
        raise ValueError('The lead width must be above 0')
    offset = _length(design, params.get('offset'), 'The offset') or 0.0
    jopts = _options({'params': dict(params.get('junction') or {})}, cls, 0.0, 0.0, 0.0)
    axis = junction_axis(cls)

    def put(k: int, x: float, y: float, line: float) -> tuple[Any, dict]:
        name = junction_name(cid, k)
        comp = cls(design, name, options=copy.deepcopy(jopts))
        place = {'x': x, 'y': y, 'angle': (line + turn) % 360, 'axis': axis, 'connection': cid, 'line': line % 360}
        record = metal_junction.qudes_place_junction(design, comp, **place)
        out['junctions'].append((name, cls_name, jopts, place))
        return comp, record

    notes = []
    if mode == 'drawn':
        c, s = math.cos(math.radians(angle)), math.sin(math.radians(angle))
        um = unit / 1000

        def world(px, py):
            return mx + (c * float(px) - s * float(py)) * um, my + (s * float(px) + c * float(py)) * um
        paths = [[world(*q) for q in path] for path in params.get('paths') or [] if len(path) >= 2]
        spots = params.get('spots') or []
        owner, cuts = None, []
        for k, spot in enumerate(spots):
            x, y = world(spot['x'], spot['y'])
            comp, rec = put(k, x, y, angle + float(spot.get('angle') or 0))
            owner = owner or comp
            cuts.append([rec['x'], rec['y'], rec['angle'], rec['length'], 1.5 * (width or 0.0)])
        if not spots:
            notes.append('Place the junctions on the paths (Place junctions)')
        if not paths:
            notes.append('Draw the paths of the leads (Draw paths)')
        if owner is not None and paths and width:
            metal_junction.qudes_junction_leads(design, owner, paths, width, cuts=cuts, connection=cid)
            out['leads'] = {'owner': owner.name, 'paths': [[list(q) for q in path] for path in paths], 'width': width, 'cuts': cuts}
    else:
        comp, _rec = put(0, mx + u[0] * offset, my + u[1] * offset, angle)
        if mode == 'straight' and width:
            metal = _junction_metal(design, comp)
            if metal.is_empty:
                raise ValueError(f'{cls_name} draws no metal for the leads to reach')
            paths = []
            for start, way, reach in ((pa, u, gap / 2 + offset), (pb, (-u[0], -u[1]), gap / 2 - offset)):
                s0 = (start['x'], start['y'])
                run = _strip_end(metal, s0, way, max(reach, 0.0), width)
                if run > 1e-9:
                    paths.append([s0, (s0[0] + way[0] * run, s0[1] + way[1] * run)])
            if paths:
                metal_junction.qudes_junction_leads(design, comp, paths, width, connection=cid)
                out['leads'] = {'owner': comp.name, 'paths': [[list(q) for q in path] for path in paths], 'width': width, 'cuts': []}
    if mode != 'none' and width is None:
        notes.insert(0, 'Set the lead width: the leads from each pin to the junction are drawn once it is set')
    if not facing:
        notes.append('the two pins do not face each other across a gap (each should point out of its metal towards the other): '
                     'the junction is drawn straight from one to the other')
    state['junctions'] = [name for name, *_ in out['junctions']]
    if out['cutters']:
        state['cutouts'] = list(out['cutters'])
    if notes:
        state.update(ok=False, error='; '.join(notes))
    return out


def _count(raw: Any) -> int:
    """Return the number of runs of a free meander, a whole number of at least 2 (4 when not given)."""
    if raw in (None, ''):
        return 4
    try:
        n = int(float(str(raw).strip()))
    except ValueError:
        raise ValueError('the number of meander runs must be a whole number') from None
    if n < 2:
        raise ValueError('a meander needs at least 2 runs')
    return n


# Components whose secondary trace counts towards a route's length (and any subclass of them).
COUPLED_LINE_TEES = {'CoupledLineTee'}


def _secondary_length(comp: Any, port: str) -> float:
    """Return how much trace a route that starts at `port` of `comp` inherits (mm).

    A coupled line tee's secondary trace runs from its open end along the primary line for `coupling_length` and down
    `down_length` to the pin `second_end`, with a rounded corner between. That trace is part of the resonator the route
    continues, so it counts towards the resonator's length. Other components give nothing.
    """
    if port != 'second_end' or not COUPLED_LINE_TEES & {c.__name__ for c in type(comp).__mro__}:
        return 0.0
    p = comp.p
    # What the arc of the corner takes off the two legs.
    corner = (2.0 - math.pi / 2.0) * min(float(p.fillet or 0), float(p.coupling_length), float(p.down_length))
    return max(float(p.coupling_length) + float(p.down_length) - corner, 0.0)


def _anchors(raw: Any) -> list[list[float]]:
    """Return the waypoints a route goes through as RouteWaypoints wants them, ``[x, y]`` or ``[x, y, radius, ...]`` in mm.

    The Design tab stores a waypoint as ``[x, y, locked, fillet, angle, length]``. ``locked`` (0 or 1) only matters to
    the UI. ``fillet`` (um) is the radius of that corner when it differs from the route's own, ``angle`` (degrees) the
    direction the route has to pass the point in, and ``length`` (mm) how long the piece that ends at the point has to
    be. Each of the last three may be null, and trailing nulls are dropped.
    """
    if raw in (None, []):
        return []
    if not isinstance(raw, (list, tuple)):
        raise ValueError('anchors must be a list of [x, y] points')

    def number(v):
        return isinstance(v, (int, float)) and not isinstance(v, bool) and math.isfinite(v)

    out = []
    for i, pt in enumerate(raw, 1):
        if not (isinstance(pt, (list, tuple)) and 2 <= len(pt) <= 6 and number(pt[0]) and number(pt[1])):
            raise ValueError(f'anchor {i} must be two numbers [x, y] (mm)')
        fillet = pt[3] if len(pt) > 3 else None
        if fillet is not None and not (number(fillet) and fillet >= 0):
            raise ValueError(f'anchor {i}: the fillet must be a number of micrometers, 0 or more')
        angle = pt[4] if len(pt) > 4 else None
        length = pt[5] if len(pt) > 5 else None
        if angle is not None and not number(angle):
            raise ValueError(f'anchor {i}: the direction must be a number of degrees')
        if length is not None and not (number(length) and length > 0):
            raise ValueError(f'anchor {i}: the piece length must be a number of millimeters above 0')
        row = [float(pt[0]), float(pt[1]), None if fillet is None else float(fillet) / 1000.0,
               None if angle is None else float(angle), None if length is None else float(length)]
        while len(row) > 2 and row[-1] is None:
            row.pop()
        out.append(row)
    return out


def _script(doc: dict, poses: dict, route_specs: list, junction_specs: list = ()) -> str:
    """Return the Metal script that builds the design as `build` did, from the poses and route and junction options."""
    lit = docmod.py_literal
    classes = _all_classes()
    folders = metal_custom.load()[1]
    lines = [
        '# qudes: metal',
        f"\"\"\"{doc['name']} - generated by the QuDeS Design tab (Qiskit Metal).\"\"\"",
    ]
    # the classes a junction connection draws: its junction class and its cut-out (each by its name)
    jclasses = [cls_name for _cid, spec in junction_specs for _n, cls_name, *_rest in spec['cutouts'] + spec['junctions']]
    used = [i['component'] for i in doc['instances']] + jclasses
    used_folders = sorted({str(folders[n]) for n in used if n in folders
                           and classes.get(n) is not None and not classes[n].__module__.startswith('qiskit_metal')})
    if used_folders:
        lines += ['import sys', '', '# custom components (QuDeS custom_components): where their files are']
        lines += [f'sys.path.insert(0, {lit(f)})' for f in used_folders]
        lines.append('')
    lines.append('from qiskit_metal import designs, MetalGUI')
    imported = set()
    for inst in doc['instances']:
        cls = classes.get(inst['component'])
        if cls is not None and cls.__name__ not in imported:
            lines.append(f'from {cls.__module__} import {cls.__name__}')
            imported.add(cls.__name__)
    for name in jclasses:
        cls = classes.get(name)
        if cls is not None and cls.__name__ not in imported:
            lines.append(f'from {cls.__module__} import {cls.__name__}')
            imported.add(cls.__name__)
    for _cid, cls_name, _opts in route_specs:
        if cls_name in ('RouteWaypoints', SOCKET_CLASS):
            # Not part of Metal: its source goes into the script below.
            continue
        mod = next(m for m, c in ROUTE_STYLES.values() if c == cls_name)
        if cls_name not in imported:
            lines.append(f'from {mod} import {cls_name}')
            imported.add(cls_name)
    if any(p.get('mirror') for p in poses.values()):
        lines += ['', '# Mirroring (Metal has none): a drawn component reflected across its own x axis', metal_mirror.source().rstrip()]
    junction_cutters = [name for _cid, spec in junction_specs for name in spec['cutters']]
    cutters = any(getattr(classes.get(i['component']), 'QUDES_CUTS_METAL', False) for i in doc['instances'] if i['id'] in poses) \
        or bool(junction_cutters)
    placed_junctions = [(cid, spec) for cid, spec in junction_specs if spec['junctions']]
    if placed_junctions:
        lines += ['', "# Junction connections: a junction class drawn at the origin, then put between the pins (some ignore their",
                  '# orientation), its metal as junction metal; and the leads to it', metal_junction.source().rstrip()]
    if cutters:
        lines += ['', "# Cut-outs through other components' metal (Metal's own cut only the ground)", metal_cut.source().rstrip()]
    if any(c in ('RouteWaypoints', SOCKET_CLASS) for _i, c, _o in route_specs):
        lines += ['', "# The Design tab's route through waypoints (straight segments, no total length)", route_waypoints.source().rstrip('\n')]
    lines += ['', 'design = designs.DesignPlanar()', 'design.overwrite_enabled = True',
              f"design.chips.main.size.size_x = '{doc['chip']['size_x']:g}mm'",
              f"design.chips.main.size.size_y = '{doc['chip']['size_y']:g}mm'"]
    if doc.get('etch_bias'):
        lines.append(f"design.metadata['qudes_etch_bias_um'] = {doc['etch_bias']:g}  # um: every edge of the metal is taken back this far")
    if doc.get('foundry') and doc['foundry'] != 'none':
        lines.append(f"design.metadata['qudes_foundry'] = {doc['foundry']!r}  # the foundry it is made for")
    if doc.get(gds_grid.KEY):
        lines.append(f"design.metadata[{gds_grid.METADATA_KEY!r}] = {list(doc[gds_grid.KEY])!r}  # um, the GDS grid")
    if _substrate(doc):
        lines.append(f"design.metadata['qudes_substrate'] = {_substrate(doc)!r}  # the Design tab's substrate: Simulate's default")
    lines += ['',
              '# Components. Metal has no pin-to-pin placement call, so connected components carry the',
              '# position / orientation that makes their pins meet.']
    for inst in doc['instances']:
        pose = poses.get(inst['id'])
        cls = classes.get(inst['component'])
        if pose is None or cls is None:
            continue
        opts = _options(inst, cls, pose['x'], pose['y'], pose['rotation'])
        lines.append(f"{inst['id']} = {cls.__name__}(design, {lit(inst['id'])}, options={lit(opts)})")
    if route_specs:
        lines += ['', '# Routes']
        for cid, cls_name, opts in route_specs:
            lines.append(f"{cid}_route = {cls_name}(design, {lit(cid + '_route')}, options={lit(opts)})")
    if any(spec['cutouts'] or spec['junctions'] for _cid, spec in junction_specs):
        lines += ['', '# Junction connections: the cut-outs at the pins, and the junctions (placed after the rebuild, below)']
        for _cid, spec in junction_specs:
            for name, cls_name, opts in spec['cutouts']:
                lines.append(f"{name} = {cls_name}(design, {lit(name)}, options={lit(opts)})")
            for name, cls_name, opts, _place in spec['junctions']:
                lines.append(f"{name} = {cls_name}(design, {lit(name)}, options={lit(opts)})")
    lines += ['', 'gui = MetalGUI(design)', 'gui.rebuild()']
    # What Metal does not do itself comes after the rebuild, which draws every component again.
    mirrored = [(i, poses[i['id']]) for i in doc['instances'] if poses.get(i['id'], {}).get('mirror') and classes.get(i['component'])]
    if mirrored or cutters or placed_junctions:
        lines += ['', '# Metal draws these components unmirrored, its junction classes where their own make puts them and its',
                  '# cut-outs through the ground only: done here, after the rebuild']
    for inst, pose in mirrored:
        lines.append(f"qudes_mirror(design, {inst['id']}, {pose['x']!r}, {pose['y']!r}, {pose['rotation']!r})  # mirrored: Metal has no mirroring")
    if mirrored and route_specs:
        # The routes are drawn again from the mirrored pins.
        lines.append(f"for route in ({', '.join(f'{cid}_route' for cid, _c, _o in route_specs)},):")
        lines.append('    route.rebuild()')
    for cid, spec in placed_junctions:
        for name, _cls, _opts, place in spec['junctions']:
            args = ', '.join(f'{k}={lit(v)}' for k, v in place.items())
            lines.append(f'qudes_place_junction(design, {name}, {args})')
        leads = spec['leads']
        if leads:
            lines.append(f"qudes_junction_leads(design, {leads['owner']}, {lit(leads['paths'])}, {lit(leads['width'])}, "
                         f"cuts={lit(leads['cuts'])}, connection={lit(cid)})")
    if cutters:
        also = f', also={lit(junction_cutters)}' if junction_cutters else ''
        lines.append(f'qudes_cut_metal(design{also})  # the cut-outs through the metal they sit on')
    lines.append('')
    return '\n'.join(lines)


def script(doc: dict) -> str:
    """Return the Metal script of a document. The design is built, since the script carries the solved poses."""
    return build(doc)['script']


def _mm_xy(design, x: float, y: float) -> tuple[float, float]:
    """Return a position in mm (the Design tab's) in the design's units."""
    return x * design.parse_value('1mm'), y * design.parse_value('1mm')


def _route_length_mm(design, route) -> float | None:
    """Return a built route's length along the middle of its trace (mm), or None when Metal does not say.

    It is Metal's _actual_length: pin to pin, the leads and the rounded corners included.
    """
    try:
        text = str(route.options.get('_actual_length') or '').strip()
        if not text:
            return None
        return float(design.parse_value(text.replace(' ', ''))) / float(design.parse_value('1mm'))
    except Exception:  # noqa: BLE001 - a length that cannot be read is just not shown
        return None
