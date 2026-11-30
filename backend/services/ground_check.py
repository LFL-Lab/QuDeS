"""Ground geometry check: a foundry-independent look at a chip's final metal.

The final metal is the ground plane after its cut-outs (those opposite the facing chip, the flux holes and the ground
fillets) with the traces and pads in it. The check looks for glitches that no rule deck is written for but that change
a simulation:

- G1, narrow metal: a strip, sliver or spike of metal narrower than ``min_metal_um``. Examples are two cut-outs 0.3 um
  apart, or a cut-out drawn flush with a CPW's gap that leaves a nanometer ring of ground.
- G2, narrow gap: an opening narrower than ``min_gap_um``, where two pieces of metal all but touch.
- G3, fillet cusp: inside a ground fillet region, metal narrower than twice the fillet radius. Its corners cannot be
  rounded and leave a cusp, for example two openings 6 um apart with 5 um rounding.
- G4, sharp corner left: inside a ground fillet region, a corner of the metal that is not rounded.
- G5, acute corner: anywhere, a corner of the metal or of an opening sharper than ``acute_deg``. The default of 90
  flags any acute corner; a square corner, within `SQUARE_TOL_DEG`, is not one.
- G6, needle: the ground outline as built runs out and back along itself.

Everything within ``keep_um`` of a junction is left out, because its landing and leads are meant to be narrow. It is
a parameter of the check. By default it is the one the chip's ground fillet entries ask for
(layout/ground_fillets.keep_um_of), so the check and the rounding leave the same metal alone. The answer has the shape
of a DRC result (see the check in services/drc.py), so the Design tab's DRC panel and canvas markers show it. Picked as
the rule set `GROUND_RULESET`, it runs instead of a deck.

Nothing is fixed here. Each finding carries the fixes it could have, as ``fixes``: ``[{label, kind, polygon}]`` with
kind ``'cut'`` or ``'fill'``, in the design's units and frame. A fix removes a sliver or a thin strip, closes or widens
a gap, or rounds a corner or a tip. The Design tab offers each as a button and, when pressed, writes it as a ground
patch (layout/ground_patches.py). A corner left sharp in a fillet region (G4) instead gets kind ``'fillet'`` with
``at`` and ``radius`` and is written as a ground fillet at that corner. A cut only takes ground away, so a finding in a
component's own metal gets no cut, and ``note`` says why. A finding narrower than `TINY_UM` (a polygon-resolution
speck) is marked ``tiny``.
"""
from __future__ import annotations

import math
import time
from typing import Any

from backend.services.layout.ground_fillets import KEEP_UM, keep_um_of

GROUND_RULESET = 'ground'
LABEL = 'Ground geometry (any foundry)'
TINY_UM = 0.01  # narrower than this: a speck of polygon resolution rather than a drawn defect
EPS_UM = 0.001  # a fix reaches this far past what it fixes, so no new sliver is left along its edges
TIP_R_UM = 1.0  # the radius an acute corner (G5) is rounded to
SQUARE_TOL_DEG = 0.5  # a corner this close to 90 degrees is square (polygon coordinates are not exact), not acute
MAX_MARKERS = 500
UNIT_UM = {'mm': 1000.0, 'um': 1.0, 'nm': 1e-3, 'cm': 1e4, 'm': 1e6}

RULES = [
    ('G1', 'Narrow metal', 'error'),
    ('G2', 'Narrow gap', 'error'),
    ('G3', 'Fillet cusp: metal narrower than twice the fillet radius', 'warning'),
    ('G4', 'Sharp corner left in a fillet region', 'warning'),
    ('G5', 'Acute corner', 'warning'),
    ('G6', 'Needle in the ground outline', 'warning'),
]

# A corner sharper than this (degrees) is called a tip, notch or spike rather than a corner.
_SPIKE_DEG = 30
# Half-size (um) of the diamond marker drawn around a corner finding.
_CORNER_MARKER_UM = 0.5


