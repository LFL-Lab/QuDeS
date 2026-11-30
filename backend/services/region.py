"""Simulation region: simulate only part of the chip.

A region is a non-destructive view on top of the boolean-edited design. It has one of two methods:

- ``objects`` keeps only the listed components. The region is their bounding box, and ground fills in wherever other
  components were.
- ``cut`` keeps everything inside ``rect``, a piece between the user's cut lines, and clips shapes exactly at its
  edges. With ``within`` (an ``objects`` region) the cut is made in that region instead of the whole chip, so only its
  objects and its ground, extra ground included, are kept.

Either way ``extend`` (``{left, right, top, bottom}`` in um) adds that much extra ground plane beyond each side. The
chip outline becomes the extended rectangle, so the ground plane, the GDS and the Ansys substrate and vacuum box all
follow the region.

Metal cut at a region edge touches any extra ground added on that side, so that end becomes shorted to ground. This
is intentional and the UI says so.

A chip stack (``stack_sim.py``) is cut through every chip at once, like a saw cut through the assembly. Each chip keeps
its outline inside the piece, and the extra ground is added on every chip's planes on each side where the piece's edge
cuts that chip. A chip's own edge inside the piece stays where it is. The piece must lie on every chip. ``fixtures``
(``{bumps, hardstops}``) says which of the bumps and hardstops in the piece are kept: bumps by default, hardstops not.
Kept hardstops are modeled as silicon posts (``stack_sim.hardstops``).
"""
from __future__ import annotations

import copy

from shapely.geometry import LineString, MultiLineString, box

from backend.services import junctions, stack_sim
from backend.services.geometry_export import UNIT_TO_UM, compute_ground, encode_polygons, geom_from_polygons, um_per_unit
from backend.services.layout.flux_holes import INSTANCE_ID as FLUX_HOLES

SIDES = ('left', 'right', 'top', 'bottom')
FIXTURE_DEFAULTS = {'bumps': True, 'hardstops': False}

# Coordinates are rounded to this many decimals of a design unit.
_ROUND_DIGITS = 7
# Growth of the piece when testing whether a pin lies inside it, in design units.
_PIN_TOLERANCE = 1e-9


class RegionError(ValueError):
    """A region that cannot be applied to the design, with a message for the user."""


def _shape_bounds(s: dict) -> tuple[float, float, float, float] | None:
    """The (x0, y0, x1, y1) bounds of a shape's polygon exteriors and lines, or None when it has neither."""
    xs, ys = [], []
    for poly in s['polygons']:
        for x, y in poly[0]:
            xs.append(x)
            ys.append(y)
    for line in s['lines']:
        for x, y in line:
            xs.append(x)
            ys.append(y)
    if not xs:
        return None
    return min(xs), min(ys), max(xs), max(ys)


def _clip_shape(s: dict, clip) -> dict | None:
    """The shape clipped to the rectangle ``clip``, the shape itself when it lies inside, or None when nothing is left."""
    bounds = _shape_bounds(s)
    if bounds is None:
        return None
    cx0, cy0, cx1, cy1 = clip.bounds
    if bounds[0] >= cx0 and bounds[1] >= cy0 and bounds[2] <= cx1 and bounds[3] <= cy1:
        return s
    if bounds[2] <= cx0 or bounds[0] >= cx1 or bounds[3] <= cy0 or bounds[1] >= cy1:
        return None
    if s['polygons']:
        polygons = encode_polygons(geom_from_polygons(s['polygons']).intersection(clip))
    else:
        polygons = []
    lines = _clip_lines(s['lines'], clip)
    if not polygons and not lines:
        return None
    clipped = {**s, 'polygons': polygons, 'lines': lines}
    if s.get('centerlines'):
        clipped['centerlines'] = _clip_lines(s['centerlines'], clip)
    return clipped


def _clip_lines(lines: list, clip) -> list:
    """The pieces of each polyline inside ``clip`` that have a length."""
    clipped = []
    for line in lines:
        part = LineString(line).intersection(clip)
        if isinstance(part, LineString):
            parts = [part]
        else:
            parts = list(getattr(part, 'geoms', []))
        for piece in parts:
            if isinstance(piece, (LineString, MultiLineString)) and not piece.is_empty and piece.length > 0:
                clipped.append([[round(x, _ROUND_DIGITS), round(y, _ROUND_DIGITS)] for x, y, *_ in piece.coords])
    return clipped


