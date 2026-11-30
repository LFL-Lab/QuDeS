"""User-drawn Josephson-junction wiring and junction circuits.

Besides the Qiskit Metal shapes, the design payload can carry two lists of drawn junction wiring::

    jj_wires:  [{id, name, chip, layer, width_um, points: [[x, y], ...]}]
    jj_points: [{id, name, wire, pos: [x, y], length_um, kind, loop_w_um, loop_h_um, lines_user}]

A wire is a polyline in design units: a thin metal lead that is PEC, with the same layer, material and thickness as the
metal it touches. Its ``width_um`` is the user's, with no default. A point is a junction location on a wire.

Simulation
    Each wire becomes metal with square caps, so a wire that ends on a pad edge overlaps it and merges with it. Each
    point cuts a gap ``length_um`` long (along the wire) and ``width_um`` wide (across it) out of its wire, and that gap
    becomes the junction sheet. The sheet is a lumped RLC in HFSS eigenmode, a lumped port in driven modal, and left
    open in Q3D. ``length_um`` is the user's, with no default.

Kinds
    ``kind`` is ``'single'`` (one junction) or a DC SQUID, ``'squid_sym'`` or ``'squid_asym'``. For a SQUID the wire is
    replaced at the point by a rectangular loop ``loop_h_um`` long (along the wire) with two arms ``loop_w_um`` apart
    (center to center, across the wire). The loop sizes are the user's, with no default. Each arm is as wide as the
    wire and has its own junction gap of ``length_um`` in its middle. Each gap is its own port or RLC (``"<name>_a"``
    and ``"<name>_b"``). The two gaps of a symmetric SQUID share one row of junction values (key ``jj/<name>``); an
    asymmetric SQUID has a row for each (``jj/<name>/a`` and ``jj/<name>/b``).

Integration lines
    The current lines run across each gap along the wire. By default they point from the pad side toward the ground
    plane, that is toward the wire end that touches the ground, or else in the wire's drawn direction. ``lines_user``
    holds one entry per gap, ``None`` for the default, with a line the user drew. Only its direction counts; the line
    always spans the gap.

Fine mesh
    Fine mesh lives in the Fine mesh list (mesh_rules.py), not on the junction. The wire metal is a virtual metal shape
    (component ``'jj'``, element the wire's name; see virtual_shapes.py) picked with the Metal tool, with lengths, width
    classes, cut lines and bands as for any metal. The junction sheets are port objects (kind ``'port'`` rules, see
    port_mesh.py) picked with the Port tool. The ``mesh_jj_um`` of each junction in `layout` is that rule's length, or
    ``None`` without a rule, in which case the simulation's global junction length applies.

Qiskit Metal's own junction shapes (rect_jj) are not simulated. Only drawn junctions are.

Junction circuits
    Junction circuits (jj_circuit.py) are the third list::

        jj_circuits: [{id, name, chip, layer, template, settings, spec, at: [x, y], angle, simulate, source, as,
                       component, junctions}]

    A circuit is a template (``'single'``, ``'squid'``) with its settings, or a hand-drawn spec for ``'custom'``. It is
    placed at ``at`` (design units) and turned by ``angle`` degrees, and its own frame is in um. Every size is the
    user's: a template's settings start empty, and a circuit is refused until they are all set. ``source`` says where
    it came from: ``'drawn'`` (placed on the Simulate page) or ``'design'`` (a Design-tab JunctionCircuit component,
    whose own junction shapes stay out of the simulation).

    Only circuits with ``simulate`` on are simulated. Their pads, bars, leads and loop arms are metal in the base-metal
    plane (PEC, like a drawn wire), and each junction's taper, finger and gap is one sheet as wide as its wire (see
    `jj_circuit.sim`). ``junctions`` is derived from the circuit when it is normalized, as
    ``[{id, name, wire, width_um, length_um}]``, where ``name`` is the full name ``<circuit name>_<junction name>`` that
    keys its row (``jj/<name>``). Each junction is a port object (``'jj'``, ``'<circuit id>:<junction id>'``) for fine
    mesh, like a drawn point. The circuit's metal is a virtual metal shape with component ``'jj'`` and the circuit's
    name as element.
"""
from __future__ import annotations

import math

from shapely import affinity
from shapely.geometry import LineString, Point, Polygon, box
from shapely.ops import unary_union

from backend.services import jj_circuit as jc
from backend.services.geometry_export import um_per_unit

