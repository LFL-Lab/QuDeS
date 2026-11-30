"""What the mesh viewer shows of the Mesh page's initial mesh.

The viewer lists the mesh's groups, draws the surface of any set of them and cuts sections through the volumes. This
module works on the arrays ``export.py`` wrote, with numpy only, because the main environment has no meshio.

Each group is a physical group of the Gmsh mesh. Its kind decides how the viewer lists and colors it:

- ``volume``: substrate or vacuum. Drawn by its outside faces and cut by sections.
- ``conductor``: ``conductor_<net>``, the metal of a net (zero-thickness surfaces on the substrate top).
- ``refine``: a piece of a conductor meshed by a fine-mesh rule, named ``conductor_<net>@refine_<kind>_<layer>_<k>``.
  Examples are a division of a ground band or the part of a body with its own length.
- ``gap``: the substrate in a cutout that has a gap rule.
- ``interface``: the face between two volumes (``substrate___vacuum``) or the outer wall (``vacuum___None``).
- ``port``: the sheet of a port (``port_<name>``) or of a junction (``junction_<key>``). A lumped port lies in the
  metal plane, a wave port on a side of the box.
- ``other``: anything else.

In a 2D mode-analysis mesh the domains are surface groups (``substrate``, ``vacuum``) and the conductor outlines are
line groups.
"""
from __future__ import annotations

import base64
import json
import re
from pathlib import Path

import numpy as np

from backend.services.file_cache import LoadCache

AXES = {'x': 0, 'y': 1, 'z': 2}
# The meshes looked at last. A big one takes hundreds of MB in memory, so only a few are kept.
_cache = LoadCache(3)

_REFINE_RULE = re.compile(r'refine_(\w+?)_(\d+)_(\d+)$')
_GAP_GROUP = re.compile(r'refine_gap_(\d+)_(\d+)$')


class MeshViewError(ValueError):
    """A request the mesh viewer cannot answer, with a message for the user."""


def b64(a: np.ndarray, dtype) -> str:
    """The array as base64 text of its raw bytes in the given dtype."""
    return base64.b64encode(np.ascontiguousarray(a, dtype=dtype).tobytes()).decode('ascii')


def _classify_conductor(name: str) -> tuple[str, str | None, str]:
    """(kind, parent group, label) of a ``conductor_<net>`` group, with or without an ``@rule`` suffix."""
    base, _, rule = name.partition('@')
    net = base.removeprefix('conductor_')
    if not rule:
        return 'conductor', None, net
    match = _REFINE_RULE.match(rule)
    if not match:
        return 'refine', base, f'{net} - {rule}'
    return 'refine', base, f'{net} - {match.group(1)} {int(match.group(3)) + 1}'


def classify(name: str, dim: int) -> tuple[str, str | None, str]:
    """The (kind, parent group, label) of a physical group.

    Parameters
    ----------
    name : str
        Name of the physical group.
    dim : int
        Its topological dimension.

    Returns
    -------
    tuple
        The kind (see the module docstring), the name of the group it refines or None, and the label the viewer
        lists it under.
    """
    if dim == 3 or name in ('substrate', 'vacuum'):
        return 'volume', None, name
    if name.startswith('conductor_'):
        return _classify_conductor(name)
    if name.startswith('port_'):
        return 'port', None, f"port {name.removeprefix('port_')}"
    if name.startswith('junction_'):
        return 'port', None, f"junction {name.removeprefix('junction_')}"
    if name.startswith('refine_gap_'):
        match = _GAP_GROUP.match(name)
        if not match:
            return 'gap', None, name
        return 'gap', None, f'gap {int(match.group(2)) + 1}'
    if '___' in name:
        first, _, second = name.partition('___')
        if second == 'None':
            return 'interface', None, 'outer wall'
        return 'interface', None, f'{first} / {second} interface'
    return 'other', None, name


