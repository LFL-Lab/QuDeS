"""A coarse picture of some roles, to rank library components against a piece of a GDS file before fitting any of them.

The picture is a grid of N x N cells over a bounding box, one plane per role, filled by the even-odd rule over every
ring so holes stay empty. Shapes are compared after scaling both to the same box. A component whose parameters are far
from the target's therefore still looks like it: what ranks it is the form (where the pads, gaps and holes are), not
the size.
"""
from __future__ import annotations

import klayout.db as db
import numpy as np

from backend.services.gds_import.regionio import pack

N = 32  # cells along each side of the picture


def _edges(region: db.Region) -> np.ndarray:
    """Every ring edge of `region` as rows of (x0, y0, x1, y1) in nm."""
    rows = []
    for rings in pack(region):
        for ring in rings:
            points = np.asarray(ring, dtype=float)
            rows.append(np.hstack([points, np.roll(points, -1, axis=0)]))
    return np.vstack(rows) if rows else np.zeros((0, 4))


def plane(region: db.Region, box: db.Box, n: int = N) -> np.ndarray:
    """Boolean n x n image of `region` over `box`, sampled at cell centers (row 0 is the bottom)."""
    image = np.zeros((n, n), dtype=bool)
    edges = _edges(region)
    if not len(edges) or box.width() <= 0 or box.height() <= 0:
        return image
    x0, y0, x1, y1 = edges[:, 0], edges[:, 1], edges[:, 2], edges[:, 3]
    xs = box.left + (np.arange(n) + 0.5) * box.width() / n
    ys = box.bottom + (np.arange(n) + 0.5) * box.height() / n
    with np.errstate(divide='ignore', invalid='ignore'):
        for row, y in enumerate(ys):
            # A scanline: the x where each edge crosses it, then even-odd fill between the sorted crossings.
            cross = ((y0 <= y) & (y1 > y)) | ((y1 <= y) & (y0 > y))
            if not cross.any():
                continue
            crossings = np.sort(x0[cross] + (y - y0[cross]) * (x1[cross] - x0[cross]) / (y1[cross] - y0[cross]))
            image[row] = (np.searchsorted(crossings, xs, side='left') % 2) == 1
    return image


def stack(roles: dict[str, db.Region], box: db.Box, keys: list[str], n: int = N) -> np.ndarray:
    """One plane per role in `keys`, in that order, as an array of shape (len(keys), n, n); a missing role is empty."""
    return np.stack([plane(roles[k], box, n) if k in roles else np.zeros((n, n), dtype=bool) for k in keys])


def iou(a: np.ndarray, b: np.ndarray) -> float:
    """Intersection over union of two pictures (1 when both are empty)."""
    union = np.logical_or(a, b).sum()
    return float(np.logical_and(a, b).sum() / union) if union else 1.0


def _dilate(a: np.ndarray) -> np.ndarray:
    """The picture grown by one pixel along both axes, diagonals included."""
    grown = a.copy()
    for axis in (-1, -2):
        grown = grown | np.roll(grown, 1, axis=axis) | np.roll(grown, -1, axis=axis)
    return grown


def similarity(a: np.ndarray, b: np.ndarray) -> float:
    """Like iou, but a pixel counts as shared when the other picture has it within one pixel.

    Thin shapes such as a bend or a line are then not lost to half a pixel of difference.
    """
    total = a.sum() + b.sum()
    if not total:
        return 1.0
    return float((np.logical_and(a, _dilate(b)).sum() + np.logical_and(b, _dilate(a)).sum()) / total)


# The eight ways to turn a shape by quarter turns and optionally mirror it: (rotation degrees, mirror).
ORIENTATIONS = [(0, False), (90, False), (180, False), (270, False), (0, True), (90, True), (180, True), (270, True)]


def oriented(roles: dict[str, db.Region], rotation: int, mirror: bool) -> dict[str, db.Region]:
    """`roles` turned about the origin the way KLayout does it: mirror about the x axis, then rotate."""
    transform = db.ICplxTrans(1.0, float(rotation), mirror, 0, 0)
    return {key: region.transformed(transform) for key, region in roles.items()}
