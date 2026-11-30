"""Air bridge rules for the DRC (services/drc.py).

The rule's layer is the bridge layer. Its layer2 is the landing layer, whose shapes mark where a bridge lands on the
metal below it.

A bridge is two rectangular feet joined by a narrower rectangular crossover, 12 vertices in all, possibly rotated. The
bridge shapes are merged first, so a bridge drawn as two foot rectangles plus a crossover rectangle comes out as the
same polygon. Each bridge is brought into its own frame (x along the bridge, y across it) and measured there:

- crossover length and width: the neck's extent along and across the bridge;
- foot width: the bridge's extent across it;
- foot lengths: from each end to the neck.

Bridges are binned by crossover length, using the deck's "span_bins" (see `parse_bins`). A polygon that is not two
feet and a crossover is reported by the "structure" measure and skipped by the measuring ones.
"""
from __future__ import annotations

import math

import klayout.db as db

MEASURES = ('symmetric', 'rectangular', 'structure', 'short_edges', 'crossover_width', 'landing_width_extra',
            'landing_length', 'landing_valid', 'pitch')
NO_VALUE = ('symmetric', 'rectangular', 'structure', 'landing_valid')
BINNED = ('crossover_width', 'landing_length')  # compared per bin (the rule's `bin`: 1, 2, ...)
TOL = 3.0  # database units: a rotated bridge is rounded to the grid
LABELS = {'crossover_width': 'Crossover width', 'landing_width_extra': 'Landing width past the crossover width',
          'landing_length': 'Landing length'}
BRIDGE_VERTICES = 12  # two rectangular feet and a narrower crossover between them
NECK_CORNERS = 4  # the corners where the crossover meets the feet


def parse_bins(raw) -> list[dict]:
    """Read the deck's crossover-length bins, in um. The first is bin 1.

    Each bin is ``{"from": lo, "upto": hi}`` (lo <= L <= hi) or ``{"over": lo, "upto": hi}`` (lo < L <= hi).

    Raises
    ------
    ValueError
        Saying what is wrong.
    """
    if not isinstance(raw, list) or not raw:
        raise ValueError('span_bins must be a list of {"from" or "over": um, "upto": um}.')
    bins = []
    for n, entry in enumerate(raw, 1):
        try:
            if 'from' in entry:
                low, inclusive = float(entry['from']), True
            else:
                low, inclusive = float(entry['over']), False
            high = float(entry['upto'])
        except (KeyError, TypeError, ValueError) as exc:
            raise ValueError(f'span bin {n} must be {{"from" or "over": um, "upto": um}}.') from exc
        if not high > low:
            raise ValueError(f'span bin {n}: upto must be above from / over.')
        bins.append({'from' if inclusive else 'over': low, 'upto': high})
    return bins


def bin_of(length_um: float, bins: list[dict]) -> int | None:
    """Return the 1-based bin a crossover length (um) falls in, or None."""
    for i, entry in enumerate(bins, 1):
        if 'from' in entry:
            above_low = entry['from'] <= length_um
        else:
            above_low = entry['over'] < length_um
        if above_low and length_um <= entry['upto']:
            return i
    return None


