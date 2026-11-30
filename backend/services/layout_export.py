"""Turn a gdswell Cell or a gdsfactory Component into the design JSON of a Qiskit Metal design.

The output matches what geometry_export.export_design() makes for Metal, so everything downstream (viewer, edits,
ports, mesh rules, GDS and Ansys build) is unchanged.

This module runs in the "layout" environment (tools/layout_env), because gdswell and gdsfactory need numpy 2 while the
main app holds numpy 1 for Qiskit Metal. It may therefore import only shapely and klayout at top level;
backend.services.geometry_export is light enough to share. Both libraries sit on KLayout, so the geometry is read
straight from the cell's KLayout layout:

- Every top-level instance becomes a component, whose pins are the instance's ports. Geometry drawn directly in the
  top cell becomes one more component.
- Each (component, layer) pair becomes one merged shape in mm, like Metal's rows.
- Layers follow qpdk's convention, which the gdswell library (layout/gdswell_cells.py) uses too. ``(n, 0)`` DRAW is
  metal on layer n, ``(n, 1)`` ETCH is a ground cut-out (``subtract``) on layer n, for n from 1 to 9, and everything else (junction,
  airbridge, text and so on) is a helper that is not simulated. A script can override that with ``QUDES_LAYER_MAP``.
- The chip is ``QUDES_CHIP`` (mm) or the geometry's bounding box plus a margin.
"""
from __future__ import annotations

import math
import re

import klayout.db as kdb
from shapely.geometry import Polygon
from shapely.ops import unary_union

from backend.services.geometry_export import _COORD_DECIMALS, _encode_polygons, compute_ground

UM_TO_MM = 1e-3
DEFAULT_MARGIN_FRAC = 0.1  # chip margin around the geometry, as a fraction of its size
MIN_MARGIN_MM = 0.2  # smallest chip margin around the geometry, in mm

# The defaults Metal's DesignPlanar gives its 'main' chip, in design units (mm).
DEFAULT_CHIP = {'material': 'silicon', 'size_z': -0.75, 'sample_holder_top': 0.89, 'sample_holder_bottom': 1.65}


class LayoutExportError(ValueError):
    """The object cannot be exported as a design. The message is shown to the user."""


# --- layer semantics -------------------------------------------------------

def classify_layer(layer: int, datatype: int, name: str | None, layer_map: dict | None) -> dict:
    """Classify a GDS layer as metal, ground cut-out or helper.

    Without a map entry, only GDS layers 1 to 9 (datatype 0 draw, 1 etch) are metal; map other layers with
    ``QUDES_LAYER_MAP``.

    Parameters
    ----------
    layer, datatype : int
        The GDS layer and datatype.
    name : str or None
        The layer's name, such as 'M1_DRAW'.
    layer_map : dict or None
        ``QUDES_LAYER_MAP``. Keys are ``(layer, datatype)``, ``'layer/datatype'`` or a name. A value of None, False,
        'skip' or 'helper' makes a helper, an int names the design layer, and a dict gives ``layer``, ``subtract`` and
        ``helper``.

    Returns
    -------
    dict
        ``{'layer': int, 'subtract': bool, 'helper': bool, 'name': str}``.
    """
    label = name or f'{layer}/{datatype}'
    for key in ((layer, datatype), f'{layer}/{datatype}', name):
        if key is not None and layer_map and key in layer_map:
            spec = layer_map[key]
            if spec is None or spec is False or (isinstance(spec, str) and spec in ('skip', 'helper')):
                return {'layer': layer, 'subtract': False, 'helper': True, 'name': label}
            if isinstance(spec, int):
                spec = {'layer': spec}
            return {'layer': int(spec.get('layer', layer)), 'subtract': bool(spec.get('subtract', False)),
                    'helper': bool(spec.get('helper', False)), 'name': label}
    upper = (name or '').upper()
    match = re.match(r'M(\d+)_(DRAW|ETCH)$', upper)
    if match:
        return {'layer': int(match.group(1)), 'subtract': match.group(2) == 'ETCH', 'helper': False, 'name': label}
    # Without a map, GDS layers 1 to 9 with datatype 0 (draw) or 1 (etch) are metal. Everything else is a helper.
    if 1 <= layer <= 9 and datatype in (0, 1):
        return {'layer': layer, 'subtract': datatype == 1, 'helper': False, 'name': label}
    return {'layer': layer, 'subtract': False, 'helper': True, 'name': label}