def _nm(w_um: float) -> str:
    """A sub-micrometer width as text in nm."""
    if w_um < 1e-3:
        return 'under 1 nm'
    return f'{w_um * 1000:.0f} nm'


def _width_text(what: str, w_um: float, least_um: float) -> str:
    """The message of a narrow-metal or narrow-gap finding, in nm below 1 um."""
    if w_um < 1:
        return f'{what} {_nm(w_um)} wide (at least {least_um:g} um)'
    return f'{what} {w_um:.2f} um wide (at least {least_um:g} um)'


def ruleset_entry() -> dict:
    """The entry for this check in the list of DRC rule sets."""
    return {'id': GROUND_RULESET, 'label': LABEL, 'count': len(RULES), 'source': 'built in (services/ground_check.py)'}


def _polys(polygons, k: float):
    """Encoded polygons (outer ring, then holes) as valid shapely Polygons scaled by `k`."""
    from shapely.geometry import Polygon

    shapes = []
    for poly in polygons or []:
        if not poly or len(poly[0]) < 3:
            continue
        shell = [(x * k, y * k) for x, y in poly[0]]
        holes = [[(x * k, y * k) for x, y in hole] for hole in poly[1:] if len(hole) >= 3]
        shape = Polygon(shell, holes)
        shapes.append(shape if shape.is_valid else shape.buffer(0))
    return shapes


def metal_of(design: dict, keep_um: float = KEEP_UM) -> tuple[Any, Any, Any]:
    """The geometry the check runs on, as shapely geometries in um.

    Parameters
    ----------
    design : dict
        The chip's design payload.
    keep_um : float
        How far round a junction's landing the keep-out zone reaches (um).

    Returns
    -------
    tuple
        The metal of layer 1, the junctions' keep-out zone (or None), and the components' own metal, without the
        ground (or None).
    """
    from shapely.ops import unary_union

    k = UNIT_UM.get(design.get('units') or 'mm', 1000.0)
    metal, cut, keep = [], [], []
    for shape in design.get('shapes') or []:
        if shape.get('fixture') or not shape.get('polygons'):
            continue
        # The junction metal and the cut-outs through the metal are where the junctions land.
        is_landing = shape.get('kind') == 'junction' or bool(shape.get('cuts_metal'))
        if is_landing:
            keep += _polys(shape['polygons'], k)
        if shape.get('helper') or int(shape.get('layer', 1)) != 1:
            continue
        if shape.get('subtract'):
            cut.extend(_polys(shape['polygons'], k))
        else:
            metal.extend(_polys(shape['polygons'], k))
    ground = []
    for plane in design.get('ground') or []:
        if int(plane.get('layer', 1)) == 1:
            ground.extend(_polys(plane.get('polygons'), k))
    # The ground comes with its cut-outs already taken out; a component's metal sits on top (a trace in its own gap).
    if ground:
        all_metal = unary_union(ground + metal)
    elif cut:
        all_metal = unary_union(metal).difference(unary_union(cut))
    else:
        all_metal = unary_union(metal)
    zone = unary_union(keep).buffer(keep_um) if keep else None
    components = unary_union(metal) if metal else None
    return all_metal, zone, components


def _opening(geom, d: float):
    """`geom` opened by `d`: what is left when everything narrower than 2d is taken away.

    Miter joins keep square corners square.
    """
    from shapely.geometry import JOIN_STYLE

    mitre = dict(join_style=JOIN_STYLE.mitre, mitre_limit=10.0)
    return geom.buffer(-d, **mitre).buffer(d, **mitre)


def _pieces(geom, least_area: float):
    """The polygons of a geometry with some area and some width.

    The rounding slivers left by the buffers have neither.
    """
    from shapely.geometry import Polygon

    pieces = []
    for part in getattr(geom, 'geoms', [geom]):
        if not isinstance(part, Polygon) or part.is_empty or part.area <= least_area:
            continue
        mean_width = 2 * part.area / max(part.length, 1e-12)
        if mean_width > 1e-4:
            pieces.append(part)
    return pieces


