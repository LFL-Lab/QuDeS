"""The app's conductors as a QCap layout, a dataset GDS read as QCap reads it, and QCap's nets mapped back.

QCap's convention comes from SQuADDS ``squadds.ml.capacitance``. A layout is one chip face. The ground is the union of
the polygons on GDS layer 1/0. The conductors are the connected bodies of the polygons on 1/10, named C1..Cn in file
order, so the body of the first polygon is C1. A body touching the ground is merged into it. The capacitance matrix
comes back ground first.

App to QCap (``problem_to_gds``). Every conductor of a Problem (services/qcap/geometry.py) is written part by part, the
ground on 1/0 and the others on 1/10 in Problem order. Polygons with holes are written as GDS keyhole polygons (gdstk's
boolean output), as Qiskit Metal's own GDS export does. A net that the window cut into separate parts becomes several
QCap bodies. ``merge_bodies`` joins them again by adding their rows and columns. That is exact: shorting nets i and j
puts them at one potential, and the charge on the joined net is the sum of theirs.

Dataset GDS (``read_gds``). The GDS is read the same way QCap reads it, so the Capacitance database draws the very nets
QCap and Q3D solved, named C1..Cn in file order.
"""
from __future__ import annotations

from pathlib import Path

import numpy as np
from shapely.geometry import MultiPolygon, Point, Polygon
from shapely.ops import unary_union
from shapely.validation import make_valid

from backend.services.qcap.geometry import GROUND, Problem

GROUND_LAYER = (1, 0)
CONDUCTOR_LAYER = (1, 10)
# The training set's substrate, as the SQuADDS_PlanarCapacitance dataset card gives it.
TRAIN_EPS_R = 11.45  # silicon permittivity of the training set
TRAIN_THICKNESS_UM = 350.0  # substrate thickness of the training set, in um
VALIDATED_SIGNALS = 7  # the most conductors (plus ground) the app accepts without a note: the app's own limit


class QcapLayoutError(ValueError):
    """A layout QCap cannot take, or a QCap result that does not map back onto the layout."""


def _parts(g) -> list[Polygon]:
    """The non-empty polygons of a shapely geometry (polygon, multipolygon or collection)."""
    if g is None or g.is_empty:
        return []
    if isinstance(g, Polygon):
        return [g]
    if isinstance(g, MultiPolygon):
        return [p for p in g.geoms if not p.is_empty]
    return [p for p in getattr(g, 'geoms', []) if isinstance(p, Polygon) and not p.is_empty]


def _gds_polygons(poly: Polygon, layer: tuple[int, int]):
    """The gdstk polygons of one shapely polygon, its holes cut in as keyholes."""
    import gdstk

    outer = gdstk.Polygon(list(poly.exterior.coords)[:-1], layer=layer[0], datatype=layer[1])
    if not poly.interiors:
        return [outer]
    holes = [gdstk.Polygon(list(r.coords)[:-1]) for r in poly.interiors]
    return gdstk.boolean(outer, holes, 'not', layer=layer[0], datatype=layer[1])


def problem_to_gds(prob: Problem, path: Path | str) -> list[str]:
    """Write a capacitance Problem as a QCap GDS in um.

    Only one chip face is allowed, because QCap was trained on planar layouts and knows no flip-chip gap.

    Returns
    -------
    list of str
        The net of every QCap body, C1..Cn in order.

    Raises
    ------
    QcapLayoutError
        For a flip-chip selection, a window with no ground, or no conductor besides the ground.
    """
    import gdstk

    if prob.stack.faces != 1:
        raise QcapLayoutError('QCap handles one chip face; this selection spans a flip-chip pair')
    grounds = [c for c in prob.conductors if c.ground]
    if not grounds:
        raise QcapLayoutError('QCap needs a ground plane in the window; there is none (widen the margin)')
    cell = gdstk.Cell('QCAP')
    for conductor in grounds:
        for polygon in conductor.polygons():
            cell.add(*_gds_polygons(polygon, GROUND_LAYER))
    body_nets: list[str] = []
    for conductor in prob.conductors:
        if conductor.ground:
            continue
        for polygon in conductor.polygons():
            cell.add(*_gds_polygons(polygon, CONDUCTOR_LAYER))
            body_nets.append(conductor.name)
    if not body_nets:
        raise QcapLayoutError('No conductor besides the ground in the window')
    lib = gdstk.Library(unit=1e-6, precision=1e-9)
    lib.add(cell)
    lib.write_gds(str(path))
    return body_nets