KINDS = ('single', 'squid_sym', 'squid_asym')
KIND_LABELS = {'single': 'Single junction', 'squid_sym': 'Symmetric SQUID', 'squid_asym': 'Asymmetric SQUID'}
ON_WIRE_TOL = 1e-6  # design units
# How a junction is simulated in driven modal: a lumped excitation port, an RLC boundary, or None to follow the
# Driven Modal setting `junction_mode`. Eigenmode always uses RLC.
AS_MODES = (None, 'port', 'rlc')


class JunctionError(ValueError):
    """Drawn junction wiring or a junction circuit is invalid. The message is shown to the user."""


# Smallest default junction-sheet mesh length (um).
MIN_MESH_UM = 0.05

# A wire end this close (um) to the ground plane counts as touching it, which sets the default line direction.
_GROUND_TOUCH_UM = 0.05
# A metal piece this close (um) to a junction sheet counts as one of its leads.
_LEAD_TOUCH_UM = 1e-3
# The wire region a SQUID loop replaces is cut a hair wider than the wire, so no sliver of the old wire survives.
_LOOP_CUT_WIDEN = 1.0001
# The gap a junction cuts out of its wire is a hair wider than the sheet. Cut exactly as wide as the metal, rounding
# can leave a zero-width thread across the gap (a SQUID's arms, a wire off the axes) that joins the island to the
# ground, shorting the junction and making the island part of the ground plane.
_GAP_CUT_WIDEN = 1.001


def auto_mesh_um(width_um: float, length_um: float) -> dict:
    """The default junction-sheet fine-mesh length, ``{'jj': um}``: half the sheet's smaller side."""
    return {'jj': round(max(MIN_MESH_UM, min(width_um, length_um) / 2), 4)}


def _segment_at(line: LineString, pos) -> tuple[Point, tuple[float, float]]:
    """Closest point on `line` to `pos` and the unit direction of the segment it lies on."""
    closest = line.interpolate(line.project(Point(pos)))
    coords = list(line.coords)
    best, best_distance = 0, math.inf
    for k in range(len(coords) - 1):
        distance = LineString(coords[k:k + 2]).distance(closest)
        if distance < best_distance:
            best, best_distance = k, distance
    (x0, y0), (x1, y1) = coords[best], coords[best + 1]
    length = math.hypot(x1 - x0, y1 - y0) or 1.0
    return closest, ((x1 - x0) / length, (y1 - y0) / length)


def _default_layer(design: dict, skip_junction_shapes: bool) -> int:
    """The lowest layer used by the design's shapes, or 1 for a design without shapes."""
    shapes = design.get('shapes') or []
    if skip_junction_shapes:
        layers = sorted({shape['layer'] for shape in shapes if shape.get('kind') != 'junction'})
    else:
        layers = sorted({shape['layer'] for shape in shapes})
    return (layers or [1])[0]


def _chip_or_first(item: dict, chips: set) -> str:
    """The item's chip if the design has it, else the design's first chip by name."""
    if item.get('chip') in chips:
        return item.get('chip')
    return sorted(chips)[0]


def _design_chips(design: dict) -> set:
    """Names of the design's chips, or ``{'main'}`` for a design without any."""
    return {chip['name'] for chip in design.get('chips') or []} or {'main'}


def _normalize_wire(raw: dict, index: int, default_layer: int, chips: set, taken_ids: dict) -> dict:
    """One drawn wire checked, with repeated vertices (double clicks) dropped and its id unique in `taken_ids`."""
    points = [[float(x), float(y)] for x, y in (raw.get('points') or [])]
    points = [point for k, point in enumerate(points) if k == 0 or point != points[k - 1]]
    if len(points) < 2:
        raise JunctionError(f"Wire {raw.get('name') or index + 1} needs at least two points.")
    if raw.get('width_um') in (None, ''):
        raise JunctionError(f"Wire {raw.get('name') or index + 1}: set its width (um) first.")
    width = float(raw['width_um'])
    if width <= 0:
        raise JunctionError('Wire width must be positive.')
    wire_id = str(raw.get('id') or f'w{index + 1}')
    if wire_id in taken_ids:
        raise JunctionError(f'Duplicate wire id {wire_id}.')
    return {'id': wire_id, 'name': str(raw.get('name') or f'wire{index + 1}'),
            'chip': _chip_or_first(raw, chips),
            'layer': int(raw['layer']) if raw.get('layer') is not None else default_layer,
            'width_um': width, 'points': points}


def _user_lines(raw_lines, count: int, name: str) -> list:
    """The user's integration lines, one per gap (None for the default), checked to have a length."""
    lines = list(raw_lines or [])[:count]
    lines += [None] * (count - len(lines))
    checked = []
    for line in lines:
        if line is None:
            checked.append(None)
            continue
        (ax, ay), (bx, by) = [[float(v) for v in point] for point in line]
        if math.hypot(bx - ax, by - ay) == 0:
            raise JunctionError(f'{name}: an integration line has no length.')
        checked.append([[ax, ay], [bx, by]])
    return checked


