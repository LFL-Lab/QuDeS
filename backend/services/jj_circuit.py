"""Junction circuits: Josephson-junction structures of any shape, shared by GDS 4 Fab, the Design tab and Simulate.

A junction circuit is a set of pads on metal edges, wires between them, and junctions on the wires. It covers a single
junction across a gap, a two-pad SQUID loop and anything drawn by hand. It is described by one JSON spec, in
micrometers, in the circuit's own frame::

    pads:      [{id, at: [x, y], dir, inset, back, side, shift,
                 cutout: [[u, v], ...] | None,
                 triangle: {base, height, overlap, shift} | None}]
    wires:     [{id, points: [[x, y], ...], width}]
    junctions: [{id, name, wire, at: [x, y], angle, width, finger_length, taper_length, gap}]

No size is built in: every size is the user's. A pad needs its inset, back, side and shift, a wire its width, and a
junction its width, finger_length, taper_length and gap. A spec missing one is refused, saying which.

Pads
    A pad sits on a metal edge. ``at`` is the origin of the pad's frame on the edge (the middle of its cut-out's open
    side), and ``dir`` (degrees) points from the metal out into the gap. In the pad's frame, u runs along ``dir`` and v
    to its left.

    The cut-out is optional. It is a polygon the user defines, a ring of [u, v] points taken out of the base metal. It
    lies behind the edge (u <= 0) with its open side on the edge (u = 0). None means the pad has no cut-out.

    The pad (junction metal) is a box covering the cut-out, from ``back`` behind the cut-out's deepest point to
    ``inset`` out past the edge and ``side`` past the cut-out's top and bottom, moved ``shift`` along the edge. Without
    a cut-out it reaches ``back`` behind the edge and ``inset`` past it, ``side`` either side of the pad's middle.

    The triangle is one optional contact shape the user can draw on a pad. It has a base ``base`` long across the pad
    and its tip ``height`` from the base, pointing into the gap. It sits as deep in the pad as makes the part over the
    pad ``overlap`` um2, and its middle is ``shift`` from the pad's frame.

Wires
    A wire is a line of its own width through its points, with square ends and mitered corners. The square ends make a
    wire that ends on a pad or on another wire's middle overlap it.

Junctions
    A junction sits on a wire. ``at`` is the middle of its taper, finger and gap together, and ``angle`` is the way it
    points (taper, then finger, then gap). The wire is cut there and the junction put in: a taper from the wire's width
    to the finger's ``width``, the finger, the ``gap``, and the wire again after it.

A circuit becomes two different things.

- For the fab (`fab`), the cut-outs come out of the base metal. The junction layer (jj_layer) gets the pads,
  triangles, wires, tapers and fingers. The device layer (device_layer) gets each junction's taper, finger and gap
  traced as one shape.
- For a simulation (`sim`), the pads, triangles and wires are metal in the base-metal plane, less a cut at each junction
  (from its taper's start to its gap's end, 1.5 times as wide as the widest wire through it). The junction's sheet
  (a lumped inductance or port), as long as the cut and as wide as its own wire, lies in it, with its integration
  line along the junction. The finger carries the Josephson inductance. The pads, bars and loop arms are thin film in
  the metal plane whose geometric inductance and capacitance are real, so they stay as metal.

Templates build specs. ``single`` and ``squid`` are two pads facing each other across a metal gap, with one junction
on the lead between them, or a loop with a junction in each arm. Their settings all start empty (`defaults`). The user
sets every size, the pads' cut-out ('none' or a ring of [u, v] points) and the triangles ('none', or on which pads,
with their sizes). `template` and `fit` refuse with the list of what is still to be set. `fit` places a template where
the user clicked, measuring the metal gap from the metal edges found around the click.
"""
from __future__ import annotations

import copy
import math
import re

from shapely import affinity
from shapely.geometry import LineString, Point, Polygon, box
from shapely.ops import unary_union

SEARCH_UM = 1000.0  # how far from a click (um) metal edges are looked for
ON_WIRE_UM = 1e-3  # how close (um) a junction must be to a wire to count as on it

PAD_SIZES = ('inset', 'back', 'side', 'shift')
TRIANGLE_SIZES = ('base', 'height', 'overlap', 'shift')
JUNCTION_SIZES = ('width', 'finger_length', 'taper_length', 'gap')
# Length of one unit in um, for a setting written with a unit ('2um', '0.1cm'). A unit that ends in another ('m') comes last.
UNIT_UM = {'nm': 1e-3, 'um': 1.0, 'mm': 1e3, 'cm': 1e4, 'm': 1e6}


