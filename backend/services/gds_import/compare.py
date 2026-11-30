"""How far apart two sets of roles are.

The measure is the XOR of the two regions: what one has and the other does not. ``max_dev_um`` is the width of the
widest piece of that difference. A region survives being shrunk by ``d`` on every side only if it is wider than ``2d``,
so shrinking the XOR until nothing is left finds that width. A long thin sliver, such as an edge off by a few
nanometers, is a small deviation; a missing island is a large one.
"""
from __future__ import annotations

import klayout.db as db

from backend.services.gds_import.regionio import tol_nm_of, unit_um
from backend.services.gds_import.roles import area_um2, normalize

# Most difference markers a report lists, so a badly wrong rebuild does not flood the Design tab.
MAX_MARKERS = 200


def xor_roles(a: dict[str, db.Region], b: dict[str, db.Region]) -> dict[str, db.Region]:
    """The per-role XOR of two sets of roles, leaving out the roles where they agree.

    Parameters
    ----------
    a, b : dict of str to klayout.db.Region
        Roles as in roles.py. Both are normalized first.

    Returns
    -------
    dict of str to klayout.db.Region
        The non-empty differences, keyed by role.
    """
    a, b = normalize(a), normalize(b)
    differences = {}
    for key in set(a) | set(b):
        difference = (a.get(key) or db.Region()) ^ (b.get(key) or db.Region())
        if not difference.is_empty():
            differences[key] = difference
    return differences


def width_nm(region: db.Region, cap_nm: int = 1 << 20) -> int:
    """Width of the widest piece of `region`, in nm.

    The region is shrunk by growing amounts until it disappears: first doubling to bracket the width, then bisecting
    to one grid unit. The search stops at `cap_nm`.
    """
    if region.is_empty():
        return 0
    low, high = 0, 2
    while high < cap_nm and not region.sized(-(high // 2)).is_empty():
        low, high = high, high * 2
    while high - low > 1:
        mid = (low + high) // 2
        if region.sized(-(mid // 2)).is_empty():
            high = mid
        else:
            low = mid
    return high


def within(diff: dict[str, db.Region], tol_nm: int) -> bool:
    """True when no piece of the difference is wider than `tol_nm`."""
    return all(region.sized(-(tol_nm // 2)).is_empty() for region in diff.values())


def score(a: dict[str, db.Region], b: dict[str, db.Region]) -> float:
    """XOR area over union area, summed over every role: 0 when identical, 1 when nothing is in common."""
    a, b = normalize(a), normalize(b)
    union = 0.0
    xor = 0.0
    for key in set(a) | set(b):
        region_a, region_b = a.get(key) or db.Region(), b.get(key) or db.Region()
        union += (region_a | region_b).area()
        xor += (region_a ^ region_b).area()
    return xor / union if union else 0.0


def _bbox_um(poly: db.Polygon) -> list[float]:
    """The bounding box of a polygon on the import's grid (1 nm, or the file's finer unit) as [left, bottom, right, top] in micrometers."""
    box = poly.bbox()
    return [round(v * unit_um(), 4) for v in (box.left, box.bottom, box.right, box.top)]


def report(source: dict[str, db.Region], built: dict[str, db.Region], tol_um: float) -> dict:
    """Per-role comparison of the source with a rebuilt layout, the way the Design tab shows it.

    Parameters
    ----------
    source : dict of str to klayout.db.Region
        Roles read from the GDS file.
    built : dict of str to klayout.db.Region
        Roles of the layout the tool built.
    tol_um : float
        Widest difference, in micrometers, that still counts as equivalent.

    Returns
    -------
    dict
        ``tolerance_um``, ``max_dev_um``, ``equivalent``, one row per role under ``roles`` (areas in um2, the widest
        deviation in um, polygon counts, ``ok``) and up to `MAX_MARKERS` bounding boxes of missing or extra pieces
        under ``markers``.
    """
    source, built = normalize(source), normalize(built)
    tol_nm = tol_nm_of(tol_um)
    rows = []
    markers = []
    worst = 0
    for key in sorted(set(source) | set(built)):
        a, b = source.get(key) or db.Region(), built.get(key) or db.Region()
        diff = a ^ b
        deviation = width_nm(diff)
        missing, extra = a - b, b - a
        rows.append({
            'role': key, 'source_um2': round(area_um2(a), 6), 'built_um2': round(area_um2(b), 6),
            'xor_um2': round(area_um2(diff), 6), 'missing_um2': round(area_um2(missing), 6),
            'extra_um2': round(area_um2(extra), 6), 'max_dev_um': round(deviation * unit_um(), 6),
            'source_polygons': a.count(), 'built_polygons': b.count(),
            'ok': deviation <= tol_nm,
        })
        worst = max(worst, deviation)
        if deviation <= tol_nm:
            continue
        for kind, region in (('missing', missing), ('extra', extra)):
            for poly in region.merged().each():
                if len(markers) < MAX_MARKERS and width_nm(db.Region(poly)) > tol_nm:
                    markers.append({'role': key, 'kind': kind, 'bbox': _bbox_um(poly)})
    return {'tolerance_um': tol_um, 'max_dev_um': round(worst * unit_um(), 6), 'equivalent': all(r['ok'] for r in rows),
            'roles': rows, 'markers': markers}
