"""Turn a Component Builder definition into a gdsfactory or gdswell cell function.

This is the counterpart of codegen_metal for the two KLayout-based tools, and the emitted text must likewise stay
exactly as it is. The generated file is self-contained like the Metal one. The exposed parameters are the function's
keyword arguments, in micrometers or plain numbers. Every formula becomes an assignment in dependency order, corners
are rounded by the same function the builder previews with (corners.ROUND_CORNERS_SOURCE), and the shapes go on the
app's layer roles (layout_export.py):

    metal  -> (layer, 0)   drawn metal
    gap    -> (layer, 1)   cut out of the ground plane
    helper -> (90, 0)      drawn, never simulated

with ``layer`` one more argument (1 by default). Pins become ports. In gdsfactory they are electrical ports on
(layer, 0). In gdswell they carry a coplanar-waveguide cross-section the file defines itself (``_cpw``, the same one
as the gdswell library's, layout/gdswell_cells.py), so routes leave them as CPW. gdswell ports face along x or y only,
so a pin's angle is rounded to the nearest quarter turn there; store.save warns when that changes one.

``QUDES_CELLS`` at the end names the cell for the Design tab (layout/sketch_cells.py).
"""
from __future__ import annotations

import json

from backend.services.sketch import model
from backend.services.sketch.expr import uses_tiers
from backend.services.sketch.codegen_metal import (attach_default, gds_line, attach_member_names, attach_sites_code, boolean_comment,
                                                   blocked_code, bridge_points_call, choices_code, drawn_pins, member_test, node_var,
                                                   option_groups, own_vals, pin_label, pin_var, round_corners_call,
                                                   set_code, snake, write_helpers, write_preamble)

TOOLS = ('gdsfactory', 'gdswell')
HELPER_LAYER = (90, 0)  # GDS layer of geometry that is drawn but never simulated

# Combined shapes as KLayout regions on a 1 nm grid. Each polygon of a result becomes one ring, with its holes joined
# to it by cut lines.
BOOLEAN_SOURCE = '''
def _region(items):
    """The area of geoms entries (name, points in um, layer, path width), as a KLayout region on a 1 nm grid."""
    r = _kdb.Region()
    for _n, pts, _l, width in items:
        points = [_kdb.DPoint(x, y) for x, y in pts]
        r.insert((_kdb.DPolygon(points) if width is None else _kdb.DPath(points, width).polygon()).to_itype(0.001))
    return r.merged()


def _round_at(region, x, y, r, res):
    """The region with its corner at (x, y) rounded to radius r: filled in where it points in, cut where it points out."""
    if r <= 0 or region.is_empty():
        return region
    rings = []
    for p in region.each():
        rings.append([(q.x * 0.001, q.y * 0.001) for q in p.each_point_hull()])
        rings += [[(q.x * 0.001, q.y * 0.001) for q in p.each_point_hole(h)] for h in range(p.holes())]
    patch = _corner_patch(rings, x, y, r, res)
    if patch is None:
        return region
    piece = _kdb.Region(_kdb.DPolygon([_kdb.DPoint(px, py) for px, py in patch]).to_itype(0.001))
    return region - piece if (piece & region).area() * 2 > piece.area() else region | piece


def _rings(region):
    """Each polygon of a region as one ring of points (um), its holes joined to the outline by cut lines."""
    return [[(q.x * 0.001, q.y * 0.001) for q in p.resolved_holes().each_point_hull()] for p in region.each()]
'''

# The cross-section of a gdswell port: a coplanar waveguide with the pin's width as its center conductor.
CPW_SOURCE = '''
PORT_GAP = 6.0  # um, the gap each side of a port's center conductor, as in the gdswell library's waveguides


def _cpw(width, layer, gap=PORT_GAP):
    """A coplanar-waveguide cross-section: the center conductor on (layer, 0), its two gaps on (layer, 1)."""
    offset = (width + gap) / 2
    return _gw.CrossSection((
        _gw.LayerSection('conductor', _gw.Layer(layer, 0), width),
        _gw.LayerSection('gap_pos', _gw.Layer(layer, 1), gap, offset),
        _gw.LayerSection('gap_neg', _gw.Layer(layer, 1), gap, -offset),
    ))
'''
# keyword arguments of the generated function besides the parameters
RESERVED = frozenset({'layer'})