def _normalize_extend(region: dict) -> dict:
    """The extra ground per side in um, checked to be a non-negative number."""
    given = region.get('extend') or {}
    extend = {}
    for side in SIDES:
        try:
            value = float(given.get(side) or 0)
        except (TypeError, ValueError):
            raise RegionError(f'Extra ground on the {side} must be a number (µm).') from None
        if value < 0:
            raise RegionError(f'Extra ground on the {side} cannot be negative.')
        extend[side] = value
    return extend


def _normalize_cut(region: dict, normalized: dict) -> None:
    """Add the checked rect, cut lines and enclosing region of a 'cut' region to ``normalized``."""
    try:
        x0, y0, x1, y1 = (float(v) for v in region.get('rect'))
    except (TypeError, ValueError):
        raise RegionError('Pick the piece of the chip to keep (between the cut lines).') from None
    if not (x1 > x0 and y1 > y0):
        raise RegionError('The region to keep has no area.')
    normalized['rect'] = [x0, y0, x1, y1]
    cuts = region.get('cuts') or {}
    normalized['cuts'] = {'x': [float(v) for v in cuts.get('x') or []],
                          'y': [float(v) for v in cuts.get('y') or []]}
    if region.get('within'):
        within = normalize(region['within'])
        if not within or within['method'] != 'objects':
            raise RegionError('A cut can only be made inside a region of selected objects.')
        normalized['within'] = within


def normalize(region: dict | None) -> dict | None:
    """Validate a region spec from the client.

    Parameters
    ----------
    region : dict or None
        The region as the client sent it.

    Returns
    -------
    dict or None
        The checked region, or None for the full chip.

    Raises
    ------
    RegionError
        For an unknown method or an invalid field.
    """
    if not region or region.get('method') in (None, '', 'full'):
        return None
    method = region.get('method')
    if method not in ('objects', 'cut'):
        raise RegionError(f'Unknown region method: {method!r}')
    normalized = {'method': method, 'extend': _normalize_extend(region)}
    if region.get('fixtures') is not None:
        # Which of a stack's bumps and hardstops in the piece are kept.
        given = region['fixtures'] if isinstance(region['fixtures'], dict) else {}
        normalized['fixtures'] = {key: bool(given.get(key, default)) for key, default in FIXTURE_DEFAULTS.items()}
    if method == 'objects':
        components = [str(c) for c in region.get('components') or []]
        if not components:
            raise RegionError('Select at least one object for the region.')
        normalized['components'] = sorted(set(components))
    else:
        _normalize_cut(region, normalized)
    return normalized


def base_of(design: dict, region: dict | None) -> dict:
    """The design a region's cut lines are drawn on: the objects region it is cut from, or the whole chip."""
    if region and region.get('method') == 'cut' and region.get('within'):
        return apply_region(design, region['within'])
    return design


def _objects_piece(design: dict, region: dict) -> tuple[list[dict], list[float]]:
    """The shapes of an 'objects' region and their bounding rectangle."""
    keep = set(region['components'])
    missing = keep - {c['name'] for c in design['components']}
    if missing:
        raise RegionError(f"Objects missing from the design: {', '.join(sorted(missing))}")
    kept = [s for s in design['shapes'] if s['component'] in keep]
    bounds = [b for b in (_shape_bounds(s) for s in kept) if b]
    if not bounds:
        raise RegionError('The selected objects have no geometry.')
    rect = [min(b[0] for b in bounds), min(b[1] for b in bounds),
            max(b[2] for b in bounds), max(b[3] for b in bounds)]
    return kept, rect


def _cut_piece(design: dict, region: dict) -> tuple[dict, list[dict], list[float]]:
    """The design a 'cut' region is taken from, its shapes clipped to the piece, and the piece's rectangle."""
    rect = list(region['rect'])
    if region.get('within'):
        # Cut out of the objects region: its shapes, inside its outline.
        design = base_of(design, region)
        bx0, by0, bx1, by1 = design['bounds']
        rect = [max(rect[0], bx0), max(rect[1], by0), min(rect[2], bx1), min(rect[3], by1)]
        if not (rect[2] > rect[0] and rect[3] > rect[1]):
            raise RegionError('The chosen piece is outside the region it is cut from.')
    clip = box(*rect)
    kept = [c for c in (_clip_shape(s, clip) for s in design['shapes']) if c is not None]
    if not kept:
        raise RegionError('Nothing of the design lies inside the chosen piece.')
    return design, kept, rect


