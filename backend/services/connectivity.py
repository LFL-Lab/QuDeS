"""Connectivity check of one chip: the drawn metal against the nets of the design document.

The check compares the conductors a chip's metal really forms with the nets the design says it has. It is
foundry-independent, so it runs in the app with no rule values to hide. The answer has the shape of a DRC result (see
the check in services/drc.py), so the Design tab's DRC panel and canvas markers show it.

The two sides of the comparison:

- The drawn conductors. Touching metal is one conductor, by the definition in ``qcap/geometry.merge_bodies`` that the
  QCap conductors also use. The ground plane and everything touching it is ground. Junctions are not metal, so the two
  sides of a junction are two conductors.
- The intended nets, from the design document and the geometry of each component on its own. Every connected piece of a
  component's own metal is a node. A route joins its two pins and its own trace, and a snap joins the two pins it puts
  together. A piece is meant to touch ground when it would with only its own cut-outs in the ground plane (a short to
  ground drawn by the component itself), not counting the touch at its own pins, since a trace end sits on its gap's
  edge. A junction connection says its two pins are on different nets.

The physics behind each finding:

- C1, short: two nets meant to be apart are one conductor. At DC, and at every frequency for a superconductor, they are
  one node. A qubit with its pads shorted has no junction across them, and a resonator shorted to ground is a different
  resonator.
- C2, open: one net drawn as two conductors. The gap between them is a series capacitor instead of a wire, so a route
  that stops short of its pin couples to it only capacitively.
- C3, junction shorted: both pins of a junction are on one conductor. The junction is shunted by metal and the circuit
  has no nonlinearity there.
- C4, junction pin without metal: a junction connection with nothing under one of its pins.
- C5, floating metal: a conductor with no pin, no junction and no ground. It has no DC path, holds whatever charge it is
  left with, and adds a mode of its own. Fill and stray pieces belong in ground or off the chip.
- C6, ground island: a piece of the ground plane cut off from the rest (a CPW running around it) with no airbridge
  across. The two grounds then carry the slotline mode of every CPW between them, and the island floats like C5. A
  wirebond can join it off chip, so it is a warning.

The input is one chip's built design (``manager.build``'s ``design`` for the chip shown) plus
``design['qudes_netlist']``::

    {'instances': {id: {'component': class, 'ports': [{name, x, y, angle, width, gap}]}},
     'connections': [document connections]}

These are the pins as the build placed them, in the design's units and frame, and the document's connections. The
Design tab sends them along, so a saved result can be checked again from its checked_design.json alone.
"""
from __future__ import annotations

import re
import time

from shapely import STRtree
from shapely.geometry import LineString, Point, Polygon, box
from shapely.ops import nearest_points, unary_union

from backend.services.qcap.geometry import SNAP_UM, _parts, _polys, merge_bodies

RULESET = 'connectivity'
LABEL = 'Connectivity (any foundry)'
UNIT_UM = {'mm': 1000.0, 'um': 1.0, 'nm': 1e-3, 'cm': 1e4, 'm': 1e6}
MAX_MARKERS = 500
PIN_TOL_UM = 0.5  # a pin belongs to metal this close to it
OPEN_REACH_UM = 20.0  # a pin with its component's metal this far from it still means that metal
# A ground plane given with the traces in it: hairlines thinner than twice this (um), left by taking the traces out,
# are dropped.
SLIVER_UM = 1e-3
GND = ('gnd',)
_AIRBRIDGE = re.compile(r'air.?bridge', re.I)

RULES = [
    ('C1', 'Short: nets meant to be apart are one conductor', 'error'),
    ('C2', 'Open: one net drawn as separate conductors', 'error'),
    ('C3', 'Junction shorted by metal', 'error'),
    ('C4', 'Junction pin without metal', 'error'),
    ('C5', 'Floating metal: no pin, junction or ground', 'warning'),
    ('C6', 'Ground island: cut off from the ground plane, no airbridge across', 'warning'),
]
_RULE = {r[0]: r for r in RULES}

