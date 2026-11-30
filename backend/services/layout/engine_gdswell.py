"""Design-tab engine on gdswell.

gdswell is the Python 3.13, KLayout-based layout library. The components are gdswell's own cells, wrapped with plain
coplanar-waveguide parameters in gdswell_cells.py, and pin-to-pin connections use gdswell's own API:

* a snap is ``cell.add_ref_connected(child, port, parent_port)``, which places the child with its port mating the
  parent's port;
* a route is ``gw.route_manhattan(cell, port1, port2, radius)``.

The engine runs in the Python 3.13 layout environment, inside engine_host.py.
"""
from __future__ import annotations

from typing import Any

from backend.services.layout import document as docmod
from backend.services.layout import gdswell_cells, imported_polygons, sketch_cells
from backend.services.layout.common import UM_PER_MM, chip_lines, coerce_params, connection_states, new_names, port_dict

NAME = 'gdswell'
LABEL = 'gdswell'
DEFAULT_RADIUS_UM = 100.0

_library = None  # gdswell_cells' cell functions, made on first use
_imported = None
_custom: dict = {}  # the custom cells of the last _cells(), by name


def _base_cells() -> dict:
    """Return the library's own cells by name (gdswell_cells.py), defining them on first use."""
    global _library
    if _library is None:
        _library = gdswell_cells.make_cells()
    return _library


def _cells() -> dict:
    """Return the cell factories by name.

    They are the library's cells (gdswell_cells.py), the GDS import's fallback component (imported_polygons.py) and
    the custom cells from the Component Builder and the user's own folders.
    """
    global _imported
    if _imported is None:
        _imported = imported_polygons.make_cell('gdswell')
    base = {**_base_cells(), imported_polygons.NAME: _imported}
    custom = sketch_cells.load(NAME, set(base))[0]
    _custom.clear()
    _custom.update(custom)
    return {**base, **custom}


def status() -> dict:
    """Return whether gdswell imports, with its version or the reason it does not."""
    try:
        import importlib.metadata as md

        import gdswell  # noqa: F401

        return {'available': True, 'version': f"gdswell {md.version('gdswell')}", 'note': None}
    except Exception as exc:  # noqa: BLE001
        return {'available': False, 'version': None, 'note': f'gdswell not importable: {exc}'}


def library() -> list[dict]:
    """Return the palette entries of every cell this engine can place."""
    return sketch_cells.library_entries(NAME, _cells(), _custom)


def library_warnings() -> list[str]:
    """Custom cell files that could not be loaded, for the Design tab to show."""
    return sketch_cells.load(NAME, set(_base_cells()) | {imported_polygons.NAME})[1]


def route_params() -> list[dict]:
    """Return the route options the Design tab offers for this engine (lengths in um)."""
    return [
        {'name': 'radius', 'type': 'number', 'default': DEFAULT_RADIUS_UM, 'unit': 'um', 'label': 'Bend radius (um)'},
        {'name': 'start_straight_length', 'type': 'number', 'default': 0.0, 'unit': 'um', 'label': 'Start straight (um)'},
    ]


def _ports_of(ref) -> list[dict]:
    """Return a placed reference's ports as the Design tab's port dicts (um)."""
    from backend.services.layout_export import _xs_width

    return [port_dict(p.name, p.position[0], p.position[1], p.angle, _xs_width(p.cross_section))
            for p in ref.values()]


def _pose(ref) -> dict:
    """Return where a reference ended up: x and y in mm, rotation in degrees, and whether it is mirrored."""
    trans = ref.dtrans
    # A DTrans counts quarter turns, a DCplxTrans (which has a magnification) degrees.
    if hasattr(trans, 'mag'):
        angle = trans.angle
    else:
        angle = trans.angle * 90
    return {'x': round(trans.disp.x / UM_PER_MM, 7), 'y': round(trans.disp.y / UM_PER_MM, 7),
            'rotation': round(angle % 360, 3), 'mirror': bool(trans.is_mirror())}