def narrow(geom, width_um: float, zone=None, region=None, least_area: float = 1e-4) -> list:
    """The parts of `geom` narrower than `width_um`.

    Parameters
    ----------
    geom : shapely geometry
        Metal or openings, in um.
    width_um : float
        The least allowed width.
    zone : shapely geometry, optional
        Left out of the result (the junction keep-out).
    region : shapely geometry, optional
        The result is limited to it.
    least_area : float
        Pieces of this area (um2) or less are dropped.

    Returns
    -------
    list of tuple
        ``(polygon, mean width in um)`` per narrow part, the width being twice the area over the perimeter.
    """
    # 0.999 keeps a part exactly width_um wide from counting as narrow.
    thin = geom.difference(_opening(geom, width_um / 2 * 0.999))
    if region is not None:
        thin = thin.intersection(region)
    if zone is not None:
        thin = thin.difference(zone)
    return [(piece, 2 * piece.area / piece.length) for piece in _pieces(thin, least_area)]


def corners(geom, zone=None, region=None):
    """Every corner of the metal's outline, skipping those in `zone` and those outside `region`.

    Returns
    -------
    list of tuple
        ``(point, interior angle in degrees)``, the angle measured on the metal's side.
    """
    from shapely.geometry import Point, Polygon
    from shapely.geometry.polygon import orient

    found = []
    for polygon in getattr(geom, 'geoms', [geom]):
        if not isinstance(polygon, Polygon) or polygon.is_empty:
            continue
        polygon = orient(polygon, 1.0)  # the metal on the left of every ring
        for ring in [polygon.exterior, *polygon.interiors]:
            points = list(ring.coords)[:-1]
            points = [p for i, p in enumerate(points) if math.dist(p, points[i - 1]) > 1e-6]
            count = len(points)
            for i in range(count):
                a, b, c = points[i - 1], points[i], points[(i + 1) % count]
                turn = math.atan2((b[0] - a[0]) * (c[1] - b[1]) - (b[1] - a[1]) * (c[0] - b[0]),
                                  (b[0] - a[0]) * (c[0] - b[0]) + (b[1] - a[1]) * (c[1] - b[1]))
                inside = 180.0 - math.degrees(turn)
                vertex = Point(b)
                if zone is not None and zone.contains(vertex):
                    continue
                if region is not None and not region.contains(vertex):
                    continue
                found.append((b, inside))
    return found


def _ring(geom) -> list | None:
    """The outline of a fix's polygon (its largest piece), or None."""
    from shapely.geometry import Polygon

    parts = [part for part in getattr(geom, 'geoms', [geom]) if isinstance(part, Polygon) and not part.is_empty]
    if not parts:
        return None
    return list(max(parts, key=lambda part: part.area).exterior.coords)[:-1]


def _wedge(metal, p, angle: float, r: float):
    """The piece that rounds the corner of `metal` at `p` to radius `r`, or None.

    For a jutting metal corner (angle < 180) the piece is metal to remove; for a corner of an opening (angle > 180) it
    is opening to fill.
    """
    from shapely.geometry import JOIN_STYLE, Point

    rounded = dict(quad_segs=16, join_style=JOIN_STYLE.round)
    # The arc meets the corner's arms r / tan(angle / 2) from it, which is past 2 r for a corner under 53 degrees, so
    # the reach grows with the sharpness.
    sharp = max(min(angle, 360.0 - angle), 1.0)
    reach = max(2 * r, 1.1 * r / math.tan(math.radians(sharp) / 2))
    window = Point(p).buffer(2 * reach)
    near = Point(p).buffer(reach)
    solid = metal.intersection(window) if angle < 180 else window.difference(metal)
    wedge = solid.difference(solid.buffer(-r, **rounded).buffer(r, **rounded)).intersection(near)
    parts = [part for part in getattr(wedge, 'geoms', [wedge]) if not part.is_empty and part.area > 1e-6]
    if not parts:
        return None
    return min(parts, key=lambda part: part.distance(Point(p)))