# Most net or component names listed in one message before "and N more".
_NAMES_SHOWN = 4
# Most pairs of nets reported per shorted conductor.
_MAX_SHORT_PAIRS = 6
# Most contact spots marked per shorted pair.
_MAX_CONTACT_SPOTS = 8


class _Union:
    """Union-find over hashable nodes, created on first use. The ground stays the root of its class."""

    def __init__(self):
        self.up: dict = {}

    def find(self, a):
        """The root of `a`'s class, registering `a` if it is new (with path halving)."""
        self.up.setdefault(a, a)
        while self.up[a] != a:
            self.up[a] = self.up[self.up[a]]
            a = self.up[a]
        return a

    def join(self, a, b) -> None:
        """Merge the classes of `a` and `b`."""
        root_a, root_b = self.find(a), self.find(b)
        if root_a == root_b:
            return
        # The ground stays the root of its class, so a class with the ground in it is easy to tell.
        if root_b == GND:
            root_a, root_b = root_b, root_a
        self.up[root_b] = root_a


def _metal_layers(design: dict) -> set[int]:
    """The layers the ground is on (the metal layers), or ``{1}`` without a ground."""
    return {int(g['layer']) for g in design.get('ground') or []} or {1}


def _shape_geom(s: dict, k: float):
    """A shape's polygons as one geometry, scaled by `k`."""
    geometry = _polys(s.get('polygons'))
    if k == 1.0:
        return geometry
    return _scale(geometry, k)


def _scale(g, k: float):
    """`g` scaled by `k` about the origin."""
    from shapely import affinity
    return affinity.scale(g, xfact=k, yfact=k, origin=(0, 0))


def _more_suffix(count: int) -> str:
    """`` and N more`` when `count` names exceed what one message lists, else an empty string."""
    if count > _NAMES_SHOWN:
        return f' and {count - _NAMES_SHOWN} more'
    return ''


def _label(comps) -> str:
    """A short list of component names for a message, or 'unnamed metal' when there are none."""
    comps = [c for c in comps if c]
    if not comps:
        return 'unnamed metal'
    return ', '.join(comps[:_NAMES_SHOWN]) + _more_suffix(len(comps))


def _nearest(tree, geoms, pt, tol: float, among=None):
    """Index of the geometry nearest `pt` within `tol`, or None.

    With `among`, only those indexes are considered; otherwise `tree` is queried around `pt`.
    """
    if tree is None:
        return None
    if among is None:
        candidates = tree.query(pt.buffer(tol))
    else:
        candidates = list(among)
    best = min(((geoms[i].distance(pt), i) for i in candidates), default=None)
    if best is not None and best[0] <= tol:
        return best[1]
    return None


def _collect_shapes(design: dict, k: float, layers: set[int]) -> dict:
    """Sort the design's shapes (um) by the role they play in the check.

    Returns a dict with ``own_metal`` (component to its metal), ``own_cuts`` (component to its cut-outs),
    ``footprint`` (component to everything it drew on any layer, such as an airbridge's span), ``junctions``
    (component to its junction shapes), ``shorted`` (the Design tab's short-to-ground terminations, metal meant to join
    a trace to ground) and ``items`` (``(metal, component)`` pairs for `merge_bodies`).
    """
    own_metal: dict[str, list] = {}
    own_cuts: dict[str, list] = {}
    footprint: dict[str, list] = {}
    junction_geo: dict[str, list] = {}
    shorted: list = []
    items = []
    for s in design.get('shapes') or []:
        if s.get('helper') or not s.get('polygons'):
            continue
        comp = s.get('component')
        geometry = _shape_geom(s, k)
        if geometry.is_empty:
            continue
        footprint.setdefault(comp, []).append(geometry)
        if s.get('kind') == 'junction':
            junction_geo.setdefault(comp, []).append(geometry)
            continue
        if s.get('subtract'):
            own_cuts.setdefault(comp, []).append(geometry)
            continue
        if int(s.get('layer', 1)) not in layers:
            continue
        own_metal.setdefault(comp, []).append(geometry)
        items.append((geometry, comp))
        if str(s.get('element') or '').endswith('_short'):
            shorted.append(geometry)
    return {'own_metal': own_metal, 'own_cuts': own_cuts, 'footprint': footprint, 'junctions': junction_geo,
            'shorted': shorted, 'items': items}


