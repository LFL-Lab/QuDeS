"""A Component Builder definition that starts from a library component.

The component is built alone, at the origin, by its tool (any of the Design tab's engines). What it draws comes back
as the builder's shapes, one polygon per piece on the metal, gap or helper layer, with its ports as pins.

The builder's polygons have no holes, so a piece with holes is cut into pieces without, by straight cuts through each
hole; together they cover the same area. The definition is generated for the same tool when it is one the builder
makes code for, else for Qiskit Metal.

The library component's numeric size parameters come along (see inherit). They are found by building the component
with each one nudged, and every corner and pin is written as a formula in them. Changing one in the builder then
changes the drawing as the library component would, as far as it moves in proportion, which most sizes do.

A Metal qubit's connection pads (a cross's claws on its arms, a pocket's pads at its corners) come along as an
attachment (see _pad_attachment). The pad is drawn once, and every placed copy can have it on any of the places the
library component allows, on by default where the component had one.
"""
from __future__ import annotations

import copy
import re

from shapely import affinity
from shapely.geometry import LineString, MultiPolygon, Polygon
from shapely.geometry.polygon import orient
from shapely.ops import split, unary_union

from backend.services.sketch import model

UM_PER_MM = 1000.0
# Corners this close (um) to a straight line are dropped: the tools snap to a 1 nm grid, which leaves such corners.
SIMPLIFY_UM = 2e-3
MAX_POINTS = 4000  # more than this in all and the builder gets slow: say so
INSTANCE = 'QUDES_FROM_LIBRARY'  # instance id of the base build in the probe document
MAX_HOLE_CUTS = 1000  # safeguard on the number of cuts made to remove holes from one polygon


def _num(v: float) -> str:
    """A coordinate as the builder keeps it: micrometers, to 0.1 nm."""
    r = round(v, 4)
    return str(int(r)) if r == int(r) else repr(r)


def _no_holes(poly: Polygon) -> list[Polygon]:
    """`poly` as pieces without holes: cut along a vertical line through a hole until none has one."""
    todo, done = [poly], []
    for _ in range(MAX_HOLE_CUTS):
        if not todo:
            break
        p = todo.pop()
        if not p.interiors:
            done.append(p)
            continue
        hole = Polygon(p.interiors[0])
        x = hole.representative_point().x
        _, y0, _, y1 = p.bounds
        cut = LineString([(x, y0 - 1), (x, y1 + 1)])
        parts = [g for g in split(p, cut).geoms if isinstance(g, Polygon) and g.area > 0]
        if len(parts) < 2:  # the cut did not divide it (should not happen): keep the outline, lose the hole
            done.append(Polygon(p.exterior))
            continue
        todo.extend(parts)
    return done + [Polygon(p.exterior) for p in todo]


def _pieces(polygons_mm: list) -> list[Polygon]:
    """Polygons in mm (rings of points) united and returned in um as hole-free, counterclockwise pieces."""
    polys = []
    for poly in polygons_mm:
        if not poly or len(poly[0]) < 4:
            continue
        rings = [[(x * UM_PER_MM, y * UM_PER_MM) for x, y in ring] for ring in poly]
        polys.append(Polygon(rings[0], rings[1:]).buffer(0))
    merged = unary_union(polys)
    geoms = merged.geoms if isinstance(merged, MultiPolygon) else [merged]
    out = []
    for g in geoms:
        if isinstance(g, Polygon) and not g.is_empty:
            # Grid snapping leaves corners on straight sides in some builds and not in others, and the builder would
            # carry each as a point.
            out.extend(_no_holes(g.simplify(SIMPLIFY_UM, preserve_topology=True)))
    return [orient(p, 1.0) for p in out if p.area > 1e-9]


def class_name(component: str) -> str:
    """A builder name from a library name: double_pad_transmon -> DoublePadTransmonCustom, TransmonPocket -> TransmonPocketCustom."""
    words = [w for w in re.split(r'[^A-Za-z0-9]+', component) if w]
    base = ''.join(w[:1].upper() + w[1:] for w in words) or 'Component'
    if not base[0].isalpha():
        base = 'C' + base
    return f'{base}Custom'


def _pin_name(name: str, taken: set[str]) -> str:
    """A unique pin name made from a port name, recorded in `taken`."""
    n = re.sub(r'[^A-Za-z0-9_]', '_', str(name)).lstrip('_') or 'pin'
    if not n[0].isalpha():
        n = f'pin_{n}'
    base, i = n, 2
    while n in taken:
        n, i = f'{base}_{i}', i + 1
    taken.add(n)
    return n