def function_name(name: str) -> str:
    """The cell function's name (and its name in the Design tab's library): MyLaunchpad -> my_launchpad."""
    return snake(name)


def _arg(p: dict) -> str:
    """An exposed parameter as a keyword argument: lengths are floats, a whole plain number (a count) an int."""
    v = p['value']
    if p['unit'] == '' and not isinstance(v, float) and float(v).is_integer():
        return f'{p["name"]}: int = {int(v)!r}'
    return f'{p["name"]}: float = {float(v)!r}'


def own_vals_cells(a: dict, params: dict) -> str:
    """own_vals for a cell: from its arguments."""
    return own_vals(a, params, lambda q, side: f'{q}_{side}')


def _write_ports(w, defn: dict, attaches: list, guard: str) -> None:
    """Write the ports list: the pins, then those of the attachments on their chosen sides (`guard` as in
    _attach_ports)."""
    w('    # Pins: ports facing out of the component; those of an attachment on each of its chosen sides')
    w('    _ports = []  # (name, x, y, angle, width)')
    for pin in defn['pins']:
        v = pin_var(defn, pin)
        w(f"    _ports.append(({pin_label(defn, pin['name'])!r}, {v('x')}, {v('y')}, {v('angle')}, {v('width')}))")
    _attach_ports(w, defn, attaches, guard)


def _attach_ports(w, defn: dict, attaches: list, guard: str) -> None:
    """Write the ports of the attachments on their chosen sides.

    A non-empty `guard` means the lines go inside the ``_draw`` function, under ``if not _flat:``.
    """
    x = '    ' if guard else ''
    for a in attaches:
        if not a['pins']:
            continue
        drawn = drawn_pins(defn, a)
        name_expr = '_site' if len(a['pins']) == 1 else "f'{_base[_q[0]]}_{_site}'"
        if guard:
            w('    if not _flat:')
        w(f'    {x}_tp = [q for q in _ports if q[0] in {set_code(drawn)}]')
        w(f'    {x}_ports = [q for q in _ports if q[0] not in {set_code(drawn)}]')
        if len(a['pins']) > 1:
            w(f'    {x}_base = {drawn!r}  # each pin as drawn (on the first side) -> its name before the side')
        w(f'    {x}for _i, (_site, _m, _flip) in enumerate(_sites_{a["id"]}):')
        w(f'    {x}    if _site in _on_{a["id"]}:')
        mirrors = [s['mirror'] for s in a['sites']]
        angles = ['0'] + [f'_{a["id"]}_{i}_angle' for i in range(1, len(a['sites']))]
        w(f'    {x}        _turn, _mirror = [{", ".join(angles)}][_i], {mirrors!r}[_i]')
        src = (f'_tp if _site == {a["sites"][0]["name"]!r} else [q for q in _drawn_{a["id"]}[_site][1] if q[0] in {set_code(drawn)}]'
               if a['own'] else '_tp')
        w(f'    {x}        for _q in {src}:')
        w(f'    {x}            _ports.append(({name_expr}, *_site_point(_m, _q[1], _q[2]), _site_angle(_q[3], _turn, _mirror), _q[4]))')