def _route_args(params: dict) -> dict:
    """Return the keyword arguments of ``gw.route_manhattan`` for a route's params (um)."""
    options = params or {}
    radius = options.get('radius')
    if radius in (None, ''):
        radius = DEFAULT_RADIUS_UM
    return {'radius': float(radius),
            'start_straight_length': float(options.get('start_straight_length') or 0.0)}


def _rotation(inst: dict, strict: bool = True) -> int | float:
    """Return an instance's rotation in degrees as gdswell takes it: a multiple of 90, as an int.

    gdswell places cells with a Manhattan transformation only (``Cell.add_ref``), so another angle is refused. With
    ``strict`` false the angle is returned as it is, which makes a generated script fail in gdswell's own check.

    Raises
    ------
    ValueError
        When ``strict`` and the rotation is not a multiple of 90 degrees.
    """
    angle = float(inst['rotation'])
    if angle % 90 == 0:
        return int(angle)
    if strict:
        raise ValueError(f'gdswell places cells at multiples of 90 degrees only, not {angle:g}')
    return angle


def build(doc: dict) -> dict:
    """Build a layout document with gdswell.

    Parameters
    ----------
    doc : dict
        The Design tab's document (document.py).

    Returns
    -------
    dict
        ``ok``, the exported ``design``, each built instance's pose and ports, per-instance ``errors``, the state of
        every connection and the equivalent ``script``. A component or connection that fails is reported, and the
        rest of the chip is still built.

    Notes
    -----
    gdswell places a snapped child as it adds it, so every cell is made first, the free instances are placed, and
    then each snap adds its child mated to the parent.
    """
    import gdswell as gw

    from backend.services.layout_export import export_layout

    doc = docmod.normalize(doc)
    cells = _cells()
    top = gw.Cell()

    refs: dict[str, Any] = {}
    errors: dict[str, str] = {}
    conn_state = connection_states(doc)
    conn_by_id = {c['id']: c for c in doc['connections']}
    names: dict[str, str] = {}
    built: dict[str, Any] = {}  # instance id -> its gdswell cell

    steps = docmod.placement_order(doc)
    moved = {s['child'] for s in steps}
    for inst in doc['instances']:
        try:
            fn = cells.get(inst['component'])
            if fn is None:
                raise KeyError(f'Unknown component {inst["component"]!r}')
            built[inst['id']] = fn(**coerce_params(fn, inst['params']))
        except Exception as exc:  # noqa: BLE001 - one bad instance must not blank the chip
            errors[inst['id']] = f'{type(exc).__name__}: {exc}'

    for inst in doc['instances']:
        if inst['id'] in moved or inst['id'] not in built:
            continue  # snapped instances are placed by their connection, below
        try:
            rotation = _rotation(inst)
        except ValueError as exc:
            errors[inst['id']] = f'ValueError: {exc}'
            continue
        ref = top.add_ref(built[inst['id']], origin=(inst['x'] * UM_PER_MM, inst['y'] * UM_PER_MM),
                          rotation=rotation, mirror=inst['mirror'])
        refs[inst['id']] = ref
        names[ref.name] = inst['id']

    placed_by: dict[str, str] = {}
    for step in steps:
        cid = step['connection']
        parent, child_cell = refs.get(step['parent']), built.get(step['child'])
        if parent is None or child_cell is None:
            conn_state[cid].update(ok=False, error='An instance of this connection could not be built')
            continue
        params = conn_by_id[cid]['params']
        try:
            ref = top.add_ref_connected(child_cell, step['child_port'], parent.get(step['parent_port']),
                                        ignore_xs_mismatch=bool(params.get('allow_width_mismatch', True)),
                                        mirror=bool(params.get('mirror', False)))
            refs[step['child']] = ref
            names[ref.name] = step['child']
            placed_by[step['child']] = cid
        except Exception as exc:  # noqa: BLE001
            conn_state[cid].update(ok=False, error=f'{type(exc).__name__}: {exc}')

    for conn in docmod.routes(doc):
        a, b = refs.get(conn['a']['instance']), refs.get(conn['b']['instance'])
        if a is None or b is None:
            conn_state[conn['id']].update(ok=False, error='An instance of this connection could not be built')
            continue
        before = {i.name for i in top.instances}
        try:
            routed = gw.route_manhattan(top, a.get(conn['a']['port']), b.get(conn['b']['port']),
                                        **_route_args(conn['params']))
            names[routed.name] = f"{conn['id']}_route"
            for n in new_names(before, (i.name for i in top.instances)):
                names.setdefault(n, f"{conn['id']}_route")
        except Exception as exc:  # noqa: BLE001
            conn_state[conn['id']].update(ok=False, error=f'{type(exc).__name__}: {str(exc)[:300]}')

    design = export_layout(top, chip=doc['chip'], name=doc['name'], names=names, etch_bias=doc.get('etch_bias'))
    return {
        'ok': True,
        'design': design,
        'instances': {iid: {**_pose(ref), 'ports': _ports_of(ref), 'placed_by': placed_by.get(iid)}
                      for iid, ref in refs.items()},
        'errors': errors,
        'connections': list(conn_state.values()),
        'script': script(doc),
    }