class Fixer:
    """Builds the fixes a finding can have, on one chip's metal (um).

    Parameters
    ----------
    metal : shapely geometry
        The chip's final metal.
    components : shapely geometry or None
        The components' own metal, which a cut must not take away.
    """

    def __init__(self, metal, components):
        self.metal = metal
        self.components = components

    def _cut(self, label: str, geom, core=None):
        """A cut fix, or a note instead when what it would take is mostly a component's metal.

        With `core` (what is to go), `geom` (core grown a little) reaches past it only into openings, never into the
        metal that stays. Returns ``(fix or None, note or None)``.
        """
        if core is not None:
            geom = geom.difference(self.metal.difference(core))
        taken = geom.intersection(self.metal)
        if self.components is not None and not taken.is_empty:
            own = taken.intersection(self.components).area
        else:
            own = 0.0
        if taken.is_empty or own > 0.5 * taken.area:
            return None, 'part of a component\'s own metal: change the component (a ground patch cannot cut it)'
        ring = _ring(geom)
        if not ring:
            return None, None
        return {'label': label, 'kind': 'cut', 'ring': ring}, None

    @staticmethod
    def _fill(label: str, geom):
        """A fill fix of `geom`'s outline, or None when it has no polygon."""
        ring = _ring(geom)
        if not ring:
            return None
        return {'label': label, 'kind': 'fill', 'ring': ring}

    def _fill_into_metal(self, label: str, piece):
        """Fill `piece`, grown by EPS_UM only into metal (already there), never into the opening that stays."""
        from shapely.geometry import JOIN_STYLE

        grown = piece.buffer(EPS_UM, join_style=JOIN_STYLE.mitre)
        return self._fill(label, grown.difference(grown.envelope.difference(self.metal).difference(piece)))

    def sliver(self, g, what='sliver'):
        """Cut the thin piece `g` away.

        Returns ``(fix or None, note or None)``.

        Notes
        -----
        Where the piece ends on metal that widens at an angle (a strip between two tapers), the cut's end leaves a tip
        of twice the taper's angle. That tip is acute for any taper under 45 degrees, and G5 would then report it. Each
        such new acute corner is rounded to `TIP_R_UM` in the same cut, so one fix leaves nothing for the next check.
        """
        from shapely.geometry import JOIN_STYLE
        from shapely.ops import unary_union

        mitre = dict(join_style=JOIN_STYLE.mitre)
        left = self.metal.difference(g)
        before = [p for p, _ in corners(self.metal)]
        tips = []
        for p, angle in corners(left, region=g.buffer(10 * EPS_UM, **mitre)):
            # Only new acute corners: one the metal already had is G5's own finding.
            is_new = not any(math.dist(p, q) < 10 * EPS_UM for q in before)
            if angle < 90.0 - SQUARE_TOL_DEG and is_new:
                piece = _wedge(left, p, angle, TIP_R_UM)
                if piece is not None:
                    tips.append(piece)
        if not tips:
            return self._cut(f'Remove {what}', g.buffer(EPS_UM, **mitre), g)
        # Grow past the metal only into openings, then close by EPS_UM: the rounding's polygon arcs meet the metal's
        # straight edge a fraction of a nm off, which would leave a hair of metal along it (a 0 degree spike). Opening
        # by a hair afterwards leaves no zero-width spike of the cut either.
        hair = EPS_UM / 10
        core = unary_union([g, *tips])
        geom = core.buffer(EPS_UM, **mitre).difference(self.metal.difference(core))
        geom = geom.buffer(EPS_UM, **mitre).buffer(-EPS_UM, **mitre).buffer(-hair, **mitre).buffer(hair, **mitre)
        return self._cut(f'Remove {what}', geom)

    def gap(self, g, w: float, least: float):
        """Fixes for the narrow gap `g`, `w` um wide: close it, or widen it to `least` um.

        Returns ``(fixes, note or None)``.
        """
        from shapely.geometry import JOIN_STYLE

        mitre = dict(join_style=JOIN_STYLE.mitre)
        # Grown past the gap only into metal, never into the opening it runs into.
        grown = g.buffer(EPS_UM, **mitre)
        close = self._fill('Close gap', grown.difference(grown.envelope.difference(self.metal).difference(g)))
        widen, note = self._cut(f'Widen gap to {least:g} um', g.buffer((least - w) / 2 + EPS_UM, **mitre))
        fixes = [fix for fix in [close, widen] if fix]
        if note:
            return fixes, 'not widened: that would cut a component\'s own metal'
        return fixes, None

    def corner(self, p, angle: float, r: float, label: str):
        """The wedge that rounds the corner at `p` to radius `r`.

        Metal is cut back from a jutting corner (angle < 180) and filled into a corner of an opening (angle > 180).
        Returns ``(fix or None, note or None)``.
        """
        from shapely.geometry import JOIN_STYLE

        piece = _wedge(self.metal, p, angle, r)
        if piece is None:
            return None, f'nothing to round at r = {r:g} um'
        if angle < 180:
            return self._cut(label, piece.buffer(EPS_UM, join_style=JOIN_STYLE.mitre), piece)
        return self._fill_into_metal(label, piece), None