def normalize(spec: dict, design: dict) -> tuple[list[dict], list[dict]]:
    """Validate the wires and points the UI sends and snap each point onto its wire.

    Parameters
    ----------
    spec : dict
        ``{'wires': [...], 'points': [...]}`` as drawn.
    design : dict
        The design payload, for its chips and layers.

    Returns
    -------
    tuple of (list of dict, list of dict)
        The normalized wires and points.

    Raises
    ------
    JunctionError
        A wire or point is invalid, ids or names repeat, or a SQUID loop does not fit its arms.
    """
    chips = _design_chips(design)
    default_layer = _default_layer(design, skip_junction_shapes=False)
    wires, by_id, names = [], {}, set()
    for index, raw_wire in enumerate(spec.get('wires') or []):
        wire = _normalize_wire(raw_wire, index, default_layer, chips, by_id)
        wires.append(wire)
        by_id[wire['id']] = wire

    points = []
    for index, raw_point in enumerate(spec.get('points') or []):
        wire = by_id.get(str(raw_point.get('wire')))
        if wire is None:
            raise JunctionError(f"Junction {raw_point.get('name') or index + 1} is not on a wire.")
        name = str(raw_point.get('name') or f'JJ{index + 1}')
        if name in names:
            raise JunctionError(f'Two junctions are named {name}.')
        names.add(name)
        snapped, _ = _segment_at(LineString(wire['points']), raw_point.get('pos') or wire['points'][0])
        if raw_point.get('length_um') in (None, ''):
            raise JunctionError(f'Junction {name}: set its length (um) first.')
        length = float(raw_point['length_um'])
        if length <= 0:
            raise JunctionError(f'Junction {name}: length must be positive.')
        kind = raw_point.get('kind') or 'single'
        if kind not in KINDS:
            raise JunctionError(f'Junction {name}: unknown type {kind!r}.')
        wire_width = wire['width_um']
        loop_w = loop_h = None
        if kind != 'single':
            if raw_point.get('loop_w_um') in (None, '') or raw_point.get('loop_h_um') in (None, ''):
                raise JunctionError(f"{name}: set the SQUID loop's arm spacing and length (um) first.")
            loop_w, loop_h = float(raw_point['loop_w_um']), float(raw_point['loop_h_um'])
            if loop_w <= wire_width:
                raise JunctionError(f'{name}: the SQUID loop must be wider than its arms ({wire_width:g} um) - the arms '
                                    'would touch.')
            if loop_h < 2 * wire_width + length:
                raise JunctionError(f'{name}: the SQUID loop must be at least {2 * wire_width + length:g} um long '
                                    '(two end bars plus the junction gap).')
        line_count = 1 if kind == 'single' else 2
        lines_user = _user_lines(raw_point.get('lines_user'), line_count, name)
        as_mode = raw_point.get('as')
        if as_mode not in AS_MODES:
            raise JunctionError(f"Junction {name}: 'as' must be 'port', 'rlc' or null (follow the default), "
                                f'not {as_mode!r}.')
        points.append({'id': str(raw_point.get('id') or f'p{index + 1}'), 'name': name, 'wire': wire['id'],
                       'as': as_mode, 'pos': [round(snapped.x, 9), round(snapped.y, 9)], 'length_um': length,
                       'kind': kind, 'loop_w_um': loop_w, 'loop_h_um': loop_h, 'lines_user': lines_user})
    return wires, points


CIRCUIT_TEMPLATES = (*jc.TEMPLATES, 'custom')
CIRCUIT_SOURCES = ('drawn', 'design')


def _settings_of(template: str, given) -> dict:
    """Return a template's settings, every one of them, with those `given` checked.

    Numbers are in um, the cut-out is 'none' or a ring of points, and triangle_sides is a word. The settings not given
    are empty (None).

    Raises
    ------
    JunctionError
        On an unknown setting or a bad value.
    """
    try:
        return jc.settings_of(template, given)
    except jc.CircuitError as exc:
        raise JunctionError(f'The {template} template: {exc}') from exc