# --- adapters: gdswell / gdsfactory -> (kdb cell, instances) ----------------

def _is_gdswell(obj) -> bool:
    """Whether `obj` is a gdswell Cell."""
    return type(obj).__module__.split('.')[0] == 'gdswell' and hasattr(obj, 'kdb') and hasattr(obj, 'instances')


def _is_gdsfactory(obj) -> bool:
    """Whether `obj` looks like a gdsfactory Component, or a GDS cell adapted to look like one."""
    return hasattr(obj, 'kdb_cell') and hasattr(obj, 'insts')


def is_layout_object(obj) -> bool:
    """Whether `obj` can be exported with :func:`export_layout`."""
    return _is_gdswell(obj) or _is_gdsfactory(obj)


def load_gds(path: str, top: str | None = None, pins: dict | None = None):
    """Load a GDS file's top cell as a layout object.

    This is for scripts that make their layout elsewhere, for example with DeviceLayout.jl, which writes a GDS::

        design = load_gds('chip.gds')

    Parameters
    ----------
    path : str
        The GDS file.
    top : str, optional
        The cell to use. The first top cell is the default.
    pins : dict, optional
        ``{component name: [(pin, x_um, y_um, angle_deg)]}``, since a GDS file cannot carry pins.

    Raises
    ------
    LayoutExportError
        If the file has no top cell.
    """
    layout = kdb.Layout()
    layout.read(str(path))
    cell = layout.cell(top) if top else (layout.top_cells() or [None])[0]
    if cell is None:
        raise LayoutExportError(f'No top cell in {path}')
    return _GdsCell(cell, layout, pins)


def _kdb_cell(obj) -> kdb.Cell:
    """Return the KLayout cell behind a layout object."""
    return obj.kdb if _is_gdswell(obj) else obj.kdb_cell


def _dcplx(trans, dbu: float):
    """Convert a KLayout transformation (DTrans, DCplxTrans, ICplxTrans or Trans) to a DCplxTrans in um."""
    if isinstance(trans, kdb.DCplxTrans):
        return trans
    if isinstance(trans, kdb.DTrans):
        return kdb.DCplxTrans(trans)
    if isinstance(trans, kdb.ICplxTrans):
        return kdb.DCplxTrans(trans.mag, trans.angle, trans.is_mirror(), trans.disp.x * dbu, trans.disp.y * dbu)
    if isinstance(trans, kdb.Trans):
        return kdb.DCplxTrans(1.0, trans.angle * 90, trans.is_mirror(), trans.disp.x * dbu, trans.disp.y * dbu)
    raise LayoutExportError(f'Unsupported instance transformation: {type(trans).__name__}')


def _readable(name: str, cell) -> str:
    """Shorten gdswell's instance name '<function>_<hash>_<hash>_<n>' to '<function>_<n>'."""
    fn = getattr(cell, 'function_name', None)
    tail = name.rsplit('_', 1)[-1]
    return f'{fn}_{tail}' if fn and tail.isdigit() else name


def _gdswell_instances(cell) -> list[dict]:
    """List the top-level instances of a gdswell Cell with their pins and transformations."""
    instances = []
    for inst in cell.instances:
        ports = []
        inst_ports = inst.ports.values() if hasattr(inst.ports, 'values') else inst.ports
        for port in inst_ports:
            xs = port.cross_section
            ports.append(_pin(port.name, port.position, port.angle, _xs_width(xs), _xs_gap(xs)))
        instances.append({'name': _readable(inst.name, inst.cell), 'raw_name': inst.name, 'cell': inst.cell,
                          'kcell': inst.cell.kdb, 'trans': inst.dtrans, 'ports': ports, 'params': {}})
    return instances