def generate(defn: dict, tool: str) -> str:
    """Python source of the component as a cell function.

    Parameters
    ----------
    defn : dict
        The definition; it is normalized first.
    tool : str
        'gdsfactory' or 'gdswell'.

    Returns
    -------
    str
        The file's text, ending in a newline.

    Raises
    ------
    model.SketchError
        For an unknown tool, a parameter named like the cell's own ``layer`` argument, or a definition that cannot be
        turned into code.

    Notes
    -----
    As in codegen_metal.generate, the drawing becomes a nested ``_draw(values, flat)`` function when some side of an
    attachment has parameters of its own; ``w`` then collects into ``body`` until the function is written.
    """
    if tool not in TOOLS:
        raise model.SketchError(f'Unknown tool {tool!r}')
    defn = model.for_code(model.normalize(defn))
    seq = model.evaluation_order(defn)
    g = model.build_graph(defn)
    params = {p['name']: p for p in defn['params']}
    attaches = [s for s in defn['shapes'] if s['kind'] == 'attach']
    booleans = [s for s in defn['shapes'] if s['kind'] == 'boolean']
    clash = sorted(RESERVED & (set(params) | {a['option'] for a in attaches}))
    if clash:
        raise model.SketchError(f'A parameter named "{clash[0]}" clashes with the cell\'s own argument of that name; rename it')
    name = defn['name']
    fn = function_name(name)
    gf = tool == 'gdsfactory'
    L: list[str] = []
    w = L.append

    write_preamble(w, name)
    if gf:
        w('import gdsfactory as _gf')
    else:
        w('import gdswell as _gw')
    w('import klayout.db as _kdb')
    w('')
    write_helpers(w, attaches, booleans, BOOLEAN_SOURCE, uses_tiers(json.dumps(defn)))
    if not gf:
        w(CPW_SOURCE.strip())
        w('')
        w('')
    own_of, exposed, per_side = option_groups(defn, attaches)
    args = ([_arg(p) for p in exposed] + [_arg({**p, 'name': o, 'value': v}) for o, p, v in per_side]
            + [f"{a['option']}: str = {attach_default(a)!r}" for a in attaches] + ['layer: int = 1'])
    facing = model.has_facing(defn)
    if facing:
        args.append(f"{model.FACE_OPTION}: str = 'own'")
    w(f'@{"_gf" if gf else "_gw"}.cell')
    w(f'def {fn}({", ".join(args)}) -> {"_gf.Component" if gf else "_gw.Cell"}:')
    doc = (defn['description'] or f'{name}, made in the QuDeS Component Builder.').replace(
        chr(92), chr(92) * 2).replace(chr(34) * 3, chr(39) * 3)
    w(f'    """{doc}')
    w('')
    w('    Args:')
    for p in exposed:
        unit = ' (um)' if p['unit'] == 'um' else ''
        w(f"        {p['name']}: {p['label'] or p['name']}{unit}.")
    for o, p, _ in per_side:
        unit = ' (um)' if p['unit'] == 'um' else ''
        w(f"        {o}: {p['label'] or p['name']} on the side {o[len(p['name']) + 1:]}{unit}.")
    for a in attaches:
        sides = ', '.join(x['name'] for x in a['sites'])
        w(f"        {a['option']}: the sides that have {a['name']}, comma-separated ({sides}; 'all', or '' for none).")
    w('        layer: GDS layer: metal on (layer, 0), cut-outs of the ground on (layer, 1).')
    if facing:
        w(f"        {model.FACE_OPTION}: 'own': the shapes and ports on the chip it is placed on; 'facing': the shapes on the chip")
        w("            facing it across the gap, mirrored into that chip's frame (a stack in the Design tab places that copy itself).")
    w('    """')
    w(f"    RES = {defn['settings']['arc_resolution']}  # arc points per quarter turn")
    w(f"    SEGMENTS = {defn['settings']['circle_segments']}  # points on a circle")
    w('')
    # With parameters of each side's own, the drawing is a function of their values (_draw). It is made once as drawn,
    # and again for each such side with its values, flat (without the attachments' sides); that side's copy of the part
    # is kept.
    outer_w = w
    body: list[str] = []
    if own_of:
        w = body.append
    w('    # Parameters and formulas, in dependency order (micrometers)')
    for key in seq:
        var = node_var(defn, key)
        if key.startswith('param:') and key[6:] in own_of:
            prm = params[key[6:]]
            base = f'{prm["name"]}_{own_of[prm["name"]]["sites"][0]["name"]}' if prm['exposed'] else g.exprs[key].python()
            w(f'    {var} = _v[{prm["name"]!r}] if {prm["name"]!r} in _v else {base}')
            continue
        if key.startswith('param:') and params[key[6:]]['exposed']:
            continue  # an argument of the function
        w(f'    {var} = {g.exprs[key].python()}')
    w('')
    w('    geoms = []  # (element name, points in um, layer of the builder, path width or None)')
    for s in defn['shapes']:
        if s['kind'] == 'attach':
            names, repeats = attach_member_names(defn, s)
            x = '    ' if own_of else ''  # inside `if not _flat:`
            w(f'    # {s["name"]}: {", ".join(names)} on the sides {s["option"]} names')
            if own_of:
                w('    if not _flat:')
            w(f"    {x}_on_{s['id']} = _chosen({s['option']}, {[x_['name'] for x_ in s['sites']]!r}, {s['option']!r})")
            w(f'    {x}_sites_{s["id"]} = {attach_sites_code(s)}')
            w(f"    {x}_in = lambda n: n in {set_code(names)} or any(n.startswith(r + '_') and n[len(r) + 1:].isdigit() for r in {repeats!r})  # noqa: E731")
            w(f'    {x}_tpl = [g for g in geoms if _in(g[0])]')
            w(f'    {x}geoms = [g for g in geoms if not _in(g[0])]')
            if s['own']:
                w(f'    {x}_vals_{s["id"]} = {own_vals_cells(s, params)}  # its own values on each other side')
                w(f'    {x}_drawn_{s["id"]} = {{}}')
            w(f'    {x}for _site, _m, _flip in _sites_{s["id"]}:')
            w(f'    {x}    if _site in _on_{s["id"]}:')
            if s['own']:
                w(f'    {x}        if _site != {s["sites"][0]["name"]!r}:')
                w(f'    {x}            _drawn_{s["id"]}[_site] = _draw(_vals_{s["id"]}[_site], True)')
                w(f'    {x}        _src = _tpl if _site == {s["sites"][0]["name"]!r} else [g for g in _drawn_{s["id"]}[_site][0] if _in(g[0])]')
            w(f'    {x}        for _g in {"_src" if s["own"] else "_tpl"}:')
            w(f"    {x}            geoms.append((f'{{_g[0]}}_{{_site}}', [_site_point(_m, x, y) for x, y in _g[1]], _g[2], _g[3]))")
            continue
        if s['kind'] == 'boolean':
            w(f'    # {boolean_comment(defn, s)} (in pieces <name>_<i> when it comes apart)')
            w(f'    _in_a = {member_test(defn, s["a"])}  # noqa: E731')
            w(f'    _in_b = {member_test(defn, s["b"])}  # noqa: E731')
            w('    _ra = _region([g for g in geoms if _in_a(g[0])])')
            w('    _rb = _region([g for g in geoms if _in_b(g[0])])')
            w('    geoms = [g for g in geoms if not (_in_a(g[0]) or _in_b(g[0]))]')
            result = {'union': '_ra | _rb', 'subtract': '_ra - _rb', 'intersect': '_ra & _rb', 'xor': '_ra ^ _rb'}[s['op']]
            w(f'    _reg = {result}')
            for i, r in enumerate(s['rounds']):
                w(f"    _reg = _round_at(_reg, {r['at']}x, {r['at']}y, _{s['id']}_round{i}, RES)  # rounded at {r['at']}")
            w('    _r = _rings(_reg)')
            w('    for _k, _ring in enumerate(_r):')
            w(f"        geoms.append(({s['name']!r} if len(_r) == 1 else f'{s['name']}_{{_k}}', _ring, {s['layer']!r}, None))")
            continue
        w(f'    # {s["name"]}: {s["kind"]} on the {s["layer"]} layer')
        if s['kind'] == 'repeat':
            src = next(o for o in defn['shapes'] if o['id'] == s['of'])
            w(f'    # copies of {src["name"]}: {s["count"]} in all, each ({s["dx"]}, {s["dy"]}) um on from the last')
            w(f"    _src = next(g for g in geoms if g[0] == {src['name']!r})")
            w(f'    for _i in range(1, max(1, int(round(_{s["id"]}_count)))):')
            w(f"        geoms.append((f'{s['name']}_{{_i}}', [(x + _i * _{s['id']}_dx, y + _i * _{s['id']}_dy) for x, y in _src[1]], _src[2], _src[3]))")
            continue
        if s['kind'] == 'bridge':
            w(f'    pts = {bridge_points_call(s)}')
            w(f'    geoms.append(({s["name"]!r}, pts, {s["layer"]!r}, None))')
            continue
        if s['kind'] == 'circle':
            w(f'    pts = _circle_points(_{s["id"]}_cx, _{s["id"]}_cy, _{s["id"]}_r, SEGMENTS)')
            w(f'    geoms.append(({s["name"]!r}, pts, {s["layer"]!r}, None))')
            continue
        w(f'    pts = {round_corners_call(s)}')
        width = 'None' if s['kind'] == 'polygon' else f'_{s["id"]}_width'
        w(f'    geoms.append(({s["name"]!r}, pts, {s["layer"]!r}, {width}))')
    w('')
    if own_of:  # the ports too, inside the drawing: those of an attachment from each side's own drawing
        _write_ports(w, defn, attaches, '    ')
        w('    return geoms, _ports')
        w = outer_w
        w('    def _draw(_v, _flat=False):')
        w('        """The geometry and ports with these values of the parameters (flat: the attachments as drawn only)."""')
        for line in body:
            w(f'    {line}' if line else '')
        w('')
        w('    geoms, _ports = _draw({})')
        w('')
    if facing:
        if defn['pins'] and not own_of:
            _write_ports(w, defn, attaches, '')
            w('')
        w('    # Flip chip: the shapes of one chip - this one (with the ports), or the facing one, seen from its own side')
        w('    # (mirrored across the y axis: the stack places this copy on the facing chip, turned and moved to match)')
        w(f"    _facing = str({model.FACE_OPTION}).strip().lower() == 'facing'")
        w(f'    geoms = [g for g in geoms if g[2].startswith({model.FACING!r}) == _facing]')
        w('    if _facing:')
        w(f'        geoms = [(n, [(-x, y) for x, y in pts], k[{len(model.FACING)}:], wd) for n, pts, k, wd in geoms]')
        if defn['pins']:
            w('        _ports = []')
        w('')
    w(f'    _c = {"_gf.Component()" if gf else "_gw.Cell()"}')
    w(f"    _layers = {{'metal': (layer, 0), 'gap': (layer, 1), 'helper': {HELPER_LAYER!r}}}")
    w('    for _name, _pts, _kind, _width in geoms:')
    w('        _points = [_kdb.DPoint(x, y) for x, y in _pts]')
    w('        _poly = _kdb.DPolygon(_points) if _width is None else _kdb.DPath(_points, _width).polygon()')
    if gf:
        w('        _c.shapes(_c.kcl.layout.layer(*_layers[_kind])).insert(_poly)')
    else:
        w('        _c.kdb.shapes(_c.layer(_gw.Layer(*_layers[_kind]))).insert(_poly)')
    if defn['pins']:
        w('')
        if not own_of and not facing:
            _write_ports(w, defn, attaches, '')
        w('    for _name, _x, _y, _angle, _width in _ports:')
        if gf:
            w("        _c.add_port(name=_name, center=(_x, _y), width=_width, orientation=_angle % 360, layer=(layer, 0), port_type='electrical')")
        else:
            w('        _c.add_port(_gw.Port(_name, (_x, _y), int(round(_angle / 90)) % 4 * 90, _cpw(_width, layer)))')
    w('    return _c')
    w('')
    w('')
    w(f'QUDES_CELLS = [{fn!r}]')
    picks = {p['name']: p['choices'] for p in exposed if p.get('choices')}
    if picks:
        w(f'QUDES_SELECT = {{{fn!r}: {picks!r}}}  # the values each of these arguments can have (a drop-down in the Design tab)')
    if facing:
        w(f'QUDES_FACING = [{fn!r}]  # has shapes on the facing chip of a stack: its argument {model.FACE_OPTION} draws them')
    if model.gds_layers(defn):
        w(gds_line(fn, model.gds_layers(defn)))
    if attaches:
        w(f'QUDES_CHOICES = {{{fn!r}: {{{choices_code(attaches)}}}}}  # the sides each option can name (check boxes in the Design tab)')
        if blocked_code(attaches):
            w(f'QUDES_BLOCKED = {{{fn!r}: {{{blocked_code(attaches)}}}}}  # sides it cannot be on (grayed out in the Design tab)')
    return '\n'.join(L) + '\n'
