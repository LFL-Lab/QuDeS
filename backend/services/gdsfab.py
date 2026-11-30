"""GDS 4 Fab: edit a GDS or OASIS layout at the layer, shape and cell level, with KLayout's database doing the work.

One layout is open at a time per document id. The API works in micrometers throughout; the layout's database unit
(1 nm by default) is used only inside. Edits happen on the cell the page is looking at, the "active
cell", the way KLayout edits "the cell being edited". The cell's own shapes can be selected, moved and deleted.
Instances of other cells are selected and moved as a whole, and the geometry inside them is drawn for context.

The layout has a GDS grid, as a Design-tab design does (``gds_grid.py``). By default it is the layout's own database
unit, and a save writes the layout as it is. A grid of its own (one unit, or a coarse and a fine step) is applied when
the layout is saved: every coordinate is snapped to the coarse step and the file's database unit becomes the fine one.

Layer metadata (name, color, purpose, material, thickness and free key/value pairs) is not part of a GDS file. It is
kept in a sidecar ``<file>.gds4fab.json`` next to the file, together with the junction circuits drawn and the grid. A
KLayout layer-properties file (``.lyp``) with the names and colors is written on save so KLayout shows the same layer
list.
"""
from __future__ import annotations

import json
import math
import os
import shutil
import threading
import uuid
from fractions import Fraction
from pathlib import Path
from xml.sax.saxutils import escape

import klayout.db as db

from backend.services import gds_grid

SIDECAR = '.gds4fab.json'
BACKUP = '.bak'  # the file a save overwrote: chip.gds -> chip.gds.bak
MAX_HISTORY = 25
MAX_SHAPES = 400_000  # shapes returned for one view; beyond this the view says it was cut
DEFAULT_COLORS = ['#e6194b', '#3cb44b', '#4363d8', '#f58231', '#911eb4', '#42d4f4', '#f032e6', '#bfef45',
                  '#fabed4', '#469990', '#dcbeff', '#9a6324', '#800000', '#aaffc3', '#808000', '#000075']
META_FIELDS = ('name', 'color', 'description', 'purpose', 'material', 'thickness', 'extra')
BOOL_OPS = ('and', 'or', 'xor', 'not', 'size', 'merge')
CORNERS = ('upper-left', 'upper-right', 'lower-left', 'lower-right')

# The GDSII vertex limit. A polygon is split only when it must be; KLayout's own default is 8000.
_GDS2_MAX_VERTICES = 8191
_LAYOUT_SUFFIXES = ('.gds', '.oas', '.gds2', '.oasis')


class GdsError(Exception):
    """A request that cannot be carried out (unknown cell, cyclic instance, bad shape and so on); shown to the user."""


def _key(layer, datatype) -> str:
    """The ``'layer/datatype'`` key of a layer."""
    return f'{int(layer)}/{int(datatype)}'


def _split(key: str) -> tuple[int, int]:
    """A ``'layer/datatype'`` key as two integers; a bare ``'layer'`` has datatype 0."""
    layer, _, datatype = str(key).partition('/')
    return int(layer), int(datatype or 0)


def _polygon_record(poly) -> dict:
    """A circuit record's polygon (dbu): its hull and its holes, so taking the circuit out never fills a hole."""
    return {'hull': [[p.x, p.y] for p in poly.each_point_hull()],
            'holes': [[[p.x, p.y] for p in poly.each_point_hole(i)] for i in range(poly.holes())]}


def _record_polygon(rec) -> db.Polygon:
    """Turn a `_polygon_record` back into a polygon.

    A bare point list is read as a hull.
    """
    if isinstance(rec, dict):
        hull, holes = rec.get('hull') or [], rec.get('holes') or []
    else:
        hull, holes = rec, []
    poly = db.Polygon([db.Point(x, y) for x, y in hull])
    for hole in holes:
        poly.insert_hole([db.Point(x, y) for x, y in hole])
    return poly


def _is_area_shape(shape) -> bool:
    """True for shapes with area: polygons, boxes and paths."""
    return shape.is_polygon() or shape.is_box() or shape.is_path()