def _with_plane_shapes(kept: list[dict], shapes: list[dict], outer: list[float]) -> list[dict]:
    """The kept shapes plus the ground-plane shapes inside ``outer``.

    Metal merged into ground (such as a pad extension of another component) and the flux holes (with a stack's
    hardstop clearances and opposite cut-outs, ``layout/flux_holes.py``) belong to the plane wherever the region
    reaches.
    """
    outer_clip = box(*outer)
    kept_ids = {s['id'] for s in kept}
    plane_shapes = []
    for s in shapes:
        if not (s.get('ground') or s['component'] == FLUX_HOLES) or s['id'] in kept_ids:
            continue
        clipped = _clip_shape(s, outer_clip)
        if clipped is not None:
            plane_shapes.append(clipped)
    return kept + plane_shapes


def _region_ground(design: dict, chips: list[dict], kept: list[dict]) -> list[dict]:
    """The ground planes of the region.

    A plane of the design none of whose cut-outs is kept (no object of that chip selected) is whole in the region.
    """
    ground = compute_ground(chips, kept, design.get('open_ends'), design.get('units') or 'mm')
    have = {(g['chip'], g['layer']) for g in ground}
    outlines = {c['name']: c['bounds'] for c in chips}
    for plane in design.get('ground') or []:
        if (plane['chip'], plane['layer']) not in have and plane['chip'] in outlines:
            have.add((plane['chip'], plane['layer']))
            ground.append({'chip': plane['chip'], 'layer': plane['layer'],
                           'polygons': encode_polygons(box(*outlines[plane['chip']]))})
    return ground


def _region_components(design: dict, kept: list[dict], rect: list[float]) -> list[dict]:
    """The components with shapes in the region, with their shape count and the pins inside the piece."""
    counts: dict[str, int] = {}
    for s in kept:
        counts[s['component']] = counts.get(s['component'], 0) + 1
    inner = box(*rect)
    components = []
    for component in design['components']:
        if component['name'] not in counts:
            continue
        pins = [pin for pin in component.get('pins') or []
                if inner.buffer(_PIN_TOLERANCE).contains(_point(pin.get('middle')))]
        components.append({**component, 'shape_count': counts[component['name']], 'pins': pins})
    return components


def apply_region(design: dict, region: dict | None) -> dict:
    """The design as simulated with ``region``.

    Parameters
    ----------
    design : dict
        The boolean-edited design.
    region : dict or None
        A region from ``normalize``. None leaves the design unchanged.

    Returns
    -------
    dict
        The design cut to the region. Its ``region`` field records the piece (``inner``) and the extended outline
        (``outer``) in design units.

    Raises
    ------
    RegionError
        When the region does not fit the design.
    """
    if not region:
        return design
    um = um_per_unit(design)
    shapes = design['shapes']

    if region['method'] == 'objects':
        kept, rect = _objects_piece(design, region)
    else:
        design, kept, rect = _cut_piece(design, region)
        shapes = design['shapes']

    extend = region['extend']
    grow = [extend['left'] / um, extend['bottom'] / um, extend['right'] / um, extend['top'] / um]
    stack = stack_sim.info_of(design)
    if stack:
        chips = _piece_chips(design, rect, grow)
        outer = [min(c['bounds'][0] for c in chips), min(c['bounds'][1] for c in chips),
                 max(c['bounds'][2] for c in chips), max(c['bounds'][3] for c in chips)]
    else:
        grown = (rect[0] - grow[0], rect[1] - grow[1], rect[2] + grow[2], rect[3] + grow[3])
        outer = [round(v, _ROUND_DIGITS) for v in grown]
        base_chip = copy.deepcopy((design.get('chips') or [{'name': 'main'}])[0])
        chips = [{**base_chip, 'bounds': outer}]

    if region['method'] == 'objects':
        kept = _with_plane_shapes(kept, shapes, outer)

    ground = _region_ground(design, chips, kept)
    jj_wires, jj_points = junctions.clip_to(design, outer)
    # Whole circuits only: a circuit the region cuts is left out.
    jj_circuits = junctions.clip_circuits(design, outer)
    components = _region_components(design, kept, rect)

    region_design = {
        **design,
        'shapes': kept,
        'ground': ground,
        'chips': chips,
        'bounds': outer,
        'layers': sorted({s['layer'] for s in kept} | {g['layer'] for g in ground}),
        'components': components,
        'jj_wires': jj_wires,
        'jj_points': jj_points,
        'jj_circuits': jj_circuits,
        'region': {**region, 'inner': [round(v, _ROUND_DIGITS) for v in rect], 'outer': outer},
    }
    if stack:
        region_design['stack'] = _piece_stack(design, stack, chips, region)
    return region_design