def _extract(built: dict, inst: str, offset_um: float = 0.0) -> dict:
    """What instance `inst` draws, in micrometers relative to where it was put (`offset_um` along x).

    Returns ``{'pieces': [(layer, Polygon)], 'ports': [port in um]}``, the pieces metal first, then gap, then helper.
    """
    by_layer: dict[str, list] = {'metal': [], 'gap': [], 'helper': []}
    shift = offset_um / UM_PER_MM
    for s in built['design']['shapes']:
        if s.get('component') != inst or not s.get('polygons'):
            continue
        # A Josephson junction (Metal's junction table) is a lumped element, not metal: it goes on the helper layer.
        if s.get('helper') or s.get('kind') == 'junction':
            layer = 'helper'
        elif s.get('subtract'):
            layer = 'gap'
        else:
            layer = 'metal'
        by_layer[layer].extend([[[(x - shift, y) for x, y in ring] for ring in poly] for poly in s['polygons']])
    pieces = [(layer, poly) for layer in ('metal', 'gap', 'helper') for poly in _pieces(by_layer[layer])]
    ports = [{**port, 'x': port['x'] * UM_PER_MM - offset_um, 'y': port['y'] * UM_PER_MM, 'width': port['width'] * UM_PER_MM}
             for port in (built.get('instances', {}).get(inst) or {}).get('ports', [])]
    return {'pieces': pieces, 'ports': ports}


def definition(tool: str, component: str, built: dict, params: dict | None = None, label: str | None = None,
               inst: str = INSTANCE, offset_um: float = 0.0) -> dict:
    """The builder definition of a built library component.

    Parameters
    ----------
    tool : str
        The tool that built it.
    component : str
        The library component's name.
    built : dict
        The build result of a document holding the component as instance `inst`.
    params : dict, optional
        The parameters it was built with, named in the description.
    label : str, optional
        The tool's display name.
    inst : str
        The instance id to read.
    offset_um : float
        Where along x the instance was placed.

    Returns
    -------
    dict
        ``definition`` (normalized), ``warnings`` and ``geometry``, which is what _extract read, for fitting
        parameters to it.

    Raises
    ------
    model.SketchError
        When the component could not be built or draws nothing.
    """
    if built.get('errors', {}).get(inst):
        raise model.SketchError(f'{component} could not be built: {built["errors"][inst]}')
    geometry = _extract(built, inst, offset_um)
    shapes, warnings = [], []
    sid = pid = 0
    count = {'metal': 0, 'gap': 0, 'helper': 0}
    for layer, poly in geometry['pieces']:
        sid += 1
        count[layer] += 1
        points = []
        for x, y in list(poly.exterior.coords)[:-1]:
            pid += 1
            points.append({'id': f'p{pid}', 'x': _num(x), 'y': _num(y), 'fillet': '0', 'chamfer': '0'})
        shapes.append({'id': f's{sid}', 'name': f'{layer}{count[layer]}', 'kind': 'polygon', 'layer': layer, 'points': points})
    if not shapes:
        raise model.SketchError(f'{component} draws nothing with these settings')
    if pid > MAX_POINTS:
        warnings.append(f'The drawing has {pid} corners (its curves are many short sides); the builder may be slow with it.')
    taken: set[str] = set()
    pins = []
    for port in geometry['ports']:
        pins.append({'name': _pin_name(port['name'], taken), 'x': _num(port['x']), 'y': _num(port['y']),
                     'angle': _num(port['angle']), 'width': _num(max(port['width'], 0.001))})
    setting = ', '.join(f'{k}={v}' for k, v in (params or {}).items())
    description = f'Started from {label or tool} {component}{f" ({setting})" if setting else ""}.'
    defn = {'version': model.SCHEMA_VERSION, 'name': class_name(component), 'description': description,
            'target': tool if tool in model.TARGETS else 'metal', 'settings': dict(model.DEFAULT_SETTINGS),
            'params': [], 'shapes': shapes, 'pins': pins, 'constraints': []}
    if any(s['layer'] == 'helper' for s in shapes):
        warnings.append('Parts that are not simulated as metal (junctions, labels...) came in on the helper layer.')
    return {'definition': model.normalize(defn), 'warnings': warnings, 'geometry': geometry}