class CircuitError(ValueError):
    """A junction circuit or template setting cannot be drawn. The message is shown to the user."""


# ------------------------------------------------------------------------------------------------ small geometry
def _num(v, name, positive=False, zero_ok=True):
    """`v` as a finite float, or a CircuitError naming `name`.

    With `positive`, negative values are refused, and so is 0 unless `zero_ok`.
    """
    try:
        x = float(v)
    except (TypeError, ValueError) as exc:
        raise CircuitError(f'{name} must be a number, not {v!r}.') from exc
    if not math.isfinite(x):
        raise CircuitError(f'{name} must be a finite number.')
    if positive and (x < 0 or (x == 0 and not zero_ok)):
        if zero_ok:
            allowed = '0 or more'
        else:
            allowed = 'above 0'
        raise CircuitError(f'{name} must be {allowed}.')
    return x


def _unset(v) -> bool:
    """Whether a value is not set: None or blank text."""
    return v is None or (isinstance(v, str) and not v.strip())


def _none_word(v) -> bool:
    """Whether a value is the word 'none'."""
    return isinstance(v, str) and v.strip().lower() == 'none'


def _frame(at, deg):
    """A function turning shapes drawn in a frame (origin `at`, x along `deg`) into the circuit's frame."""
    origin_x, origin_y = float(at[0]), float(at[1])

    def to_circuit_frame(geometry):
        return affinity.translate(affinity.rotate(geometry, deg, origin=(0, 0)), origin_x, origin_y)
    return to_circuit_frame


def _triangle_depth(base, height, overlap):
    """How deep a triangle's base sits in its pad so that `overlap` um2 of it is over the pad.

    The whole triangle is over the pad when it is smaller than `overlap`.
    """
    if 2 * overlap >= base * height:
        return height
    return height * (1 - math.sqrt(1 - 2 * overlap / (base * height)))


def _junction_half_length(j):
    """Half the length (um) of a junction's taper, finger and gap together."""
    return (j['taper_length'] + j['finger_length'] + j['gap']) / 2


# A number in a text of cut-out points, such as '-3' or '1.5e-1'.
_NUMBER = re.compile(r'[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?')


def ring(value, name: str = 'The cut-out') -> list | None:
    """Return a cut-out as the spec keeps it: a ring of [u, v] points (um), or None for no cut-out.

    It takes a list of [u, v] pairs, a text of numbers ('0,-1 -3,-1 -3,1 0,1'), 'none', None or '', or a dict
    holding them under ``points``. 'none', None and '' mean no cut-out.

    Raises
    ------
    CircuitError
        When the points are not pairs, fewer than three, or do not make a simple polygon.
    """
    if _unset(value) or _none_word(value):
        return None
    if isinstance(value, dict):
        value = value.get('points')
        if _unset(value):
            return None
    if isinstance(value, str):
        numbers = [float(x) for x in _NUMBER.findall(value)]
        if len(numbers) % 2:
            raise CircuitError(f'{name}: its points are pairs u, v; {len(numbers)} numbers were given.')
        value = [numbers[k:k + 2] for k in range(0, len(numbers), 2)]
    try:
        points = [[_num(q[0], f'{name} point'), _num(q[1], f'{name} point')] for q in value]
    except (TypeError, IndexError, KeyError) as exc:
        raise CircuitError(f'{name} is a list of [u, v] points (um).') from exc
    points = [q for k, q in enumerate(points) if k == 0 or q != points[k - 1]]
    if len(points) > 1 and points[0] == points[-1]:
        points = points[:-1]
    if len(points) < 3:
        raise CircuitError(f'{name} needs three points at least.')
    polygon = Polygon(points)
    if not polygon.is_valid or polygon.area <= 0:
        raise CircuitError(f'{name} is not a simple polygon: its edges must not cross.')
    return [[round(u, 9), round(v, 9)] for u, v in points]