def circuit_junctions(template: str, settings: dict | None, spec: dict | None, name: str) -> list[dict]:
    """The junctions of a circuit.

    Returns
    -------
    list of dict
        ``{id, name, wire, width_um, length_um}`` per junction. ``name`` is the full ``<circuit name>_<junction name>``,
        ``width_um`` is its wire's width (the sheet's width) and ``length_um`` is its taper, finger and gap together
        (the sheet's length).

    Raises
    ------
    jj_circuit.CircuitError
        The circuit cannot be drawn.
    """
    spec_normalized = jc.resolve(template, settings, spec)
    wires = {wire['id']: wire for wire in spec_normalized['wires']}
    return [{'id': j['id'], 'name': f"{name}_{j['name']}", 'wire': j['wire'],
             'width_um': wires[j['wire']]['width'],
             'length_um': round(j['taper_length'] + j['finger_length'] + j['gap'], 9)}
            for j in spec_normalized['junctions']]


def _circuit_name(raw: dict, index: int, circuit_names: set, wire_names: set) -> str:
    """A circuit's name, checked to be non-empty and unique among circuits and junction wires."""
    name = str(raw.get('name') or f'SQ{index + 1}').strip()
    if not name:
        raise JunctionError('A junction circuit needs a name.')
    if name in circuit_names:
        raise JunctionError(f'Two junction circuits are named {name}.')
    if name in wire_names:
        raise JunctionError(f'The junction circuit {name} has the name of a junction wire; rename one of them.')
    return name


def normalize_circuits(circuits, design: dict, taken: set | None = None, wires: list | None = None) -> list[dict]:
    """Validate the junction circuits (see the module docstring).

    Parameters
    ----------
    circuits : list of dict
        The circuits as drawn or imported.
    design : dict
        The design payload, for its chips and layers.
    taken : set of str, optional
        Junction names already in use (the drawn points'). Every circuit junction's full name must differ from them.
    wires : list of dict, optional
        The drawn wires. Circuit names must differ from theirs because both become virtual shapes of component 'jj'.

    Returns
    -------
    list of dict
        The normalized circuits, each with its derived ``junctions``.

    Raises
    ------
    JunctionError
        Ids or names repeat, the template is unknown, or the circuit cannot be drawn with its settings or spec.
    """
    chips = _design_chips(design)
    default_layer = _default_layer(design, skip_junction_shapes=True)
    names = set(taken or ())
    wire_names = {wire['name'] for wire in wires or []}
    normalized, ids, circuit_names = [], set(), set()
    for index, raw in enumerate(circuits or []):
        if not isinstance(raw, dict):
            raise JunctionError('A junction circuit is an object.')
        circuit_id = str(raw.get('id') or f'c{index + 1}')
        if circuit_id in ids:
            raise JunctionError(f'Two junction circuits have the id {circuit_id}.')
        ids.add(circuit_id)
        name = _circuit_name(raw, index, circuit_names, wire_names)
        circuit_names.add(name)
        template = str(raw.get('template') or 'custom').strip().lower()
        if template not in CIRCUIT_TEMPLATES:
            raise JunctionError(f'{name}: unknown template {template!r}; use one of {", ".join(CIRCUIT_TEMPLATES)}.')
        if template == 'custom':
            settings = {}
        else:
            settings = _settings_of(template, raw.get('settings'))
        spec = None
        try:
            if template == 'custom':
                spec = jc.normalize(raw.get('spec') or {})
            junction_list = circuit_junctions(template, settings, spec, name)
        except jc.CircuitError as exc:
            raise JunctionError(f'{name}: {exc}') from exc
        for junction in junction_list:
            if junction['name'] in names:
                raise JunctionError(f"Two junctions are named {junction['name']}.")
            names.add(junction['name'])
        at = raw.get('at') or [0.0, 0.0]
        try:
            at = [round(float(at[0]), 9), round(float(at[1]), 9)]
            angle = float(raw.get('angle') or 0.0) % 360
        except (TypeError, ValueError, IndexError) as exc:
            raise JunctionError(f'{name}: its position is [x, y] and its angle a number.') from exc
        as_mode = raw.get('as') or None
        if as_mode not in AS_MODES:
            raise JunctionError(f"{name}: 'as' must be 'port', 'rlc' or empty (follow the default), not {as_mode!r}.")
        source = raw.get('source') if raw.get('source') in CIRCUIT_SOURCES else 'drawn'
        layer = int(raw['layer']) if raw.get('layer') is not None else default_layer
        entry = {'id': circuit_id, 'name': name, 'chip': _chip_or_first(raw, chips), 'layer': layer,
                 'template': template, 'settings': settings, 'spec': spec, 'at': at, 'angle': round(angle, 9),
                 'simulate': bool(raw.get('simulate', True)), 'source': source, 'as': as_mode,
                 'junctions': junction_list}
        if raw.get('component'):
            entry['component'] = str(raw['component'])
        if raw.get('component_class'):
            entry['component_class'] = str(raw['component_class'])
        normalized.append(entry)
    return normalized


