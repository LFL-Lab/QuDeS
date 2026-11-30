"""Design-tab engine on gdsfactory with its quantum PDK, qpdk.

gdsfactory is at https://github.com/gdsfactory/gdsfactory and qpdk at https://github.com/gdsfactory/quantum-rf-pdk.
Components are qpdk's cells, and pin-to-pin connections use gdsfactory's own API:

* a snap is ``ref.connect(port, other_port)``, which moves the instance so the two ports mate;
* a route is ``gf.routing.route_single``, bends and straights between two ports.

The engine runs in the Python 3.13 layout environment, inside engine_host.py.
"""
from __future__ import annotations

from typing import Any

from backend.services.layout import document as docmod
from backend.services.layout import imported_polygons, sketch_cells
from backend.services.layout.common import UM_PER_MM, chip_lines, coerce_params, connection_states, new_names, port_dict

NAME = 'gdsfactory'
LABEL = 'gdsfactory'
ROUTE_DEFAULTS = {'cross_section': 'cpw', 'bend': 'bend_circular', 'radius': None,
                  'start_straight_length': 0.0, 'end_straight_length': 0.0, 'allow_width_mismatch': True}

_pdk_ready = False
_imported = None
_custom: dict = {}  # the custom cells of the last _cells(), by name
# Builds so far. Each build's top cell gets a fresh name, because gdsfactory keeps cells by name.
_counter = 0


def _gf():
    """Import gdsfactory on first use, so this module loads without it."""
    import gdsfactory as gf

    return gf


def _cells() -> dict:
    """Return the cell factories by name, with qpdk activated as the PDK.

    They are qpdk's cells, the GDS import's fallback component (imported_polygons.py) and the custom cells from the
    Component Builder and the user's own folders.
    """
    global _pdk_ready, _imported
    from qpdk import PDK

    if not _pdk_ready:
        PDK.activate()
        _pdk_ready = True
    if _imported is None:
        _imported = imported_polygons.make_cell('gdsfactory')
    base = {**PDK.cells, imported_polygons.NAME: _imported}
    custom = sketch_cells.load(NAME, set(base))[0]
    _custom.clear()
    _custom.update(custom)
    return {**base, **custom}


def status() -> dict:
    """Return whether gdsfactory and qpdk import, with their versions or the reason they do not."""
    try:
        import importlib.metadata as md

        return {'available': True, 'version': f"gdsfactory {md.version('gdsfactory')} / qpdk {md.version('qpdk')}",
                'note': None}
    except Exception as exc:  # noqa: BLE001
        return {'available': False, 'version': None, 'note': f'gdsfactory / qpdk not importable: {exc}'}


def library() -> list[dict]:
    """Return the palette entries of every cell this engine can place."""
    return sketch_cells.library_entries(NAME, _cells(), _custom)


def library_warnings() -> list[str]:
    """Custom cell files that could not be loaded, for the Design tab to show."""
    from qpdk import PDK

    return sketch_cells.load(NAME, set(PDK.cells) | {imported_polygons.NAME})[1]


def route_params() -> list[dict]:
    """Return the route options the Design tab offers for this engine (lengths in um)."""
    return [
        {'name': 'radius', 'type': 'number', 'default': None, 'unit': 'um', 'label': 'Bend radius (blank = cross-section minimum)'},
        {'name': 'start_straight_length', 'type': 'number', 'default': 0.0, 'unit': 'um', 'label': 'Start straight (um)'},
        {'name': 'end_straight_length', 'type': 'number', 'default': 0.0, 'unit': 'um', 'label': 'End straight (um)'},
    ]


def _ports_of(ref) -> list[dict]:
    """Return a placed reference's ports as the Design tab's port dicts (um)."""
    return [port_dict(p.name, p.dcenter[0], p.dcenter[1], p.orientation, p.dwidth) for p in ref.ports]


def _pose(ref) -> dict:
    """Return where a reference ended up: x and y in mm, rotation in degrees, and whether it is mirrored."""
    trans = ref.dcplx_trans
    return {'x': round(trans.disp.x / UM_PER_MM, 7), 'y': round(trans.disp.y / UM_PER_MM, 7),
            'rotation': round(trans.angle % 360, 3), 'mirror': bool(trans.is_mirror())}


def _route_kwargs(params: dict) -> dict:
    """Return the keyword arguments of ``gf.routing.route_single`` for a route's params.

    Blank params take ROUTE_DEFAULTS. Without a radius, gdsfactory uses the cross-section's minimum.
    """
    given = {key: value for key, value in (params or {}).items() if value is not None and value != ''}
    options = {**ROUTE_DEFAULTS, **given}
    kwargs = {'cross_section': options['cross_section'], 'bend': options['bend'],
              'start_straight_length': float(options['start_straight_length']),
              'end_straight_length': float(options['end_straight_length']),
              'allow_width_mismatch': bool(options['allow_width_mismatch'])}
    if options.get('radius') is not None:
        kwargs['radius'] = float(options['radius'])
    return kwargs


