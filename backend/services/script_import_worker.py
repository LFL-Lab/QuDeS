"""Child-process entry point that runs a design script and records what it placed, for the Design tab to import.

::

    python script_import_worker.py <tool> <script.py> <out.json>

``<tool>`` is ``'metal'``, ``'gdswell'`` or ``'gdsfactory'`` (``script_kind.tool_of``). The worker runs in that
tool's interpreter: the app's own for Qiskit Metal, the layout sidecar for the others. Like ``design_worker.py`` and
``layout_worker.py`` do for Simulate, it runs the script with the script's folder as the working directory and on
``sys.path``.

The output JSON is ``{ok, error, warning, tool, chip, components, loose}`` (Qiskit Metal also gives ``units``, the
design's length unit, which the shape polygons are in), where ``chip`` is ``{size_x, size_y}`` in mm or null. A
failure is ``{ok: false, error, traceback}``.

For Qiskit Metal, each component of the design becomes ``{name, class, module, options, x, y, rotation, route,
shapes}``. Options are plain JSON, ``x`` and ``y`` are in mm and ``rotation`` in degrees. ``shapes`` is a list of
``{layer, subtract, helper, polygons}`` with polygons in the design's units. A route has its start and end pins
instead of a position.

For gdswell and gdsfactory, each instance in the top cell becomes ``{name, function, params, x, y, rotation, mirror,
array, polygons}``, with ``x`` and ``y`` in mm and polygons as ``{layer, datatype, polygons}`` in absolute um.
``loose`` holds the polygons drawn in the top cell itself.
"""
from __future__ import annotations

import json
import os
import re
import sys
import traceback
from pathlib import Path

_ROOT_DIR = Path(__file__).resolve().parents[2]

# KLayout reports instance positions and cell boxes in um; the import records them in mm.
_UM_PER_MM = 1000

_NO_METAL_DESIGN_MESSAGE = 'The script finished but no Qiskit Metal design was found (no QDesign variable).'
_NO_LAYOUT_CELL_MESSAGE = 'The script finished but no gdswell / gdsfactory cell was found.'


def _write(out_path: str, payload: dict) -> None:
    """Write the result payload as JSON, turning anything JSON cannot hold into a string."""
    with open(out_path, 'w', encoding='utf-8') as f:
        json.dump(payload, f, default=str)


def _plain(v):
    """Convert options to plain JSON: Metal's Dict and OrderedDict become dicts, numbers stay numbers, the rest strings."""
    import numbers

    if isinstance(v, dict):
        return {str(k): _plain(x) for k, x in v.items()}
    if isinstance(v, (list, tuple)):
        return [_plain(x) for x in v]
    if v is None or isinstance(v, (bool, str, int, float)):
        return v
    if isinstance(v, numbers.Integral):
        return int(v)
    if isinstance(v, numbers.Real):
        return float(v)
    return str(v)


def _literal(v):
    """Read back a gdswell argument kept as its repr (``"False"``, ``"(4.0, 2.0)"``) when it is a plain literal.

    Tuples come back as lists. Text that is not a literal is returned unchanged.
    """
    import ast

    if not isinstance(v, str):
        return v
    try:
        value = ast.literal_eval(v)
    except (ValueError, SyntaxError):
        return v
    if isinstance(value, tuple):
        return list(value)
    return value


_GDSWELL_LAYER = re.compile(r'^L\((\d+),\s*(\d+)\)$')


def _layer_args(params: dict) -> dict:
    """Split a gdswell ``layer`` argument kept as its repr (``"L(1,0)"``) into the ``layer`` and ``datatype`` numbers.

    gdswell's cells take ``layer=gw.Layer(1, 0)``; the library's cells take the two numbers. A ``datatype`` that is
    there already is kept.
    """
    match = _GDSWELL_LAYER.match(params.get('layer')) if isinstance(params.get('layer'), str) else None
    if not match:
        return params
    out = {**params, 'layer': int(match.group(1))}
    out.setdefault('datatype', int(match.group(2)))
    return out