# --- inheriting the library component's parameters ---------------------------------------------------------------------
#
# The component is built at its settings and, for each numeric size parameter, twice more with that parameter nudged by
# d and 2d. Where every corner and pin then moves in proportion, the second move twice the first, the parameter is
# inherited. Each coordinate becomes `value at the settings + slope * (parameter - its value)`, written as
# `constant + slope*parameter`. One more build with every parameter nudged together checks that they add up. A
# parameter that changes the drawing otherwise (corners appearing or vanishing, curves that do not move in proportion),
# or not at all, is left out and listed.

MAX_INHERITED = 24  # size parameters tried at most
SPACING_MM = 50.0  # the variants are built side by side, this far apart, in one document
LINEAR_TOL = 2e-3  # um: how far a corner may be from moving in proportion
APPROX_TOL = 0.1  # um: up to this, the parameter is inherited all the same, said to be approximate
NUDGE_FRACTION = 0.05  # a parameter is nudged by this fraction of its value
MIN_NUDGE = 1.0  # or by at least this much (um, or the plain number)
_LENGTH = re.compile(r'^\s*(-?\d+(?:\.\d*)?(?:[eE][-+]?\d+)?)\s*(nm|um|mm)\s*$')
_UM = {'nm': 1e-3, 'um': 1.0, 'mm': 1000.0}
# Metal options that place the component or choose its chip / layer: not part of its shape
_METAL_PLACEMENT = {'pos_x', 'pos_y', 'orientation', 'chip', 'layer', 'layer_subtract', 'subtract', 'helper', 'connection_pads'}


def inheritable(tool: str, spec: list[dict], values: dict | None = None) -> list[dict]:
    """The library parameters that can be inherited: the numeric sizes.

    Parameters
    ----------
    tool : str
        The component's tool.
    spec : list of dict
        The library entry's parameters.
    values : dict, optional
        The values it is built with; the defaults otherwise.

    Returns
    -------
    list of dict
        ``{name, value, unit, label, set}`` per candidate. `value` is in micrometers for a length (`unit` 'um') or the
        plain number (''). ``set(params, v)`` returns the tool's parameters with this one at `v`. A pair of numbers,
        such as a size (w, h), gives two candidates, name_1 and name_2. A Metal qubit's connection pads give one per
        size of each pad: a_claw_length, a_claw_width and so on.
    """
    out = []
    for p in spec:
        name = p['name']
        raw = (values or {}).get(name, p.get('default'))
        unit = '' if 'angle' in name.lower() or 'orientation' in name.lower() else 'um'
        if tool == 'metal' and name == 'connection_pads' and isinstance(raw, dict):
            # Each pad's sizes (a claw's length, width, gap...) are the pad's own options over the class's pad defaults.
            # A single pad's sizes keep their own names (claw_length), since the sides of the attachment it becomes
            # tell the copies apart, unless one clashes with a parameter of the qubit itself (a pocket's pad_gap).
            # Several pads give <pad>_<size>.
            own_names = {q['name'] for q in spec}
            plain = len(raw) == 1 and not any(k in own_names for own in raw.values() if isinstance(own, dict)
                                              for k in {**(p.get('pad_defaults') or {}), **own})
            for pad, own in raw.items():
                merged = {**(p.get('pad_defaults') or {}), **(own if isinstance(own, dict) else {})}
                for key, value in merged.items():
                    m = _LENGTH.match(str(value)) if not isinstance(value, (dict, list, bool)) else None
                    if not m:
                        continue

                    def put(ps, v, pad=pad, key=key, start=raw):
                        pads = copy.deepcopy(ps.get('connection_pads', start))
                        pads.setdefault(pad, {})[key] = f'{v:.10g}um'
                        return {**ps, 'connection_pads': pads}
                    out.append({'name': key if plain else f'{pad}_{key}', 'value': float(m.group(1)) * _UM[m.group(2)], 'unit': 'um',
                                'label': f'connection pad {pad}: {key}', 'pad': True, 'set': put})
        elif tool == 'metal':
            m = _LENGTH.match(str(raw)) if name not in _METAL_PLACEMENT and not isinstance(raw, (dict, list, bool)) else None
            if m:
                out.append({'name': name, 'value': float(m.group(1)) * _UM[m.group(2)], 'unit': 'um', 'label': name,
                            'set': lambda ps, v, n=name: {**ps, n: f'{v:.10g}um'}})
        elif p.get('type') == 'number' and isinstance(raw, (int, float)) and not isinstance(raw, bool):
            out.append({'name': name, 'value': float(raw), 'unit': unit, 'label': name,
                        'set': lambda ps, v, n=name: {**ps, n: float(v)}})
        elif p.get('type') == 'pair' and isinstance(raw, (list, tuple)) and len(raw) == 2:
            for i in (0, 1):
                def put(ps, v, n=name, i=i, start=tuple(raw)):
                    pair = list(ps.get(n, start))
                    pair[i] = float(v)
                    return {**ps, n: pair}
                out.append({'name': f'{name}_{i + 1}', 'value': float(raw[i]), 'unit': unit,
                            'label': f'{name} ({"first" if i == 0 else "second"} number)', 'set': put})
    return out