class Frame:
    """A bridge polygon in its own axes: x along its length, y across, origin at the middle of its extent."""

    def __init__(self, poly: db.Polygon):
        edges = [(e.p1.x, e.p1.y, e.p2.x, e.p2.y) for e in poly.each_edge(0)]
        x1, y1, x2, y2 = max(edges, key=lambda e: math.hypot(e[2] - e[0], e[3] - e[1]))
        self.theta = math.atan2(y2 - y1, x2 - x1)
        self.pts = self._local(poly, 0, 0, self.theta)
        if self._extent(1) > self._extent(0):  # the long way is across: turn a quarter
            self.theta += math.pi / 2
            self.pts = self._local(poly, 0, 0, self.theta)
        xs, ys = [p[0] for p in self.pts], [p[1] for p in self.pts]
        self.cx, self.cy = (min(xs) + max(xs)) / 2, (min(ys) + max(ys)) / 2
        self.pts = [(x - self.cx, y - self.cy) for x, y in self.pts]
        self.poly = poly

    @staticmethod
    def _local(poly, ox, oy, theta):
        """Return the polygon's hull points rotated by -theta about (ox, oy)."""
        c, s = math.cos(theta), math.sin(theta)
        return [((p.x - ox) * c + (p.y - oy) * s, -(p.x - ox) * s + (p.y - oy) * c) for p in poly.each_point_hull()]

    def _extent(self, axis: int) -> float:
        """Return the bridge's extent along one local axis (0: x, 1: y)."""
        values = [p[axis] for p in self.pts]
        return max(values) - min(values)

    def to_local(self, poly: db.Polygon) -> list[tuple[float, float]]:
        """Return another polygon's hull points in this bridge's frame."""
        pts = self._local(poly, 0, 0, self.theta)
        return [(x - self.cx, y - self.cy) for x, y in pts]

    def symmetric(self) -> bool:
        """Whether every corner has a partner mirrored across the length axis, and across the width axis."""
        for sx, sy in ((1, -1), (-1, 1)):
            for x, y in self.pts:
                if not any(abs(sx * x - u) <= TOL and abs(sy * y - v) <= TOL for u, v in self.pts):
                    return False
        return True

    def rectangular(self) -> bool:
        """Whether every edge runs along or across the bridge."""
        n = len(self.pts)
        for i in range(n):
            (x1, y1), (x2, y2) = self.pts[i], self.pts[(i + 1) % n]
            if abs(x2 - x1) > TOL and abs(y2 - y1) > TOL:
                return False
        return True

    def feet_and_crossover(self) -> dict | None:
        """Measure the bridge as two feet and a crossover, or return None for any other shape.

        Returns
        -------
        dict or None
            ``{crossover_length, crossover_width, foot_width, foot_a, foot_b}`` in database units.
        """
        xs, ys = [p[0] for p in self.pts], [p[1] for p in self.pts]
        xmin, xmax, half = min(xs), max(xs), (max(ys) - min(ys)) / 2
        neck = [p for p in self.pts if abs(abs(p[1]) - half) > TOL]
        if len(self.pts) != BRIDGE_VERTICES or len(neck) != NECK_CORNERS or not self.rectangular():
            return None
        inner = [abs(p[1]) for p in neck]
        if max(inner) - min(inner) > TOL:
            return None
        if not (any(p[1] > 0 for p in neck) and any(p[1] < 0 for p in neck)):
            return None
        nx = sorted(p[0] for p in neck)
        if abs(nx[0] - nx[1]) > TOL or abs(nx[2] - nx[3]) > TOL:
            return None
        return {'crossover_length': nx[3] - nx[0], 'crossover_width': 2 * inner[0], 'foot_width': 2 * half,
                'foot_a': nx[0] - xmin, 'foot_b': xmax - nx[3]}


def _violates(measured: float, target: float) -> bool:
    """Whether a measured length misses an "==" target by more than a database unit."""
    return abs(measured - target) > 1


PARALLEL_DEG = 1.0  # bridges whose directions differ by less than this are parallel (pitch)


def _pitch_off(pitch: float, target: float, tol: float, op: str) -> bool:
    """Whether a pitch fails "pitch <op> target" with tolerance `tol` (all in database units)."""
    if op == '>=':
        return pitch < target - tol
    if op == '<=':
        return pitch > target + tol
    return abs(pitch - target) > tol