def _ground_plane(design: dict, k: float, layers: set[int], items: list):
    """The ground plane (um): the ground layer less every component's own metal.

    gdsfactory and gdswell give all the layer's metal as the ground, traces included, while Qiskit Metal gives the
    plane alone. Either way the result is the plane. Hairlines left where the two outlines differ in the last digit
    (thinner than 2 nm) are opened away.
    """
    if design.get('ground'):
        ground = unary_union([_shape_geom(g, k) for g in design.get('ground') or [] if int(g['layer']) in layers])
    else:
        ground = Polygon()
    if not ground.is_empty and items:
        metal = unary_union([geometry for geometry, _ in items])
        if ground.intersection(metal).area > 1e-6:
            ground = ground.difference(metal).buffer(-SLIVER_UM, join_style='mitre').buffer(SLIVER_UM,
                                                                                            join_style='mitre')
    return ground


def _component_pieces(own_metal: dict, bodies: list, body_tree) -> tuple[list[dict], dict]:
    """Each connected part of a component's own metal and the body it lies in.

    Returns the pieces (``{comp, geom, body}``) and, per component, the indexes of its pieces. A piece belongs to the
    body it overlaps most, or to the nearest body when it overlaps none.
    """
    pieces: list[dict] = []
    by_comp: dict[str, list[int]] = {}
    for comp, geometries in own_metal.items():
        # Close gaps up to SNAP_UM between the component's shapes before splitting it into connected parts.
        snapped = unary_union([g.buffer(SNAP_UM / 2, join_style='mitre') for g in geometries])
        for part in _parts(snapped.buffer(-SNAP_UM / 2, join_style='mitre')):
            hits = list(body_tree.query(part, predicate='intersects'))
            if hits:
                body = max(hits, key=lambda i: bodies[i]['geom'].intersection(part).area)
            else:
                body = int(body_tree.nearest(part))
            by_comp.setdefault(comp, []).append(len(pieces))
            pieces.append({'comp': comp, 'geom': part, 'body': body})
    return pieces, by_comp


def _read_pins(instances: dict, k: float) -> dict:
    """The pins (um) by ``(instance id, port name)``, each with its position and reach.

    A pin's reach is half its width plus its gap, at least `PIN_TOL_UM`. Ports without a usable position are skipped.
    """
    pins: dict[tuple[str, str], dict] = {}
    for instance_id, info in instances.items():
        for port in info.get('ports') or []:
            try:
                xy = Point(float(port['x']) * k, float(port['y']) * k)
            except (KeyError, TypeError, ValueError):
                continue
            width = float(port.get('width') or 0) * k
            pins[(instance_id, str(port['name']))] = {
                'xy': xy, 'reach': max(PIN_TOL_UM, width / 2 + float(port.get('gap') or 0) * k)}
    return pins


def _place_pins(pins: dict, pieces: list, by_comp: dict, piece_tree, bodies: list, body_tree) -> None:
    """Set the node and body each pin sits on, in place.

    A pin sits on its component's own piece if one is near. A component's metal that stops short of the pin still
    counts (the pin is then marked ``short_of``; an open if that metal is apart). A component with no metal of its own,
    such as a cut-out snapped onto a pad, takes the metal its pin sits on. Otherwise the pin takes the conductor under
    it: the ground, or a body.
    """
    piece_geoms = [piece['geom'] for piece in pieces]
    body_geoms = [body['geom'] for body in bodies]
    for (instance_id, _name), pin in pins.items():
        tol = max(PIN_TOL_UM, 0.05 * pin['reach'])
        if by_comp.get(instance_id):
            own = _nearest(piece_tree, piece_geoms, pin['xy'], tol, by_comp[instance_id])
            if own is None:
                own = _nearest(piece_tree, piece_geoms, pin['xy'], max(3 * pin['reach'], OPEN_REACH_UM),
                               by_comp[instance_id])
                if own is not None:
                    pin['short_of'] = True
        else:
            own = _nearest(piece_tree, piece_geoms, pin['xy'], tol)
        if own is not None:
            pin['node'] = ('piece', own)
            pin['body'] = pieces[own]['body']
            continue
        body_index = _nearest(body_tree, body_geoms, pin['xy'], tol)
        if body_index is not None:
            pin['body'] = body_index
            pin['node'] = GND if bodies[body_index]['ground'] else ('body', body_index)


