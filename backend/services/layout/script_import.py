"""A design script (Qiskit Metal, gdswell or gdsfactory) brought into the Design tab, to be edited there.

The tool is read from the script (script_kind.tool_of). The script is run by that tool, in its own interpreter
(script_import_worker.py), and what it placed is turned into a layout document:

* a component of the Design tab's library (the same class or cell) becomes an editable instance, with the script's
  options or settings, where the script put it;
* a Qiskit Metal route between two of those becomes a connection (straight, meander, pathfinder, or a path through the
  route's anchors), with its fillet, leads, length and trace size;
* anything else, such as a class or cell the library does not have or a setting it cannot express, comes in as an
  imported_polygons instance. That is the script's exact geometry, which can be moved, copied and deleted but not
  re-parameterized.

Then the document is built and every editable part is compared with the geometry the script drew. A part that does not
match (another PDK's cell of the same name, say) is replaced by the script's geometry too. So the import is never
silently wrong: what is editable rebuilds what the script made.
"""
from __future__ import annotations

import json
import re
import subprocess
import tempfile
from pathlib import Path
from typing import Any

from backend.services import child_env, script_kind
from backend.services.layout import document as docmod
from backend.services.layout import imported_polygons, manager

WORKER = Path(__file__).resolve().parents[1] / 'script_import_worker.py'
TIMEOUT_S = 600
TOLERANCE = 1e-3  # relative area of the difference between a rebuilt part and the script's geometry
_METAL_ROUTES = {'RouteStraight': 'straight', 'RouteMeander': 'meander', 'RoutePathfinder': 'pathfinder',
                 'RouteMixed': 'path', 'RouteAnchors': 'path', 'RouteFramed': 'path'}

# um per Metal design unit.
_UNIT_UM = {'mm': 1000.0, 'um': 1.0, 'nm': 1e-3, 'm': 1e6, 'cm': 1e4}
# mm per length unit in a Metal option string. A bare number is in mm.
_LENGTH_MM = {'nm': 1e-6, 'um': 1e-3, 'mm': 1.0, 'cm': 10.0, 'm': 1000.0, None: 1.0}
# Rebuild-and-check rounds. A part replaced by its polygons takes the routes to it along, which may uncover more.
_CHECK_ROUNDS = 3
# The tools whose scripts the worker can read back into a Design-tab document.
_IMPORT_TOOLS = ('metal', 'gdswell', 'gdsfactory')
# Rotations within this of a multiple of 90 degrees count as one.
_RIGHT_ANGLE_TOL_DEG = 1e-6


class ScriptImportError(Exception):
    """A script that could not be imported. The message is shown to the user."""


def _run_worker(tool: str, script: Path) -> dict:
    """Run the script with its tool in the worker and return what it placed."""
    if tool == 'metal':
        kind = script_kind.METAL
    else:
        kind = script_kind.LAYOUT
    python, problem = script_kind.interpreter_for(kind)
    if problem:
        raise ScriptImportError(problem)
    with tempfile.TemporaryDirectory() as tmp:
        out_path = Path(tmp) / 'out.json'
        try:
            proc = subprocess.run([python, str(WORKER), tool, str(script), str(out_path)], capture_output=True, text=True,
                                  timeout=TIMEOUT_S, cwd=str(script.parent), env=child_env.clean_env())
        except subprocess.TimeoutExpired:
            raise ScriptImportError(f'The script ran for more than {TIMEOUT_S // 60} minutes') from None
        if not out_path.is_file():
            raise ScriptImportError(f'The script could not be run: {(proc.stderr or proc.stdout)[-800:]}')
        data = json.loads(out_path.read_text(encoding='utf-8'))
    if not data.get('ok'):
        raise ScriptImportError(data.get('error') or 'The script did not give a design')
    return data


def _ident(name: str, used: set[str], fallback: str = 'part') -> str:
    """Return `name` made a unique, unreserved identifier, and add it to `used`."""
    base = re.sub(r'\W+', '_', name or '').strip('_') or fallback
    if base[0].isdigit():
        base = f'c_{base}'
    if base in docmod.RESERVED:
        base = f'{base}_1'
    ident, n = base, 1
    while ident in used:
        n += 1
        ident = f'{base}_{n}'
    used.add(ident)
    return ident


# --- fallback: the script's own geometry -------------------------------------------------------------------------------