def _pitch(bridges: db.Region, rule: dict, dbu: float) -> list:
    """Check the bridge pitch.

    Each bridge's center-to-center distance to its nearest parallel bridge is compared with the rule's op and value.
    ``==`` holds within one grid step, the rule's "grid_um", since the bridges' centers are on the grid. A bridge with
    no parallel bridge is not measured. The distance is straight between the centers, which on a bend is the chord, a
    little under the spacing along the line.
    """
    polys = list(bridges.each())
    frames = [Frame(p) for p in polys]
    centers = [(p.bbox().center().x, p.bbox().center().y) for p in polys]
    target, tol = rule['value'] / dbu, max(1.0, rule.get('grid_um', 0.001) / dbu)
    op = rule.get('op') or '=='
    found = []
    for i, (poly, frame) in enumerate(zip(polys, frames)):
        nearest = None
        for j, other in enumerate(frames):
            turn = math.degrees(abs(frame.theta - other.theta)) % 180
            if j == i or min(turn, 180 - turn) > PARALLEL_DEG:
                continue
            distance = math.hypot(centers[j][0] - centers[i][0], centers[j][1] - centers[i][1])
            nearest = distance if nearest is None else min(nearest, distance)
        if nearest is None:
            continue
        if _pitch_off(nearest, target, tol, op):
            found.append((poly, f'Pitch to the nearest parallel bridge {nearest * dbu:.4g} um is not {op} '
                                f'{rule["value"]:g} um'))
    return found


def bridge(regions: dict, rule: dict, dbu: float) -> list:
    """Run one air bridge rule (its "measure") on every bridge of the bridge layer.

    Parameters
    ----------
    regions : dict
        Layer key to klayout.db.Region.
    rule : dict
        A validated bridge rule, with "measure", "value", "bin" and the deck's "bins".
    dbu : float
        The database unit, um.

    Returns
    -------
    list
        (polygon, message) findings, in database units.
    """
    measure = rule['measure']
    bridges = regions.get(rule['layer']) or db.Region()
    landings = regions.get(rule['layer2']) or db.Region()
    if measure == 'pitch':
        return _pitch(bridges, rule, dbu)
    target = rule['value'] / dbu if rule['value'] else 0
    found = []
    for poly in bridges.each():
        frame = Frame(poly)
        if measure == 'symmetric':
            if not frame.symmetric():
                found.append((poly, 'The bridge is not symmetric along its length and width axes'))
            continue
        if measure == 'rectangular':
            if not frame.rectangular():
                found.append((poly, 'A foot or the crossover is not rectangular'))
            continue
        if measure == 'short_edges':  # exactly four boundary edges of exactly this length (the feet's short sides)
            n = sum(1 for e in poly.each_edge(0) if abs(e.length() - target) <= 1)
            if n != 4:
                found.append((poly, f'The bridge has {n} edges of {rule["value"]:g} um (exactly 4 expected)'))
            continue
        parts = frame.feet_and_crossover()
        if measure == 'structure':
            if parts is None:
                found.append((poly, 'The crossover must join two rectangular feet (12 vertices in all)'))
            elif abs(parts['foot_a'] - parts['foot_b']) > TOL:
                found.append((poly, 'The two feet are not the same size'))
            continue
        if parts is None:
            continue  # reported by the structure rule
        length_bin = bin_of(parts['crossover_length'] * dbu, rule['bins'])
        marks = list(landings.overlapping(db.Region(poly)).each())
        if measure == 'landing_valid':
            if length_bin is None:
                length_um = parts['crossover_length'] * dbu
                found += [(m, f'Landing on a bridge whose crossover length {length_um:.3g} um fits no bin')
                          for m in marks]
            continue
        if measure in BINNED and length_bin != rule['bin']:
            continue
        if measure == 'crossover_width':
            if _violates(parts['crossover_width'], target):
                width_um = parts['crossover_width'] * dbu
                found.append((poly, f'Crossover width {width_um:.3g} um is not {rule["value"]:g} um'))
            continue
        for mark in marks:
            local = frame.to_local(mark)
            if measure == 'landing_width_extra':
                measured = (max(p[1] for p in local) - min(p[1] for p in local)) - parts['crossover_width']
            else:
                measured = max(p[0] for p in local) - min(p[0] for p in local)
            if _violates(measured, target):
                found.append((mark, f'{LABELS[measure]} {measured * dbu:.3g} um is not {rule["value"]:g} um'))
    if measure == 'landing_valid':  # landing shapes that sit on no bridge at all
        loose = landings - landings.overlapping(bridges)
        found += [(m, 'Landing shape is not on a bridge foot') for m in loose.each()]
    return found