def _sizes(item: dict, keys, what: str, signed=('shift',), zero_ok=('shift', 'back', 'side', 'inset', 'overlap')):
    """Return the numbers `keys` of a part, each set by the user, or a CircuitError naming every one not set."""
    missing_keys = [k for k in keys if _unset(item.get(k))]
    if missing_keys:
        raise CircuitError(f'{what}: set its {", ".join(k.replace("_", " ") for k in missing_keys)} (um).')
    return {k: _num(item[k], f'{what} {k.replace("_", " ")}', positive=k not in signed, zero_ok=k in zero_ok)
            for k in keys}


def _normalize_pad(pad: dict, pad_id: str) -> dict:
    """One pad with every size the user's and checked, its cut-out a ring or None."""
    normalized = {'id': pad_id,
                  'at': [_num(v, f'pad {pad_id} position') for v in pad.get('at', [0, 0])][:2],
                  'dir': _num(pad.get('dir', 0), f'pad {pad_id} direction')}
    normalized.update(_sizes(pad, PAD_SIZES, f'Pad {pad_id}'))
    normalized['cutout'] = ring(pad.get('cutout'), f'Pad {pad_id}\'s cut-out')
    triangle = pad.get('triangle')
    if _unset(triangle) or _none_word(triangle):
        normalized['triangle'] = None
    elif isinstance(triangle, dict):
        normalized['triangle'] = _sizes(triangle, TRIANGLE_SIZES, f'Pad {pad_id}\'s triangle')
    else:
        raise CircuitError(f'Pad {pad_id}\'s triangle is {{base, height, overlap, shift}} or none.')
    return normalized


def _normalize_wire(wire: dict, wire_id: str) -> dict:
    """One wire with repeated points dropped and every value checked."""
    points = [[_num(x, f'wire {wire_id} point'), _num(y, f'wire {wire_id} point')]
              for x, y in (wire.get('points') or [])]
    points = [point for i, point in enumerate(points) if i == 0 or point != points[i - 1]]
    if len(points) < 2:
        raise CircuitError(f'Wire {wire_id} needs two different points at least.')
    if _unset(wire.get('width')):
        raise CircuitError(f'Wire {wire_id}: set its width (um).')
    width = _num(wire['width'], f'wire {wire_id} width', positive=True, zero_ok=False)
    return {'id': wire_id, 'points': points, 'width': width}


def _normalize_junction(junction: dict, junction_id: str, wires: dict) -> dict:
    """One junction with every size the user's, checked to sit on its wire and be no wider than it."""
    normalized = {'id': junction_id, 'name': str(junction.get('name') or junction_id),
                  'wire': str(junction.get('wire') or ''),
                  'at': [_num(v, f'junction {junction_id} position') for v in junction.get('at', [0, 0])][:2],
                  'angle': _num(junction.get('angle', 0), f'junction {junction_id} angle')}
    normalized.update(_sizes(junction, JUNCTION_SIZES, f'Junction {junction_id}', signed=(), zero_ok=()))
    wire = wires.get(normalized['wire'])
    if wire is None:
        raise CircuitError(f'Junction {junction_id} is on no wire ("{normalized["wire"]}"); '
                           f'put it on one of the wires.')
    if LineString(wire['points']).distance(Point(normalized['at'])) > ON_WIRE_UM:
        raise CircuitError(f'Junction {junction_id} is not on its wire {wire["id"]}.')
    if normalized['width'] > wire['width']:
        raise CircuitError(f'Junction {junction_id}\'s finger ({normalized["width"]:g} um) is wider than its wire '
                           f'({wire["width"]:g} um).')
    return normalized


# ------------------------------------------------------------------------------------------------ the spec
def normalize(spec: dict) -> dict:
    """Check every value of a spec.

    Parameters
    ----------
    spec : dict
        A junction circuit spec (see the module docstring). Missing ids become ``pad1``, ``wire1``, ``jj1`` and so on.

    Returns
    -------
    dict
        A new spec with ``pads``, ``wires`` and ``junctions``, every value a float in um or degrees.

    Raises
    ------
    CircuitError
        The spec cannot be drawn: a size not set, a bad value, a duplicate id, a junction off its wire or wider than
        it, or no pads and no wires at all.
    """
    if not isinstance(spec, dict):
        raise CircuitError('A junction circuit is an object with pads, wires and junctions.')
    normalized = {'pads': [], 'wires': [], 'junctions': []}
    ids = set()

    def new_id(item, kind, index):
        item_id = str(item.get('id') or f'{kind}{index + 1}')
        if item_id in ids:
            raise CircuitError(f'Two parts of the junction circuit are both called "{item_id}".')
        ids.add(item_id)
        return item_id

    for index, pad in enumerate(spec.get('pads') or []):
        normalized['pads'].append(_normalize_pad(pad, new_id(pad, 'pad', index)))
    for index, wire in enumerate(spec.get('wires') or []):
        normalized['wires'].append(_normalize_wire(wire, new_id(wire, 'wire', index)))
    wires = {wire['id']: wire for wire in normalized['wires']}
    for index, junction in enumerate(spec.get('junctions') or []):
        normalized['junctions'].append(_normalize_junction(junction, new_id(junction, 'jj', index), wires))
    if not normalized['pads'] and not normalized['wires']:
        raise CircuitError('The junction circuit is empty: it needs pads and wires.')
    return normalized