def _own_pins(pins: dict, connections: list) -> dict:
    """The pins at each component's own ends; a route's are its connection's two pins."""
    own: dict[str, set] = {}
    for key in pins:
        own.setdefault(key[0], set()).add(key)
    for c in connections:
        if c.get('kind') == 'route':
            own[f"{c.get('id')}_route"] = {((c.get(end) or {}).get('instance'), (c.get(end) or {}).get('port'))
                                           for end in ('a', 'b')}
    return own


def _join_meant_for_ground(nets: _Union, pieces: list, bodies: list, ground, own_cuts: dict, shorted: list,
                           pins: dict, own_pins: dict) -> None:
    """Join to ground every piece on a ground body that is meant to touch ground.

    A piece is meant to touch ground when it would with only its own cut-outs in the plane, not counting the touch at
    its own pins, or when it touches a short-to-ground termination.
    """
    outline = box(*unary_union([ground, *[g for geometries in own_cuts.values() for g in geometries]]).bounds)
    for i, piece in enumerate(pieces):
        if not bodies[piece['body']]['ground']:
            continue
        if any(piece['geom'].intersects(termination) for termination in shorted):
            nets.join(GND, ('piece', i))
            continue
        alone = outline.difference(unary_union(own_cuts.get(piece['comp']) or [Polygon()]))
        touch = piece['geom'].buffer(SNAP_UM).intersection(alone.difference(piece['geom']))
        at_pins = [pin['xy'].buffer(pin['reach'] * 1.5) for key, pin in pins.items()
                   if key in own_pins.get(piece['comp'], ())]
        if at_pins:
            touch = touch.difference(unary_union(at_pins))
        if not touch.is_empty and touch.area > SNAP_UM * SNAP_UM:
            nets.join(GND, ('piece', i))


class _NetClasses:
    """Names and geometry of the net classes found by the union-find, for the messages and markers."""

    def __init__(self, nets, pins, pieces, by_comp, bodies, node_body, ground, ground_class):
        self.nets = nets
        self.pins = pins
        self.pieces = pieces
        self.by_comp = by_comp
        self.bodies = bodies
        self.node_body = node_body
        self.ground = ground
        self.ground_class = ground_class

    def name(self, cls) -> str:
        """How a class is named in messages: ground, its pins, a pinless piece of a component, or its components."""
        if cls == self.ground_class:
            return 'ground'
        named = sorted(f'{instance_id}.{port}' for (instance_id, port), pin in self.pins.items()
                       if pin.get('node') and self.nets.find(pin['node']) == cls)
        if named:
            # A net with pins is named by them; a qubit has a net per pad.
            return 'net ' + ', '.join(named[:_NAMES_SHOWN]) + _more_suffix(len(named))
        mine = sorted(node[1] for node in self.node_body if node[0] == 'piece' and self.nets.find(node) == cls)
        comps = sorted({self.pieces[i]['comp'] for i in mine})
        if len(comps) == 1 and len(self.by_comp.get(comps[0], [])) > 1:
            # One of a component's pieces with no pin, such as a qubit's pad.
            return f"{comps[0]} piece {self.by_comp[comps[0]].index(mine[0]) + 1} (no pin)"
        return _label(comps)

    def geom(self, cls, body_index: int):
        """The metal of class `cls` within body `body_index`, the ground plane included for the ground class."""
        geometries = [self.pieces[node[1]]['geom'] for node, body in self.node_body.items()
                      if body == body_index and node[0] == 'piece' and self.nets.find(node) == cls]
        if cls == self.ground_class and not self.ground.is_empty:
            geometries.append(self.ground)
        if geometries:
            return unary_union(geometries)
        return self.bodies[body_index]['geom']


