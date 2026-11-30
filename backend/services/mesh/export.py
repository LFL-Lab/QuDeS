"""Turn a Gmsh mesh into the compact arrays the mesh viewer works from.

This script runs in the mesh sidecar environment (``tools/mesh_env``, which has meshio and numpy)::

    python export.py <folder with mesh.msh and mesh_tags.json> <out.npz>

The output is a numpy ``.npz`` file that ``view.py`` reads in the main environment, which has numpy but no meshio.
It holds these arrays:

==========  ======  =======  =====================================================================
name        shape   dtype    content
==========  ======  =======  =====================================================================
points      (N, 3)  float32  vertex coordinates in um
tets        (M, 4)  int32    tetrahedra (empty for a 2D mesh)
tet_group   (M,)    int16    volume group index of each tetrahedron
tris        (K, 3)  int32    every triangle of a 2D physical group (conductor, refinement piece, ...)
tri_group   (K,)    int16    group index of each triangle
lines       (L, 2)  int32    line elements of 1D groups (conductor outlines of a 2D mode mesh)
line_group  (L,)    int16    group index of each line
groups      scalar  str      JSON list of ``{'name', 'tag', 'dim', 'count'}``
==========  ======  =======  =====================================================================

A group's index is its position in the ``groups`` list. The outside faces of a volume are not stored. The viewer
derives them from the tetrahedra (the faces used by exactly one of them), see ``view.py``.
"""
from __future__ import annotations

import json
import sys
from pathlib import Path

import meshio
import numpy as np

# meshio cell type -> topological dimension, for the cell types the viewer uses.
_CELL_DIMS = {'tetra': 3, 'triangle': 2, 'line': 1}


def _groups_from_tags(tags: dict) -> list[dict]:
    """The group list from mesh_tags.json.

    An entry is ``[tag, dim]``, or ``[tag, dim, info]`` for a port or junction, where info holds its direction and
    values (see ``mesher.port_info``).
    """
    groups = []
    for name, entry in tags.items():
        group = {'name': name, 'tag': int(entry[0]), 'dim': int(entry[1]), 'count': 0}
        if len(entry) > 2:
            group['info'] = entry[2]
        groups.append(group)
    return groups


def _collect_cells(mesh, index: dict) -> dict[str, list[tuple[np.ndarray, np.ndarray]]]:
    """Per cell type, the (connectivity, group index) blocks of the cells that belong to a known group."""
    parts: dict[str, list[tuple[np.ndarray, np.ndarray]]] = {kind: [] for kind in _CELL_DIMS}
    physical_tags = mesh.cell_data.get('gmsh:physical') or []
    for block, tag_array in zip(mesh.cells, physical_tags):
        if block.type not in parts:
            continue
        dim = _CELL_DIMS[block.type]
        unique_tags, inverse = np.unique(tag_array, return_inverse=True)
        group_of_tag = np.array([index.get((dim, int(tag)), -1) for tag in unique_tags], dtype=np.int16)
        group_ids = group_of_tag[inverse]
        known = group_ids >= 0
        parts[block.type].append((block.data[known].astype(np.int32), group_ids[known]))
    return parts


def _joined(blocks: list[tuple[np.ndarray, np.ndarray]], width: int) -> tuple[np.ndarray, np.ndarray]:
    """Concatenate (connectivity, group index) blocks, or empty arrays of the right shape when there are none."""
    if not blocks:
        return np.zeros((0, width), np.int32), np.zeros(0, np.int16)
    cells = np.concatenate([cells for cells, _ in blocks])
    group_ids = np.concatenate([group_ids for _, group_ids in blocks])
    return cells, group_ids


def export(folder: Path, out: Path) -> dict:
    """Write the viewer arrays of ``folder/mesh.msh`` to ``out``.

    Parameters
    ----------
    folder : Path
        Folder holding ``mesh.msh`` and ``mesh_tags.json``.
    out : Path
        The ``.npz`` file to write.

    Returns
    -------
    dict
        Counts of points, tetrahedra, triangles, lines and groups.
    """
    mesh = meshio.read(folder / 'mesh.msh')
    tags = json.loads((folder / 'mesh_tags.json').read_text())
    groups = _groups_from_tags(tags)
    index = {(group['dim'], group['tag']): i for i, group in enumerate(groups)}
    parts = _collect_cells(mesh, index)

    tets, tet_group = _joined(parts['tetra'], 4)
    tris, tri_group = _joined(parts['triangle'], 3)
    lines, line_group = _joined(parts['line'], 2)
    for group_ids in (tet_group, tri_group, line_group):
        for group_index, count in zip(*np.unique(group_ids, return_counts=True)):
            groups[int(group_index)]['count'] = int(count)

    np.savez_compressed(
        out, points=mesh.points.astype(np.float32), tets=tets, tet_group=tet_group, tris=tris, tri_group=tri_group,
        lines=lines, line_group=line_group, groups=np.array(json.dumps(groups)))
    return {'points': int(len(mesh.points)), 'tets': int(len(tets)), 'triangles': int(len(tris)),
            'lines': int(len(lines)), 'groups': len(groups)}


if __name__ == '__main__':
    print(json.dumps(export(Path(sys.argv[1]), Path(sys.argv[2]))))