def _pad_extent(p):
    """(deepest u, lowest v, highest v) of a pad's cut-out in its frame; (0, 0, 0) without one."""
    if not p['cutout']:
        return 0.0, 0.0, 0.0
    us = [q[0] for q in p['cutout']]
    vs = [q[1] for q in p['cutout']]
    return min(0.0, min(us)), min(vs), max(vs)


def _pad_shapes(p):
    """(cut-out, pad, triangle) of a pad in the circuit's frame, with None where there is none."""
    to_circuit = _frame(p['at'], p['dir'])
    cut = to_circuit(Polygon(p['cutout'])) if p['cutout'] else None
    deepest_u, lowest_v, highest_v = _pad_extent(p)
    pad = to_circuit(box(deepest_u - p['back'], p['shift'] + lowest_v - p['side'], p['inset'],
                         p['shift'] + highest_v + p['side']))
    triangle = None
    spec = p['triangle']
    if spec:
        base_u = p['inset'] - _triangle_depth(spec['base'], spec['height'], spec['overlap'])
        shift = spec['shift']
        triangle = to_circuit(Polygon([(base_u, shift - spec['base'] / 2), (base_u + spec['height'], shift),
                                       (base_u, shift + spec['base'] / 2)]))
    return cut, pad, triangle


def pad_mouth(p) -> float:
    """Half the width of a (normalized) pad where it meets its edge: its cut-out's open side on the edge, or (no
    cut-out, or one that does not reach the edge) half the pad's width across."""
    deep, vlo, vhi = _pad_extent(p)
    if p['cutout']:
        hit = Polygon(p['cutout']).intersection(LineString([(0, vlo - 1.0), (0, vhi + 1.0)]))
        if not hit.is_empty and hit.length > 0:
            return hit.length / 2
    return (vhi - vlo) / 2 + p['side']


def _wire_shape(w):
    """A wire's metal: its centerline buffered to its width, with square ends and mitered corners."""
    return LineString(w['points']).buffer(w['width'] / 2, cap_style='square', join_style='mitre')


def _junction_parts(j, wire_width, cut_width=None):
    """(cut, taper, finger, device, sheet) of a junction, in the circuit's frame.

    The cut, which every wire through the junction loses, is 1.5 times `cut_width` wide. `cut_width` is the widest wire
    through the junction's middle and defaults to the junction's own wire.
    """
    to_circuit = _frame(j['at'], j['angle'])
    half = _junction_half_length(j)
    finger_start = -half + j['taper_length']
    gap_start = half - j['gap']
    wire_w, finger_w = wire_width, j['width']
    taper = Polygon([(-half, -wire_w / 2), (finger_start, -finger_w / 2), (finger_start, finger_w / 2),
                     (-half, wire_w / 2)])
    finger = box(finger_start, -finger_w / 2, gap_start, finger_w / 2)
    device = unary_union([taper, box(finger_start, -finger_w / 2, half, finger_w / 2)])
    half_cut = 0.75 * max(wire_w, cut_width or 0.0)
    return (to_circuit(box(-half, -half_cut, half, half_cut)), to_circuit(taper), to_circuit(finger),
            to_circuit(device), to_circuit(box(-half, -wire_w / 2, half, wire_w / 2)))


def _cut_width(j, s):
    """The widest wire (um) through a junction's middle, or 0 if none passes there."""
    at = Point(j['at'])
    widths = [wire['width'] for wire in s['wires'] if LineString(wire['points']).distance(at) <= ON_WIRE_UM]
    return max(widths or [0.0])