def build(doc: dict) -> dict:
    """Build a layout document with gdsfactory.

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
    """
    global _counter
    from klayout import db as kdb

    from backend.services.layout_export import export_layout

    gf = _gf()
    doc = docmod.normalize(doc)
    cells = _cells()
    _counter += 1
    top = gf.Component(f"{doc['name']}_{_counter}")

    refs: dict[str, Any] = {}
    errors: dict[str, str] = {}
    conn_state = connection_states(doc)
    names: dict[str, str] = {}

    for inst in doc['instances']:
        try:
            fn = cells.get(inst['component'])
            if fn is None:
                raise KeyError(f'Unknown component {inst["component"]!r}')
            ref = top.add_ref(fn(**coerce_params(fn, inst['params'])), name=inst['id'])
            ref.dcplx_trans = kdb.DCplxTrans(1.0, inst['rotation'], inst['mirror'],
                                             inst['x'] * UM_PER_MM, inst['y'] * UM_PER_MM)
            refs[inst['id']] = ref
            names[inst['id']] = inst['id']
        except Exception as exc:  # noqa: BLE001 - one bad instance must not blank the chip
            errors[inst['id']] = f'{type(exc).__name__}: {exc}'

    placed_by: dict[str, str] = {}
    for step in docmod.placement_order(doc):
        cid = step['connection']
        child, parent = refs.get(step['child']), refs.get(step['parent'])
        if child is None or parent is None:
            conn_state[cid].update(ok=False, error='An instance of this connection could not be built')
            continue
        params = next(c['params'] for c in doc['connections'] if c['id'] == cid)
        try:
            child.connect(step['child_port'], parent.ports[step['parent_port']],
                          allow_width_mismatch=bool(params.get('allow_width_mismatch', True)),
                          mirror=bool(params.get('mirror', False)))
            placed_by[step['child']] = cid
        except Exception as exc:  # noqa: BLE001
            conn_state[cid].update(ok=False, error=f'{type(exc).__name__}: {exc}')

    for conn in docmod.routes(doc):
        a, b = refs.get(conn['a']['instance']), refs.get(conn['b']['instance'])
        if a is None or b is None:
            conn_state[conn['id']].update(ok=False, error='An instance of this connection could not be built')
            continue
        before = {i.name for i in top.insts}
        try:
            gf.routing.route_single(top, a.ports[conn['a']['port']], b.ports[conn['b']['port']],
                                    **_route_kwargs(conn['params']))
            for n in new_names(before, (i.name for i in top.insts)):
                names[n] = f"{conn['id']}_route"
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
    """Return a standalone gdsfactory script that builds the same design."""
    doc = docmod.normalize(doc)
    lit = docmod.py_literal
    steps = docmod.placement_order(doc)
    moved = {s['child'] for s in steps}
    snap_params = {c['id']: c['params'] for c in doc['connections']}
    lines = [
        "# qudes: gdsfactory",
        f"\"\"\"{doc['name']} - generated by the QuDeS Design tab (gdsfactory + qpdk).\"\"\"",
        'import gdsfactory as gf',
        'from klayout import db as kdb',
        'from qpdk import PDK',
        '',
        'PDK.activate()',
        *_imported_block(doc),
        f"design = gf.Component({lit(doc['name'])})",
        '',
        '# Components (positions in um)',
    ]
    for inst in doc['instances']:
        var = inst['id']
        lines.append(f"{var} = design.add_ref(cells[{lit(inst['component'])}](**{lit(inst['params'])}), name={lit(var)})")
        if var not in moved:
            lines.append(f"{var}.dcplx_trans = kdb.DCplxTrans(1.0, {inst['rotation']:g}, {lit(inst['mirror'])}, "
                         f"{inst['x'] * UM_PER_MM:g}, {inst['y'] * UM_PER_MM:g})")
    if steps:
        lines += ['', '# Snap connections: the first instance of each pair stays put, the second moves onto it']
        for s in steps:
            p = snap_params[s['connection']]
            lines.append(f"{s['child']}.connect({lit(s['child_port'])}, {s['parent']}.ports[{lit(s['parent_port'])}], "
                         f"allow_width_mismatch={lit(bool(p.get('allow_width_mismatch', True)))}, "
                         f"mirror={lit(bool(p.get('mirror', False)))})")
    routed = docmod.routes(doc)
    if routed:
        lines += ['', '# Routes (their pieces are named after the connection)', 'QUDES_NAMES = {}']
        for c in routed:
            kw = ', '.join(f'{k}={lit(v)}' for k, v in _route_kwargs(c['params']).items())
            lines.append('_before = {i.name for i in design.insts}')
            lines.append(f"gf.routing.route_single(design, {c['a']['instance']}.ports[{lit(c['a']['port'])}], "
                         f"{c['b']['instance']}.ports[{lit(c['b']['port'])}], {kw})")
            lines.append(f"QUDES_NAMES.update({{n: {lit(c['id'] + '_route')} for n in {{i.name for i in design.insts}} - _before}})")
    lines += ['', *chip_lines(doc), '']
    return '\n'.join(lines)