def _circuit_sim(c: dict, scale: float) -> dict:
    """`jj_circuit.sim` of a circuit placed in the layout, in design units.

    Returns ``{'metal', 'junctions': [{id, name, wire, sheet, line, width}]}``. `scale` is um per design unit.
    """
    simulated = jc.sim(jc.placed(c['template'], c.get('settings'), c.get('spec'),
                                 (c['at'][0] * scale, c['at'][1] * scale), c.get('angle') or 0.0))
    to_design = 1.0 / scale

    def in_design_units(geometry):
        return affinity.scale(geometry, to_design, to_design, origin=(0, 0))
    return {'metal': in_design_units(simulated['metal']),
            'junctions': [{**j, 'sheet': in_design_units(j['sheet']),
                           'line': [[x * to_design, y * to_design] for x, y in j['line']]}
                          for j in simulated['junctions']]}


def _pieces(geometry) -> list:
    """The parts of a (multi)polygon that have area."""
    return [part for part in getattr(geometry, 'geoms', [geometry]) if part.area > 0]


def _circuits_laid_out(design: dict, scale: float, sheet_mesh: dict, everything: bool = False):
    """Lay out the junction circuits in design units.

    Only circuits with ``simulate`` on are laid out unless `everything`. A circuit that cannot be drawn is left out
    and its error recorded.

    Returns
    -------
    tuple
        ``({circuit id: metal}, {circuit id: layer}, [junction entries], {circuit id: error})``.
    """
    metal, layers, junctions, errors = {}, {}, [], {}
    for c in design.get('jj_circuits') or []:
        if not (everything or c.get('simulate')):
            continue
        try:
            simulated = _circuit_sim(c, scale)
        except (jc.CircuitError, KeyError, TypeError, ValueError) as exc:
            errors[c['id']] = str(exc)
            continue
        metal[c['id']] = simulated['metal']
        layers[c['id']] = c['layer']
        pieces = _pieces(simulated['metal'])
        for j in simulated['junctions']:
            name = f"{c['name']}_{j['name']}"
            point_id = f"{c['id']}:{j['id']}"
            junctions.append({
                'name': name, 'key': f'jj/{name}', 'row_key': f'jj/{name}', 'kind': 'single', 'point_id': point_id,
                'arm': None, 'wire': c['name'], 'wire_id': c['id'], 'circuit_id': c['id'], 'layer': c['layer'],
                'polygon': j['sheet'], 'line': j['line'], 'line_drawn': False, 'as': c.get('as') or None,
                'mesh_jj_um': sheet_mesh.get(point_id), 'simulate': bool(c.get('simulate')),
                'leads': [piece for piece in pieces if piece.distance(j['sheet']) < _LEAD_TOUCH_UM / scale],
            })
    return metal, layers, junctions, errors


def _ground(design: dict, layer: int):
    """The ground plane on a layer (design units), or None without one."""
    from backend.services.geometry_export import geom_from_polygons

    planes = [geom_from_polygons(ground['polygons']) for ground in design.get('ground') or []
              if ground['layer'] == layer]
    plane = unary_union(planes) if planes else None
    if plane is None or plane.is_empty:
        return None
    return plane


def _sheet_mesh_lengths(design: dict) -> dict:
    """The fine-mesh length (um) of each junction sheet that has a 'port' rule, by point id."""
    lengths = {}
    for rule in design.get('mesh_rules') or []:
        if rule.get('kind') != 'port':
            continue
        for shape_type, point_id in rule['shapes']:
            if shape_type == 'jj':
                lengths[point_id] = float(rule['length_um'])
    return lengths


def _oriented_rect(cx, cy, half_u, half_v, ux, uy, vx, vy) -> Polygon:
    """A rectangle centered on (cx, cy) with half-sides `half_u` along (ux, uy) and `half_v` along (vx, vy)."""
    return Polygon([(cx + su * ux * half_u + sv * vx * half_v, cy + su * uy * half_u + sv * vy * half_v)
                    for su, sv in ((-1, -1), (1, -1), (1, 1), (-1, 1))])


def _default_line_sign(wire: dict, ground, scale: float) -> float:
    """-1 when only the wire's start touches the ground, so the line points back toward it; +1 otherwise."""
    start, end = Point(wire['points'][0]), Point(wire['points'][-1])
    tolerance = _GROUND_TOUCH_UM / scale
    starts_on_ground = ground is not None and ground.distance(start) <= tolerance
    ends_on_ground = ground is not None and ground.distance(end) <= tolerance
    if starts_on_ground and not ends_on_ground:
        return -1.0
    return 1.0