def _find_shorts(found: dict, classes: _NetClasses, body_classes: dict, neutral: set, is_net, scale: float) -> None:
    """Add the C1 findings: conductors that carry more than one net.

    Each place two nets touch is marked on its own. Where they are joined only through stray metal (no instance or
    route of the design), that metal is marked.
    """
    pieces, bodies = classes.pieces, classes.bodies
    for body_index, body_class_set in body_classes.items():
        net_set = {c for c in body_class_set if is_net(c)}
        if len(net_set) < 2:
            continue
        ordered = sorted(net_set, key=lambda c: (c != classes.ground_class, classes.name(c)))
        reported = 0
        for x_i in range(len(ordered)):
            for y_i in range(x_i + 1, len(ordered)):
                if reported >= _MAX_SHORT_PAIRS:
                    break
                geom_a, geom_b = classes.geom(ordered[x_i], body_index), classes.geom(ordered[y_i], body_index)
                # Buffer the smaller one: the ground is the whole chip.
                if geom_a.area <= geom_b.area:
                    small, big = geom_a, geom_b
                else:
                    small, big = geom_b, geom_a
                contact = small.buffer(2 * SNAP_UM).intersection(big)
                if contact.is_empty:
                    bridge = [pieces[i]['geom'] for i in neutral if pieces[i]['body'] == body_index
                              and pieces[i]['geom'].distance(geom_a) <= SNAP_UM
                              and pieces[i]['geom'].distance(geom_b) <= SNAP_UM]
                    if not bridge:
                        continue
                    reported += 1
                    stray = _label(sorted({pieces[i]['comp'] for i in neutral if pieces[i]['body'] == body_index}))
                    found['C1'].append((f'{classes.name(ordered[x_i])} and {classes.name(ordered[y_i])} are one '
                                        f'conductor through {stray}', unary_union(bridge)))
                    continue
                reported += 1
                for spot in _parts(contact.buffer(0.5))[:_MAX_CONTACT_SPOTS]:
                    overlap = small.intersection(big).intersection(spot).area
                    if overlap > 1e-6:
                        how = ''
                    else:
                        how = (' (they only touch, along an edge or at a point; a sliver of ground shows in Check '
                               'ground)')
                    x, y = spot.centroid.x * scale, spot.centroid.y * scale
                    found['C1'].append((f'{classes.name(ordered[x_i])} and {classes.name(ordered[y_i])} are one '
                                        f'conductor here ({x:.4f}, {y:.4f}){how}', spot))
        if not reported:
            names = ' / '.join(classes.name(c) for c in ordered[:4])
            found['C1'].append((f'{names} are one conductor', bodies[body_index]['geom']))


def _find_opens(found: dict, classes: _NetClasses, class_bodies: dict) -> None:
    """Add the C2 findings: nets drawn as more than one conductor, each piece marked by its gap to the largest."""
    bodies, ground = classes.bodies, classes.ground
    for cls, body_set in class_bodies.items():
        if len(body_set) < 2:
            continue
        ordered = sorted(body_set, key=lambda b: -bodies[b]['geom'].area)
        main = classes.geom(cls, ordered[0])
        others = ordered[1:]
        if cls == classes.ground_class:
            # Ground drawn in pieces is C6's; here only metal meant for ground that does not reach it counts.
            main = ground if not ground.is_empty else main
            others = [b for b in ordered if not bodies[b]['ground']]
        for other in others:
            other_geom = classes.geom(cls, other)
            p, q = nearest_points(main, other_geom)
            separation = p.distance(q)
            line = LineString([p, q]) if separation > 0 else p
            found['C2'].append((f'{classes.name(cls)}: separate conductors {separation:.2f} um apart',
                                line.buffer(max(0.5, separation * 0.1))))