def fab(spec: dict) -> dict:
    """The fab geometry of a circuit, in its frame (um).

    Returns
    -------
    dict
        ``cut``, a list of shapes to remove from the base metal, one per pad with a cut-out in the pads' order;
        ``metal``, junction-layer shapes by name (``pad_*``, ``triangle_*``, ``taper_*``, ``finger_*``, ``wire_*``); and
        ``device``, device-layer shapes by name (``device_*``).
    """
    s = normalize(spec)
    wires = {wire['id']: wire for wire in s['wires']}
    cuts, metal, device = [], {}, {}
    for pad_spec in s['pads']:
        cut, pad, triangle = _pad_shapes(pad_spec)
        if cut is not None:
            cuts.append(cut)
        metal[f'pad_{pad_spec["id"]}'] = pad
        if triangle is not None:
            metal[f'triangle_{pad_spec["id"]}'] = triangle
    junction_cuts = []
    for j in s['junctions']:
        cut, taper, finger, junction_device, _sheet = _junction_parts(j, wires[j['wire']]['width'], _cut_width(j, s))
        junction_cuts.append(cut)
        metal[f'taper_{j["id"]}'] = taper
        metal[f'finger_{j["id"]}'] = finger
        device[f'device_{j["id"]}'] = junction_device
    removed = unary_union(junction_cuts) if junction_cuts else None
    for wire in s['wires']:
        geometry = _wire_shape(wire)
        if removed is not None:
            geometry = geometry.difference(removed)
        if not geometry.is_empty:
            metal[f'wire_{wire["id"]}'] = geometry
    return {'cut': cuts, 'metal': metal, 'device': device}


def sim(spec: dict) -> dict:
    """The simulation geometry of a circuit, in its frame (um).

    Returns
    -------
    dict
        ``metal``, one shape of the pads, triangles and wires less the junction boxes; and ``junctions``, a list of
        ``{id, name, wire, sheet, line, width}``. Each sheet is its junction's box (taper start to gap end, as wide as
        its wire), and ``line`` runs along it the way the junction points.
    """
    s = normalize(spec)
    wires = {wire['id']: wire for wire in s['wires']}
    parts = []
    for pad_spec in s['pads']:
        _cut, pad, triangle = _pad_shapes(pad_spec)
        parts.append(pad)
        if triangle is not None:
            parts.append(triangle)
    parts += [_wire_shape(wire) for wire in s['wires']]
    junctions, cuts = [], []
    for j in s['junctions']:
        junction_parts = _junction_parts(j, wires[j['wire']]['width'], _cut_width(j, s))
        cut, sheet = junction_parts[0], junction_parts[4]
        half = _junction_half_length(j)
        ux, uy = math.cos(math.radians(j['angle'])), math.sin(math.radians(j['angle']))
        cx, cy = j['at']
        junctions.append({'id': j['id'], 'name': j['name'], 'wire': j['wire'], 'sheet': sheet,
                          'line': [[cx - ux * half, cy - uy * half], [cx + ux * half, cy + uy * half]],
                          'width': wires[j['wire']]['width']})
        cuts.append(cut)
    metal = unary_union(parts)
    if cuts:
        # The junction box comes out of the wiring; the sheet fills it across its own wire's width.
        metal = metal.difference(unary_union(cuts))
    return {'metal': metal, 'junctions': junctions}


def transformed(spec: dict, at=(0.0, 0.0), deg: float = 0.0) -> dict:
    """The normalized spec moved into another frame: rotated by `deg` about the origin, then moved by `at` (um).

    A pad's cut-out is in the pad's own frame, so it turns with the pad.
    """
    s = normalize(spec)
    cos_a, sin_a = math.cos(math.radians(deg)), math.sin(math.radians(deg))

    def moved(point):
        return [round(point[0] * cos_a - point[1] * sin_a + at[0], 9),
                round(point[0] * sin_a + point[1] * cos_a + at[1], 9)]

    result = copy.deepcopy(s)
    for pad in result['pads']:
        pad['at'], pad['dir'] = moved(pad['at']), (pad['dir'] + deg) % 360
    for wire in result['wires']:
        wire['points'] = [moved(point) for point in wire['points']]
    for junction in result['junctions']:
        junction['at'], junction['angle'] = moved(junction['at']), (junction['angle'] + deg) % 360
    return result


