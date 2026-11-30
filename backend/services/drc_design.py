"""DRC of a built Design-tab layout, the way a foundry would see it.

The design is written out as a GDS on the foundry's own layer numbers, on the design's GDS grid (gds_grid.py), and
checked with that foundry's rules.

Which layers the design lands on is the deck's business ("design_map", foundry specific). The Design tab knows
nothing about it::

    "design_map": {
      "center_on_chip": true,               # shift so the first chip's center is the origin (a foundry that wants the
                                            # chip at 0,0)
      "chip_edge": "900/0",                 # every chip's rectangle goes here
      "layers": {"1": {"shapes": "1/0", "ground": "1/4"}},   # design layer -> where its shapes / its ground plane go
                                            # (and "pads": "1/7", where its wirebond pads are marked; without it, the
                                            # shapes' GDS layer with the deck's "Pad" purpose, if it has one)
      "pad_marking": {"square_um": 80, "reach_um": 600},  # optional: how wirebond pads are found (see _pad_areas);
                                            # without it no pads are marked
      "junction": null,                     # junction shapes go here, if set (a Metal junction is a placeholder
                                            # line, not a layout)
      "under_flip_chip": "opposite_tier"    # optional: the chip under a flip chip is the other tier's (default: same
                                            # tier)
    }

A chip of a stack is checked alone, in its own frame, with its own outline as the chip edge. The Design tab sends the
chip it shows, and that chip's shapes are tagged with it. The design_map is written for a chip on its own. Where a
deck puts the chip under a flipped chip on the other tier of its layers, the design_map says
``"under_flip_chip": "opposite_tier"``, and that chip's layers then move to the opposite tier's using the deck's
tier_keys (from its "tiers"). Rules between the two tiers need both chips together and are not run here.

The geometry is snapped to the design's grid and saved as a GDS, and the checks run on it. With a single unit (1 nm
by default) that is one step. With a two-step snap the geometry is written on the coarse grid, then moved to the fine
database unit (coordinates times the whole ratio), so the check sees what the coarse grid leaves of the design,
measured on the fine unit. Helper shapes, cut-outs (subtract) and design layers without a mapping are not written;
the unmapped layers are reported.
"""
from __future__ import annotations

import shutil
import tempfile
import time
from pathlib import Path
from typing import Any

import klayout.db as db

from backend.services import app_paths, drc, gds_grid
from backend.services.drc import DrcError

GRID_UM = gds_grid.DEFAULT_UNIT_UM  # the default grid and database unit of the design GDS, um
CHECK_KEEP_S = 24 * 3600  # a check's GDS folder is kept this long (Save result copies from it)


def _prune_checks(base: Path) -> None:
    """Remove the per-check folders (check_*) in `base` older than CHECK_KEEP_S."""
    cutoff = time.time() - CHECK_KEEP_S
    for path in base.iterdir():
        try:
            if path.stat().st_mtime >= cutoff:
                continue
            if path.is_dir() and path.name.startswith('check_'):
                shutil.rmtree(path, ignore_errors=True)
        except OSError:
            pass  # another check is using it, or it is gone already


def _key(value: Any, what: str) -> tuple[int, int] | None:
    """Read a "layer/datatype" key as (layer, datatype); None for an empty value. `what` names it in the error."""
    if value in (None, ''):
        return None
    layer, _, datatype = str(value).partition('/')
    if not (layer.isdigit() and (datatype or '0').isdigit()):
        raise DrcError(f'design_map: {what} must be a layer like 3/0 (got "{value}").')
    return int(layer), int(datatype or 0)


def _ring(points, k: float, origin: tuple[float, float]) -> list[db.Point]:
    """Convert a ring of design-unit points to database-unit points relative to `origin` (k: design unit to dbu)."""
    return [db.Point(round((x - origin[0]) * k), round((y - origin[1]) * k)) for x, y in points]


def _polygons(polygons: list, k: float, origin: tuple[float, float]):
    """Yield db.Polygons snapped to the grid from [polygon][ring][point] in design units (k: design unit to dbu)."""
    for poly in polygons or []:
        if not poly or len(poly[0]) < 3:
            continue
        shape = db.Polygon(_ring(poly[0], k, origin))
        for hole in poly[1:]:
            if len(hole) >= 3:
                shape.insert_hole(_ring(hole, k, origin))
        yield shape


def _insert(shapes: db.Shapes, polygons: list, k: float, origin: tuple[float, float]) -> None:
    """Insert design-unit polygons into a cell's shapes."""
    for shape in _polygons(polygons, k, origin):
        shapes.insert(shape)