def _find_junction_faults(found: dict, junction_geo: dict, junction_pairs: list, bodies: list, body_tree) -> None:
    """Add the C3 (shorted) and C4 (pin without metal) findings.

    Each drawn junction, a component's own or a junction connection's, must land on two conductors. Where its outline
    meets metal, two conductors is right. One conductor met in two separate places, or drawn over the junction, is a
    junction shorted by it. One place only is a junction with nothing at its other end. A junction connection the build
    drew no junction for is judged by its pins.
    """
    drawn_for = set()
    for comp, geometries in junction_geo.items():
        for junction in geometries:
            short_name = comp[:-3] if comp and comp.endswith('_jj') else comp
            name = f'junction {short_name}'
            drawn_for.add(comp)
            edge = junction.boundary
            touched = [i for i in body_tree.query(junction.buffer(PIN_TOL_UM))
                       if bodies[i]['geom'].distance(junction) <= PIN_TOL_UM]
            if len(touched) >= 2:
                continue
            if not touched:
                found['C4'].append((f'{name}: no metal at either end', junction))
                continue
            body = bodies[touched[0]]['geom']
            landings = _parts(edge.buffer(PIN_TOL_UM / 4).intersection(body.buffer(PIN_TOL_UM)))
            if len(landings) >= 2 or body.intersection(junction).area > 0.5 * junction.area:
                found['C3'].append((f'{name}: both ends on one conductor ({_label(bodies[touched[0]]["components"])})',
                                    junction))
            else:
                found['C4'].append((f'{name}: no metal at one end', junction))
    for c, pin_a, pin_b in junction_pairs:
        connection_id = c.get('id')
        if f'{connection_id}_jj' in drawn_for:
            continue
        missing = [end for end, pin in (('a', pin_a), ('b', pin_b)) if pin is None or pin.get('body') is None]
        points = [pin['xy'] for pin in (pin_a, pin_b) if pin]
        if not points:
            continue
        where = unary_union([point.buffer(1.0) for point in points])
        if missing:
            ends = ' and '.join(f"{(c.get(end) or {}).get('instance')}.{(c.get(end) or {}).get('port')}"
                                for end in missing)
            found['C4'].append((f'junction {connection_id}: no metal at {ends}', where))
        elif pin_a['body'] == pin_b['body']:
            found['C3'].append((f'junction {connection_id}: both pins are on one conductor '
                                f'({_label(bodies[pin_a["body"]]["components"])})', where))


def _find_floating(found: dict, bodies: list, pins: dict, junction_geo: dict) -> None:
    """Add the C5 findings: conductors with no pin, no junction touching them, and no ground."""
    pinned = {pin['body'] for pin in pins.values() if pin.get('body') is not None}
    if junction_geo:
        all_junctions = unary_union([g for geometries in junction_geo.values() for g in geometries])
    else:
        all_junctions = Polygon()
    reach = all_junctions.buffer(max(SNAP_UM, 1e-3)) if not all_junctions.is_empty else None
    for body_index, body in enumerate(bodies):
        if body['ground'] or body_index in pinned:
            continue
        if reach is not None and body['geom'].intersects(reach):
            continue
        found['C5'].append((f'{_label(body["components"])}: a conductor of {body["geom"].area:.3g} um2 with no pin, '
                            f'junction or ground', body['geom']))


def _find_ground_islands(found: dict, bodies: list, footprint: dict, instances: dict) -> None:
    """Add the C6 findings: ground bodies apart from the main ground, unless an airbridge lands on both."""
    grounds = [i for i, body in enumerate(bodies) if body['ground']]
    if len(grounds) <= 1:
        return
    joined = _Union()
    for i in grounds:
        joined.find(i)
    bridges = [unary_union(geometries) for comp, geometries in footprint.items()
               if comp and _AIRBRIDGE.search(str((instances.get(comp) or {}).get('component') or comp))]
    for bridge in bridges:
        hit = [i for i in grounds if bodies[i]['geom'].intersects(bridge)]
        for i in hit[1:]:
            joined.join(hit[0], i)
    groups: dict = {}
    for i in grounds:
        groups.setdefault(joined.find(i), []).append(i)
    main = max(groups.values(), key=lambda group: sum(bodies[i]['geom'].area for i in group))
    for group in groups.values():
        if group is main:
            continue
        island = unary_union([bodies[i]['geom'] for i in group])
        found['C6'].append((f'ground island of {island.area:.4g} um2 cut off from the ground plane (no airbridge '
                            f'across; a wirebond would join it off chip)', island))