def _gdsfactory_instances(comp) -> list[dict]:
    """List the top-level instances of a gdsfactory Component, or of an adapted GDS cell, with their pins."""
    instances = []
    for inst in comp.insts:
        ports = []
        for port in inst.ports:
            if isinstance(port, dict):  # a ready pin from the GDS adapter
                ports.append(port)
                continue
            cx, cy = port.dcenter
            width_um = port.dwidth if hasattr(port, 'dwidth') else port.width * 1e-3
            ports.append(_pin(port.name, (cx, cy), port.orientation, width_um, 0.0))
        instances.append({'name': inst.name, 'cell': inst.cell, 'kcell': inst.cell.kdb_cell,
                          'trans': inst.dcplx_trans, 'ports': ports, 'params': {},
                          'parts': getattr(inst, 'parts', None)})
    return instances


def _xs_sections(xs):
    """Return the layer sections of a gdswell cross-section, or [] when they cannot be read."""
    try:
        return list((xs.evaluate(0.0) if hasattr(xs, 'evaluate') else xs).layer_sections)
    except Exception:
        return []


def _xs_width(xs) -> float:
    """Return the width of the center conductor in um: the narrowest centered section on a drawn (datatype 0) layer."""
    secs = [s for s in _xs_sections(xs) if float(s.offset) == 0.0]
    drawn = [float(s.width) for s in secs if s.layer.as_tuple()[1] == 0] or [float(s.width) for s in secs]
    return min(drawn) if drawn else 0.0


def _xs_gap(xs) -> float:
    """Return the CPW gap in um, (etch width - center width) / 2, or 0 when there is no etch section."""
    secs = [s for s in _xs_sections(xs) if float(s.offset) == 0.0]
    etch = [float(s.width) for s in secs if s.layer.as_tuple()[1] == 1]
    return (max(etch) - _xs_width(xs)) / 2 if etch else 0.0


def _pin(name, position, angle, width_um: float, gap_um: float) -> dict:
    """Build a pin in design units (mm), with `normal` pointing out of the component like Metal's pins."""
    rad = math.radians(float(angle))
    return {
        'name': str(name),
        'middle': [round(float(position[0]) * UM_TO_MM, _COORD_DECIMALS), round(float(position[1]) * UM_TO_MM, _COORD_DECIMALS)],
        'normal': [round(math.cos(rad), 6), round(math.sin(rad), 6)],
        'width': round(float(width_um) * UM_TO_MM, _COORD_DECIMALS),
        'gap': round(float(gap_um) * UM_TO_MM, _COORD_DECIMALS),
    }


# --- geometry --------------------------------------------------------------

def _layer_table(layout: kdb.Layout, layer_map: dict | None) -> list[tuple[int, dict]]:
    """Return ``(layer index, classification)`` for every layer of the layout."""
    table = []
    for idx in layout.layer_indexes():
        info = layout.get_info(idx)
        table.append((idx, classify_layer(info.layer, info.datatype, info.name or None, layer_map)))
    return table


def _polygons_mm(region: kdb.Region, dbu: float) -> list[Polygon]:
    """Convert a KLayout region into valid shapely polygons in mm, merged first."""
    polygons = []
    for kpoly in region.merged().each():
        dpoly = kpoly.to_dtype(dbu)
        hull = [(pt.x * UM_TO_MM, pt.y * UM_TO_MM) for pt in dpoly.each_point_hull()]
        holes = [[(pt.x * UM_TO_MM, pt.y * UM_TO_MM) for pt in dpoly.each_point_hole(i)]
                 for i in range(dpoly.holes())]
        if len(hull) < 3:
            continue
        poly = Polygon(hull, holes)
        if not poly.is_valid:
            poly = poly.buffer(0)
        if not poly.is_empty:
            polygons.extend(poly.geoms if hasattr(poly, 'geoms') else [poly])
    return polygons


def _component_regions(layout: kdb.Layout, kcell: kdb.Cell, layers, trans=None, own_only: bool = False):
    """Return ``{layer index: kdb.Region}`` of `kcell`, moved by `trans` (a DCplxTrans in um).

    Children are flattened in, unless `own_only` limits it to the cell's own shapes. Empty layers are left out.
    """
    dbu = layout.dbu
    regions = {}
    for idx, _spec in layers:
        if own_only:
            region = kdb.Region(kcell.shapes(idx))
        else:
            region = kdb.Region(layout.begin_shapes(kcell, idx))
        if trans is not None and not region.is_empty():
            region = region.transformed(kdb.ICplxTrans(trans, dbu))
        if not region.is_empty():
            regions[idx] = region
    return regions