def _polygons_instance(tool: str, iid: str, x: float, y: float, parts: list[dict]) -> dict | None:
    """Return an imported_polygons instance at (x, y) mm holding `parts`, or None when they hold nothing.

    `parts` is ``[{role, polygons}]`` with the polygons in um in the design's frame. They are stored relative to the
    instance's position.
    """
    x_um, y_um = x * 1000, y * 1000
    shapes = []
    for part in parts:
        polys = [[[[round(px - x_um, 6), round(py - y_um, 6)] for px, py in ring] for ring in poly]
                 for poly in part['polygons']]
        if polys:
            shapes.append({'role': part['role'], 'polygons': polys})
    if not shapes:
        return None
    if tool == 'metal':
        component = imported_polygons.METAL_NAME
    else:
        component = imported_polygons.NAME
    return {'id': iid, 'component': component,
            'params': {'shapes': json.dumps({'shapes': shapes}, separators=(',', ':'))},
            'x': x, 'y': y, 'rotation': 0.0, 'mirror': False}


def _metal_parts(comp: dict, units_um: float) -> list[dict]:
    """Return a Metal component's exported shapes by role: ``n/0`` metal, ``n/1`` cut-out, ``helper:n/0`` (um)."""
    parts = []
    for shape in comp.get('shapes') or []:
        if shape['helper']:
            role = f"helper:{shape['layer']}/0"
        elif shape['subtract']:
            role = f"{shape['layer']}/1"
        else:
            role = f"{shape['layer']}/0"
        polys = [[[[pt[0] * units_um, pt[1] * units_um] for pt in ring] for ring in poly] for poly in shape['polygons']]
        parts.append({'role': role, 'polygons': polys})
    return parts


def _layout_parts(polys: list[dict]) -> list[dict]:
    """Return a gdswell or gdsfactory component's polygons by role, ``layer/datatype``."""
    return [{'role': f"{p['layer']}/{p['datatype']}", 'polygons': p['polygons']} for p in polys]


# --- Qiskit Metal ------------------------------------------------------------------------------------------------------

def _metal_route_params(style: str, options: dict) -> dict[str, Any]:
    """Return the Design tab's route params for a Metal route's options."""
    lead = options.get('lead') or {}
    params: dict[str, Any] = {'style': style, 'fillet': options.get('fillet') or '40um'}
    if lead.get('start_straight'):
        params['start_lead'] = lead['start_straight']
    if lead.get('end_straight'):
        params['end_lead'] = lead['end_straight']
    for key in ('trace_width', 'trace_gap'):
        if options.get(key):
            params[key] = options[key]
    if style == 'meander':
        meander = options.get('meander') or {}
        params.update(total_length=options.get('total_length') or '4mm',
                      meander_spacing=meander.get('spacing') or '200um',
                      meander_asymmetry=meander.get('asymmetry') or '0um')
    if style == 'path' and options.get('anchors'):
        anchors = options['anchors']
        if isinstance(anchors, dict):
            anchors = anchors.values()
        params['anchors'] = [[float(manager_parse(v)) for v in pt][:2] for pt in anchors]
    return params


def _metal_doc(data: dict, library: dict[str, dict], name: str) -> tuple[dict, dict]:
    """Return the layout document of a Metal script's design, and what the import needs besides.

    The extra dict holds ``fallback`` (``{id: why}`` for the parts that come in as polygons), ``parts`` (each part's
    shapes by role, um) and ``poses`` (each part's position, mm).
    """
    units_um = _UNIT_UM.get(data.get('units') or 'mm', 1000.0)
    used: set[str] = set()
    ids: dict[str, str] = {}  # the script's component name -> instance id
    instances, connections, fallback = [], [], {}
    editable = set()
    for comp in data['components']:
        if comp['route']:
            continue
        iid = ids[comp['name']] = _ident(comp['name'], used)
        entry = library.get(comp['class'])
        if entry is None:
            fallback[iid] = f"{comp['class']} is not in the library"
            continue
        known = {p['name'] for p in entry['params']}
        params = {k: v for k, v in comp['options'].items() if k in known}
        instances.append({'id': iid, 'component': comp['class'], 'params': params, 'x': comp['x'], 'y': comp['y'],
                          'rotation': comp['rotation'], 'mirror': False})
        editable.add(iid)
    for comp in data['components']:
        if not comp['route']:
            continue
        cid = _ident(comp['name'], used, 'route')
        style = _METAL_ROUTES.get(comp['class'])
        a, b = ids.get(comp['start'].get('component')), ids.get(comp['end'].get('component'))
        if style is None:
            fallback[cid] = f"{comp['class']} routes are not in the Design tab"
            ids[comp['name']] = cid
            continue
        if a not in editable or b not in editable:
            fallback[cid] = 'it joins a component that came in as polygons'
            ids[comp['name']] = cid
            continue
        connections.append({'id': cid, 'kind': 'route', 'a': {'instance': a, 'port': comp['start'].get('pin')},
                            'b': {'instance': b, 'port': comp['end'].get('pin')},
                            'params': _metal_route_params(style, comp['options'])})
        ids[comp['name']] = cid
    by_name = {ids[c['name']]: c for c in data['components'] if c['name'] in ids}
    parts = {iid: _metal_parts(c, units_um) for iid, c in by_name.items()}
    poses = {iid: (c.get('x', 0.0), c.get('y', 0.0)) for iid, c in by_name.items()}
    doc = {'tool': 'metal', 'name': name, 'chip': data.get('chip') or dict(docmod.DEFAULT_CHIP), 'instances': instances,
           'connections': connections}
    return doc, {'fallback': fallback, 'parts': parts, 'poses': poses}


