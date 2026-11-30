"""Feature sizes of the metal geometry, for the suggested lengths of the fine-mesh rules (mesh_rules.py).

Everything is 2D, per GDS layer, in micrometers. A feature is the distance between two facing metal edges: across a
trace or pad (a width) or across a gap to the next conductor (a gap). :func:`edge_features` measures it along every
edge, and :func:`governing_feature` picks the one that sets a body's mesh length.
"""
from __future__ import annotations

import math

import numpy as np
import shapely
from shapely.geometry import Polygon
from shapely.geometry.polygon import orient

# Two edges face each other when their outward normals are within about 60 degrees of opposite (cosine below
# _OPPOSED) and the line between their closest points runs along both normals (cosine at least _ALONG).
_OPPOSED = -0.5
_ALONG = 0.5
_MIN_SEG = 1e-6  # shortest edge that counts, in um


def _segments(parts: list[Polygon], piece: float, skip_box=None):
    """Cut the edges of all parts into pieces of at most `piece` um, with unit normals pointing away from the metal.

    Edges on `skip_box`, the chip or region outline, face nothing and are left out.

    Returns
    -------
    tuple of ndarray or None
        ``(start, end, owner, normal, edge_start, edge_end)`` per piece, where `owner` is the part index and the last
        two give the whole polygon edge the piece was cut from. None when no edge is left.
    """
    a_all, b_all, owner = [], [], []
    for k, part in enumerate(parts):
        # Exterior counterclockwise and holes clockwise, so the right-hand normal points out of the metal.
        p = orient(part, 1.0)
        for ring in [p.exterior, *p.interiors]:
            c = np.asarray(ring.coords)[:, :2]
            a_all.append(c[:-1])
            b_all.append(c[1:])
            owner.append(np.full(len(c) - 1, k))
    if not a_all:
        return None
    a, b, owner = np.vstack(a_all), np.vstack(b_all), np.concatenate(owner)
    if skip_box is not None:
        x0, y0, x1, y1 = skip_box
        tol = 1e-3  # um
        on = ((np.abs(a[:, 0] - b[:, 0]) < tol) & ((np.abs(a[:, 0] - x0) < tol) | (np.abs(a[:, 0] - x1) < tol))) | (
            (np.abs(a[:, 1] - b[:, 1]) < tol) & ((np.abs(a[:, 1] - y0) < tol) | (np.abs(a[:, 1] - y1) < tol)))
        a, b, owner = a[~on], b[~on], owner[~on]
    d = b - a
    length = np.hypot(d[:, 0], d[:, 1])
    keep = length > _MIN_SEG
    a, b, owner, d, length = a[keep], b[keep], owner[keep], d[keep], length[keep]
    if not len(a):  # every edge was on the skip box or too short
        return None
    normals = np.stack([d[:, 1], -d[:, 0]], axis=1) / length[:, None]
    # Cut long edges into pieces so a feature is measured along the edge, not just at a segment's closest point.
    n = np.maximum(1, np.ceil(length / piece)).astype(int)
    rep = np.repeat(np.arange(len(a)), n)
    t0 = np.concatenate([np.arange(k) / k for k in n])
    t1 = t0 + np.repeat(1.0 / n, n)
    pa = a[rep] + d[rep] * t0[:, None]
    pb = a[rep] + d[rep] * t1[:, None]
    # Each piece also keeps the whole polygon edge it was cut from.
    return pa, pb, owner[rep], normals[rep], a[rep], b[rep]


def edge_features(parts: list[Polygon], piece: float = 2.0, r0: float = 2.0, r_max: float = 400.0,
                  skip_box=None, measure=None, widths_only: bool = False):
    """Measure, for every edge piece, the distance to the nearest facing metal edge.

    Parameters
    ----------
    parts : list of Polygon
        The metal bodies of one layer, in um.
    piece : float
        Longest edge piece, in um.
    r0, r_max : float
        First and largest search radius, in um. The radius doubles until every measured piece has a feature.
    skip_box : tuple, optional
        ``(x0, y0, x1, y1)`` outline whose edges are left out.
    measure : callable, optional
        ``measure(owner, midpoints) -> bool mask`` limits which pieces are measured. All pieces still count as
        targets.
    widths_only : bool
        Measure only across the metal of one body, not across gaps.

    Returns
    -------
    tuple of ndarray or None
        ``(a, b, owner, feature)``: piece start and end points, the owning part, and the feature in um (inf when
        there is none within `r_max` or the piece was not measured). None when there are no edges.
    """
    seg = _segments(parts, piece, skip_box)
    if seg is None:
        return None
    a, b, owner, normals, ea, eb = seg
    lines = shapely.linestrings(np.stack([a, b], axis=1))
    tree = shapely.STRtree(lines)

    feature = np.full(len(lines), np.inf)
    todo = np.arange(len(lines)) if measure is None else np.nonzero(measure(owner, (a + b) / 2))[0]
    r = r0
    while len(todo) and r <= r_max:
        qi, j = tree.query(lines[todo], predicate='dwithin', distance=r)
        i = todo[qi]
        m = np.einsum('ij,ij->i', normals[i], normals[j]) < _OPPOSED
        i, j = i[m], j[m]
        if len(i):
            # Drop a perpendicular from the middle of piece i onto j's whole polygon edge. A foot that has to be
            # clamped onto one of j's vertices means the two only see each other at a corner, such as a pad's top
            # edge and a joined trace's bottom edge at their concave junction. That is not a width or a gap.
            p = (a[i] + b[i]) / 2
            dj = eb[j] - ea[j]
            t = np.einsum('ij,ij->i', p - ea[j], dj) / np.maximum(np.einsum('ij,ij->i', dj, dj), 1e-30)
            corner = (t < 0) | (t > 1)
            q = ea[j] + dj * np.clip(t, 0, 1)[:, None]
            v = q - p
            dist = np.hypot(v[:, 0], v[:, 1])
            vi = np.einsum('ij,ij->i', v, normals[i])
            vj = np.einsum('ij,ij->i', v, normals[j])
            ok = (~corner & (dist > _MIN_SEG) & (np.abs(vi) >= _ALONG * dist) & (np.abs(vj) >= _ALONG * dist)
                  & (vi * vj < 0))
            if widths_only:
                # Across the metal only, where the facing edge lies against the outward normal, and not across a
                # gap to other metal.
                ok &= (vi < 0) & (owner[i] == owner[j])
            if ok.any():
                np.minimum.at(feature, i[ok], dist[ok])
        todo = todo[~np.isfinite(feature[todo])]
        r *= 2
    return a, b, owner, feature


def governing_feature(feature: np.ndarray, length: np.ndarray, share: float) -> float:
    """Return the smallest feature found along at least `share` of the edge length.

    This is a length-weighted quantile of `feature`, with `share` between 0 and 1. Returns inf when no feature is
    finite.

    Notes
    -----
    Tiny local details, such as a 1 um step at a junction lead or a sharp tip, are left to AEDT's
    geometry-conforming initial mesh and adaptive refinement. A length mesh on the whole object for them would be
    enormous.
    """
    m = np.isfinite(feature)
    if not m.any():
        return math.inf
    order = np.argsort(feature[m])
    f, cum = feature[m][order], np.cumsum(length[m][order])
    k = int(np.searchsorted(cum, share * length.sum()))
    return float(f[min(k, len(f) - 1)])