# A wirebond pad, as a deck's pad purpose marks it: a marking drawn over the pad's metal, which stays on its drawing
# purpose. Pads are found from the geometry, the way a bond wire sees it, not from a component's name. A pad is the
# part of a component's metal where a square of the deck's "square_um" fits, within its "reach_um" of the chip's
# edge, with nothing but ground between it and that edge (the straight way from its middle to the nearest edge crosses
# no other component's metal). A meander along the edge is no pad, because no square that big fits in a line. Both
# numbers are the deck's (design_map "pad_marking"); a deck without them has no pads marked.
PAD_MARKING_FIELDS = ('square_um', 'reach_um')


def _way_to_edge(chip: db.Box, cx: int, cy: int) -> db.Box:
    """Return the one-unit-wide strip from a point straight to the nearest edge of the chip."""
    to_edge = min((cx - chip.left, 'l'), (chip.right - cx, 'r'), (cy - chip.bottom, 'b'), (chip.top - cy, 't'))
    ways = {'l': db.Box(chip.left, cy, cx, cy + 1), 'r': db.Box(cx, cy, chip.right, cy + 1),
            'b': db.Box(cx, chip.bottom, cx + 1, cy), 't': db.Box(cx, cy, cx + 1, chip.top)}
    return ways[to_edge[1]]


def pad_marking(dmap: dict) -> dict | None:
    """Return the design_map's pad marking ``{square_um, reach_um}``, or None when it has none.

    Raises
    ------
    DrcError
        When "pad_marking" is not an object of two numbers above 0.
    """
    raw = dmap.get('pad_marking')
    if raw is None:
        return None
    message = 'design_map.pad_marking must be {"square_um": number, "reach_um": number}, both above 0 (um).'
    if not isinstance(raw, dict):
        raise DrcError(message)
    try:
        marking = {field: float(raw[field]) for field in PAD_MARKING_FIELDS}
    except (KeyError, TypeError, ValueError) as exc:
        raise DrcError(message) from exc
    if any(value <= 0 for value in marking.values()):
        raise DrcError(message)
    return marking


def _pad_areas(by_component: dict[str, db.Region], chip: db.Box, dbu_um: float, marking: dict) -> db.Region:
    """Return the wirebond pad areas of the components' metal on one chip.

    `marking` is the deck's pad marking, as `pad_marking` gives it.
    """
    half = max(1, round(marking['square_um'] / 2 / dbu_um))
    reach = round(marking['reach_um'] / dbu_um)
    inner = chip.enlarged(-reach, -reach)
    near = db.Region(chip) - (db.Region(inner) if inner.width() > 0 and inner.height() > 0 else db.Region())
    pads = db.Region()
    for comp, metal in by_component.items():
        others = db.Region()
        for other_comp, other_metal in by_component.items():
            if other_comp != comp:
                others += other_metal
        # Shrinking and growing by half the square keeps only the parts where the whole square fits.
        for pad in ((metal & near).sized(-half).sized(half)).each():
            cx, cy = pad.bbox().center().x, pad.bbox().center().y
            if (others & db.Region(_way_to_edge(chip, cx, cy))).is_empty():
                pads.insert(pad)
    return pads.merged()


def pad_datatype(deck: dict) -> int | None:
    """Return the deck's pad purpose, or None.

    It is the datatype of the deck library's purpose named "Pad", which drc.validate_deck keeps as pad_datatype.
    """
    datatype = deck.get('pad_datatype')
    return datatype if isinstance(datatype, int) else None


def checked_chip(design: dict, under_opposite: bool = False) -> tuple[list[dict], bool]:
    """Return the chips to check and whether they are on the opposite tier.

    For a design of a stack whose shapes all belong to one chip (the chip the Design tab shows), that chip is checked
    alone. With `under_opposite` (the design_map's ``"under_flip_chip": "opposite_tier"``), it is on the opposite tier
    when it is not flipped and a flipped chip sits in the stack (the chip under a flip chip).
    """
    chips = design.get('chips') or []
    if len(chips) < 2:
        return chips, False
    tagged = {s.get('chip') for s in [*design.get('shapes', []), *design.get('ground', [])] if s.get('chip')}
    mine = [c for c in chips if c.get('name') in tagged]
    if len(mine) != 1:
        return chips, False
    under = under_opposite and not mine[0].get('flipped') and any(c.get('flipped') for c in chips)
    return mine, under