def layout(design: dict) -> dict:
    """Lay out the drawn junctions in design units.

    Returns
    -------
    dict
        ``metal`` (geometry by wire or circuit id), ``layers`` (layer by wire or circuit id) and ``junctions``, a list
        of ``{name, key, row_key, kind, point_id, arm, wire, wire_id, layer, polygon, line, line_drawn, as, mesh_jj_um,
        leads}``.

    Notes
    -----
    A SQUID gives two junctions, arms ``'a'`` and ``'b'``. Lines point from pad to ground by default (see the module
    docstring). A junction circuit with ``simulate`` on adds its metal, keyed by its id, and an entry per junction with
    point id ``'<circuit id>:<junction id>'``, the circuit's id as ``wire_id`` and ``circuit_id``, and a line along the
    junction (taper, finger, gap).
    """
    scale = um_per_unit(design)
    wires = {wire['id']: wire for wire in design.get('jj_wires') or []}
    sheet_mesh = _sheet_mesh_lengths(design)
    loop_cuts: dict[str, list] = {}    # wire regions replaced by a SQUID loop
    loop_frames: dict[str, list] = {}  # SQUID loop metal
    gaps: dict[str, list] = {}
    junctions = []
    grounds: dict[int, object] = {}
    for point in design.get('jj_points') or []:
        wire = wires.get(point['wire'])
        if wire is None:
            continue
        center, (ux, uy) = _segment_at(LineString(wire['points']), point['pos'])
        vx, vy = -uy, ux
        if wire['layer'] not in grounds:
            grounds[wire['layer']] = _ground(design, wire['layer'])
        sign = _default_line_sign(wire, grounds[wire['layer']], scale)
        half_length = point['length_um'] / scale / 2
        half_width = wire['width_um'] / scale / 2

        def rect(cx, cy, half_u, half_v):
            return _oriented_rect(cx, cy, half_u, half_v, ux, uy, vx, vy)

        kind = point.get('kind') or 'single'
        if kind == 'single':
            arms = [('', center.x, center.y)]
        else:
            loop_half_w = point['loop_w_um'] / scale / 2
            loop_half_h = point['loop_h_um'] / scale / 2
            # The loop is an outer rectangle minus its inside, replacing the wire over its length. The arms run along
            # the wire at +-loop_half_w.
            outer = rect(center.x, center.y, loop_half_h, loop_half_w + half_width)
            inner = rect(center.x, center.y, loop_half_h - 2 * half_width, loop_half_w - half_width)
            loop_cuts.setdefault(wire['id'], []).append(
                rect(center.x, center.y, loop_half_h, half_width * _LOOP_CUT_WIDEN))
            loop_frames.setdefault(wire['id'], []).append(outer.difference(inner))
            arms = [('a', center.x + vx * loop_half_w, center.y + vy * loop_half_w),
                    ('b', center.x - vx * loop_half_w, center.y - vy * loop_half_w)]
        for k, (arm, ax, ay) in enumerate(arms):
            gap = rect(ax, ay, half_length, half_width)
            gaps.setdefault(wire['id'], []).append(rect(ax, ay, half_length, half_width * _GAP_CUT_WIDEN))
            user_line = point['lines_user'][k] if point.get('lines_user') else None
            arm_sign = sign
            if user_line:
                (x0, y0), (x1, y1) = user_line
                if (x1 - x0) * ux + (y1 - y0) * uy >= 0:
                    arm_sign = 1.0
                else:
                    arm_sign = -1.0
            name = f"{point['name']}_{arm}" if arm else point['name']
            if kind == 'squid_asym':
                row_key = f"jj/{point['name']}/{arm}"
            else:
                row_key = f"jj/{point['name']}"
            junctions.append({
                'name': name, 'key': f'jj/{name}', 'row_key': row_key, 'kind': kind, 'point_id': point['id'],
                'arm': arm or None, 'wire': wire['name'], 'wire_id': wire['id'], 'layer': wire['layer'],
                'polygon': gap,
                'line': [[ax - arm_sign * ux * half_length, ay - arm_sign * uy * half_length],
                         [ax + arm_sign * ux * half_length, ay + arm_sign * uy * half_length]],
                'line_drawn': bool(user_line), 'as': point.get('as') or None,
                'mesh_jj_um': sheet_mesh.get(point['id']),
            })

    metal, layers = {}, {}
    for wire in wires.values():
        strip = LineString(wire['points']).buffer(wire['width_um'] / scale / 2, cap_style='square',
                                                  join_style='mitre')
        if loop_cuts.get(wire['id']):
            strip = strip.difference(unary_union(loop_cuts[wire['id']]))
        if loop_frames.get(wire['id']):
            strip = strip.union(unary_union(loop_frames[wire['id']]))
        if gaps.get(wire['id']):
            strip = strip.difference(unary_union(gaps[wire['id']]))
        metal[wire['id']] = strip
        layers[wire['id']] = wire['layer']
        pieces = _pieces(strip)
        for junction in junctions:
            if junction['wire_id'] == wire['id']:
                junction['leads'] = [piece for piece in pieces
                                     if piece.distance(junction['polygon']) < _LEAD_TOUCH_UM / scale]
    circuit_metal, circuit_layers, circuit_junction_list, _errors = _circuits_laid_out(design, scale, sheet_mesh)
    metal.update(circuit_metal)
    layers.update(circuit_layers)
    return {'metal': metal, 'junctions': junctions + circuit_junction_list, 'layers': layers}