def check_design(design: dict) -> dict:
    """Run the connectivity check on one chip's built design.

    Parameters
    ----------
    design : dict
        The chip's design payload with ``qudes_netlist`` (see the module docstring).

    Returns
    -------
    dict
        A DRC-shaped answer: ``markers``, ``rules``, ``counts``, ``truncated``, ``elapsed_s``, ``deck``, ``scale``,
        ``offset``, ``layers``, ``unit`` and ``notes``, plus ``conductors`` and ``nets`` when the chip has metal.
    """
    started = time.perf_counter()
    k = UNIT_UM.get(design.get('units') or 'mm', 1000.0)
    scale = 1.0 / k
    layers = _metal_layers(design)
    netlist = design.get('qudes_netlist') or {}
    instances = netlist.get('instances') or {}
    connections = netlist.get('connections') or []
    notes: list[str] = []
    found: dict[str, list] = {r[0]: [] for r in RULES}

    shapes = _collect_shapes(design, k, layers)
    items = shapes['items']
    ground = _ground_plane(design, k, layers, items)
    if not ground.is_empty:
        items.insert(0, (ground, None))
    bodies = merge_bodies(items, ground if not ground.is_empty else None)
    if not bodies:
        return _answer(found, {r[0]: 'no metal on the chip' for r in RULES}, scale, started, design, notes)

    body_tree = STRtree([body['geom'] for body in bodies])
    pieces, by_comp = _component_pieces(shapes['own_metal'], bodies, body_tree)
    piece_tree = STRtree([piece['geom'] for piece in pieces]) if pieces else None
    pins = _read_pins(instances, k)
    _place_pins(pins, pieces, by_comp, piece_tree, bodies, body_tree)

    nets = _Union()
    nets.find(GND)
    for i in range(len(pieces)):
        nets.find(('piece', i))
    if not ground.is_empty:
        _join_meant_for_ground(nets, pieces, bodies, ground, shapes['own_cuts'], shapes['shorted'], pins,
                               _own_pins(pins, connections))
    for body_index, body in enumerate(bodies):
        if body['ground'] and not any(piece['body'] == body_index for piece in pieces):
            nets.join(GND, ('body', body_index))  # plain ground plane
    for pin in pins.values():
        if pin.get('node'):
            nets.find(pin['node'])

    junction_pairs = []
    for c in connections:
        end_a, end_b = c.get('a') or {}, c.get('b') or {}
        pin_a = pins.get((end_a.get('instance'), end_a.get('port')))
        pin_b = pins.get((end_b.get('instance'), end_b.get('port')))
        if c.get('kind') == 'junction':
            junction_pairs.append((c, pin_a, pin_b))
            continue
        ends = [pin['node'] for pin in (pin_a, pin_b) if pin and pin.get('node')]
        if c.get('kind') == 'route':
            ends += [('piece', i) for i in by_comp.get(f"{c.get('id')}_route", [])]
        for node in ends[1:]:
            nets.join(ends[0], node)
        for end, pin in ((end_a, pin_a), (end_b, pin_b)):
            if pin is None:
                notes.append(f"connection {c.get('id')}: pin {end.get('instance')}.{end.get('port')} is not on this "
                             f"chip's build")

    # The conductors of each net class, and the classes of each conductor.
    node_body = {('piece', i): piece['body'] for i, piece in enumerate(pieces)}
    for body_index in range(len(bodies)):
        if ('body', body_index) in nets.up:
            node_body[('body', body_index)] = body_index
    class_bodies: dict = {}
    body_classes: dict[int, set] = {}
    for node, body_index in node_body.items():
        cls = nets.find(node)
        class_bodies.setdefault(cls, set()).add(body_index)
        body_classes.setdefault(body_index, set()).add(cls)
    ground_class = nets.find(GND)
    for body_index, body in enumerate(bodies):
        if body['ground']:
            body_classes.setdefault(body_index, set()).add(ground_class)
            class_bodies.setdefault(ground_class, set()).add(body_index)
    classes = _NetClasses(nets, pins, pieces, by_comp, bodies, node_body, ground, ground_class)

    # Metal of no instance or route of the design (a stray shape, fill) is no net of its own: it joins whatever it
    # touches, and where it joins two nets it is the place marked.
    known = set(instances) | {f"{c.get('id')}_route" for c in connections} | {f"{c.get('id')}_jj" for c in connections}
    net_classes = ({ground_class}
                   | {nets.find(pin['node']) for pin in pins.values() if pin.get('node')}
                   | {nets.find(node) for node in node_body if node[0] == 'piece' and pieces[node[1]]['comp'] in known})

    def is_net(cls) -> bool:
        return cls in net_classes

    neutral = {i for i in range(len(pieces)) if not is_net(nets.find(('piece', i)))}
    _find_shorts(found, classes, body_classes, neutral, is_net, scale)
    _find_opens(found, classes, class_bodies)
    _find_junction_faults(found, shapes['junctions'], junction_pairs, bodies, body_tree)
    _find_floating(found, bodies, pins, shapes['junctions'])
    _find_ground_islands(found, bodies, shapes['footprint'], instances)

    unplaced = [f'{instance_id}.{port}' for (instance_id, port), pin in pins.items() if pin.get('node') is None]
    if unplaced:
        more = ' ...' if len(unplaced) > 8 else ''
        notes.append(f'{len(unplaced)} pin(s) with no metal within {PIN_TOL_UM} um (not used): '
                     + ', '.join(unplaced[:8]) + more)
    if not instances:
        notes.append('No pins were sent with the design: only floating metal and ground islands are checked')
    return _answer(found, {r[0]: None for r in RULES}, scale, started, design, notes,
                   conductors=len(bodies), nets=len(class_bodies))