def assign_bodies(points: list[tuple[float, float]], prob: Problem, tol_um: float = 0.5) -> list[str]:
    """The Problem net of each QCap body, from one point inside each body as the worker reports them.

    Each point goes to the nearest non-ground conductor, which must be within ``tol_um``.

    Raises
    ------
    QcapLayoutError
        If a point matches no net.
    """
    nets = []
    for x, y in points:
        point = Point(x, y)
        best, best_distance = None, float('inf')
        for conductor in prob.conductors:
            if conductor.ground:
                continue
            distance = conductor.geom.distance(point)
            if distance < best_distance:
                best, best_distance = conductor.name, distance
        if best is None or best_distance > tol_um:
            raise QcapLayoutError(f'A QCap conductor at ({x:.1f}, {y:.1f}) um matches no net of the layout')
        nets.append(best)
    return nets


def merge_bodies(matrix: np.ndarray, body_nets: list[str]) -> tuple[list[str], np.ndarray]:
    """Join the QCap bodies of each net by adding their rows and columns.

    Parameters
    ----------
    matrix : ndarray, shape (n+1, n+1)
        QCap's matrix, ground first, then the bodies.
    body_nets : list of str
        The net of each body.

    Returns
    -------
    tuple
        The distinct nets (ground first, then in order of first appearance) and their matrix.

    Raises
    ------
    QcapLayoutError
        If the matrix does not have one row per body plus ground.
    """
    matrix = np.asarray(matrix, float)
    if matrix.shape != (len(body_nets) + 1, len(body_nets) + 1):
        raise QcapLayoutError(f'QCap returned a {matrix.shape} matrix for {len(body_nets)} conductors')
    nets = [GROUND] + list(dict.fromkeys(body_nets))
    idx = [0] + [nets.index(n) for n in body_nets]
    P = np.zeros((len(nets), len(idx)))
    P[idx, np.arange(len(idx))] = 1.0
    return nets, P @ matrix @ P.T


def _layer_polygons(top_cell, scale: float) -> tuple[list, list]:
    """The valid, non-empty ground and conductor polygons of a cell, in um."""
    ground_polys, conductor_polys = [], []
    for poly in top_cell.get_polygons():
        key = (poly.layer, poly.datatype)
        if key not in (GROUND_LAYER, CONDUCTOR_LAYER):
            continue
        g = make_valid(Polygon(np.asarray(poly.points) * scale))
        if not isinstance(g, (Polygon, MultiPolygon)):
            g = unary_union(_parts(g))
        if g.is_empty or g.area <= 0:
            continue
        if key == GROUND_LAYER:
            ground_polys.append(g)
        else:
            conductor_polys.append(g)
    return ground_polys, conductor_polys


def _connected_bodies(polys: list) -> list:
    """The connected bodies of touching polygons, ordered by their first polygon (union-find)."""
    n = len(polys)
    parent = list(range(n))

    def find(a: int) -> int:
        while parent[a] != a:
            parent[a] = parent[parent[a]]
            a = parent[a]
        return a

    for i in range(n):
        for j in range(i + 1, n):
            if polys[i].intersects(polys[j]):
                parent[find(j)] = find(i)
    groups: dict[int, list[int]] = {}
    for i in range(n):
        groups.setdefault(find(i), []).append(i)
    return [unary_union([polys[i] for i in g]) for g in sorted(groups.values(), key=lambda g: g[0])]


def read_gds(path: Path | str) -> tuple[Polygon | MultiPolygon, list]:
    """Read a QCap-convention GDS as QCap reads it.

    The ground is the union of layer 1/0 and the bodies are the connected pieces of 1/10 in file order. Bodies that
    touch the ground join it.

    Returns
    -------
    tuple
        ``(ground, bodies)`` in um, the bodies being the floating conductors.

    Raises
    ------
    QcapLayoutError
        If the file has no top cell, no ground, no conductor, or nothing floating.
    """
    import gdstk

    lib = gdstk.read_gds(str(path))
    scale = lib.unit / 1e-6
    tops = lib.top_level()
    if not tops:
        raise QcapLayoutError(f'{Path(path).name} has no top cell')
    ground_polys, conductor_polys = _layer_polygons(tops[0], scale)
    if not ground_polys:
        raise QcapLayoutError(f'{Path(path).name} has no ground on layer 1/0')
    if not conductor_polys:
        raise QcapLayoutError(f'{Path(path).name} has no conductor on layer 1/10')
    ground = unary_union(ground_polys)
    floating = []
    for body in _connected_bodies(conductor_polys):
        if body.intersects(ground):
            ground = unary_union([ground, body])
        else:
            floating.append(body)
    if not floating:
        raise QcapLayoutError('Every conductor touches the ground: nothing floating')
    return ground, floating