def _run(script: Path) -> tuple[dict, str | None]:
    """Execute the script as ``__main__``; return its namespace and its error message (None on success)."""
    namespace = {'__name__': '__main__', '__file__': str(script), '__builtins__': __builtins__}
    sys.argv = [str(script)]
    try:
        exec(compile(script.read_text(encoding='utf-8'), str(script), 'exec'), namespace)
    except SystemExit as exc:
        if exc.code not in (None, 0):
            return namespace, f'Script called sys.exit({exc.code!r})'
    except BaseException as exc:  # noqa: BLE001 - report anything the script raises
        return namespace, f'{type(exc).__name__}: {exc}'
    return namespace, None


# --- Qiskit Metal ----------------------------------------------------------------------------------------------------

def _shapes_by_component(exported: dict) -> dict[str, list]:
    """Group the exported shapes by the component that drew them."""
    shapes_of: dict[str, list] = {}
    for shape in exported.get('shapes') or []:
        shapes_of.setdefault(shape.get('component'), []).append({
            'layer': shape['layer'],
            'subtract': bool(shape['subtract']),
            'helper': bool(shape['helper']),
            'polygons': shape['polygons'],
        })
    return shapes_of


def _metal_component(design, name, comp, shapes_of: dict, route_class, to_mm: float = 1.0) -> dict:
    """One Metal component as an import entry: its pins for a route, else its position (mm) and rotation (deg).

    ``to_mm`` converts the design's length unit to mm, since ``parse_value`` answers in the design's unit.
    """
    options = _plain(dict(comp.options))
    entry = {'name': str(name), 'class': type(comp).__name__, 'module': type(comp).__module__, 'options': options,
             'route': isinstance(comp, route_class), 'shapes': shapes_of.get(str(name), [])}
    if entry['route']:
        pins = options.get('pin_inputs') or {}
        entry['start'] = pins.get('start_pin') or {}
        entry['end'] = pins.get('end_pin') or {}
    else:
        entry['x'] = float(design.parse_value(options.get('pos_x', '0mm'))) * to_mm
        entry['y'] = float(design.parse_value(options.get('pos_y', '0mm'))) * to_mm
        entry['rotation'] = float(design.parse_value(options.get('orientation', '0'))) % 360
    return entry


def _metal(script: Path) -> dict:
    """Run a Qiskit Metal script and describe each component of the design it leaves behind."""
    from backend.services.metal_capture import find_design, install_gui_stub

    install_gui_stub()
    namespace, error = _run(script)
    design = find_design(namespace)
    if design is None:
        return {'ok': False, 'error': error or _NO_METAL_DESIGN_MESSAGE}
    from qiskit_metal.qlibrary.core import QRoute

    from backend.services.geometry_export import UNIT_TO_UM, export_design

    exported = export_design(design)
    chip_bounds = (exported.get('chips') or [{}])[0].get('bounds')
    shapes_of = _shapes_by_component(exported)
    units = exported.get('units') or 'mm'
    to_mm = UNIT_TO_UM.get(units, 1e3) / 1e3
    components = [_metal_component(design, name, comp, shapes_of, QRoute, to_mm)
                  for name, comp in design.components.items()]
    chip = None
    if chip_bounds:
        chip = {'size_x': (chip_bounds[2] - chip_bounds[0]) * to_mm, 'size_y': (chip_bounds[3] - chip_bounds[1]) * to_mm}
    return {'ok': True, 'error': None, 'warning': error, 'tool': 'metal', 'units': units,
            'chip': chip, 'components': components, 'loose': []}


# --- gdswell / gdsfactory --------------------------------------------------------------------------------------------

def _klayout_of(top, tool: str):
    """Return the klayout Layout, the top klayout Cell and a function ``cell index -> (function name, params)``."""
    if tool == 'gdsfactory':
        kcl = top.kcl
        layout, kcell = kcl.layout, top.kdb_cell

        def meta(cell_index):
            cell = kcl[cell_index]
            function_name = getattr(cell, 'function_name', None)
            try:
                params = dict(cell.settings) if cell.settings else {}
            except Exception:  # noqa: BLE001
                params = {}
            return function_name, params
    else:
        kcell = top.kdb
        layout = kcell.layout()

        def meta(cell_index):
            cell = layout.cell(cell_index)
            function_name = cell.meta_info_value('function_name')
            raw = cell.meta_info_value('params')
            try:
                params = json.loads(raw) if raw else {}
            except (TypeError, ValueError):
                params = {}
            return function_name, _layer_args({k: _literal(v) for k, v in params.items()})
    return layout, kcell, meta