def _instance_regions(layout: kdb.Layout, inst: dict, layers) -> dict:
    """Return the regions of one instance: its cell's, or for a component made of several cells, the union of its
    parts'."""
    dbu = layout.dbu
    if not inst.get('parts'):
        return _component_regions(layout, inst['kcell'], layers, _dcplx(inst['trans'], dbu))
    merged: dict = {}
    for kcell, trans, own_only in inst['parts']:
        for idx, region in _component_regions(layout, kcell, layers, _dcplx(trans, dbu), own_only).items():
            merged[idx] = merged[idx] + region if idx in merged else region
    return merged


def _chip_from(spec, bounds_mm: list[float] | None) -> dict:
    """Return the one chip, from QUDES_CHIP or from the geometry's bounding box plus a margin, all in mm.

    `spec` may be a dict with ``size_x``, ``size_y`` and optional ``center_x``, ``center_y`` and chip properties, a
    dict with ``size``, or a ``(size_x, size_y)`` pair centered on the geometry.
    """
    info = dict(DEFAULT_CHIP)
    if isinstance(spec, dict):
        info.update({k: v for k, v in spec.items() if k in DEFAULT_CHIP})
        if 'size_x' in spec and 'size_y' in spec:
            cx, cy = float(spec.get('center_x', 0.0)), float(spec.get('center_y', 0.0))
            sx, sy = float(spec['size_x']), float(spec['size_y'])
            return {'name': 'main', 'bounds': [cx - sx / 2, cy - sy / 2, cx + sx / 2, cy + sy / 2], **info}
        spec = spec.get('size')
    if isinstance(spec, (list, tuple)) and len(spec) == 2:
        sx, sy = float(spec[0]), float(spec[1])
        cx, cy = ((bounds_mm[0] + bounds_mm[2]) / 2, (bounds_mm[1] + bounds_mm[3]) / 2) if bounds_mm else (0.0, 0.0)
        return {'name': 'main', 'bounds': [cx - sx / 2, cy - sy / 2, cx + sx / 2, cy + sy / 2], **info}
    if not bounds_mm:
        return {'name': 'main', 'bounds': [-1.0, -1.0, 1.0, 1.0], **info}
    w, h = bounds_mm[2] - bounds_mm[0], bounds_mm[3] - bounds_mm[1]
    mx, my = max(w * DEFAULT_MARGIN_FRAC, MIN_MARGIN_MM), max(h * DEFAULT_MARGIN_FRAC, MIN_MARGIN_MM)
    return {'name': 'main', 'bounds': [bounds_mm[0] - mx, bounds_mm[1] - my, bounds_mm[2] + mx, bounds_mm[3] + my], **info}


def _round(v: float) -> float:
    """Round a coordinate to the design's precision."""
    return round(float(v), _COORD_DECIMALS)