# ------------------------------------------------------------------------------------------------ templates
# Each template has its settings (um), all empty until the user sets them, and a builder from those settings (and the
# gap found by `fit`) to a spec in the template's frame. ``cutout`` is 'none' or a ring of [u, v] points (the pads'
# cut-out, in each pad's frame). ``triangle_sides`` is 'none', 'both', 'island' or 'ground', and the triangle's sizes
# are needed only when there is one.
_COMMON = ('metal_gap', 'junction_offset', 'junction_gap', 'finger_length', 'taper_length', 'lead_width', 'wire_width',
           'pad_inset', 'pad_back', 'pad_side', 'cutout', 'triangle_sides', 'triangle_base', 'triangle_height',
           'triangle_overlap')
SINGLE = dict.fromkeys(_COMMON[:3] + ('junction_width',) + _COMMON[3:])
SQUID = dict.fromkeys(_COMMON[:3] + ('junction_width_a', 'junction_width_b') + _COMMON[3:] + ('loop_length', 'loop_width'))
TEXT = ('triangle_sides',)
RINGS = ('cutout',)
SIDES = ('both', 'island', 'ground', 'none')
TRIANGLE_KEYS = ('triangle_base', 'triangle_height', 'triangle_overlap')
SIGNED = ('junction_offset',)
MEASURED = ('metal_gap',)  # what `fit` finds from the click


def settings_of(name: str, given: dict | None) -> dict:
    """Return a template's settings, every one of them, with the ones `given` checked.

    The given ones are put in their form: numbers in um, the cut-out 'none' or a ring, triangle_sides a word. The rest
    are None. This does not ask for the empty ones (see `missing`).

    Raises
    ------
    CircuitError
        On an unknown template or setting, or a bad value.
    """
    if name not in TEMPLATES:
        raise CircuitError(f'Unknown junction template "{name}"; use one of {", ".join(TEMPLATES)}.')
    if given is not None and not isinstance(given, dict):
        raise CircuitError('The settings of a junction template are an object of name: value.')
    settings = dict(TEMPLATES[name][0])
    for key, value in (given or {}).items():
        if key not in settings:
            raise CircuitError(f'Unknown junction setting "{key}".')
        settings[key] = value
    for key, value in settings.items():
        if key in RINGS:
            if _unset(value):
                settings[key] = None
            else:
                cutout = ring(value, 'The cut-out')
                settings[key] = cutout if cutout is not None else 'none'
        elif _unset(value):
            settings[key] = None
        elif key in TEXT:
            settings[key] = str(value).strip().lower()
            if settings[key] not in SIDES:
                raise CircuitError(f'{key} is one of {", ".join(SIDES)}.')
        else:
            settings[key] = _num(value, f'The junction setting {key}', positive=key not in SIGNED)
    return settings


def missing(name: str, settings: dict, measured=()) -> list[str]:
    """Return the settings of a template still to be set, in order, leaving out `measured` (found from a click).

    A triangle's sizes are needed only when the pads have a triangle.
    """
    has_triangle = settings.get('triangle_sides') not in (None, 'none')
    return [k for k, v in settings.items()
            if v is None and k not in measured and (k not in TRIANGLE_KEYS or has_triangle)]


def _need(name: str, p: dict, measured=()):
    """Raise a CircuitError listing the settings of template `name` still empty."""
    left = missing(name, p, measured)
    if left:
        raise CircuitError(f'The {name} junction template has settings still empty. Set these first: {", ".join(left)}.')


def _two_pads(p, gap):
    """The island and ground pads facing each other across a `gap` um wide.

    Returns the pads and the x where each pad ends inside the gap (island side, ground side).
    """
    left, right = -gap / 2 - p['junction_offset'], gap / 2 - p['junction_offset']
    sides = p['triangle_sides']
    triangle = None
    if sides != 'none':
        triangle = {'base': p['triangle_base'], 'height': p['triangle_height'], 'overlap': p['triangle_overlap'],
                    'shift': 0.0}
    cutout = None if p['cutout'] == 'none' else p['cutout']
    sizes = {'inset': p['pad_inset'], 'back': p['pad_back'], 'side': p['pad_side'], 'shift': 0.0, 'cutout': cutout}

    def pad(pad_id, x, direction_deg):
        return {'id': pad_id, 'at': [x, 0.0], 'dir': direction_deg, **sizes,
                'triangle': triangle if sides in ('both', pad_id) else None}

    pads = [pad('island', left, 0.0), pad('ground', right, 180.0)]
    return pads, left + p['pad_inset'], right - p['pad_inset']