def _polygon_rings(polygon) -> list:
    """A polygon (um) as its hull followed by its holes, each a list of ``[x, y]`` rounded to 1e-6 um."""
    rings = [[[round(pt.x, 6), round(pt.y, 6)] for pt in polygon.each_point_hull()]]
    rings += [[[round(pt.x, 6), round(pt.y, 6)] for pt in polygon.each_point_hole(h)] for h in range(polygon.holes())]
    return rings


def _json_parts(layout, regions: dict) -> list[dict]:
    """Convert ``{layer index: Region (dbu)}`` to ``[{layer, datatype, polygons (um)}]``, leaving out empty layers."""
    parts = []
    for layer_index, region in regions.items():
        if region.is_empty():
            continue
        info = layout.get_info(layer_index)
        polygons = [_polygon_rings(p.to_dtype(layout.dbu)) for p in region.merged().each()]
        parts.append({'layer': info.layer, 'datatype': info.datatype, 'polygons': polygons})
    return parts


def _instance_polygons(layout, inst) -> list[dict]:
    """An instance's own geometry where it is placed, every copy for an array, in um by layer and datatype."""
    import klayout.db as kdb

    child = layout.cell(inst.cell_index)
    own = {li: kdb.Region(child.begin_shapes_rec(li)) for li in layout.layer_indexes()}
    placed: dict = {}
    for trans in inst.cell_inst.each_cplx_trans():
        for li, region in own.items():
            if not region.is_empty():
                placed.setdefault(li, kdb.Region()).insert(region.transformed(trans))
    return _json_parts(layout, placed)


def _layout_component(layout, inst, number: int, meta) -> dict:
    """One instance of the top cell as an import entry, `number` counting from 1."""
    function_name, params = meta(inst.cell_index)
    trans = inst.dcplx_trans
    child = layout.cell(inst.cell_index)
    return {
        'name': f'{function_name or child.name}_{number}', 'function': function_name, 'params': _plain(params),
        'cell': child.name, 'x': trans.disp.x / _UM_PER_MM, 'y': trans.disp.y / _UM_PER_MM,
        'rotation': trans.angle % 360, 'mirror': bool(trans.is_mirror()), 'magnification': trans.mag,
        'array': inst.is_regular_array(),
        # Kept in case the instance cannot be rebuilt from its function and params.
        'polygons': _instance_polygons(layout, inst),
    }


def _layout(script: Path, tool: str) -> dict:
    """Run a gdswell or gdsfactory script and describe each instance of the top cell it leaves behind."""
    sys.path.insert(0, str(_ROOT_DIR / 'backend' / 'services'))
    import layout_worker as lw

    source = script.read_text(encoding='utf-8')
    lw._stub_show()
    lw._activate_gdsfactory_pdk(source)
    namespace, error = _run(script)
    top = lw.find_design(namespace)
    if top is None:
        return {'ok': False, 'error': error or _NO_LAYOUT_CELL_MESSAGE}
    import klayout.db as kdb

    layout, kcell, meta = _klayout_of(top, tool)
    components = [_layout_component(layout, inst, n + 1, meta) for n, inst in enumerate(kcell.each_inst())]
    loose = _json_parts(layout, {li: kdb.Region(kcell.shapes(li)) for li in layout.layer_indexes()})
    box = kcell.dbbox()
    chip = None
    if not box.empty():
        chip = {'size_x': box.width() / _UM_PER_MM, 'size_y': box.height() / _UM_PER_MM}
    return {'ok': True, 'error': None, 'warning': error, 'tool': tool, 'chip': chip, 'components': components,
            'loose': loose}


def main(tool: str, script_path: str, out_path: str) -> int:
    """Run the script with `tool` and write what it placed (or the error) to `out_path`; always returns 0."""
    script = Path(script_path).resolve()
    sys.path[0] = str(script.parent)
    if str(_ROOT_DIR) not in sys.path:
        sys.path.append(str(_ROOT_DIR))
    os.chdir(script.parent)
    try:
        if tool == 'metal':
            payload = _metal(script)
        else:
            payload = _layout(script, tool)
    except BaseException as exc:  # noqa: BLE001
        payload = {'ok': False, 'error': f'{type(exc).__name__}: {exc}', 'traceback': traceback.format_exc()}
    _write(out_path, payload)
    return 0


if __name__ == '__main__':
    sys.exit(main(*sys.argv[1:4]))