def manager_parse(v: Any) -> float:
    """Return a Metal length ('120um', '0.3mm', 0.12) in mm. A bare number is in mm."""
    if isinstance(v, (int, float)):
        return float(v)
    match = re.fullmatch(r'\s*([-+0-9.eE]+)\s*(nm|um|mm|cm|m)?\s*', str(v))
    if not match:
        raise ValueError(f'not a length: {v!r}')
    return float(match.group(1)) * _LENGTH_MM[match.group(2)]


# --- gdswell / gdsfactory ----------------------------------------------------------------------------------------------

def _not_editable_reason(comp: dict, entry: dict | None, tool: str) -> str | None:
    """Return why a placed cell cannot be an editable instance, or None when it can."""
    if entry is None:
        return f"{comp['function'] or comp['cell']} is not in the library"
    if comp['array']:
        return 'it is an array of copies'
    if abs(comp.get('magnification', 1) - 1) > 1e-9:
        return 'it is magnified'
    off_right_angle = comp['rotation'] % 90
    if tool != 'metal' and off_right_angle > _RIGHT_ANGLE_TOL_DEG and 90 - off_right_angle > _RIGHT_ANGLE_TOL_DEG:
        return 'it is turned by an angle that is not a multiple of 90 degrees'
    return None


def _layout_doc(data: dict, library: dict[str, dict], name: str, tool: str) -> tuple[dict, dict]:
    """Return the layout document of a gdswell or gdsfactory script's design, and what the import needs besides.

    The extra dict is as _metal_doc's. Settings the library has no field for are left out. If one mattered, the
    rebuild differs and the check puts the script's geometry back.
    """
    used: set[str] = set()
    instances, fallback, parts, poses = [], {}, {}, {}
    for comp in data['components']:
        iid = _ident(comp['name'], used)
        parts[iid] = _layout_parts(comp['polygons'])
        poses[iid] = (comp['x'], comp['y'])
        entry = library.get(comp['function'] or '')
        why = _not_editable_reason(comp, entry, tool)
        if why:
            fallback[iid] = why
            continue
        known = {p['name'] for p in entry['params']}
        params = {k: v for k, v in (comp['params'] or {}).items() if k in known}
        instances.append({'id': iid, 'component': comp['function'], 'params': params, 'x': comp['x'], 'y': comp['y'],
                          'rotation': round(comp['rotation']) % 360, 'mirror': comp['mirror']})
    loose = _layout_parts(data.get('loose') or [])
    if any(p['polygons'] for p in loose):
        iid = _ident('drawn', used)
        fallback[iid] = 'drawn in the top cell itself'
        parts[iid] = loose
        poses[iid] = (0.0, 0.0)
    doc = {'tool': tool, 'name': name, 'chip': data.get('chip') or dict(docmod.DEFAULT_CHIP), 'instances': instances,
           'connections': []}
    return doc, {'fallback': fallback, 'parts': parts, 'poses': poses}


# --- checking the rebuild ----------------------------------------------------------------------------------------------

def _area_mismatch(built: list[list], wanted: list[list]) -> float:
    """Return the relative area of the difference between two sets of polygons (mm), 0 when they are equal."""
    from shapely.geometry import Polygon
    from shapely.ops import unary_union

    def geom(polys):
        pieces = []
        for poly in polys:
            if poly and len(poly[0]) >= 3:
                piece = Polygon(poly[0], [h for h in poly[1:] if len(h) >= 3]).buffer(0)
                if not piece.is_empty:
                    pieces.append(piece)
        if not pieces:
            return Polygon()
        return unary_union(pieces)

    a, b = geom(built), geom(wanted)
    total = max(a.area, b.area, 1e-18)
    return a.symmetric_difference(b).area / total