def _step(v: float) -> float:
    """How far a parameter at value `v` is nudged."""
    return max(abs(v) * NUDGE_FRACTION, MIN_NUDGE)


def _align(base: list, pts: list):
    """`pts` turned to start where `base` does (the same corners in the same order), or None when they do not match."""
    import numpy as np

    a, b = np.asarray(base, float), np.asarray(pts, float)
    if a.shape != b.shape:
        return None
    best = min(range(len(b)), key=lambda k: float(((a - np.roll(b, -k, axis=0)) ** 2).sum()))
    return np.roll(b, -best, axis=0)


def _matched(base_pieces: list, pieces: list) -> list | None:
    """For each piece of the base drawing, its corners in another build (same layer, same number of corners, nearest)."""
    import numpy as np

    left = list(range(len(pieces)))
    out = []
    for layer, poly in base_pieces:
        n = len(poly.exterior.coords) - 1
        c = poly.centroid
        same = [i for i in left if pieces[i][0] == layer and len(pieces[i][1].exterior.coords) - 1 == n]
        if not same and layer == 'helper':
            # a drawn-only part (a junction's leads) that has a corner more or less: it moves as a whole, with its middle
            near = [i for i in left if pieces[i][0] == layer]
            if not near:
                return None
            i = min(near, key=lambda j: pieces[j][1].centroid.distance(c))
            left.remove(i)
            d = pieces[i][1].centroid
            out.append(np.asarray(list(poly.exterior.coords)[:-1], float) + [d.x - c.x, d.y - c.y])
            continue
        if not same:
            return None
        i = min(same, key=lambda j: pieces[j][1].centroid.distance(c))
        left.remove(i)
        aligned = _align(list(poly.exterior.coords)[:-1], list(pieces[i][1].exterior.coords)[:-1])
        if aligned is None:
            return None
        out.append(aligned)
    return out if not left else None


def _pin_values(base_ports: list, ports: list):
    """[x, y, angle, width] of each base port in another build, or None when the two builds have different ports."""
    by = {p['name']: p for p in ports}
    if set(by) != {p['name'] for p in base_ports}:
        return None
    return [[by[p['name']][f] for f in ('x', 'y', 'angle', 'width')] for p in base_ports]


def _nice(k: float) -> float:
    """A slope snapped to +-0.25, 0.5, 1 or 2 (or 0) when within 1e-6 of it, else rounded to six digits."""
    for f in (0.25, 0.5, 1.0, 2.0):
        for s in (1, -1):
            if abs(k - s * f) < 1e-6:
                return s * f
    return 0.0 if abs(k) < 1e-6 else float(f'{k:.6g}')


def formula(value: float, slopes: dict) -> str:
    """The formula ``constant + slope*parameter ...`` that gives `value` at the parameters' values.

    Parameters
    ----------
    value : float
        The coordinate at the parameters' values.
    slopes : dict
        ``{name: (slope, value of the parameter)}``.

    Returns
    -------
    str
        The formula text; slopes are snapped by _nice and zero slopes left out.
    """
    terms = [(n, _nice(k), v) for n, (k, v) in slopes.items()]
    terms = [(n, k, v) for n, k, v in terms if k]
    c = value - sum(k * v for _, k, v in terms)
    text = _num(c) if abs(c) > 5e-5 or not terms else ''
    for n, k, _ in terms:
        if abs(k) == 1.0:
            t = n
        elif abs(k) in (0.5, 0.25):
            t = f'{n}/{int(round(1 / abs(k)))}'
        else:
            t = f'{_num(abs(k)) if abs(k) >= 1e-3 else repr(abs(k))}*{n}'
        if text:
            text += f' {"-" if k < 0 else "+"} {t}'
        else:
            text = f'-{t}' if k < 0 else t
    return text