def _piece_chips(design: dict, rect: list[float], grow: list[float]) -> list[dict]:
    """Each chip of a stack cut to the piece ``rect``.

    Each chip keeps its outline inside the piece, grown by ``grow`` (left, bottom, right, top, in design units) on each
    side where the piece's edge cuts the chip. A chip's own edge inside the piece stays.
    """
    chips = []
    for chip in design['chips']:
        b = chip['bounds']
        x0, y0, x1, y1 = max(rect[0], b[0]), max(rect[1], b[1]), min(rect[2], b[2]), min(rect[3], b[3])
        if not (x1 > x0 and y1 > y0):
            raise RegionError(f"The region does not reach {chip.get('label') or chip['name']}: a piece of a chip stack "
                              'is cut through every chip, so it must lie on each of them.')
        if rect[0] >= b[0]:
            x0 -= grow[0]
        if rect[1] >= b[1]:
            y0 -= grow[1]
        if rect[2] <= b[2]:
            x1 += grow[2]
        if rect[3] <= b[3]:
            y1 += grow[3]
        chips.append({**copy.deepcopy(chip), 'bounds': [round(v, _ROUND_DIGITS) for v in (x0, y0, x1, y1)]})
    return chips


def _piece_stack(design: dict, stack: dict, chips: list[dict], region: dict) -> dict:
    """The stack of a piece.

    It keeps the bumps and hardstops that stand inside the piece on both their chips, of the kinds the region keeps
    (``region['fixtures']``). ``model_hardstops`` is set when it keeps the hardstops (``stack_sim.hardstops``).
    """
    fixture_flags = {**FIXTURE_DEFAULTS, **(region.get('fixtures') or {})}
    kinds = set()
    if fixture_flags['bumps']:
        kinds.add('bump')
    if fixture_flags['hardstops']:
        kinds.add('hardstop')
    per_mm = 1000.0 / UNIT_TO_UM[design.get('units') or 'mm']  # design units per mm
    outlines = {c['name']: box(*c['bounds']) for c in chips}

    def inside(fixture: dict) -> bool:
        at = _point((float(fixture['x']) * per_mm, float(fixture['y']) * per_mm))
        return all(c in outlines and outlines[c].covers(at) for c in (fixture.get('chip'), fixture.get('to')))

    fixtures = [f for f in stack.get('fixtures') or [] if f.get('kind') in kinds and inside(f)]
    return {**stack, 'fixtures': fixtures, 'model_hardstops': bool(fixture_flags['hardstops'])}


def _point(xy):
    """A shapely Point at xy, or a point at infinity (inside nothing) when xy is not a usable coordinate pair."""
    from shapely.geometry import Point

    try:
        return Point(float(xy[0]), float(xy[1]))
    except (TypeError, ValueError, IndexError):
        return Point(float('inf'), float('inf'))


def cut_pieces(bounds: list[float], cuts: dict) -> list[list[float]]:
    """The rectangles the chip ``bounds`` is split into by vertical cuts at x and horizontal cuts at y.

    This mirrors ``piecesFromCuts`` in the frontend.
    """
    x0, y0, x1, y1 = bounds
    xs = [x0] + sorted(v for v in cuts.get('x', []) if x0 < v < x1) + [x1]
    ys = [y0] + sorted(v for v in cuts.get('y', []) if y0 < v < y1) + [y1]
    pieces = []
    for i in range(len(xs) - 1):
        for j in range(len(ys) - 1):
            pieces.append([xs[i], ys[j], xs[i + 1], ys[j + 1]])
    return pieces


__all__ = ['RegionError', 'SIDES', 'apply_region', 'base_of', 'cut_pieces', 'normalize']