def outline_needles(design: dict, zone=None, deg: float = 10.0, arm_um: float = 0.5) -> list:
    """Vertices of the ground's rings, as built and not merged, where the outline turns back on itself.

    Parameters
    ----------
    design : dict
        The design payload.
    zone : shapely geometry, optional
        Vertices inside it are skipped.
    deg : float
        A vertex counts when its angle is under this (degrees).
    arm_um : float
        and its longer arm is over this (um).

    Returns
    -------
    list of tuple
        ``(point in um, angle in degrees, longer arm in um)``.
    """
    from shapely.geometry import Point

    k = UNIT_UM.get(design.get('units') or 'mm', 1000.0)
    needles = []
    for plane in design.get('ground') or []:
        if int(plane.get('layer', 1)) != 1:
            continue
        for poly in plane.get('polygons') or []:
            for ring in poly:
                points = ring[:-1] if len(ring) > 1 and ring[0] == ring[-1] else ring
                for i in range(len(points)):
                    a, b, c = points[i - 1], points[i], points[(i + 1) % len(points)]
                    u = ((a[0] - b[0]) * k, (a[1] - b[1]) * k)
                    v = ((c[0] - b[0]) * k, (c[1] - b[1]) * k)
                    length_u, length_v = math.hypot(*u), math.hypot(*v)
                    if length_u < 1e-9 or length_v < 1e-9:
                        continue
                    cosine = (u[0] * v[0] + u[1] * v[1]) / (length_u * length_v)
                    angle = math.degrees(math.acos(max(-1.0, min(1.0, cosine))))
                    vertex = (b[0] * k, b[1] * k)
                    longer_arm = max(length_u, length_v)
                    if angle >= deg or longer_arm <= arm_um:
                        continue
                    if zone is not None and zone.contains(Point(vertex)):
                        continue
                    needles.append((vertex, angle, longer_arm))
    return needles


def _marker(rule: tuple, message: str, geom, scale: float, fixes=(), note=None, tiny=False) -> dict:
    """A DRC-style marker for one finding, in the design's units (um times `scale`).

    `geom` is a geometry, or a point tuple for a corner, which is drawn as a small diamond around it.
    """
    from shapely.geometry import Point

    if isinstance(geom, tuple):
        geom = Point(geom).buffer(_CORNER_MARKER_UM, quad_segs=2)
    x0, y0, x1, y1 = geom.bounds
    hull = geom.convex_hull
    if hasattr(hull, 'exterior'):
        ring = list(hull.exterior.coords)[:-1]
    else:
        ring = [(x0, y0), (x1, y0), (x1, y1), (x0, y1)]

    def at(x, y):
        return [round(x * scale, 9), round(y * scale, 9)]

    def fix_entry(fix):
        entry = {'label': fix['label'], 'kind': fix['kind'], 'polygon': [at(x, y) for x, y in fix['ring']]}
        if fix.get('at'):
            entry.update({'at': at(*fix['at']), 'radius': fix['radius']})
        return entry

    rule_id, name, severity = rule
    marker = {'rule': rule_id, 'name': name, 'severity': severity, 'class': '', 'kind': 'ground', 'message': message,
              'poly': [at(x, y) for x, y in ring], 'edges': [], 'bbox': [*at(x0, y0), *at(x1, y1)],
              'fixes': [fix_entry(fix) for fix in fixes if fix]}
    if note:
        marker['note'] = note
    if tiny:
        marker['tiny'] = True
    return marker