def export_layout(obj, *, chip=None, layer_map: dict | None = None, name: str | None = None,
                  names: dict[str, str] | None = None, etch_bias: float | None = None,
                  foundry: str | None = None, gds_grid_um=None) -> dict:
    """Export a gdswell Cell or gdsfactory Component as design JSON.

    Parameters
    ----------
    obj : gdswell Cell or gdsfactory Component
        The layout to export.
    chip : dict or sequence, optional
        ``QUDES_CHIP``; see :func:`_chip_from`.
    layer_map : dict, optional
        ``QUDES_LAYER_MAP``; see :func:`classify_layer`.
    name : str, optional
        The design name. The top cell's name is the default.
    names : dict, optional
        Maps a top-level instance's own name to the component name to show. Instances mapped to the same name are
        merged into one component, so a route made of several straights and bends is one component.
    etch_bias : float, optional
        The etch bias in micrometers, applied before the ground plane is computed.
    foundry : str, optional
        The foundry the design is made for. It is stored only when given; none named means no foundry.
    gds_grid_um : float or list of float, optional
        ``QUDES_GDS_GRID_UM``, the GDS grid steps in um, coarsest first (gds_grid.py). It is stored only when it is
        not the default 1 nm.

    Returns
    -------
    dict
        The design JSON, in the format of geometry_export.export_design().

    Raises
    ------
    LayoutExportError
        If `obj` is not a layout object.
    """
    if not is_layout_object(obj):
        raise LayoutExportError(f'Not a gdswell Cell or gdsfactory Component: {type(obj).__name__}')
    top = _kdb_cell(obj)
    layout = top.layout()
    dbu = layout.dbu
    layers = _layer_table(layout, layer_map)
    instances = _gdswell_instances(obj) if _is_gdswell(obj) else _gdsfactory_instances(obj)

    # Each part is {'name', 'class', 'module', 'pins', 'regions': {layer index: Region}}.
    parts: list[dict] = []
    own = _component_regions(layout, top, layers, own_only=True)
    top_name = (getattr(obj, 'name', None) or top.name or 'top')
    if own:
        parts.append({'name': top_name, 'class': type(obj).__name__, 'module': type(obj).__module__,
                      'pins': [], 'regions': own})
    seen: dict[str, int] = {}
    merged: dict[str, dict] = {}
    for inst in instances:
        base = str(inst['name'])
        raw = str(inst.get('raw_name', base))
        regions = _instance_regions(layout, inst, layers)
        klass = (getattr(inst['cell'], 'function_name', None) or getattr(inst['cell'], 'name', None)
                 or type(inst['cell']).__name__)
        if names and raw in names:
            shown_name = names[raw]
            part = merged.get(shown_name)
            if part is None:
                part = {'name': shown_name, 'class': klass, 'module': type(inst['cell']).__module__,
                        'pins': [], 'regions': {}}
                merged[shown_name] = part
                parts.append(part)
            part['pins'].extend(inst['ports'])
            for idx, region in regions.items():
                part['regions'][idx] = part['regions'][idx] + region if idx in part['regions'] else region
            continue
        seen[base] = seen.get(base, 0) + 1
        unique = base if seen[base] == 1 else f'{base}_{seen[base]}'
        parts.append({'name': unique, 'class': klass, 'module': type(inst['cell']).__module__,
                      'pins': inst['ports'], 'regions': regions})

    specs = dict(layers)
    shapes: list[dict] = []
    counts: dict[str, int] = {}
    chip_name = 'main'
    all_polys: list[Polygon] = []
    for part in parts:
        for idx, region in part['regions'].items():
            spec = specs[idx]
            polys = _polygons_mm(region, dbu)
            if not polys:
                continue
            geom = unary_union(polys)
            all_polys.append(geom)
            shapes.append({
                'id': len(shapes),
                'component': part['name'],
                'element': spec['name'],
                'kind': 'poly',
                'layer': spec['layer'],
                'chip': chip_name,
                'subtract': spec['subtract'],
                'helper': spec['helper'],
                'polygons': _encode_polygons(geom),
                'lines': [],
            })
            counts[part['name']] = counts.get(part['name'], 0) + 1

    bounds_mm = None
    real = [geom for geom, shape in zip(all_polys, shapes) if not shape['helper']]
    if real:
        minx = min(geom.bounds[0] for geom in real)
        miny = min(geom.bounds[1] for geom in real)
        maxx = max(geom.bounds[2] for geom in real)
        maxy = max(geom.bounds[3] for geom in real)
        bounds_mm = [minx, miny, maxx, maxy]
    chip_info = _chip_from(chip, bounds_mm)
    chip_info['bounds'] = [_round(v) for v in chip_info['bounds']]
    chips = [chip_info]
    from backend.services import etch_bias as etching

    # The bias is given in micrometers, and must be applied before the ground plane is computed.
    etching.apply(shapes, etching.bias_mm(etch_bias))
    ground = compute_ground(chips, shapes)

    components = [{
        'name': p['name'], 'id': i + 1, 'class_name': p['class'], 'module': p['module'],
        'shape_count': counts.get(p['name'], 0), 'options': {}, 'pins': p['pins'],
    } for i, p in enumerate(parts)]
    components.sort(key=lambda c: c['name'].lower())

    extent = [chips[0]['bounds']]
    for s in shapes:
        for poly in s['polygons']:
            xs = [pt[0] for pt in poly[0]]
            ys = [pt[1] for pt in poly[0]]
            extent.append([min(xs), min(ys), max(xs), max(ys)])
    bounds = [min(b[0] for b in extent), min(b[1] for b in extent), max(b[2] for b in extent), max(b[3] for b in extent)]

    out = {
        'design_class': 'GdswellDesign' if _is_gdswell(obj) else 'GdsfactoryDesign',
        'design_name': name or top_name,
        'units': 'mm',
        'bounds': [_round(v) for v in bounds],
        'chips': chips,
        'layers': sorted({s['layer'] for s in shapes}),
        'components': components,
        'shapes': shapes,
        'ground': ground,
        'variables': {},
        **({'foundry': str(foundry)} if foundry else {}),  # only when the design names one; none named means no foundry
    }
    from backend.services import gds_grid

    gds_grid.stamp(out, gds_grid_um)
    return out


