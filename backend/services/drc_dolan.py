"""Josephson-junction rules for the DRC (services/drc.py).

Two styles of Dolan bridge junction are checked: finger style and array style. Both are found through a junction
device layer (the rule's layer) and the junction metal layer (the rule's layer2).

Finger style: a device polygon that overlaps the junction metal. The metal pieces that overlap it are the finger side
(taper and finger) and the base side, on opposite sides of the gap along x. The finger is the piece with the shorter
edge facing the gap, on either side. These are measured on the pieces' outlines:

- finger width: the length of the finger tip, the vertical edge of the finger piece facing the gap;
- finger length: the horizontal edge that ends at the tip's top corner (its x-dimension);
- taper: the sloped edges of the finger piece. Its y-extension past the finger is their largest ``|dy|``, and the
  taper + finger + gap length runs from the start of the taper to the base's edge on the gap;
- base extension: how far the base's edge on the gap reaches past the finger tip in y, on the smaller side.

A junction whose two edges facing the gap are equally long has no finger to measure. The orientation measure reports
it, and the other measurements skip it. A junction with its finger on the right is measured mirrored in x, so both
ways round give the same numbers.

Array style: a device polygon that does not overlap the junction metal is a gap. A window is the metal between a gap
and the next gap to its right that shares part of its y-range (the box between them must be all metal). Window width
is the distance between the two gaps and window length the shared y-range. Gaps and windows line up when both gaps
have the same top and bottom edges.
"""
from __future__ import annotations

import klayout.db as db

FINGER_MEASURES = ('orientation', 'recognized', 'base_extension', 'taper_extension', 'finger_width', 'finger_length',
                   'total_length')
ARRAY_MEASURES = ('aligned', 'window_width', 'window_length')
NO_VALUE = ('orientation', 'recognized', 'aligned')  # measures that are not compared with a number
OPS = ('>=', '<=', '==')
LABELS = {'base_extension': 'Base extension past the finger', 'taper_extension': 'Taper extension past the finger',
          'finger_width': 'Finger width', 'finger_length': 'Finger length',
          'total_length': 'Taper + finger + gap length',
          'window_width': 'Window width', 'window_length': 'Window length'}
TOL = 1  # database units
# Mirrors a shape in x (x -> -x), so a junction with its finger on the right is measured as one with it on the left.
_MIRROR_X = db.Trans(db.Trans.M90)


def _union(regions: dict, key: str) -> db.Region:
    """Return the merged geometry of one or more comma-separated layer keys."""
    union = db.Region()
    for part in key.split(','):
        union = union + (regions.get(part) or db.Region())
    return union.merged()


def _violates(measured: float, op: str, target: float) -> bool:
    """Whether a measured number fails "measured <op> target", within TOL."""
    if op == '>=':
        return measured < target - TOL
    if op == '<=':
        return measured > target + TOL
    return abs(measured - target) > TOL


def _text(measure: str, measured: float, rule: dict, dbu: float) -> str:
    """Return the message for a measure that fails its comparison."""
    return f'{LABELS[measure]} {measured * dbu:.3g} um is not {rule["op"]} {rule["value"]:g} um'


def _edges(poly: db.Polygon) -> list[tuple[int, int, int, int]]:
    """Return the hull edges of a polygon as (x1, y1, x2, y2)."""
    return [(e.p1.x, e.p1.y, e.p2.x, e.p2.y) for e in poly.each_edge(0)]


def _tip(poly: db.Polygon, side: str):
    """Return the longest vertical edge on the extreme x of `side` ('right' or 'left') as (x, y0, y1), or None."""
    box = poly.bbox()
    x = box.right if side == 'right' else box.left
    best = None
    for x1, y1, x2, y2 in _edges(poly):
        if x1 == x == x2 and y1 != y2:
            low, high = sorted((y1, y2))
            if best is None or high - low > best[2] - best[1]:
                best = (x, low, high)
    return best