def _imported_block(doc: dict) -> list[str]:
    """Return the script's cells table (sketch_cells.cells_table), with the custom cells as they are now."""
    _cells()
    return sketch_cells.cells_table(NAME, doc, _custom)


def script(doc: dict) -> str:
    """Return a standalone gdswell script that builds the same design."""
    doc = docmod.normalize(doc)
    lit = docmod.py_literal
    steps = docmod.placement_order(doc)
    moved = {s['child'] for s in steps}
    conn_by_id = {c['id']: c for c in doc['connections']}
    lines = [
        '# qudes: gdswell',
        f"\"\"\"{doc['name']} - generated by the QuDeS Design tab (gdswell).\"\"\"",
        'import gdswell as gw',
        '',
        "# The Design tab's cell library, built from gdswell's own components",
        gdswell_cells.source().strip(),
        '',
        *_imported_block(doc),
        'design = gw.Cell()',
        '',
        '# Components (positions in um)',
    ]
    for inst in doc['instances']:
        if inst['id'] in moved:
            continue
        lines.append(f"{inst['id']} = design.add_ref(cells[{lit(inst['component'])}](**{lit(inst['params'])}), "
                     f"origin=({inst['x'] * UM_PER_MM:g}, {inst['y'] * UM_PER_MM:g}), "
                     f"rotation={_rotation(inst, strict=False)}, mirror={lit(inst['mirror'])})")
    if steps:
        lines += ['', '# Snap connections: each component is placed with its port mating the one already placed']
        by_id = docmod.instance_by_id(doc)
        for s in steps:
            p = conn_by_id[s['connection']]['params']
            child = by_id[s['child']]
            lines.append(f"{s['child']} = design.add_ref_connected(cells[{lit(child['component'])}](**{lit(child['params'])}), "
                         f"{lit(s['child_port'])}, {s['parent']}.get({lit(s['parent_port'])}), "
                         f"ignore_xs_mismatch={lit(bool(p.get('allow_width_mismatch', True)))}, "
                         f"mirror={lit(bool(p.get('mirror', False)))})")
    routed = docmod.routes(doc)
    if routed:
        lines += ['', '# Routes (bend radius and straights in um)']
        for c in routed:
            kw = ', '.join(f'{k}={lit(v)}' for k, v in _route_args(c['params']).items())
            lines.append(f"{c['id']}_route = gw.route_manhattan(design, {c['a']['instance']}.get({lit(c['a']['port'])}), "
                         f"{c['b']['instance']}.get({lit(c['b']['port'])}), {kw})")
    named = ([f"{i['id']}.name: {lit(i['id'])}" for i in doc['instances']]
             + [f"{c['id']}_route.name: {lit(c['id'] + '_route')}" for c in routed])
    lines += ['', '# Component names in the Simulate tab (gdswell names instances itself)',
              'QUDES_NAMES = {' + ', '.join(named) + '}',
              '', *chip_lines(doc), '']
    return '\n'.join(lines)