def _other_tier(key: tuple[int, int] | None, tier_keys: dict | None) -> tuple[int, int] | None:
    """Return the opposite tier's key for a layer key (the key itself when the deck has no pair for it)."""
    if key is None or not tier_keys:
        return key
    other = tier_keys.get(f'{key[0]}/{key[1]}')
    return _key(other, 'tier_keys') if other else key


def build_layout(design: dict, dmap: dict, tier_keys: dict | None = None,
                 pad_dt: int | None = None, dbu_um: float = GRID_UM) -> tuple[db.Layout, db.Cell, dict]:
    """Write the design on the foundry's layers on the grid `dbu_um`.

    Parameters
    ----------
    design : dict
        The built design (geometry_export JSON).
    dmap : dict
        The deck's design_map.
    tier_keys : dict, optional
        The deck's map from a tier's layer to the opposite tier's, used for the chip under a flip chip.
    pad_dt : int, optional
        The deck's pad purpose: wirebond pads are marked on this datatype of their metal's layer, when the design_map
        has a pad_marking and the layer names no "pads" of its own.
    dbu_um : float
        The database unit of the layout, um: every vertex is rounded to it.

    Returns
    -------
    layout, cell : klayout.db.Layout, klayout.db.Cell
        The layout and its one cell.
    report : dict
        ``{origin, mapping, unmapped, written, chip, opposite_tier, pads}``.
    """
    k = drc.design_unit_um(design) / dbu_um  # design unit -> database unit
    layers = dmap.get('layers') or {}
    marking = pad_marking(dmap)
    chips, opposite = checked_chip(design, dmap.get('under_flip_chip') == 'opposite_tier')

    def swap(key):
        """Move a layer key to the other tier when the checked chip is on it."""
        if opposite:
            return _other_tier(key, tier_keys)
        return key

    chip_edge = _key(dmap.get('chip_edge'), 'chip_edge')  # moved to the other tier when written (shapes_of)
    junction = _key(dmap.get('junction'), 'junction')
    origin = (0.0, 0.0)
    if dmap.get('center_on_chip', True) and chips:
        x0, y0, x1, y1 = chips[0]['bounds']
        origin = ((x0 + x1) / 2, (y0 + y1) / 2)

    layout = db.Layout()
    layout.dbu = dbu_um
    cell = layout.create_cell('DESIGN')
    written: set[tuple[int, int]] = set()

    def shapes_of(key: tuple[int, int]) -> db.Shapes:
        """Return the cell's shapes on a layer key (moved to the checked tier), noting that it was written."""
        key = swap(key)
        written.add(key)
        return cell.shapes(layout.layer(*key))

    unmapped: set[int] = set()
    metal: dict[tuple[int, int], dict[str, db.Region]] = {}  # pad target -> component -> its metal (for _pad_areas)
    for s in design.get('shapes', []):
        if s.get('helper') or s.get('subtract') or not s.get('polygons'):
            continue
        if s.get('gds'):  # a shape put on a GDS layer of its own (layout/gds_layers.py) wins
            _insert(shapes_of((int(s['gds'][0]), int(s['gds'][1]))), s['polygons'], k, origin)
            continue
        if s.get('kind') == 'junction':
            target = junction
        else:
            entry = layers.get(str(s['layer'])) or {}
            target = _key(entry.get('shapes'), f'layers.{s["layer"]}.shapes')
            if target is None:
                unmapped.add(int(s['layer']))
            pads = _key(entry.get('pads'), f'layers.{s["layer"]}.pads')
            if not pads:
                pads = (target[0], pad_dt) if target is not None and pad_dt is not None else None
            if pads is not None and marking is not None:
                per_component = metal.setdefault(pads, {})
                comp = str(s.get('component') or '')
                per_component[comp] = (per_component.get(comp, db.Region())
                                       + db.Region(list(_polygons(s['polygons'], k, origin))))
        if target is not None:
            _insert(shapes_of(target), s['polygons'], k, origin)
    # A component with a Josephson junction is a qubit (or a SQUID coupler), never a wirebond pad, however big its pads
    # and however near the edge it sits.
    with_junction = {str(s.get('component') or '') for s in design.get('shapes', []) if s.get('kind') == 'junction'}
    for per_component in metal.values():
        for comp in with_junction:
            per_component.pop(comp, None)
    n_pads = 0
    if metal and len(chips) == 1:
        x0, y0, x1, y1 = chips[0]['bounds']
        lower_left, upper_right = _ring([(x0, y0), (x1, y1)], k, origin)
        chip_box = db.Box(lower_left, upper_right)
        for key, per_component in metal.items():
            found = _pad_areas(per_component, chip_box, dbu_um, marking)
            if not found.is_empty():
                shapes_of(key).insert(found)
                n_pads += found.count()
    for g in design.get('ground', []):
        target = _key((layers.get(str(g['layer'])) or {}).get('ground'), f'layers.{g["layer"]}.ground')
        if target is None:
            unmapped.add(int(g['layer']))
        else:
            _insert(shapes_of(target), g['polygons'], k, origin)
    if chip_edge is not None:
        for chip in chips:
            x0, y0, x1, y1 = chip['bounds']
            _insert(shapes_of(chip_edge), [[[(x0, y0), (x1, y0), (x1, y1), (x0, y1)]]], k, origin)
    report = {'origin': origin, 'unmapped': sorted(unmapped), 'written': sorted(f'{a}/{b}' for a, b in written),
              'mapping': {n: dict(m) for n, m in layers.items()},
              'chip': chips[0].get('name') if len(chips) == 1 else None, 'opposite_tier': opposite, 'pads': n_pads}
    return layout, cell, report