def _param_name(name: str, target: str, taken: set[str]) -> str:
    """A unique, allowed builder parameter name made from a library parameter name, recorded in `taken`.

    Underscores are appended until the name is allowed. A cell's own ``layer`` argument is never taken.
    """
    n = re.sub(r'[^A-Za-z0-9_]', '_', name).lstrip('_') or 'param'
    if not n[0].isalpha():
        n = f'p_{n}'
    while True:
        try:
            model.check_name(n, 'Parameter', forbidden=model.GENERATED_NAMES)
            if (target == 'metal' or n != 'layer') and n not in taken:
                break
        except model.SketchError:
            pass
        n = f'{n}_'
    taken.add(n)
    return n


def fit(base: dict, variants: dict, cands: list[dict]):
    """Which candidates move the drawing in proportion, from the builds with each nudged by d and 2d.

    Returns
    -------
    slopes : dict
        ``{name: (corner slopes, pin slopes, candidate)}`` for the parameters that move the drawing in proportion.
    left_out : dict
        ``{name: why not}`` for the others.
    corners : list of numpy.ndarray
        The corners of each piece of the base drawing.
    pins : numpy.ndarray
        The base pins as rows of (x, y, angle, width).
    """
    import numpy as np

    pts0 = [np.asarray(list(poly.exterior.coords)[:-1], float) for _, poly in base['pieces']]
    pins0 = np.asarray([[p[f] for f in ('x', 'y', 'angle', 'width')] for p in base['ports']], float).reshape(-1, 4)
    slopes: dict[str, tuple] = {}
    left_out: dict[str, str] = {}
    for c in cands:
        d = _step(c['value'])
        g1, g2 = variants.get((c['name'], 1)), variants.get((c['name'], 2))
        m1 = _matched(base['pieces'], g1['pieces']) if g1 else None
        m2 = _matched(base['pieces'], g2['pieces']) if g2 else None
        q1 = _pin_values(base['ports'], g1['ports']) if g1 else None
        q2 = _pin_values(base['ports'], g2['ports']) if g2 else None
        if m1 is None or m2 is None or q1 is None or q2 is None:
            left_out[c['name']] = 'changes which corners the drawing has' if g1 and g2 else 'the component cannot be built with it changed'
            continue
        k1 = [(a - b) / d for a, b in zip(m1, pts0)]
        k2 = [(a - b) / (2 * d) for a, b in zip(m2, pts0)]
        p1 = (np.asarray(q1, float).reshape(-1, 4) - pins0) / d
        p2 = (np.asarray(q2, float).reshape(-1, 4) - pins0) / (2 * d)
        off = max([float(np.abs(a - b).max()) * d for a, b in zip(k1, k2)] + [float(np.abs(p1 - p2).max()) * d if len(pins0) else 0.0])
        if off > APPROX_TOL:
            left_out[c['name']] = f'does not move the drawing in proportion (off by {off:.3g} um)'
            continue
        if off > LINEAR_TOL:
            c = {**c, 'approx': off}
        if max([float(np.abs(k).max()) for k in k1] + [float(np.abs(p1).max()) if len(pins0) else 0.0]) < 1e-6:
            left_out[c['name']] = 'does not change the drawing'
            continue
        slopes[c['name']] = (k1, p1, c)
    return slopes, left_out, pts0, pins0