def _jj(p, jid, at, width):
    """A junction pointing along +x at `at`, with the taper, finger and gap of a template's settings."""
    return {'id': jid, 'name': jid, 'at': at, 'angle': 0.0, 'width': width, 'finger_length': p['finger_length'],
            'taper_length': p['taper_length'], 'gap': p['junction_gap']}


def _template_half_length(p):
    """Half the length (um) of a template junction's taper, finger and gap together."""
    return (p['taper_length'] + p['finger_length'] + p['junction_gap']) / 2


def template_single(given: dict | None = None) -> dict:
    """One junction across a metal gap ``metal_gap`` wide.

    The frame has its origin on the junction, with the island at -x.

    Raises
    ------
    CircuitError
        A setting is invalid or still empty, or the gap is too narrow for the junction and the pads.
    """
    p = settings_of('single', given)
    _need('single', p)
    half = _template_half_length(p)
    pads, island_end, ground_end = _two_pads(p, p['metal_gap'])
    if island_end >= -half or half >= ground_end:
        raise CircuitError(f'The metal gap ({p["metal_gap"]:g} um) is too narrow for this junction: its taper, '
                           f'finger and gap ({2 * half:g} um) and the pads reaching {p["pad_inset"]:g} um into the '
                           f'gap do not fit.')
    wires = [{'id': 'lead', 'points': [[island_end, 0.0], [0.0, 0.0]], 'width': p['lead_width']},
             {'id': 'wire', 'points': [[0.0, 0.0], [ground_end, 0.0]], 'width': p['wire_width']}]
    junction = {**_jj(p, 'jj', [0.0, 0.0], p['junction_width']), 'wire': 'lead'}
    return {'pads': pads, 'wires': wires, 'junctions': [junction]}


def template_squid(given: dict | None = None) -> dict:
    """A rectangular loop across a metal gap, with a junction in each of its two arms.

    Raises
    ------
    CircuitError
        A setting is invalid or still empty, the loop is shorter than its junctions, or it does not fit in the gap.
    """
    p = settings_of('squid', given)
    _need('squid', p)
    half = _template_half_length(p)
    pads, island_end, ground_end = _two_pads(p, p['metal_gap'])
    loop_half_x, loop_half_y, width = p['loop_length'] / 2, p['loop_width'] / 2, p['lead_width']
    if loop_half_x <= half:
        raise CircuitError(f'The SQUID loop ({p["loop_length"]:g} um long) must be longer than its junctions '
                           f'({2 * half:g} um).')
    if island_end >= -loop_half_x - width or loop_half_x + width >= ground_end:
        raise CircuitError(f'The SQUID loop ({p["loop_length"]:g} um + its {width:g} um sides) does not fit in the '
                           f'{p["metal_gap"]:g} um metal gap.')
    x_island, x_ground = -loop_half_x - width / 2, loop_half_x + width / 2
    y_top, y_bottom = loop_half_y + width / 2, -loop_half_y - width / 2
    wires = [{'id': 'lead', 'points': [[island_end, 0.0], [x_island, 0.0]], 'width': width},
             {'id': 'loop_island', 'points': [[x_island, y_bottom], [x_island, y_top]], 'width': width},
             {'id': 'arm_a', 'points': [[x_island, y_top], [x_ground, y_top]], 'width': width},
             {'id': 'arm_b', 'points': [[x_island, y_bottom], [x_ground, y_bottom]], 'width': width},
             {'id': 'loop_ground', 'points': [[x_ground, y_bottom], [x_ground, y_top]], 'width': width},
             {'id': 'wire', 'points': [[x_ground, 0.0], [ground_end, 0.0]], 'width': p['wire_width']}]
    junctions = [{**_jj(p, 'jj_a', [0.0, y_top], p['junction_width_a']), 'wire': 'arm_a'},
                 {**_jj(p, 'jj_b', [0.0, y_bottom], p['junction_width_b']), 'wire': 'arm_b'}]
    return {'pads': pads, 'wires': wires, 'junctions': junctions}