def _rounded_line(line) -> list:
    """A junction line with its coordinates rounded to 1e-9 design units."""
    return [[round(x, 9), round(y, 9)] for x, y in line]


def previews(design: dict) -> dict:
    """Geometry for the viewer, per wire, point and circuit, in design units as encoded polygons.

    Returns
    -------
    dict
        ``wires`` (metal by wire id), ``points`` (``[{name, arm, gap, line, drawn}]`` by point id) and ``circuits``
        (``{metal, sheets: [{name, key, point_id, gap, line}], error}`` by circuit id). Every circuit is included,
        simulated or not, because the viewer shows the ones that are off faded.
    """
    from backend.services.geometry_export import encode_polygons

    wiring = layout({**design, 'jj_circuits': []})
    points: dict[str, list] = {}
    for junction in wiring['junctions']:
        points.setdefault(junction['point_id'], []).append({
            'name': junction['name'], 'arm': junction['arm'], 'gap': encode_polygons(junction['polygon']),
            'line': _rounded_line(junction['line']), 'drawn': junction['line_drawn']})
    circuit_metal, _layers, circuit_junction_list, errors = _circuits_laid_out(
        design, um_per_unit(design), {}, everything=True)
    circuits = {circuit_id: {'metal': encode_polygons(geometry), 'sheets': [], 'error': None}
                for circuit_id, geometry in circuit_metal.items()}
    for junction in circuit_junction_list:
        circuits[junction['circuit_id']]['sheets'].append({
            'name': junction['name'], 'key': junction['key'], 'point_id': junction['point_id'],
            'gap': encode_polygons(junction['polygon']), 'line': _rounded_line(junction['line'])})
    for circuit_id, error in errors.items():
        circuits[circuit_id] = {'metal': [], 'sheets': [], 'error': error}
    return {'wires': {wire_id: encode_polygons(geometry) for wire_id, geometry in wiring['metal'].items()},
            'points': points, 'circuits': circuits}


def geometry(design: dict, scale: float, off=(0.0, 0.0)) -> dict:
    """The simulated junction geometry in um (GDS and AEDT coordinates).

    Parameters
    ----------
    design : dict
        The design payload.
    scale : float
        um per design unit.
    off : tuple of float
        Offset (um) added after scaling.

    Returns
    -------
    dict
        ``metal`` (``{layer: [Polygon]}``) and ``junctions``, the `layout` entries with ``polygon`` and ``leads`` in um
        and an added ``line_um``.
    """
    wiring = layout(design)

    def to_um(geometry_du):
        return affinity.translate(affinity.scale(geometry_du, scale, scale, origin=(0, 0)), off[0], off[1])

    metal: dict[int, list[Polygon]] = {}
    for wire_id, wire_metal in wiring['metal'].items():
        pieces = [part for part in getattr(wire_metal, 'geoms', [wire_metal])
                  if part.geom_type == 'Polygon' and part.area > 0]
        metal.setdefault(wiring['layers'][wire_id], []).extend(to_um(part) for part in pieces)
    junctions = []
    for j in wiring['junctions']:
        junctions.append({**j, 'polygon': to_um(j['polygon']), 'leads': [to_um(lead) for lead in j.get('leads') or []],
                          'line_um': [[x * scale + off[0], y * scale + off[1]] for x, y in j['line']]})
    return {'metal': metal, 'junctions': junctions}


def clip_to(design: dict, rect: list[float]) -> tuple[list[dict], list[dict]]:
    """The wires and points of `design` inside the rectangle `rect` (design units), for a simulation region.

    Wires are clipped, keeping the longest piece of a wire the rectangle cuts in several. Points that are no longer on
    their clipped wire are dropped.
    """
    clip = box(*rect)
    wires, kept = [], {}
    for wire in design.get('jj_wires') or []:
        part = LineString(wire['points']).intersection(clip)
        lines = [piece for piece in getattr(part, 'geoms', [part])
                 if isinstance(piece, LineString) and piece.length > 0]
        if not lines:
            continue
        longest = max(lines, key=lambda line: line.length)
        wires.append({**wire, 'points': [[round(x, 9), round(y, 9)] for x, y in longest.coords]})
        kept[wire['id']] = longest
    points = [point for point in design.get('jj_points') or []
              if point['wire'] in kept and kept[point['wire']].distance(Point(point['pos'])) <= ON_WIRE_TOL]
    return wires, points