def inherit(defn: dict, base: dict, variants: dict, cands: list[dict], component: str) -> tuple[dict, list[str]]:
    """The definition with the parameters that move its drawing in proportion, every corner and pin written with them.

    Parameters
    ----------
    defn : dict
        The definition read from the base build.
    base : dict
        The base build's geometry.
    variants : dict
        ``{(name, 1 or 2): geometry, (None, 'all'): geometry}`` from the nudged builds.
    cands : list of dict
        The candidates, as inheritable returns them.
    component : str
        The library component's name, for labels and notes.

    Returns
    -------
    tuple of (dict, list of str)
        The normalized definition, and notes on what was and was not inherited.
    """
    import numpy as np

    slopes, left_out, pts0, pins0 = fit(base, variants, cands)
    notes = []
    # The build with every inherited parameter nudged together: the single nudges must add up to it.
    g = variants.get((None, 'all'))
    if len(slopes) > 1 and g:
        m = _matched(base['pieces'], g['pieces'])
        if m is None:
            notes.append('Changing several of the inherited parameters at once changes which corners the drawing has; '
                         'each is exact on its own.')
        else:
            want = [b + sum(k1[i] * _step(c['value']) for k1, _, c in slopes.values()) for i, b in enumerate(pts0)]
            err = max(float(np.abs(a - w).max()) for a, w in zip(m, want))
            if err > 10 * LINEAR_TOL:
                notes.append(f'The inherited parameters act on each other a little (up to {err:.3g} um when all change); '
                             'far from their values the drawing may differ from the library component.')
    taken: set[str] = set()
    names = {n: _param_name(n, defn['target'], taken) for n in slopes}
    params = [{'name': names[n], 'value': c['value'], 'unit': c['unit'], 'exposed': True, 'label': f'{component} {c["label"]}',
               'metal_default': None} for n, (_, _, c) in slopes.items()]
    shapes = []
    for si, s in enumerate(defn['shapes']):
        points = []
        for pi, pt in enumerate(s['points']):
            xy = {}
            for axis, col in (('x', 0), ('y', 1)):
                sl = {names[n]: (float(k1[si][pi][col]), c['value']) for n, (k1, _, c) in slopes.items()}
                xy[axis] = formula(float(pts0[si][pi][col]), sl)
            points.append({**pt, **xy})
        shapes.append({**s, 'points': points})
    pins = []
    for i, pin in enumerate(defn['pins']):
        f = {}
        for col, field in enumerate(('x', 'y', 'angle', 'width')):
            sl = {names[n]: (float(p1[i][col]), c['value']) for n, (_, p1, c) in slopes.items()}
            f[field] = formula(float(pins0[i][col]), sl)
        pins.append({**pin, **f})
    if slopes:
        notes.insert(0, f'Inherited {len(slopes)} parameter{"s" if len(slopes) > 1 else ""} of {component}: '
                        f'{", ".join(names[n] for n in slopes)}.')
    approx = [(names[n], c) for n, (_, _, c) in slopes.items() if c.get('approx')]
    if approx:
        notes.append('Approximate: ' + '; '.join(
            f'{n} (a corner where curves meet is up to {c["approx"]:.2g} um off for a {_step(c["value"]):.3g} um change, more for '
            'bigger changes)' for n, c in approx) + '.')
    if left_out:
        notes.append('Not inherited: ' + '; '.join(f'{n} ({why})' for n, why in left_out.items()) + '.')
    return model.normalize({**defn, 'params': params, 'shapes': shapes, 'pins': pins}), notes


# --- connection pads as an attachment -------------------------------------------------------------------------------
#
# A Metal qubit's connection_pads option puts a pad (a claw, a connector) at one of a few places: a cross's four arms
# (connector_location 0 west, 90 north, 180 east, 270 south) or a pocket's four corners (loc_W, loc_H = +-1). The
# builder draws the first pad once and makes it an attachment with one side per place. Each side is found by building
# the component with the pad there and matching it to the drawn pad turned or flipped about the center. A placed copy
# can then have the pad on any of them (the option pad_sides), on by default where the component had a pad.

PAD_OPTION = 'pad_sides'
_CROSS_PLACES = [('west', {'connector_location': '0'}), ('north', {'connector_location': '90'}),
                 ('east', {'connector_location': '180'}), ('south', {'connector_location': '270'})]
_POCKET_PLACES = [('ne', {'loc_W': '+1', 'loc_H': '+1'}), ('nw', {'loc_W': '-1', 'loc_H': '+1'}),
                  ('sw', {'loc_W': '-1', 'loc_H': '-1'}), ('se', {'loc_W': '+1', 'loc_H': '-1'})]


def _pad_places(tool: str, spec: list[dict]) -> tuple[dict, list] | None:
    """(the class's per-pad defaults, [(side name, location options)]) for a Metal qubit with connection pads."""
    p = next((p for p in spec if p['name'] == 'connection_pads' and isinstance(p.get('pad_defaults'), dict)), None)
    if tool != 'metal' or p is None:
        return None
    d = p['pad_defaults']
    places = _CROSS_PLACES if 'connector_location' in d else _POCKET_PLACES if 'loc_W' in d else None
    return (d, places) if places else None