def _finger_length(poly: db.Polygon, tip) -> int | None:
    """Return the length of the horizontal edge that ends at a corner of the tip (top first), or None."""
    x, low, high = tip
    for corner in ((x, high), (x, low)):
        for x1, y1, x2, y2 in _edges(poly):
            if y1 == y2 and corner in ((x1, y1), (x2, y2)):
                return abs(x2 - x1)
    return None


def _taper(poly: db.Polygon) -> tuple[int, int] | None:
    """Return (start x, y-extension) of the piece's sloped edges, or None when it has no taper."""
    sloped = [(x1, y1, x2, y2) for x1, y1, x2, y2 in _edges(poly) if x1 != x2 and y1 != y2]
    if not sloped:
        return None
    start_x = min(min(x1, x2) for x1, _, x2, _ in sloped)
    extension = max(abs(y2 - y1) for _, y1, _, y2 in sloped)
    return start_x, extension


def _devices(regions: dict, rule: dict):
    """Find the junction devices of a rule's layers.

    Returns
    -------
    fingers : list
        (device polygon, the junction-metal pieces that touch it, left to right) for every finger-style device.
    gaps : list
        The array-style gaps: devices with no junction metal under them.
    se : klayout.db.Region
        The junction metal layer.
    """
    device, se = _union(regions, rule['layer']), _union(regions, rule['layer2'])
    fingers, gaps = [], []
    for d in device.each():
        zone = db.Region(d)
        if (zone & se).is_empty():
            gaps.append(d)
            continue
        # Touching counts: a device polygon may end on the base's edge.
        pieces = sorted(se.interacting(zone).each(), key=lambda p: p.bbox().center().x)
        fingers.append((d, pieces))
    return fingers, gaps, se


def _coincident(device: db.Polygon, se: db.Region, tip, base) -> bool:
    """Whether the part of the device off the junction metal is exactly the gap.

    The gap is one rectangle from the finger tip to the base's edge. A device polygon drawn over more than the finger,
    taper and gap leaves more off the metal than that.
    """
    off = (db.Region(device) - se).merged()
    if off.count() != 1:
        return False
    (gap,) = list(off.each())
    box = gap.bbox()
    return (gap.is_box() and abs(box.left - tip[0]) <= TOL and abs(box.right - base[0]) <= TOL
            and box.bottom >= min(tip[1], base[1]) - TOL and box.top <= max(tip[2], base[2]) + TOL)


def _finger_measure(measure: str, left: db.Polygon, right: db.Polygon, tip, base):
    """Return one finger-junction measure in database units (None when it cannot be measured)."""
    width = tip[2] - tip[1]
    if measure == 'finger_width':
        return width
    if measure == 'base_extension':
        return min(tip[1] - base[1], base[2] - tip[2])
    if measure == 'finger_length':
        return _finger_length(left, tip)
    taper = _taper(left)
    if measure == 'taper_extension':
        return taper[1] if taper else 0
    # total_length: from the start of the taper (or of the finger, without one) to the base's edge.
    if taper:
        start = taper[0]
    else:
        finger = _finger_length(left, tip)
        start = tip[0] - finger if finger is not None else None
    return None if start is None else right.bbox().left - start