def _fillet_regions(design: dict, k: float) -> list:
    """The chip's ground fillet regions as ``(region in um, radius in um)``; malformed entries are skipped."""
    from shapely.geometry import Polygon
    from shapely.ops import unary_union

    regions = []
    for fillet in design.get('ground_fillets') or []:
        try:
            region = unary_union([Polygon([(x * k, y * k) for x, y in ring]).buffer(0) for ring in fillet['within']])
            regions.append((region, float(fillet['radius']) * 1000.0))
        except (KeyError, TypeError, ValueError):
            continue
    return regions


def _check_fillet_region(found: dict, fix: Fixer, metal, gaps, zone, region, r: float, sharp_deg: float) -> None:
    """Add the G3 (cusp) and G4 (corner not rounded) findings of one fillet region with radius `r` um."""
    from shapely.ops import unary_union

    for g, w in narrow(metal, 2 * r, zone, region, least_area=0.02 * r * r):
        sliver_fix, note = fix.sliver(g, 'strip')
        found['G3'].append((f'metal {w:.1f} um wide under a {r:g} um fillet: its corners cannot be rounded (a cusp)',
                            g, [sliver_fix], note, False))
    # A corner of metal or of a gap narrower than 2r is left sharp on purpose (a CPW's gap, a trace's end) and is not
    # reported.
    narrow_parts = unary_union([metal.difference(_opening(metal, r * 0.999)),
                                gaps.difference(_opening(gaps, r * 0.999))])
    exempt = narrow_parts.buffer(0.05) if not narrow_parts.is_empty else None
    if zone is not None and exempt is not None:
        skip = zone.union(exempt)
    elif zone:
        skip = zone
    else:
        skip = exempt
    for p, angle in corners(metal, skip, region):
        if angle < sharp_deg or angle > 360 - sharp_deg:
            corner_fix, note = fix.corner(p, angle, r, f'Round corner (r = {r:g} um)')
            if corner_fix:
                # Offered as a ground fillet at that corner, as the Ground fillets panel makes. The wedge is its
                # preview.
                corner_fix = {**corner_fix, 'kind': 'fillet', 'at': p, 'radius': r / 1000.0}
            found['G4'].append((f'a {angle:.0f} deg corner not rounded ({r:g} um asked)', p, [corner_fix], note,
                                False))


def _acute_corner_finding(fix: Fixer, p, angle: float) -> tuple:
    """The G5 finding for a corner at `p` with interior angle `angle` (degrees, on the metal's side)."""
    sharp = min(angle, 360 - angle)  # the angle of the corner itself, metal or opening
    is_spike = sharp < _SPIKE_DEG
    if angle < 180:
        what = 'tip' if is_spike else 'corner'
        text = f'metal corner of {sharp:.0f} deg' + (' (a spike)' if is_spike else ' (acute)')
    else:
        what = 'notch' if is_spike else 'corner'
        text = f'opening corner of {sharp:.0f} deg' + (' (a notch)' if is_spike else ' (acute)')
    corner_fix, note = fix.corner(p, angle, TIP_R_UM, f'Round {what} (r = {TIP_R_UM:g} um)')
    return text, p, [corner_fix], note, False