def _where(pad: dict, defaults: dict, places: list) -> str | None:
    """The side a pad is at, from its options over the class's defaults, or None."""
    def norm(v):
        """A numeric option text as an angle in [0, 360), so '+1', '1' and '361' compare alike; else unchanged."""
        try:
            return float(v) % 360 if isinstance(v, str) and v.strip().lstrip('+-').replace('.', '', 1).isdigit() else v
        except ValueError:
            return v
    merged = {**defaults, **pad}
    for name, loc in places:
        if all(norm(str(merged.get(k))) == norm(v) for k, v in loc.items()):
            return name
    return None


def _same(a: tuple, b: tuple, tol: float = 1e-3) -> bool:
    """Whether two (layer, Polygon) pieces are on the same layer and differ by at most `tol` of the area."""
    return a[0] == b[0] and a[1].symmetric_difference(b[1]).area <= tol * max(1.0, a[1].area)


def _site_transform(drawn: list, there: list) -> dict | None:
    """The turn and flip about the center that put the drawn pad pieces on the ones built at another place, or None."""
    for mirror in ('none', 'x', 'y'):
        for angle in (0, 90, 180, 270):
            m = model.site_matrix(angle, 0.0, 0.0, 0.0, 0.0, mirror)
            moved = [(layer, affinity.affine_transform(poly, m)) for layer, poly in drawn]
            if len(moved) == len(there) and all(any(_same(p, q) for q in there) for p in moved):
                return {'angle': str(angle), 'cx': '0', 'cy': '0', 'dx': '0', 'dy': '0', 'mirror': mirror}
    return None


def _pad_attachment(defn: dict, geometry: dict, bare: dict | None, at_places: dict, first: str, on: set, places: list,
                    pad_params: tuple = ()) -> tuple[dict, list[str]]:
    """`defn` with the drawn pad made an attachment, or as it was and a note why not."""
    if bare is None:
        return defn, ['The connection pads stay as drawn: the component could not be built without them.']
    pieces = geometry['pieces']
    pad = [i for i, piece in enumerate(pieces) if not any(_same(piece, q) for q in bare['pieces'])]
    if not pad or not all(any(_same(q, piece) for piece in pieces) for q in bare['pieces']):
        return defn, ['The connection pads stay as drawn: the pad cannot be told apart from the rest of the drawing.']
    sites = []
    for name, _ in places:
        if name == first:
            continue
        g = at_places.get(name)
        there = [p for p in g['pieces'] if not any(_same(p, q) for q in bare['pieces'])] if g else []
        t = _site_transform([pieces[i] for i in pad], there) if there else None
        if t:
            sites.append({'name': name, **t, 'on': name in on})
    bare_ports = {p['name'] for p in bare['ports']}
    pins = [p['name'] for p, port in zip(defn['pins'], geometry['ports']) if port['name'] not in bare_ports]
    ids = [defn['shapes'][i]['id'] for i in pad]
    sid = 1 + max(int(s['id'][1:]) for s in defn['shapes'])
    # the pad's sizes (a_claw_length...) are each side's own, as each pad of the library component has its own
    own = [p['name'] for p in defn['params'] if p['name'] in pad_params and isinstance(p['value'], (int, float))]
    values = {p['name']: float(p['value']) for p in defn['params'] if p['name'] in own}
    for site in sites:
        site['values'] = dict(values)
    attach = {'id': f's{sid}', 'name': 'connection_pads', 'kind': 'attach', 'of': ids, 'pins': pins, 'option': PAD_OPTION,
              'own': own, 'sites': [{'name': first, 'on': first in on}] + sites}
    out = {**defn, 'shapes': [*defn['shapes'], attach]}
    missed = [n for n, _ in places if n != first and not any(s['name'] == n for s in sites)]
    notes = [f'The connection pad is an attachment: placed copies can have it on {", ".join(s["name"] for s in attach["sites"])} '
             f'({PAD_OPTION}; on by default: {", ".join(s["name"] for s in attach["sites"] if s["on"]) or "none"}), '
             f'each with sizes of its own ({", ".join(own) or "none"}).']
    if missed:
        notes.append(f'It could not be put on {", ".join(missed)}: the library draws it differently there.')
    return model.normalize(out), notes