class _GdsCell:
    """Adapt a plain KLayout cell so it goes through the same path as a gdsfactory Component.

    DeviceLayout.jl renders each schematic group into a cell ``qudes_group<k>`` whose components are ``<name>_node``
    cells, each nested inside the one it was fused to. Those are looked through. Every ``*_node`` cell directly under
    another one, or under the group, is one component, made of its own shapes and its non-node children, so a
    transmon's island and junction stay part of the transmon.

    Parameters
    ----------
    cell : kdb.Cell
        The top cell.
    layout : kdb.Layout
        Its layout, kept alive here because a KLayout cell does not keep it alive.
    pins : dict, optional
        ``{component name: [(pin, x_um, y_um, angle_deg)]}`` gives the components their pins, which a GDS file cannot
        carry.
    """

    GROUP_PREFIX = 'qudes_group'
    NODE_SUFFIX = '_node'

    def __init__(self, cell: kdb.Cell, layout: kdb.Layout, pins: dict | None = None):
        self._layout = layout
        self.kdb_cell = cell
        self.name = cell.name
        self.insts = []
        self._pins = pins or {}
        for inst in cell.each_inst():
            child = inst.cell
            own_shapes = any(not kdb.Region(child.shapes(i)).is_empty() for i in layout.layer_indexes())
            if child.name.startswith(self.GROUP_PREFIX) and child.child_instances() and not own_shapes:
                for sub in child.each_inst():
                    self._add(sub.cell, inst.dcplx_trans * sub.dcplx_trans)
            else:
                self._add(child, inst.dcplx_trans)

    def _add(self, cell: kdb.Cell, trans: kdb.DCplxTrans) -> None:
        """Add `cell` as an instance, splitting a ``*_node`` cell into its own component and its nested nodes."""
        if not cell.name.endswith(self.NODE_SUFFIX):
            self.insts.append(_GdsInst(cell.name, cell, trans, self._pins))
            return
        parts = [(cell, trans, True)]  # the node's own shapes
        nested = []
        for sub in cell.each_inst():
            t = trans * sub.dcplx_trans
            if sub.cell.name.endswith(self.NODE_SUFFIX):
                nested.append((sub.cell, t))
            else:
                parts.append((sub.cell, t, False))
        name = cell.name[: -len(self.NODE_SUFFIX)]
        self.insts.append(_GdsInst(name, cell, trans, self._pins, parts=parts))
        for child, t in nested:
            self._add(child, t)


class _GdsInst:
    """An instance of :class:`_GdsCell`, shaped like a gdsfactory instance."""

    def __init__(self, name: str, cell: kdb.Cell, trans: kdb.DCplxTrans, pins: dict, parts: list | None = None):
        self.name = name
        self.cell = _GdsCellRef(cell)
        self.dcplx_trans = trans
        self.parts = parts
        self.ports = [_pin(n, (x, y), a, 0.0, 0.0) for n, x, y, a in pins.get(name, [])]


class _GdsCellRef:
    """The cell of a :class:`_GdsInst`, shaped like a gdsfactory cell."""

    def __init__(self, cell: kdb.Cell):
        self.kdb_cell = cell
        self.name = cell.name