def regrid(layout: db.Layout, to_dbu_um: float) -> tuple[db.Layout, db.Cell]:
    """Return the same geometry in a layout with a finer database unit (by a whole factor): coordinates times it."""
    ratio = layout.dbu / to_dbu_um
    finer = db.Layout()
    finer.dbu = to_dbu_um
    top = layout.top_cell()
    cell = finer.create_cell(top.name)
    for layer_index in layout.layer_indexes():
        info = layout.get_info(layer_index)
        region = db.Region(top.begin_shapes_rec(layer_index)).transformed(db.ICplxTrans(round(ratio)))
        cell.shapes(finer.layer(info.layer, info.datatype)).insert(region)
    return finer, cell


def gds_name(unit_um: float) -> str:
    """The file name of a check's design GDS on database unit `unit_um`: design_1nm.gds, design_0p5nm.gds."""
    return 'design_' + f'{unit_um * 1000:g}'.replace('.', 'p') + 'nm.gds'


def check_design(design: dict, deck: dict, work_dir: str | Path | None = None) -> dict:
    """Run the foundry check of a built design: write a GDS on the design's grid and check it.

    Parameters
    ----------
    design : dict
        The built design (geometry_export JSON).
    deck : dict
        A validated deck with a design_map.
    work_dir : str or Path, optional
        Where the per-check GDS folders go (default: the app's state folder, qudes_drc).

    Returns
    -------
    dict
        drc.check's answer plus ``{gds, grid_um, layers, unit, mapping, unmapped, chip, opposite_tier, pads_marked}``.
    """
    dmap = deck.get('design_map')
    if not isinstance(dmap, dict):
        raise DrcError('This rule set has no design_map, so a design cannot be written to its layers.')
    try:
        steps = gds_grid.steps_of(design)
    except gds_grid.GridError as exc:
        raise DrcError(str(exc)) from None
    layout, cell, report = build_layout(design, dmap, deck.get('tier_keys'), pad_datatype(deck), steps[0])
    if len(steps) > 1:
        layout, cell = regrid(layout, steps[-1])
    base = Path(work_dir) if work_dir else app_paths.state_dir() / 'qudes_drc'
    base.mkdir(parents=True, exist_ok=True)
    # Each check writes its GDS files in a folder of its own, so two checks at once (two tabs, or the assistant and
    # the user) never read each other's files, and Save result copies the right one. A result is saved, if at all, soon after its
    # check, so older folders are removed.
    _prune_checks(base)
    folder = Path(tempfile.mkdtemp(prefix='check_', dir=base))
    path = str(folder / gds_name(steps[-1]))
    layout.write(path)
    regions = drc.regions_of_cell(layout, cell)
    factor = drc.UNIT_UM[design.get('units') or 'mm']
    origin = report['origin']
    result = drc.check(regions, layout.dbu, deck, 1.0 / factor, offset=origin, grid_um=steps[0])
    result.update({'gds': path, 'grid_um': list(steps), 'layers': drc.sorted_layers(regions),
                   'unit': design.get('units') or 'mm', 'offset': list(origin), 'mapping': report['mapping'],
                   'unmapped': report['unmapped'], 'chip': report['chip'], 'opposite_tier': report['opposite_tier'],
                   'pads_marked': report['pads']})
    return result