def _wanted_mm(parts: list[dict]) -> list:
    """Return the script's drawn polygons of one part in mm, without its helper shapes."""
    wanted = []
    for part in parts:
        if part['role'].startswith('helper:'):
            continue
        for poly in part['polygons']:
            wanted.append([[[x / 1000, y / 1000] for x, y in ring] for ring in poly])
    return wanted


def _check(doc: dict, extra: dict, drawn_differently: set[str]) -> dict[str, str]:
    """Return ``{id: why}`` for the editable parts whose rebuild does not draw what the script drew.

    A route that rebuilds but bends another way (the Design tab's meander is not Metal's RouteMeander) is kept as a
    connection and added to `drawn_differently`. It keeps the same pins, length and size, with its own way of bending.
    """
    routes = {c['id'] for c in doc['connections']}
    body = manager.build(doc)
    shapes_of: dict[str, list] = {}
    for shape in body['design'].get('shapes') or []:
        if not shape.get('helper'):
            shapes_of.setdefault(shape.get('component'), []).extend(shape['polygons'])
    bad = {iid: f'it could not be built: {err}' for iid, err in (body.get('errors') or {}).items()}
    for c in body.get('connections') or []:
        if not c.get('ok', True):
            bad[c['id']] = f"the route could not be built: {c.get('error')}"
    for part_id in [i['id'] for i in doc['instances']] + [c['id'] for c in doc['connections']]:
        if part_id in bad or part_id not in extra['parts']:
            continue
        wanted = _wanted_mm(extra['parts'][part_id])
        built = shapes_of.get(part_id, [])
        if wanted and _area_mismatch(built, wanted) > TOLERANCE:
            if part_id in routes:
                drawn_differently.add(part_id)
            else:
                bad[part_id] = 'the library draws it differently from the script'
    return bad


def _design_name(script: Path) -> str:
    """Return the design name for a script: its stem made an identifier, 'imported' when nothing is left."""
    name = re.sub(r'\W+', '_', script.stem).strip('_') or 'imported'
    if name[0].isdigit():
        name = f'd_{name}'
    return name


def import_script(path: str) -> dict:
    """Import a design script into the Design tab.

    Parameters
    ----------
    path : str
        The script's path.

    Returns
    -------
    dict
        ``{doc, report}``: the script as a Design-tab document, and a report of what came in how.

    Raises
    ------
    ScriptImportError
        When the path is not a Python script, or the script cannot be run or gives no design.
    """
    script = Path(path).expanduser()
    if not script.is_file() or script.suffix.lower() != '.py':
        raise ScriptImportError(f'Not a Python script: {path}')
    tool = script_kind.tool_of(script)
    if tool not in _IMPORT_TOOLS:
        raise ScriptImportError(f'{script.name} is a DeviceLayout.jl script written by the Design tab. A script cannot be '
                                'read back into DeviceLayout.jl; open the saved design instead.')
    data = _run_worker(tool, script)
    library = {e['name']: e for e in manager.library(tool)}
    name = _design_name(script)
    if tool == 'metal':
        doc, extra = _metal_doc(data, library, name)
    else:
        doc, extra = _layout_doc(data, library, name, tool)
    fallback = dict(extra['fallback'])
    drawn_differently: set[str] = set()
    for _ in range(_CHECK_ROUNDS):
        bad = {}
        if doc['instances']:
            bad = _check(docmod.normalize(doc), extra, drawn_differently)
        if not bad:
            break
        fallback.update(bad)
        gone = set(bad)
        doc['instances'] = [i for i in doc['instances'] if i['id'] not in gone]
        for c in doc['connections']:
            if c['id'] not in gone and (c['a']['instance'] in gone or c['b']['instance'] in gone):
                fallback[c['id']] = 'it joins a component that came in as polygons'
        doc['connections'] = [c for c in doc['connections'] if c['id'] not in fallback]
    # The parts that are not editable come in as the script's own geometry, where the script put them.
    for iid in fallback:
        x, y = extra['poses'].get(iid, (0.0, 0.0))
        inst = _polygons_instance(tool, iid, x, y, extra['parts'].get(iid) or [])
        if inst:
            doc['instances'].append(inst)
    doc = docmod.normalize(doc)
    editable = [i['id'] for i in doc['instances'] if i['id'] not in fallback]
    connection_ids = [c['id'] for c in doc['connections']]
    return {
        'doc': doc,
        'report': {'tool': tool, 'script': str(script), 'editable': editable, 'routes': connection_ids,
                   'polygons': [{'id': k, 'why': v} for k, v in fallback.items()], 'warning': data.get('warning'),
                   'drawn_differently': sorted(drawn_differently & set(connection_ids))},
    }