def dolan_finger(regions: dict, rule: dict, dbu: float) -> list:
    """Run one finger-style Dolan junction rule (its "measure") on every device.

    Returns
    -------
    list
        (device polygon, message) findings, in database units.
    """
    measure, op = rule['measure'], rule['op']
    target = round(rule['value'] / dbu) if rule['value'] else 0
    found = []
    fingers, _gaps, se = _devices(regions, rule)
    for device, pieces in fingers:
        if len(pieces) < 2:
            if measure in ('orientation', 'recognized'):
                found.append((device, 'The junction needs a finger and a base of junction metal with a gap between them'))
            continue
        left, right = pieces[0], pieces[-1]
        tip, base = _tip(left, 'right'), _tip(right, 'left')
        if measure == 'recognized':  # the device lies on the finger and taper, and off the metal only over the gap
            if tip is None or base is None or not _coincident(device, se, tip, base):
                found.append((device, 'The device polygon is not coincident with the finger and taper: DRC does not '
                                      'recognize this junction'))
            continue
        if tip is None or base is None:
            continue
        left_edge, right_edge = tip[2] - tip[1], base[2] - base[1]
        if measure == 'orientation':
            if left_edge == right_edge:
                found.append((device, 'The finger and the base cannot be told apart: the finger\'s edge facing the gap '
                                      'must be shorter than the base\'s'))
            continue
        if left_edge == right_edge:
            continue  # no finger to measure: the orientation measure reports it
        if left_edge > right_edge:
            # The finger is on the right: measure the mirror image, where it is on the left.
            left, right = right.transformed(_MIRROR_X), left.transformed(_MIRROR_X)
            tip, base = _tip(left, 'right'), _tip(right, 'left')
        measured = _finger_measure(measure, left, right, tip, base)
        if measured is not None and _violates(measured, op, target):
            found.append((device, _text(measure, measured, rule, dbu)))
    return found


def _next_gap(gap: db.Polygon, gaps: list) -> db.Polygon | None:
    """Return the nearest gap to the right of `gap` that shares part of its y-range, or None."""
    box = gap.bbox()
    nearest = None
    for other in gaps:
        other_box = other.bbox()
        to_the_right = other_box.left >= box.right
        shares_y = min(box.top, other_box.top) > max(box.bottom, other_box.bottom)
        if to_the_right and shares_y and (nearest is None or other_box.left < nearest.bbox().left):
            nearest = other
    return nearest


def dolan_array(regions: dict, rule: dict, dbu: float) -> list:
    """Run one array-style Dolan junction rule (its "measure") on every window between two gaps.

    Returns
    -------
    list
        (window polygon, message) findings, in database units.
    """
    measure, op = rule['measure'], rule['op']
    target = round(rule['value'] / dbu) if rule['value'] else 0
    _, gaps, se = _devices(regions, rule)
    found = []
    for gap in gaps:
        box = gap.bbox()
        neighbor = _next_gap(gap, gaps)
        if neighbor is None:
            continue
        neighbor_box = neighbor.bbox()
        y0, y1 = max(box.bottom, neighbor_box.bottom), min(box.top, neighbor_box.top)
        window = db.Box(box.right, y0, neighbor_box.left, y1)
        if window.width() == 0 or not (db.Region(window) - se).is_empty():
            continue  # not a window: something other than junction metal lies between the two gaps
        if measure == 'aligned':
            if abs(box.bottom - neighbor_box.bottom) > TOL or abs(box.top - neighbor_box.top) > TOL:
                found.append((db.Polygon(window), 'The gaps and windows do not line up on their top and bottom edges'))
            continue
        measured = window.width() if measure == 'window_width' else y1 - y0
        if _violates(measured, op, target):
            found.append((db.Polygon(window), _text(measure, measured, rule, dbu)))
    return found


def vertex_count(regions: dict, rule: dict, dbu: float) -> list:
    """Check the corners of every shape on the rule's layer: between value and value2, or compared with value.

    Returns
    -------
    list
        (polygon, message) findings, in database units.
    """
    op = rule.get('op') or 'between'
    low = int(rule['value'])
    high = int(rule['value2']) if op == 'between' else low
    want = f'{low}-{high}' if op == 'between' else f'{op} {low}'
    accepts = {
        'between': lambda n: low <= n <= high,
        '>=': lambda n: n >= low,
        '<=': lambda n: n <= low,
        '==': lambda n: n == low,
    }[op]
    found = []
    for p in _union(regions, rule['layer']).each():
        corners = p.num_points_hull()
        if not accepts(corners):
            found.append((p, f'{rule["layer"]} shape has {corners} vertices ({want} expected)'))
    return found