class MeshData:
    """The viewer arrays of one exported mesh, with the queries the viewer makes of them.

    Parameters
    ----------
    path : Path
        The ``.npz`` file ``export.py`` wrote.
    """

    def __init__(self, path: Path):
        arrays = np.load(path, allow_pickle=False)
        self.points = arrays['points']
        self.tets = arrays['tets']
        self.tet_group = arrays['tet_group']
        self.tris = arrays['tris']
        self.tri_group = arrays['tri_group']
        self.lines = arrays['lines']
        self.line_group = arrays['line_group']
        self.groups = json.loads(str(arrays['groups']))
        self.by_name = {group['name']: i for i, group in enumerate(self.groups)}
        for group in self.groups:
            group['kind'], group['parent'], group['label'] = classify(group['name'], group['dim'])
        self._faces: dict[int, np.ndarray] = {}

    # Summary

    @property
    def bounds(self) -> list[list[float]]:
        """The [min, max] corners of the mesh's bounding box in um."""
        if not len(self.points):
            return [[0, 0, 0], [0, 0, 0]]
        return [self.points.min(axis=0).tolist(), self.points.max(axis=0).tolist()]

    def info(self) -> dict:
        """Element counts, bounds and the group list the viewer shows."""
        listed_keys = ('name', 'dim', 'count', 'kind', 'parent', 'label', 'info')
        groups = [{key: group[key] for key in listed_keys if key in group} for group in self.groups]
        return {'points': int(len(self.points)), 'tets': int(len(self.tets)), 'triangles': int(len(self.tris)),
                'lines': int(len(self.lines)), 'bounds': self.bounds, 'is_3d': bool(len(self.tets)),
                'groups': groups}

    def _index(self, name: str) -> int:
        if name not in self.by_name:
            raise MeshViewError(f'The mesh has no group {name!r}.')
        return self.by_name[name]

    # Surfaces

    def _boundary_faces(self, gi: int) -> np.ndarray:
        """The faces used by exactly one tetrahedron of volume group gi (its outside, interfaces included)."""
        if gi not in self._faces:
            tets = self.tets[self.tet_group == gi]
            faces = np.concatenate([tets[:, [0, 1, 2]], tets[:, [0, 1, 3]], tets[:, [0, 2, 3]], tets[:, [1, 2, 3]]])
            # Rows of sorted corners, so a face matches itself whatever the order of its corners (a single integer key
            # from three point numbers would overflow int64 on a big mesh).
            _, first, counts = np.unique(np.sort(faces, axis=1), axis=0, return_index=True, return_counts=True)
            self._faces[gi] = faces[first[counts == 1]]
        return self._faces[gi]

    def faces_of(self, name: str) -> np.ndarray:
        """The triangles of a group: a volume's outside faces, or a surface group's own triangles."""
        gi = self._index(name)
        if self.groups[gi]['dim'] == 3:
            return self._boundary_faces(gi)
        return self.tris[self.tri_group == gi]

    def surface(self, name: str) -> dict:
        """The surface of a group, with its own vertex list.

        For a volume this is its outside faces, for a 1D group its line elements.

        Returns
        -------
        dict
            ``name``, ``dim``, ``positions`` (base64 float32 xyz per vertex) and ``indices`` (base64 uint32 corners of
            the cells, indexing ``positions``).
        """
        gi = self._index(name)
        group = self.groups[gi]
        if group['dim'] == 1:
            cells = self.lines[self.line_group == gi]
        else:
            cells = self.faces_of(name)
        used, inverse = np.unique(cells, return_inverse=True)
        return {'name': name, 'dim': group['dim'], 'positions': b64(self.points[used], np.float32),
                'indices': b64(inverse.reshape(-1), np.uint32)}

    # Sections

    def section(self, axis: str, pos: float, names: list[str]) -> dict:
        """Cut the tetrahedra of the volume groups ``names`` with the plane ``axis = pos``.

        Parameters
        ----------
        axis : str
            'x', 'y' or 'z'.
        pos : float
            Position of the plane along the axis in um.
        names : list of str
            Groups to cut. Groups that are not volumes are skipped.

        Returns
        -------
        dict
            Per group the cut polygons as triangles and their outlines as line segments (the mesh seen in the plane),
            both base64 float32, and the number of cut triangles.

        Raises
        ------
        MeshViewError
            For an unknown axis or group, or a 2D mesh.
        """
        if axis not in AXES:
            raise MeshViewError("The section axis is 'x', 'y' or 'z'.")
        if not len(self.tets):
            raise MeshViewError('This mesh is 2D: there is no volume to cut.')
        axis_index = AXES[axis]
        cut_groups = {}
        for name in names:
            gi = self._index(name)
            if self.groups[gi]['dim'] != 3:
                continue
            tris, lines = _cut(self.points, self.tets[self.tet_group == gi], axis_index, float(pos))
            cut_groups[name] = {'triangles': b64(tris, np.float32), 'lines': b64(lines, np.float32),
                                'cells': int(len(tris) // 9)}
        return {'axis': axis, 'pos': float(pos), 'groups': cut_groups}


def _cut(points: np.ndarray, tets: np.ndarray, axis: int, pos: float, values: np.ndarray | None = None):
    """Marching tetrahedra for one plane.

    Returns
    -------
    tuple
        Flat float32 triangle corners (n * 3 * 3) and line ends (m * 2 * 3). With ``values`` (one per point) a third
        array follows: the values at the triangle corners (n * 3), interpolated along the cut edges.
    """
    empty = np.zeros(0, np.float32)
    if not len(tets):
        return (empty, empty) if values is None else (empty, empty, empty)
    height = points[tets, axis].astype(np.float64) - pos  # (M, 4) signed distance of each corner from the plane
    positive = height >= 0
    n_positive = positive.sum(axis=1)
    tri_chunks: list[np.ndarray] = []
    line_chunks: list[np.ndarray] = []
    value_chunks: list[np.ndarray] = []
    # id() of an array of crossing points -> the interpolated values there. The arrays stay alive in the lists below
    # for as long as the dict is read, so their ids cannot be reused.
    value_at: dict[int, np.ndarray] = {}

    def edge_points(t_idx: np.ndarray, u: np.ndarray, v: np.ndarray) -> np.ndarray:
        """Crossing of edge (u, v) (columns into each tet) for the tets t_idx: (k, 3)."""
        rows = tets[t_idx]
        iu, iv = rows[np.arange(len(t_idx)), u], rows[np.arange(len(t_idx)), v]
        pu, pv = points[iu].astype(np.float64), points[iv].astype(np.float64)
        hu, hv = height[t_idx, u], height[t_idx, v]
        denom = np.where(hu == hv, 1.0, hu - hv)
        t = (hu / denom)[:, None]
        crossing = pu + t * (pv - pu)
        if values is not None:
            value_at[id(crossing)] = values[iu] + t[:, 0] * (values[iv] - values[iu])
        return crossing

    # One corner on its own side (1 or 3 positive): a triangle on the three edges at that corner.
    single = np.where((n_positive == 1) | (n_positive == 3))[0]
    if len(single):
        odd_is_positive = (n_positive[single] == 1)[:, None]
        odd = np.argmax(np.where(odd_is_positive, positive[single], ~positive[single]), axis=1)
        order = np.argsort(np.arange(4)[None, :] == odd[:, None], axis=1, kind='stable')  # the three others first
        others = order[:, :3]
        corners = [edge_points(single, odd, others[:, k]) for k in range(3)]
        tri_chunks.append(np.stack(corners, axis=1))  # (k, 3 corners, 3)
        if values is not None:
            value_chunks.append(np.stack([value_at[id(x)] for x in corners], axis=1))
        for i, j in ((0, 1), (1, 2), (2, 0)):
            line_chunks.append(np.stack([corners[i], corners[j]], axis=1))

    # Two on each side: a quadrilateral through the four crossing edges, split into two triangles.
    split = np.where(n_positive == 2)[0]
    if len(split):
        order = np.argsort(~positive[split], axis=1, kind='stable')  # positives first
        a, b, c, d = (order[:, k] for k in range(4))
        quad = [edge_points(split, a, c), edge_points(split, a, d), edge_points(split, b, d),
                edge_points(split, b, c)]
        tri_chunks.append(np.stack([quad[0], quad[1], quad[2]], axis=1))
        tri_chunks.append(np.stack([quad[0], quad[2], quad[3]], axis=1))
        if values is not None:
            quad_values = [value_at[id(x)] for x in quad]
            value_chunks.append(np.stack([quad_values[0], quad_values[1], quad_values[2]], axis=1))
            value_chunks.append(np.stack([quad_values[0], quad_values[2], quad_values[3]], axis=1))
        for i, j in ((0, 1), (1, 2), (2, 3), (3, 0)):
            line_chunks.append(np.stack([quad[i], quad[j]], axis=1))

    if not tri_chunks:
        return (empty, empty) if values is None else (empty, empty, empty)
    triangles = np.concatenate(tri_chunks).astype(np.float32).reshape(-1)
    lines = np.concatenate(line_chunks).astype(np.float32).reshape(-1)
    if values is None:
        return triangles, lines
    return triangles, lines, np.concatenate(value_chunks).astype(np.float32).reshape(-1)


def load(path: Path) -> MeshData:
    """The mesh arrays of an export, cached until the file changes.

    Raises
    ------
    MeshViewError
        When the file does not exist yet.
    """
    path = Path(path)
    if not path.is_file():
        raise MeshViewError('There is no mesh to show yet - generate it first.')
    return _cache.get((str(path), path.stat().st_mtime), lambda: MeshData(path))