def _marker(rule: tuple, message: str, geom, scale: float) -> dict:
    """A DRC-style marker for one finding, in the design's units (um times `scale`)."""
    x0, y0, x1, y1 = geom.bounds
    hull = geom.convex_hull
    if hasattr(hull, 'exterior'):
        ring = list(hull.exterior.coords)[:-1]
    else:
        ring = [(x0, y0), (x1, y0), (x1, y1), (x0, y1)]

    def at(x, y):
        return [round(x * scale, 9), round(y * scale, 9)]

    rule_id, name, severity = rule
    return {'rule': rule_id, 'name': name, 'severity': severity, 'class': '', 'kind': 'connectivity',
            'message': message, 'poly': [at(x, y) for x, y in ring], 'edges': [], 'bbox': [*at(x0, y0), *at(x1, y1)],
            'fixes': []}


def _answer(found: dict, skipped: dict, scale: float, started: float, design: dict, notes: list, **extra) -> dict:
    """The DRC-shaped answer from the findings per rule, capped at `MAX_MARKERS` markers."""
    markers, summary, counts, truncated = [], [], {'error': 0, 'warning': 0}, False
    for rule in RULES:
        rule_id, name, severity = rule
        summary.append({'id': rule_id, 'name': name, 'severity': severity, 'class': '', 'count': len(found[rule_id]),
                        'skipped': skipped[rule_id]})
        counts[severity] += len(found[rule_id])
        for message, geom in found[rule_id]:
            if len(markers) >= MAX_MARKERS:
                truncated = True
                break
            if geom is None or geom.is_empty:
                continue
            markers.append(_marker(rule, message, geom, scale))
    return {'markers': markers, 'rules': summary, 'counts': counts, 'truncated': truncated,
            'elapsed_s': round(time.perf_counter() - started, 3), 'deck': LABEL, 'scale': scale, 'offset': [0.0, 0.0],
            'layers': sorted(f'{layer}/0' for layer in _metal_layers(design)), 'unit': design.get('units') or 'mm',
            'notes': notes, **extra}