def from_library(tool: str, component: str, params: dict | None = None) -> dict:
    """A builder definition of a library component, its numeric size parameters inherited.

    Parameters
    ----------
    tool : str
        The tool whose library holds the component.
    component : str
        The library component's name.
    params : dict, optional
        The parameters to build it with.

    Returns
    -------
    dict
        ``definition`` and ``warnings``.

    Raises
    ------
    model.SketchError
        When the component is not in the library, cannot be built, or draws nothing.

    Notes
    -----
    Every variant (the base build, each parameter nudged twice, each pad place) is built side by side in one
    document, so the engine runs once. One more build checks that the inherited parameters add up.
    """
    from backend.services.layout import manager

    label = manager.LABELS.get(tool, tool)
    spec = next((c for c in manager.library(tool) if c['name'] == component), None)
    if spec is None:
        raise model.SketchError(f'{component} could not be built: it is not in the {label} library')
    params = dict(params or {})
    notes = []
    # Connection pads: the component is built with only the first pad, at its place or at the class's first place
    # when it has none, and the other places become sides of an attachment.
    pads_info = _pad_places(tool, spec.get('params', []))
    pad_runs, pad_first, pad_on = [], None, set()
    start = next((p.get('default') for p in spec.get('params', []) if p['name'] == 'connection_pads'), {}) or {}
    if pads_info and not (params.get('connection_pads', start) or {}):
        pads_info = None  # no pad to draw: built without, as asked
        notes.append('It has no connection pads: add one in From library to have them as sides of the component.')
    if pads_info:
        defaults, places = pads_info
        pads = params.get('connection_pads', start) or {}
        pad_on = {w for w in (_where(p if isinstance(p, dict) else {}, defaults, places) for p in pads.values()) if w}
        name, own = next(iter(pads.items()))
        own = dict(own) if isinstance(own, dict) else {}
        pad_first = _where(own, defaults, places) or places[0][0]
        places = sorted(places, key=lambda p: p[0] != pad_first)
        params['connection_pads'] = {name: own}
        location_keys = {k for _, loc in places for k in loc}
        sizes = {k: v for k, v in own.items() if k not in location_keys}
        pad_runs = [(('__pads', None), {**params, 'connection_pads': {}})]
        pad_runs += [(('__pads', n), {**params, 'connection_pads': {name: {**sizes, **loc}}}) for n, loc in places if n != pad_first]
    cands = inheritable(tool, spec.get('params', []), params)
    if len(cands) > MAX_INHERITED:
        notes.append(f'Only the first {MAX_INHERITED} of its {len(cands)} size parameters were tried.')
        cands = cands[:MAX_INHERITED]

    def inst_id(i: int) -> str:
        """The instance id of variant `i`; the first is the base drawing, INSTANCE, which definition() reads."""
        return f'{INSTANCE}_{i}' if i else INSTANCE

    def build(runs):
        """Builds the variants side by side in one document: {key: geometry} for those that could be built."""
        doc = {'tool': tool, 'name': 'from_library', 'chip': {'size_x': SPACING_MM * (len(runs) + 1), 'size_y': SPACING_MM},
               'instances': [{'id': inst_id(i), 'component': component, 'params': ps,
                              'x': i * SPACING_MM, 'y': 0, 'rotation': 0, 'mirror': False} for i, (_, ps) in enumerate(runs)],
               'connections': []}
        built = manager.build(doc)
        out = {key: _extract(built, inst_id(i), i * SPACING_MM * UM_PER_MM)
               for i, (key, _) in enumerate(runs) if not built.get('errors', {}).get(inst_id(i))}
        return built, out

    runs = [('base', params)] + [((c['name'], k), c['set'](params, c['value'] + k * _step(c['value']))) for c in cands for k in (1, 2)]
    runs += pad_runs
    built, variants = build(runs)
    first = definition(tool, component, built, params, label)
    slopes = fit(first['geometry'], variants, cands)[0]
    if len(slopes) > 1:  # do the inherited ones add up? one more build with all of them nudged together
        together = dict(params)
        for c in cands:
            if c['name'] in slopes:
                together = c['set'](together, c['value'] + _step(c['value']))
        variants.update({(None, 'all'): g for g in build([((None, 'all'), together)])[1].values()})
    defn, more = inherit(first['definition'], first['geometry'], variants, cands, component)
    if pads_info:
        at_places = {k[1]: g for k, g in variants.items() if isinstance(k, tuple) and k[0] == '__pads' and k[1]}
        defn, pad_notes = _pad_attachment(defn, first['geometry'], variants.get(('__pads', None)), at_places, pad_first, pad_on, places,
                                          tuple(c['name'] for c in cands if c.get('pad')))
        notes += pad_notes
    return {'definition': defn, 'warnings': notes + more + first['warnings']}