def clip_circuits(design: dict, rect: list[float]) -> list[dict]:
    """The junction circuits of `design` inside the rectangle `rect` (design units), for a simulation region.

    A circuit is never cut: it is kept whole when all of its metal is inside, and dropped otherwise.
    """
    clip = box(*rect).buffer(ON_WIRE_TOL)
    scale = um_per_unit(design)
    inside = []
    for c in design.get('jj_circuits') or []:
        try:
            circuit_metal = _circuit_sim(c, scale)['metal']
        except (jc.CircuitError, KeyError, TypeError, ValueError):
            continue
        if not circuit_metal.is_empty and clip.contains(circuit_metal):
            inside.append(c)
    return inside


def _is_base_metal(shape: dict, layer: int) -> bool:
    """True for a shape that is base metal on `layer`: not a cutout, helper, junction shape or zero-width path."""
    if shape.get('layer') != layer or shape.get('subtract') or shape.get('helper'):
        return False
    if shape.get('kind') == 'junction' or not shape.get('polygons'):
        return False
    return True


def metal_near(design: dict, layer: int, x: float, y: float, reach: float):
    """The base metal on `layer` within `reach` of (x, y), in design units.

    The base metal is the shapes and the ground plane, with junction shapes left out. Returns an empty Polygon when
    there is none.
    """
    from backend.services.geometry_export import geom_from_polygons

    window = box(x - reach, y - reach, x + reach, y + reach)
    parts = []
    for shape in design.get('shapes') or []:
        if not _is_base_metal(shape, layer):
            continue
        shape_metal = geom_from_polygons(shape['polygons'])
        if shape_metal.intersects(window):
            parts.append(shape_metal.intersection(window))
    for ground in design.get('ground') or []:
        if ground['layer'] == layer:
            plane = geom_from_polygons(ground['polygons'])
            if plane.intersects(window):
                parts.append(plane.intersection(window))
    if not parts:
        return Polygon()
    return unary_union(parts)


def fit_circuit(design: dict, template: str, at, angle: float = 0.0, settings: dict | None = None,
                layer: int | None = None) -> dict:
    """Place a template where the user clicked in a gap of the design's metal (see `jj_circuit.fit`).

    Parameters
    ----------
    design : dict
        The design payload.
    template : str
        The template name.
    at : sequence of float
        The click, in design units.
    angle : float
        Direction (degrees) the junction points.
    settings : dict, optional
        The settings the user has set; the measured ones (the metal gap) are found from the click.
    layer : int, optional
        The base-metal layer. Defaults to the lowest layer of the design's non-junction shapes.

    Returns
    -------
    dict
        ``template``, ``settings`` (including what was measured, such as the metal gap), ``at`` (the circuit's origin
        in design units), ``angle`` and ``layer``.

    Raises
    ------
    JunctionError
        The template is unknown, the click is not a point, or the template cannot be placed there.
    """
    template = str(template or '').strip().lower()
    if template not in jc.TEMPLATES:
        raise JunctionError(f'Unknown junction template {template!r}; use one of {", ".join(jc.TEMPLATES)}.')
    if layer is None:
        layer = _default_layer(design, skip_junction_shapes=True)
    scale = um_per_unit(design)
    try:
        x, y = float(at[0]), float(at[1])
    except (TypeError, ValueError, IndexError) as exc:
        raise JunctionError('The click is a point [x, y].') from exc
    given = {key: value for key, value in _settings_of(template, settings).items() if key in (settings or {})}
    # The window reaches 1.5 times the fit's search distance, so rays cast from the click stay inside the clipped
    # metal.
    metal = metal_near(design, int(layer), x, y, jc.SEARCH_UM * 1.5 / scale)
    metal_um = affinity.scale(metal, scale, scale, origin=(0, 0))
    try:
        found = jc.fit(template, metal_um, x * scale, y * scale, float(angle or 0.0), given)
    except jc.CircuitError as exc:
        raise JunctionError(str(exc)) from exc
    origin_x, origin_y = found['origin']
    return {'template': template, 'settings': found['settings'],
            'at': [round(origin_x / scale, 9), round(origin_y / scale, 9)],
            'angle': float(angle or 0.0) % 360, 'layer': int(layer)}