class Doc:
    """One open layout with its metadata, junction circuits and undo history.

    Parameters
    ----------
    layout : klayout.db.Layout
        The layout.
    path : Path, optional
        The file it came from, or None for a new layout.
    meta : dict, optional
        Layer metadata by ``'L/D'`` key, from the sidecar.
    circuits : list, optional
        The junction circuits drawn, from the sidecar.
    grid : list, optional
        The GDS grid steps in um, coarsest first, from the sidecar. None keeps the layout's own database unit.
    """

    def __init__(self, layout: db.Layout, path: Path | None = None, meta: dict | None = None,
                 circuits: list | None = None, grid: list | None = None):
        self.id = uuid.uuid4().hex[:8]
        # Requests run in threads, so one at a time works on this layout: a view must not walk the shapes while an
        # edit changes them.
        self.lock = threading.RLock()
        self.layout = layout
        self.path = path
        self.meta: dict[str, dict] = meta or {}  # 'L/D' -> metadata
        self.circuits: list[dict] = list(circuits or [])  # junction circuits drawn (circuit_add), kept in the sidecar
        self.grid: list[float] | None = list(grid) if grid else None  # the GDS grid applied on save (grid_set)
        self.dirty = False
        self.last_save: dict = {}  # what the last save did (save)
        self._undo: list[tuple[db.Layout, dict, list]] = []
        self._redo: list[tuple[db.Layout, dict, list]] = []

    # ------------------------------------------------------------------ helpers
    @property
    def dbu(self) -> float:
        """The layout's database unit in um."""
        return self.layout.dbu

    def cell(self, name: str) -> db.Cell:
        """The cell called `name`, or a GdsError."""
        found = self.layout.cell(name) if name else None
        if found is None:
            raise GdsError(f'There is no cell "{name}".')
        return found

    def _um(self, v: float) -> int:
        """A length or coordinate in um as database units, without grid snapping."""
        return int(round(float(v) / self.dbu))

    def _layer_index(self, key, create: bool = False) -> int | None:
        """The layout's index of a layer, given as ``'L/D'`` or ``(L, D)``.

        A missing layer is created when `create`, and gives None otherwise.
        """
        if isinstance(key, str):
            layer, datatype = _split(key)
        else:
            layer, datatype = key[0], key[1]
        for layer_index in self.layout.layer_indexes():
            info = self.layout.get_info(layer_index)
            if info.layer == layer and info.datatype == datatype:
                return layer_index
        if create:
            return self.layout.layer(layer, datatype)
        return None

    def _existing_layer_index(self, key) -> int:
        """The layout's index of a layer that must exist, or a GdsError."""
        layer_index = self._layer_index(key)
        if layer_index is None:
            raise GdsError(f'There is no layer {key}.')
        return layer_index

    def _check_layer(self, key: str) -> None:
        """Raise a GdsError unless the layer exists in the layout or its metadata."""
        if key not in self.layer_keys():
            raise GdsError(f'There is no layer {key}.')

    def layer_keys(self) -> list[str]:
        """Every layer key, from the layout and from the metadata, sorted by number."""
        infos = (self.layout.get_info(layer_index) for layer_index in self.layout.layer_indexes())
        keys = {_key(info.layer, info.datatype) for info in infos}
        return sorted(keys | set(self.meta), key=_split)

    def _color(self, key: str) -> str:
        """A layer's default color, picked by its position in the layer list."""
        return DEFAULT_COLORS[self.layer_keys().index(key) % len(DEFAULT_COLORS)]

    # ------------------------------------------------------------------ history
    # An undo step is a copy of the layout in memory (Layout.dup), not the layout written to GDS and read back. Besides
    # being faster, this keeps big polygons intact: KLayout's GDS writer splits polygons of more than 8000 corners, so a
    # round trip would change a ground plane's shapes and Undo could not give the original ones back.
    def _snapshot(self) -> tuple:
        """A copy of the layout, metadata and circuits for the history."""
        return self.layout.dup(), json.loads(json.dumps(self.meta)), json.loads(json.dumps(self.circuits))

    def _restore(self, snap: tuple) -> None:
        """Put back a state taken by `_snapshot`."""
        layout, meta, circuits = snap
        self.layout, self.meta, self.circuits = layout, meta, circuits

    def checkpoint(self) -> None:
        """Remember the state before an edit (undo) and forget what could be redone."""
        self._undo.append(self._snapshot())
        del self._undo[:-MAX_HISTORY]
        self._redo.clear()
        self.dirty = True

    def _step(self, back: list[tuple[db.Layout, dict, list]], forth: list[tuple[db.Layout, dict, list]]) -> bool:
        """Go back to the last state of `back`, keeping the present one in `forth`.

        For undo, `back` is the undo list and `forth` the redo list; for redo the other way round. Returns False when
        there is nothing to go back to.
        """
        if not back:
            return False
        forth.append(self._snapshot())
        self._restore(back.pop())
        self.dirty = True
        return True

    def undo(self) -> bool:
        """Undo the last edit; False when there is none."""
        return self._step(self._undo, self._redo)

    def redo(self) -> bool:
        """Redo the last undone edit; False when there is none."""
        return self._step(self._redo, self._undo)

    # ------------------------------------------------------------------ description
    def tree(self) -> list[dict]:
        """Every cell with its children (instance counts) and own shape count, top cells first."""
        cells = []
        for cell in self.layout.each_cell():
            children: dict[str, int] = {}
            for inst in cell.each_inst():
                count = inst.na * inst.nb if inst.is_regular_array() else 1
                children[inst.cell.name] = children.get(inst.cell.name, 0) + count
            shapes = sum(cell.shapes(layer_index).size() for layer_index in self.layout.layer_indexes())
            cells.append({'name': cell.name,
                          'children': [{'name': name, 'count': count} for name, count in sorted(children.items())],
                          'shapes': shapes, 'top': cell.is_top(), 'bbox': self._bbox_um(cell.bbox())})
        cells.sort(key=lambda c: (not c['top'], c['name']))
        return cells

    def _bbox_um(self, b: db.Box) -> list[float] | None:
        """A box as ``[left, bottom, right, top]`` in um, or None when empty."""
        if b.empty():
            return None
        return [b.left * self.dbu, b.bottom * self.dbu, b.right * self.dbu, b.top * self.dbu]

    def layers(self) -> list[dict]:
        """Every layer with its shape count (all cells) and metadata, defaults filled in."""
        entries = []
        for key in self.layer_keys():
            layer_index = self._layer_index(key)
            if layer_index is not None:
                count = sum(cell.shapes(layer_index).size() for cell in self.layout.each_cell())
            else:
                count = 0
            meta = self.meta.get(key, {})
            entries.append({'key': key, 'layer': _split(key)[0], 'datatype': _split(key)[1], 'shapes': count,
                            'name': meta.get('name', ''), 'color': meta.get('color') or self._color(key),
                            'description': meta.get('description', ''), 'purpose': meta.get('purpose', ''),
                            'material': meta.get('material', ''), 'thickness': meta.get('thickness'),
                            'extra': meta.get('extra', {})})
        return entries

    @staticmethod
    def main_first(cells: list) -> list:
        """Top cells with the design first: the largest extent, then by name.

        The order in the file is not used because KLayout does not keep it when it writes one; after a save another
        top cell, maybe an empty one, would be shown.
        """
        def area(c) -> int:
            box = c.bbox()
            if box.empty():
                return 0
            return box.width() * box.height()
        return sorted(cells, key=lambda c: (-area(c), c.name))

    def describe(self) -> dict:
        """The document as the page shows it: file, cells, top cells, layers, history state and circuits."""
        tops = [cell.name for cell in self.main_first(self.layout.top_cells())]
        return {'id': self.id, 'path': str(self.path) if self.path else None, 'dbu': self.dbu,
                'grid_um': self.grid_um(),
                'name': self.path.name if self.path else 'untitled.gds', 'dirty': self.dirty,
                'cells': self.tree(), 'top_cells': tops, 'layers': self.layers(),
                'can_undo': bool(self._undo), 'can_redo': bool(self._redo), 'circuits': self.circuits_in()}

    # ------------------------------------------------------------------ geometry for the canvas
    def view(self, cell_name: str) -> dict:
        """Everything the canvas draws for a cell.

        Returns
        -------
        dict
            ``shapes``, the cell's own shapes by layer key (selectable; ``i`` is the index in the layer's shape list);
            ``context``, the geometry inside child cells (not selectable); ``instances``; the cell's ``bbox``; and
            ``truncated`` when `MAX_SHAPES` was reached.
        """
        cell = self.cell(cell_name)
        own: dict[str, list] = {}
        context: dict[str, list] = {}
        total = 0
        truncated = False
        for layer_index in self.layout.layer_indexes():
            info = self.layout.get_info(layer_index)
            key = _key(info.layer, info.datatype)
            items = []
            for i, shape in enumerate(cell.shapes(layer_index).each()):
                if total >= MAX_SHAPES:
                    truncated = True
                    break
                items.append(self._shape_json(i, shape))
                total += 1
            if items:
                own[key] = items
            context_items = []
            it = cell.begin_shapes_rec(layer_index)
            while not it.at_end():
                if len(it.path()) > 0:
                    if total >= MAX_SHAPES:
                        truncated = True
                        break
                    entry = self._shape_json(-1, it.shape(), it.trans())
                    if entry:
                        context_items.append(entry)
                        total += 1
                it.next()
            if context_items:
                context[key] = context_items
        instances = [self._instance_json(i, inst) for i, inst in enumerate(cell.each_inst())]
        return {'cell': cell_name, 'bbox': self._bbox_um(cell.bbox()), 'shapes': own, 'context': context,
                'instances': instances, 'truncated': truncated}

    def _instance_json(self, i: int, inst) -> dict:
        """An instance for the canvas, in um."""
        d = self.dbu
        if inst.is_regular_array():
            array = {'na': inst.na, 'nb': inst.nb, 'a': [inst.a.x * d, inst.a.y * d], 'b': [inst.b.x * d, inst.b.y * d]}
        else:
            array = None
        return {'i': i, 'cell': inst.cell.name, 'x': inst.trans.disp.x * d, 'y': inst.trans.disp.y * d,
                'rot': inst.trans.angle * 90, 'mirror': inst.trans.is_mirror(), 'array': array,
                'bbox': self._bbox_um(inst.bbox())}

    def _shape_json(self, i: int, shape: db.Shape, trans: db.ICplxTrans | None = None) -> dict | None:
        """A shape for the canvas in um, transformed by `trans`; None for kinds that are not drawn."""
        d = self.dbu
        t = trans or db.ICplxTrans()
        if shape.is_text():
            text = shape.text.transformed(t)
            return {'i': i, 'k': 'text', 'text': text.string, 'x': text.x * d, 'y': text.y * d,
                    'size': (text.size or 0) * d}
        if shape.is_path():
            path = shape.path.transformed(t)
            poly = path.polygon()
            return {'i': i, 'k': 'path', 'width': path.width * d, 'pts': self._pts(path.each_point()),
                    'hull': self._pts(poly.each_point_hull()), 'holes': []}
        if shape.is_box() or shape.is_polygon() or shape.is_simple_polygon():
            poly = shape.polygon.transformed(t)
            holes = [self._pts(poly.each_point_hole(h)) for h in range(poly.holes())]
            return {'i': i, 'k': 'box' if shape.is_box() else 'polygon', 'hull': self._pts(poly.each_point_hull()),
                    'holes': holes}
        return None

    def _pts(self, points) -> list[list[float]]:
        """Database points as ``[[x, y], ...]`` in um."""
        return [[p.x * self.dbu, p.y * self.dbu] for p in points]

    # ------------------------------------------------------------------ layers
    def layer_add(self, layer: int, datatype: int, name: str = '', color: str | None = None) -> str:
        """Add an empty layer with a name and, optionally, a color. Returns its key."""
        key = _key(layer, datatype)
        if key in self.layer_keys():
            raise GdsError(f'Layer {key} already exists.')
        self.checkpoint()
        self._layer_index(key, create=True)
        meta = {'name': name or ''}
        if color:
            meta['color'] = color
        self.meta[key] = meta
        return key

    def layer_delete(self, key: str) -> int:
        """Remove a layer and every shape on it in all cells; returns how many shapes went."""
        key = _key(*_split(key))
        self._check_layer(key)
        self.checkpoint()
        layer_index = self._layer_index(key)
        removed = 0
        if layer_index is not None:
            removed = sum(cell.shapes(layer_index).size() for cell in self.layout.each_cell())
            self.layout.delete_layer(layer_index)
        self.meta.pop(key, None)
        return removed

    def layer_meta(self, key: str, **fields) -> dict:
        """Update a layer's metadata with the given `META_FIELDS`; None values are left out. Returns the metadata.

        Raises
        ------
        GdsError
            The layer does not exist, a field is unknown, ``extra`` is not a dict or ``thickness`` is not a number.
        """
        key = _key(*_split(key))
        self._check_layer(key)
        unknown = set(fields) - set(META_FIELDS)
        if unknown:
            raise GdsError(f'Unknown layer metadata: {", ".join(sorted(unknown))}.')
        if 'extra' in fields and not isinstance(fields['extra'], dict):
            raise GdsError('Extra metadata must be key/value pairs.')
        if 'thickness' in fields and fields['thickness'] not in (None, ''):
            try:
                fields['thickness'] = float(fields['thickness'])
            except (TypeError, ValueError) as exc:
                raise GdsError('Thickness must be a number (um).') from exc
        self.checkpoint()
        meta = self.meta.setdefault(key, {})
        meta.update({name: value for name, value in fields.items() if value is not None})
        return meta

    def layer_renumber(self, key: str, layer: int, datatype: int) -> str:
        """Move a layer to another layer/datatype number; its shapes and metadata come along. Returns the new key."""
        old, new = _key(*_split(key)), _key(layer, datatype)
        self._check_layer(old)
        if new in self.layer_keys() and new != old:
            raise GdsError(f'Layer {new} already exists.')
        self.checkpoint()
        layer_index = self._layer_index(old)
        if layer_index is not None:
            self.layout.set_info(layer_index, db.LayerInfo(int(layer), int(datatype)))
        if old in self.meta:
            self.meta[new] = self.meta.pop(old)
        return new

    # ------------------------------------------------------------------ selection helpers
    def _shapes_of(self, cell: db.Cell, items: list[dict]) -> tuple[list[tuple[int, db.Shape]], list[db.Instance]]:
        """Resolve ``[{layer: 'L/D', i}]`` and ``[{inst: i}]`` to shape and instance objects, before anything changes."""
        shapes, insts = [], []
        by_layer: dict[int, list[db.Shape]] = {}
        all_insts = list(cell.each_inst())
        for item in items:
            if 'inst' in item:
                if not 0 <= int(item['inst']) < len(all_insts):
                    raise GdsError('That instance no longer exists.')
                insts.append(all_insts[int(item['inst'])])
                continue
            layer_index = self._existing_layer_index(item.get('layer'))
            layer_shapes = by_layer.setdefault(layer_index, list(cell.shapes(layer_index).each()))
            if not 0 <= int(item['i']) < len(layer_shapes):
                raise GdsError('That shape no longer exists.')
            shapes.append((layer_index, layer_shapes[int(item['i'])]))
        return shapes, insts

    def delete(self, cell_name: str, items: list[dict]) -> int:
        """Delete the selected shapes and instances of a cell; returns how many went."""
        cell = self.cell(cell_name)
        shapes, insts = self._shapes_of(cell, items)
        if not shapes and not insts:
            return 0
        self.checkpoint()
        for layer_index, shape in shapes:
            cell.shapes(layer_index).erase(shape)
        for inst in insts:
            cell.erase(inst)
        return len(shapes) + len(insts)

    def transform(self, cell_name: str, items: list[dict], dx: float = 0, dy: float = 0, rot: int = 0,
                  mirror: bool = False, copy: bool = False) -> int:
        """Move, rotate (multiples of 90 degrees) or mirror (about the vertical axis) the selection.

        Rotation and mirroring turn about the center of the selection's bounding box, taken on the layout's database
        grid. With `copy` the originals stay and transformed copies are added.
        Returns how many shapes and instances were transformed.
        """
        cell = self.cell(cell_name)
        if int(rot) % 90:
            raise GdsError('Rotation must be a multiple of 90 degrees.')
        shapes, insts = self._shapes_of(cell, items)
        if not shapes and not insts:
            return 0
        box = db.Box()
        for _layer_index, shape in shapes:
            box += shape.bbox()
        for inst in insts:
            box += inst.bbox()
        cx, cy = box.center().x, box.center().y
        # KLayout's mirror flag mirrors at the x axis (up-down) and then rotates, so mirroring about the vertical axis
        # first is a mirror flag with a half turn added.
        quarter_turns = int(rot) // 90 + (2 if mirror else 0)
        turn = db.Trans(quarter_turns % 4, bool(mirror), 0, 0)
        about = db.Trans(cx, cy) * turn * db.Trans(-cx, -cy)
        trans = db.Trans(self._um(dx), self._um(dy)) * about
        self.checkpoint()
        for layer_index, shape in shapes:
            if copy:
                cell.shapes(layer_index).insert(shape, trans)
            else:
                cell.shapes(layer_index).transform(shape, trans)
        for inst in insts:
            if copy:
                cell.insert(inst.cell_inst.transformed(trans))
            else:
                cell.transform(inst, trans)
        return len(shapes) + len(insts)

    # ------------------------------------------------------------------ drawing
    @staticmethod
    def _check_drawing(kind: str, pts: list, width: float, text: str) -> None:
        """Raise a GdsError when a shape of `kind` cannot be drawn from these points."""
        if kind == 'text':
            if not text or len(pts) < 1:
                raise GdsError('A text needs its string and a position.')
        elif kind == 'box':
            if len(pts) != 2 or pts[0][0] == pts[1][0] or pts[0][1] == pts[1][1]:
                raise GdsError('A rectangle needs two opposite corners that differ in x and in y.')
        elif kind == 'polygon':
            if len(pts) < 3:
                raise GdsError('A polygon needs at least 3 points.')
        elif kind == 'path':
            if len(pts) < 2 or float(width) <= 0:
                raise GdsError('A path needs at least 2 points and a width above 0.')
        else:
            raise GdsError(f'Unknown shape kind "{kind}".')

    def draw(self, cell_name: str, layer_key: str, kind: str, pts: list[list[float]] | None = None, width: float = 0,
             text: str = '', size: float = 1.0) -> None:
        """Draw a box, polygon, path or text into a cell (points and width in um)."""
        cell = self.cell(cell_name)
        key = _key(*_split(layer_key))
        pts = pts or []
        self._check_drawing(kind, pts, width, text)
        self.checkpoint()
        layer_index = self._layer_index(key, create=True)
        if key not in self.meta:
            self.meta[key] = {}
        points = [db.Point(self._um(x), self._um(y)) for x, y in pts]
        shapes = cell.shapes(layer_index)
        if kind == 'box':
            xs = [p.x for p in points]
            ys = [p.y for p in points]
            shapes.insert(db.Box(min(xs), min(ys), max(xs), max(ys)))
        elif kind == 'polygon':
            shapes.insert(db.Polygon(points))
        elif kind == 'path':
            shapes.insert(db.Path(points, self._um(width)))
        else:
            shapes.insert(db.Text(text, db.Trans(points[0].x, points[0].y), self._um(size) if size else 0, 0))

    # ------------------------------------------------------------------ booleans
    def boolean(self, cell_name: str, a: str, b: str | None, op: str, target: str, amount: float = 0.0,
                replace: bool = True) -> int:
        """Draw ``target = A <op> B`` into the cell, over the whole hierarchy below it.

        Parameters
        ----------
        cell_name : str
            The cell.
        a, b : str
            Layer keys of the operands; `b` is needed for 'and', 'or', 'xor' and 'not'.
        op : str
            One of `BOOL_OPS`. 'size' grows A by `amount` um (shrinks it below 0); 'merge' unions A's touching shapes.
        target : str
            Layer key of the result, created if needed. It may be A or B.
        amount : float
            The 'size' distance in um.
        replace : bool
            Empty the target layer in this cell first, rather than adding to it.

        Returns
        -------
        int
            The number of result polygons.
        """
        if op not in BOOL_OPS:
            raise GdsError(f'Unknown operation "{op}"; use one of {", ".join(BOOL_OPS)}.')
        cell = self.cell(cell_name)
        layer_a = self._existing_layer_index(a)
        region_a = db.Region(cell.begin_shapes_rec(layer_a)).merged()
        if op in ('and', 'or', 'xor', 'not'):
            layer_b = self._layer_index(b) if b else None
            if layer_b is None:
                raise GdsError(f'Operation "{op}" needs a second layer that exists.')
            region_b = db.Region(cell.begin_shapes_rec(layer_b)).merged()
            if op == 'and':
                result = region_a & region_b
            elif op == 'or':
                result = region_a | region_b
            elif op == 'xor':
                result = region_a ^ region_b
            else:
                result = region_a - region_b
        elif op == 'size':
            result = region_a.sized(self._um(amount))
        else:
            result = region_a
        self.checkpoint()
        key = _key(*_split(target))
        target_index = self._layer_index(key, create=True)
        self.meta.setdefault(key, {})
        # The inputs were read above, before the target is emptied, so the target may also be A or B.
        if replace:
            cell.shapes(target_index).clear()
        cell.shapes(target_index).insert(result)
        return result.count()

    # ------------------------------------------------------------------ chip corner cut-out
    def corner_cutout(self, cell_name: str, reference: str, layers: list[str], width: float | None = None,
                      height: float | None = None, corner: str | None = None) -> int:
        """Cut a `width` by `height` um rectangle out of `layers` at a corner of the chip edge.

        The chip edge is the bounding box of the `reference` layer, and `corner` (one of CORNERS) says which corner.
        A corner a deck keeps free of metal is an example. Each layer that loses metal is flattened into this cell,
        with what lies below the cell moved up, and has the corner removed. Returns how many layers lost metal.
        """
        if corner is None:
            raise GdsError(f'The cut-out needs a corner: one of {", ".join(CORNERS)}.')
        if corner not in CORNERS:
            raise GdsError(f'Unknown corner "{corner}"; use one of {", ".join(CORNERS)}.')
        if width is None or height is None or not (float(width) > 0 and float(height) > 0):
            raise GdsError('The cut-out needs a width and a height above 0.')
        cell = self.cell(cell_name)
        reference_index = self._existing_layer_index(reference)
        edge = db.Region(cell.begin_shapes_rec(reference_index))
        if edge.is_empty():
            raise GdsError(f'There is nothing on {reference} in {cell_name}: draw the chip edge first.')
        bbox = edge.bbox()
        w, h = self._um(width), self._um(height)
        left = bbox.left if corner.endswith('left') else bbox.right - w
        bottom = bbox.top - h if corner.startswith('upper') else bbox.bottom
        zone = db.Region(db.Box(left, bottom, left + w, bottom + h))
        plan = []
        for key in layers:
            layer_index = self._existing_layer_index(key)
            flat = db.Region(cell.begin_shapes_rec(layer_index)).merged()
            if not (flat & zone).is_empty():
                plan.append((layer_index, flat - zone))
        if not plan:
            return 0
        below = [cell] + [self.layout.cell(cell_index) for cell_index in cell.called_cells()]
        inside = {c.cell_index() for c in below}
        for lower in below[1:]:
            if any(parent not in inside for parent in lower.each_parent_cell()):
                raise GdsError(f'{lower.name} is also placed by a cell outside {cell_name}, so cutting the corner '
                               'would remove its shapes there too: flatten or copy it first.')
        self.checkpoint()
        for layer_index, result in plan:
            for lower in below:
                lower.shapes(layer_index).clear()
            cell.shapes(layer_index).insert(result)
        return len(plan)

    def _shapely_of(self, region: db.Region):
        """A KLayout region as one shapely geometry in um, holes kept."""
        from shapely.geometry import Polygon
        from shapely.ops import unary_union

        d = self.dbu
        polys = []
        for poly in region.each():
            hull = [(p.x * d, p.y * d) for p in poly.each_point_hull()]
            holes = [[(p.x * d, p.y * d) for p in poly.each_point_hole(i)] for i in range(poly.holes())]
            polys.append(Polygon(hull, holes))
        return unary_union(polys)

    def _region_of(self, geoms) -> db.Region:
        """Shapely polygons (um) as a KLayout region on this layout's grid."""
        region = db.Region()
        for geom in geoms:
            for part in getattr(geom, 'geoms', [geom]):
                if part.is_empty:
                    continue
                poly = db.DPolygon([db.DPoint(x, y) for x, y in list(part.exterior.coords)[:-1]])
                for ring in part.interiors:
                    poly.insert_hole([db.DPoint(x, y) for x, y in list(ring.coords)[:-1]])
                region.insert(poly.to_itype(self.dbu))
        return region

    # ------------------------------------------------------------------ junction circuits (services/jj_circuit.py)
    # A junction circuit (pads on metal edges, wires, junctions on the wires) is drawn into the layout as polygons: the
    # cut-outs out of the base metal, the junction metal on its layer and the device on its own. What was drawn is kept
    # in the sidecar (self.circuits): its spec, its settings, exactly which polygons it added and which metal its
    # cut-outs took. That way it can be edited again or removed later, also after the file was saved and reopened.
    def _metal_around(self, cell, mi, x: float, y: float, metal: str):
        """The merged metal of layer index `mi` within the junction search distance of (x, y), as shapely (um)."""
        from backend.services import jj_circuit as jc

        reach = self._um(jc.SEARCH_UM)
        cx, cy = self._um(x), self._um(y)
        window = db.Region(db.Box(cx - reach, cy - reach, cx + reach, cy + reach))
        around = db.Region(cell.begin_shapes_rec(mi)).merged() & window
        if around.is_empty():
            raise GdsError(f'There is no metal on {metal} within {jc.SEARCH_UM:g} um of the click.')
        return self._shapely_of(around)

    def _poly_json(self, region: db.Region) -> list:
        """A region's polygons as ``[{hull, holes}]`` in um."""
        d = self.dbu
        return [{'hull': [[p.x * d, p.y * d] for p in poly.each_point_hull()],
                 'holes': [[[p.x * d, p.y * d] for p in poly.each_point_hole(i)] for i in range(poly.holes())]}
                for poly in region.each()]

    def circuit_shapes(self, spec: dict) -> dict:
        """What a circuit draws, for the canvas to show before it is added. Nothing changes.

        Returns ``{'metal': [{hull, holes}], 'device': [...], 'cut': [...]}`` in um.
        """
        from backend.services import jj_circuit as jc

        try:
            fab = jc.fab(spec)
        except jc.CircuitError as exc:
            raise GdsError(str(exc)) from exc
        return {'metal': self._poly_json(self._region_of(list(fab['metal'].values())).merged()),
                'device': self._poly_json(self._region_of(list(fab['device'].values()))),
                'cut': self._poly_json(self._region_of(fab['cut']))}

    def junction_preview(self, cell_name: str, metal: str, x: float, y: float, angle: float = 0.0,
                         template: str = 'single', settings: dict | None = None) -> dict:
        """Place a template at the click (x, y) in a gap of `metal`, pointing `angle` from the island. Nothing changes.

        Returns the `jj_circuit.fit` result (its spec, the settings used with the gap or ground edges found, origin
        and angle) plus ``template`` and its ``shapes``.
        """
        from backend.services import jj_circuit as jc

        cell = self.cell(cell_name)
        metal_index = self._existing_layer_index(metal)
        try:
            placed = jc.fit(template, self._metal_around(cell, metal_index, x, y, metal), float(x), float(y),
                            float(angle), settings)
        except jc.CircuitError as exc:
            raise GdsError(str(exc)) from exc
        return {**placed, 'template': template, 'shapes': self.circuit_shapes(placed['spec'])}

    def _circuit_remove(self, cell, record: dict) -> int:
        """Take a circuit's polygons out again and give back the metal its cut-outs took.

        Returns how many of its polygons were found; one edited by hand since is left as it is.
        """
        found = 0
        for key, polys in (record.get('added') or {}).items():
            layer_index = self._layer_index(key)
            if layer_index is None:
                continue
            # Match by where the shapes are, not point by point: KLayout and a GDS round trip may start a polygon at
            # another corner or drop a point on a straight edge. A shape wholly inside what the circuit drew is the
            # circuit's.
            drawn = db.Region()
            for rec in polys:
                drawn.insert(_record_polygon(rec))
            drawn.merge()
            shapes = cell.shapes(layer_index)
            gone = [shape for shape in shapes.each()
                    if _is_area_shape(shape) and (db.Region(shape.polygon) - drawn).is_empty()]
            for shape in gone:
                shapes.erase(shape)
            found += len(gone)
        if record.get('removed'):
            metal_index = self._layer_index(record['metal'], create=True)
            back = db.Region()
            for rec in record['removed']:
                back.insert(_record_polygon(rec))
            cell.shapes(metal_index).insert(back)
        return found

    def _cut_metal(self, cell, metal_index: int, cut: db.Region) -> db.Region:
        """Cut `cut` out of the cell's own shapes on the metal layer; returns the metal that was taken."""
        metal_shapes = cell.shapes(metal_index)
        hit = [shape for shape in metal_shapes.each()
               if _is_area_shape(shape) and not (db.Region(shape.polygon) & cut).is_empty()]
        kept = db.Region()
        for shape in hit:
            kept.insert(shape.polygon)
            metal_shapes.erase(shape)
        removed = (kept & cut).merged()
        metal_shapes.insert(kept - cut)
        return removed

    def circuit_add(self, cell_name: str, metal: str, spec: dict, jj_layer: str = '11/0',
                    device_layer: str | None = '12/0', template: str = 'custom', settings: dict | None = None,
                    replace: str | None = None, name: str = '', place: dict | None = None) -> dict:
        """Draw a junction circuit into the cell.

        Parameters
        ----------
        cell_name : str
            The cell. The metal the cut-outs touch must be this cell's own.
        metal : str
            Layer key of the base metal the cut-outs come out of.
        spec : dict
            The circuit spec in the layout's frame (um).
        jj_layer, device_layer : str
            Layer keys of the junction metal and of the device; `device_layer` None draws no device.
        template : str
            The template the spec came from, kept for later edits.
        settings : dict, optional
            The template settings, kept for later edits.
        replace : str, optional
            Id of a circuit drawn before, taken out first in the same undo step.
        name : str
            The circuit's name; defaults to the replaced circuit's name or the new id.
        place : dict, optional
            ``{x, y, angle}`` where the template was placed (the click), kept so its settings can be changed later.

        Returns
        -------
        dict
            ``{id, shapes}``, the circuit's id and the number of polygons drawn.

        Raises
        ------
        GdsError
            A junction layer is the base metal, the circuit to replace is unknown, the spec cannot be drawn, or the
            metal under the cut-outs is inside a placed cell.
        """
        from backend.services import jj_circuit as jc

        cell = self.cell(cell_name)
        metal_index = self._existing_layer_index(metal)
        metal = _key(*_split(metal))
        if (metal == _key(*_split(jj_layer))) or (device_layer and metal == _key(*_split(device_layer))):
            raise GdsError('The junction layers must not be the base metal layer.')
        old = None
        if replace:
            old = next((c for c in self.circuits if c['id'] == replace), None)
            if old is None:
                raise GdsError(f'There is no junction {replace} to replace.')
        try:
            normalized = jc.normalize(spec)
            fab = jc.fab(normalized)
        except jc.CircuitError as exc:
            raise GdsError(str(exc)) from exc
        cut = self._region_of(fab['cut']).merged()
        before = (self.dirty, list(self._redo))  # a refused add leaves the history as it was
        self.checkpoint()
        if old is not None:
            self._circuit_remove(self.cell(old['cell']), old)
            self.circuits = [c for c in self.circuits if c['id'] != replace]
        removed = db.Region()
        if not cut.is_empty():
            own = db.Region(cell.shapes(metal_index))
            below = (db.Region(cell.begin_shapes_rec(metal_index)) & cut).merged()
            if not below.xor((own & cut).merged()).is_empty():
                self._restore(self._undo.pop())
                self.dirty, self._redo = before
                raise GdsError(f'The metal where the junction\'s cut-outs go is inside a cell placed in {cell_name}: '
                               'flatten that instance first, then add the junction.')
            removed = self._cut_metal(cell, metal_index, cut)
        added: dict[str, list] = {}
        count = 0
        for key, geoms, meta in ((jj_layer, fab['metal'].values(), {'name': 'junction'}),
                                 (device_layer, fab['device'].values(), {'name': 'junction_device', 'purpose': 'device'})):
            if not key:
                continue
            key = _key(*_split(key))
            layer_index = self._layer_index(key, create=True)
            if key not in self.meta:
                self.meta[key] = dict(meta)
            region = self._region_of(list(geoms))
            cell.shapes(layer_index).insert(region)
            added[key] = [_polygon_record(poly) for poly in region.each()]
            count += region.count()
        circuit_id = replace or f'jj{uuid.uuid4().hex[:6]}'
        previous = old or {}
        self.circuits.append({
            'id': circuit_id, 'name': name or previous.get('name') or circuit_id, 'cell': cell_name, 'metal': metal,
            'jj_layer': _key(*_split(jj_layer)), 'device_layer': _key(*_split(device_layer)) if device_layer else None,
            'template': template, 'settings': settings or {}, 'spec': normalized, 'added': added,
            'place': place if place is not None else previous.get('place'),
            'removed': [_polygon_record(poly) for poly in removed.each()],
            'bbox': self._bbox_um(self._region_of(list(fab['metal'].values())).bbox()),
        })
        return {'id': circuit_id, 'shapes': count}

    def circuit_delete(self, circuit_id: str) -> dict:
        """Take a drawn junction circuit out of the layout again, giving back the metal where its cut-outs were.

        Returns ``{found}``, how many of its polygons were still there.
        """
        old = next((c for c in self.circuits if c['id'] == circuit_id), None)
        if old is None:
            raise GdsError(f'There is no junction {circuit_id}.')
        self.checkpoint()
        found = self._circuit_remove(self.cell(old['cell']), old)
        self.circuits = [c for c in self.circuits if c['id'] != circuit_id]
        return {'found': found}

    def junction_add(self, cell_name: str, metal: str, x: float, y: float, angle: float = 0.0, jj_layer: str = '11/0',
                     device_layer: str | None = '12/0', params: dict | None = None, template: str | None = None,
                     settings: dict | None = None) -> dict:
        """Place a junction template at the click and draw it at once (`junction_preview`, then `circuit_add`).

        `params` is also accepted in place of `kind` and `settings`, ``{'kind': 'single' | 'squid', ...the template's settings}``.
        Returns ``{id, shapes, metal_gap, origin}``.
        """
        if params is not None:
            params = dict(params)
            template = template or params.pop('kind', 'single')
            settings = {**params, **(settings or {})}
        template = template or 'single'
        preview = self.junction_preview(cell_name, metal, x, y, angle, template, settings)
        added = self.circuit_add(cell_name, metal, preview['spec'], jj_layer, device_layer, template,
                                 preview['settings'], place={'x': float(x), 'y': float(y), 'angle': float(angle)})
        return {**added, 'metal_gap': preview['settings'].get('metal_gap'),
                'origin': [round(v, 6) for v in preview['origin']]}

    def circuits_in(self, cell_name: str | None = None) -> list[dict]:
        """The junction circuits drawn, in one cell or all, without their polygons: what the page lists."""
        keys = ('id', 'name', 'cell', 'metal', 'jj_layer', 'device_layer', 'template', 'settings', 'spec', 'bbox',
                'place')
        return [{key: c.get(key) for key in keys} for c in self.circuits if cell_name is None or c['cell'] == cell_name]

    # ------------------------------------------------------------------ cells and instances
    def cell_add(self, name: str) -> str:
        """Create an empty cell; returns its name."""
        name = (name or '').strip()
        if not name:
            raise GdsError('A cell needs a name.')
        if self.layout.cell(name) is not None:
            raise GdsError(f'A cell named "{name}" already exists.')
        self.checkpoint()
        self.layout.create_cell(name)
        return name

    def cell_rename(self, name: str, new: str) -> str:
        """Rename a cell; returns the new name."""
        new = (new or '').strip()
        cell = self.cell(name)
        if not new:
            raise GdsError('A cell needs a name.')
        if new != name and self.layout.cell(new) is not None:
            raise GdsError(f'A cell named "{new}" already exists.')
        self.checkpoint()
        cell.name = new
        return new

    def cell_delete(self, name: str) -> None:
        """Delete a cell; its instances, and the cells only it used, go with it, like KLayout's "delete cell"."""
        cell = self.cell(name)
        if len(list(self.layout.each_cell())) == 1:
            raise GdsError('The last cell cannot be deleted.')
        self.checkpoint()
        self.layout.delete_cell(cell.cell_index())

    def instance_add(self, cell_name: str, child: str, x: float = 0, y: float = 0, rot: int = 0, mirror: bool = False,
                     na: int = 1, nb: int = 1, dx: float = 0, dy: float = 0) -> None:
        """Place `child` in a cell at (x, y) um, rotated and mirrored, as an `na` by `nb` array with pitch (dx, dy) um.

        Raises
        ------
        GdsError
            The rotation is not a multiple of 90 degrees, or the placement would make the hierarchy a loop.
        """
        cell, child_cell = self.cell(cell_name), self.cell(child)
        if int(rot) % 90:
            raise GdsError('Rotation must be a multiple of 90 degrees.')
        if child_cell.cell_index() == cell.cell_index() or cell.cell_index() in child_cell.called_cells():
            raise GdsError(f'"{child}" contains "{cell_name}": placing it there would make the hierarchy a loop.')
        self.checkpoint()
        trans = db.Trans(int(rot) // 90 % 4, bool(mirror), self._um(x), self._um(y))
        if int(na) > 1 or int(nb) > 1:
            cell.insert(db.CellInstArray(child_cell.cell_index(), trans, db.Vector(self._um(dx), 0),
                                         db.Vector(0, self._um(dy)), max(1, int(na)), max(1, int(nb))))
        else:
            cell.insert(db.CellInstArray(child_cell.cell_index(), trans))

    def flatten(self, cell_name: str, items: list[dict]) -> int:
        """Replace the selected instances by their contents, all levels below them. Returns how many were flattened."""
        cell = self.cell(cell_name)
        _shapes, insts = self._shapes_of(cell, items)
        if not insts:
            raise GdsError('Select at least one instance to flatten.')
        self.checkpoint()
        wanted = [i for i, inst in enumerate(cell.each_inst()) if any(inst == selected for selected in insts)]
        # Last first: flattening one instance renumbers the ones after it.
        for index in sorted(wanted, reverse=True):
            list(cell.each_inst())[index].flatten()
        return len(wanted)

    # ------------------------------------------------------------------ the GDS grid
    def grid_um(self) -> list[float]:
        """The grid steps a save writes on, um, coarsest first: the grid set, else the layout's database unit."""
        return list(self.grid) if self.grid else [self.dbu]

    def grid_set(self, grid_um=None) -> list[float]:
        """Set the GDS grid a save applies (one unit, or a coarse and a fine step, um). None or [] clears it.

        Returns the grid steps now in use. The layout itself changes only when it is saved.

        Raises
        ------
        GdsError
            When the grid is not valid (gds_grid.validate), or its fine step and the layout's database unit are not
            whole multiples one of the other.
        """
        if not grid_um:
            self.grid = None
            self.dirty = True
            return self.grid_um()
        try:
            steps = list(gds_grid.validate(grid_um))
        except gds_grid.GridError as exc:
            raise GdsError(str(exc)) from None
        self._scale(steps[-1])  # checks the fine step against the database unit
        self.grid = steps
        self.dirty = True
        return self.grid_um()

    def _scale(self, fine_um: float) -> Fraction:
        """The factor from database units to `fine_um` units: n or 1/n. A GdsError when it is neither."""
        exact = self.dbu / fine_um
        whole = round(exact) if exact >= 1 else round(1 / exact)
        ratio = Fraction(whole) if exact >= 1 else Fraction(1, whole)
        if whole < 1 or abs(float(ratio) - exact) > 1e-9 * exact:
            raise GdsError(f'The fine grid step ({fine_um:g} um) and the database unit ({self.dbu:g} um) must be a '
                           'whole multiple of the other, like 0.5 and 1 or 5 and 1.')
        return ratio

    def _on_grid(self) -> db.Layout:
        """The layout as a save writes it: snapped to the coarse step, on the fine step as its database unit.

        The whole hierarchy is scaled at once (KLayout's scale_and_snap), so a cell placed twice is scaled once and gets
        a variant only where its placements snap differently.
        """
        steps = self.grid_um()
        if len(steps) == 1 and math.isclose(steps[0], self.dbu, rel_tol=1e-9):
            return self.layout
        fine = steps[-1]
        ratio = self._scale(fine)
        out = self.layout.dup()
        tops = list(out.top_cells())
        if tops:
            holder = out.create_cell('__qudes_grid')
            for top in tops:
                holder.insert(db.CellInstArray(top.cell_index(), db.Trans()))
            out.scale_and_snap(holder, round(steps[0] / fine), ratio.numerator, ratio.denominator)
            out.delete_cell(holder.cell_index())
        out.dbu = fine
        return out

    # ------------------------------------------------------------------ files
    def save(self, path: str | Path | None = None) -> Path:
        """Write the layout to `path`, or to the file it came from when None. Returns the file written.

        Notes
        -----
        Saving an unchanged layout over its own file writes nothing. A stray Save must not rewrite a file, because
        KLayout writes the cells in its own order and another top cell could come first. A file that is overwritten is
        first kept as ``<file>.bak`` (its sidecar too), and the new file replaces it only once it is completely
        written. ``last_save`` says which happened. The GDS grid is applied first (`_on_grid`), and the open layout
        becomes the one written.
        """
        target = Path(path) if path else self.path
        if target is None:
            raise GdsError('Choose a file name first.')
        if target.suffix.lower() not in _LAYOUT_SUFFIXES:
            target = target.with_suffix('.gds')
        if not self.dirty and self.path is not None and target.is_file() and _same_file(target, self.path):
            self.last_save = {'unchanged': True, 'backup': None}
            return target
        target.parent.mkdir(parents=True, exist_ok=True)
        options = db.SaveLayoutOptions()
        options.gds2_max_vertex_count = _GDS2_MAX_VERTICES
        partial = target.with_name(f'{target.stem}.saving{target.suffix}')  # KLayout picks the format by the extension
        written = self._on_grid()
        try:
            written.write(str(partial), options)
        except Exception as exc:
            partial.unlink(missing_ok=True)
            raise GdsError(f'{target.name} could not be written: {exc}') from exc
        side = _sidecar(target)
        backup = None
        if target.is_file():
            backup = target.with_name(target.name + BACKUP)
            shutil.copy2(target, backup)
            if side.is_file():
                shutil.copy2(side, side.with_name(side.name + BACKUP))
        os.replace(partial, target)
        self.layout = written
        sidecar_data = {'version': 1, 'layers': self.meta, 'circuits': self.circuits,
                        **({gds_grid.KEY: self.grid} if self.grid else {})}
        side.write_text(json.dumps(sidecar_data, indent=2), encoding='utf-8')
        target.with_suffix('.lyp').write_text(self._lyp(), encoding='utf-8')
        self.path, self.dirty = target, False
        self.last_save = {'unchanged': False, 'backup': str(backup) if backup else None}
        return target

    def _lyp(self) -> str:
        """The KLayout layer-properties file (.lyp) with the layers' names and colors."""
        rows = []
        for entry in self.layers():
            color = entry['color']
            name = entry['name'] or entry['key']
            rows.append(f'<properties><frame-color>{color}</frame-color><fill-color>{color}</fill-color>'
                        f'<visible>true</visible><transparent>false</transparent><width/><marked>false</marked>'
                        f'<animation>0</animation><name>{escape(name)}</name>'
                        f'<source>{entry["layer"]}/{entry["datatype"]}@*</source></properties>')
        return ('<?xml version="1.0" encoding="utf-8"?>\n<layer-properties>\n' + '\n'.join(rows)
                + '\n</layer-properties>\n')


def _same_file(a: Path, b: Path) -> bool:
    """True when both paths resolve to the same file; False when either cannot be resolved."""
    try:
        return a.resolve() == b.resolve()
    except OSError:
        return False


def _sidecar(gds_path: Path) -> Path:
    """The metadata sidecar next to a layout file: chip.gds -> chip.gds.gds4fab.json."""
    return gds_path.with_name(gds_path.name + SIDECAR)


# ---------------------------------------------------------------------- documents
_docs: dict[str, Doc] = {}
_lock = threading.RLock()


def new(name: str = 'TOP', dbu: float = 0.001) -> Doc:
    """Open a new, empty layout with one top cell.

    Parameters
    ----------
    name : str
        The top cell's name ('TOP' when blank).
    dbu : float
        The database unit in um, in (0, 1]. Defaults to 1 nm.
    """
    if not (0 < float(dbu) <= 1):
        raise GdsError('The database unit must be between 0 and 1 um.')
    layout = db.Layout(True)
    layout.dbu = float(dbu)
    layout.create_cell((name or 'TOP').strip() or 'TOP')
    doc = Doc(layout)
    with _lock:
        _docs[doc.id] = doc
    return doc


def open_file(path: str | Path) -> Doc:
    """Open a GDS or OASIS file with its sidecar metadata, if any.

    A damaged sidecar only loses the metadata and circuits, never the layout.

    Raises
    ------
    GdsError
        The file does not exist or cannot be read as GDS/OASIS.
    """
    file_path = Path(path)
    if not file_path.is_file():
        raise GdsError(f'There is no file {file_path}.')
    layout = db.Layout(True)
    try:
        layout.read(str(file_path))
    except Exception as exc:  # klayout raises RuntimeError with the reader's message
        raise GdsError(f'{file_path.name} could not be read as GDS/OASIS: {exc}') from exc
    meta: dict = {}
    circuits: list = []
    grid = None
    side = _sidecar(file_path)
    if side.is_file():
        try:
            data = json.loads(side.read_text(encoding='utf-8'))
            meta, circuits = data.get('layers', {}), data.get('circuits') or []
            grid = data.get(gds_grid.KEY) or None
        except (OSError, ValueError):
            meta, circuits, grid = {}, [], None
    doc = Doc(layout, file_path, meta, circuits)
    if grid:
        try:
            doc.grid_set(grid)
        except GdsError:
            pass  # a grid that no longer fits this file is dropped; the layout keeps its own unit
        doc.dirty = False
    with _lock:
        _docs[doc.id] = doc
    return doc


def get(doc_id: str) -> Doc:
    """The open document with this id, or a GdsError asking to open it again."""
    with _lock:
        doc = _docs.get(doc_id)
    if doc is None:
        raise GdsError('That layout is not open. Open it again.')
    return doc


def close(doc_id: str) -> None:
    """Forget an open document; unknown ids are ignored."""
    with _lock:
        _docs.pop(doc_id, None)