TEMPLATES = {'single': (SINGLE, template_single), 'squid': (SQUID, template_squid)}


def template(name: str, given: dict | None = None) -> dict:
    """The spec of template `name` drawn with the settings `given`.

    Raises
    ------
    CircuitError
        The template is unknown, or a setting is invalid or still empty.
    """
    if name not in TEMPLATES:
        raise CircuitError(f'Unknown junction template "{name}"; use one of {", ".join(TEMPLATES)}.')
    return TEMPLATES[name][1](given)


def defaults(name: str) -> dict:
    """A template's settings, every one empty (None): nothing is filled in for the user."""
    if name not in TEMPLATES:
        raise CircuitError(f'Unknown junction template "{name}".')
    return dict(TEMPLATES[name][0])


# ------------------------------------------------------------------------------------------------ placing from a click
def ray(metal, origin, deg: float, search: float = SEARCH_UM) -> float | None:
    """Distance from `origin` along `deg` to the first metal edge, or None if there is none within `search` um."""
    ux, uy = math.cos(math.radians(deg)), math.sin(math.radians(deg))
    ox, oy = origin
    hit = LineString([(ox, oy), (ox + ux * search, oy + uy * search)]).intersection(metal.boundary)
    if hit.is_empty:
        return None
    return Point(ox, oy).distance(hit)


def fit(name: str, metal, x: float, y: float, angle: float = 0.0, given: dict | None = None) -> dict:
    """Place a template where the user clicked in a gap.

    Parameters
    ----------
    name : str
        The template name.
    metal : shapely geometry
        The base metal around the click.
    x, y : float
        The click, in um in the layout's frame.
    angle : float
        Direction (degrees) the junction points, from the island behind the click.
    given : dict, optional
        The template's settings. Every one but the metal gap must be set.

    Returns
    -------
    dict
        ``spec`` in the layout's frame, ``settings`` (the ones used, with the metal gap found), ``origin`` and
        ``angle``.

    Raises
    ------
    CircuitError
        A setting is still empty, the click is on metal, the template is unknown, or the metal edges are not found.
    """
    settings = settings_of(name, given)
    _need(name, settings, MEASURED)
    if metal.contains(Point(x, y)):
        raise CircuitError('Click in the gap between the metal edges, not on the metal.')
    behind = ray(metal, (x, y), angle + 180)
    if behind is None:
        raise CircuitError(f'No metal edge on the island side within {SEARCH_UM:g} um of the click: click in a gap '
                           'between metal edges, and check the direction.')
    origin = _fit_across_gap(metal, x, y, angle, behind, settings)
    spec = template(name, settings)
    return {'spec': transformed(spec, origin, angle), 'settings': settings, 'origin': [origin[0], origin[1]],
            'angle': angle}


def _fit_across_gap(metal, x, y, angle, behind, settings):
    """Measure the gap for a two-pad template and return its origin. Sets ``metal_gap`` in `settings`."""
    ux, uy = math.cos(math.radians(angle)), math.sin(math.radians(angle))
    ahead = ray(metal, (x, y), angle)
    if ahead is None:
        raise CircuitError(f'No metal edge on the ground side within {SEARCH_UM:g} um of the click along the '
                           'junction\'s direction: click in a gap between two metal edges, and check the direction.')
    gap = ahead + behind
    middle = (x + ux * (ahead - behind) / 2, y + uy * (ahead - behind) / 2)
    settings['metal_gap'] = round(gap, 9)
    return (middle[0] + ux * settings['junction_offset'], middle[1] + uy * settings['junction_offset'])


def resolve(template_name: str | None, settings: dict | None = None, spec: dict | None = None) -> dict:
    """The normalized spec a placed circuit stands for.

    This is its template drawn with its settings, or, for ``'custom'`` or no template, the spec drawn by hand. Both the
    Design tab's JunctionCircuit component and Simulate's circuits store these three values.
    """
    name = (template_name or 'custom').strip().lower()
    if name == 'custom':
        return normalize(spec or {})
    return normalize(template(name, settings))


def placed(template_name: str | None, settings: dict | None, spec: dict | None, at_um=(0.0, 0.0),
           deg: float = 0.0) -> dict:
    """A circuit's spec in the layout's frame (um): resolved, rotated by `deg`, then moved to `at_um`."""
    return transformed(resolve(template_name, settings, spec), at_um, deg)