def check_design(design: dict, min_metal_um: float = 1.0, min_gap_um: float = 1.0, acute_deg: float = 90.0,
                 sharp_deg: float = 150.0, keep_um: float | None = None) -> dict:
    """Run the ground geometry check on one chip's built design.

    Parameters
    ----------
    design : dict
        The chip's design payload. ``design['ground_fillets']`` holds the chip's fillet regions as
        ``[{radius (mm), within: [[[x, y], ...]]}]`` in the design's units and frame; the Design tab sends them along.
    min_metal_um, min_gap_um : float
        Least metal and gap widths (um) for G1 and G2.
    acute_deg : float
        Corners sharper than this (degrees) are G5 findings.
    sharp_deg : float
        Corners in a fillet region sharper than this (degrees) are G4 findings.
    keep_um : float, optional
        Nothing within this distance (um) of a junction's landing is checked. None takes the keep-out the chip's
        ground fillet entries ask for, as the build does.

    Returns
    -------
    dict
        A DRC-shaped answer: ``markers``, ``rules``, ``counts``, ``truncated``, ``elapsed_s``, ``deck``, ``scale``,
        ``offset``, ``layers`` and ``unit``.
    """
    started = time.perf_counter()
    k = UNIT_UM.get(design.get('units') or 'mm', 1000.0)
    scale = 1.0 / k
    if keep_um is None:
        keep_um = keep_um_of(design.get('ground_fillets'))
    metal, zone, components = metal_of(design, keep_um)
    fix = Fixer(metal, components)
    found = {rule[0]: [] for rule in RULES}  # rule id -> [(message, geometry, fixes, note, tiny)]
    skipped = {rule[0]: None for rule in RULES}
    if metal.is_empty:
        skipped = {rule[0]: 'no metal on layer 1' for rule in RULES}
    else:
        for g, w in narrow(metal, min_metal_um, zone):
            sliver_fix, note = fix.sliver(g)
            found['G1'].append((_width_text('metal', w, min_metal_um), g, [sliver_fix], note, w < TINY_UM))
        gaps = metal.envelope.difference(metal)
        for g, w in narrow(gaps, min_gap_um, zone):
            gap_fixes, note = fix.gap(g, w, min_gap_um)
            found['G2'].append((_width_text('gap', w, min_gap_um), g, gap_fixes, note, w < TINY_UM))
        regions = _fillet_regions(design, k)
        if not regions:
            skipped['G3'] = skipped['G4'] = 'no ground fillet region on this chip'
        for region, r in regions:
            _check_fillet_region(found, fix, metal, gaps, zone, region, r, sharp_deg)
        for p, angle in corners(metal, zone):
            if angle < acute_deg - SQUARE_TOL_DEG or angle > 360 - acute_deg + SQUARE_TOL_DEG:
                found['G5'].append(_acute_corner_finding(fix, p, angle))
        # The outline as built: one running out and back along itself (a needle of no width, or of a few nm) is drawn
        # as a line of ground even where the merged metal has none, so it is reported.
        for p, angle, arm in outline_needles(design, zone):
            found['G6'].append((f'the ground outline runs out {arm:.1f} um and back at {angle:.1f} deg (a needle)', p,
                                [], 'rebuild; if it stays, report it', False))
    markers, summary, counts, truncated = [], [], {'error': 0, 'warning': 0}, False
    for rule in RULES:
        rule_id, name, severity = rule
        summary.append({'id': rule_id, 'name': name, 'severity': severity, 'class': '', 'count': len(found[rule_id]),
                        'skipped': skipped[rule_id]})
        counts[severity] += len(found[rule_id])
        for message, geom, fixes, note, tiny in found[rule_id]:
            if len(markers) >= MAX_MARKERS:
                truncated = True
                break
            markers.append(_marker(rule, message, geom, scale, fixes, note, tiny))
    return {'markers': markers, 'rules': summary, 'counts': counts, 'truncated': truncated,
            'elapsed_s': round(time.perf_counter() - started, 3), 'deck': LABEL, 'scale': scale, 'offset': [0.0, 0.0],
            'layers': ['1/0'], 'unit': design.get('units') or 'mm'}
