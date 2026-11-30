"""A Gmsh 2.2 mesh file read back, and its conformity: shared by the mesh tests."""
from __future__ import annotations

from pathlib import Path

import numpy as np


def read_msh(path):
    """MSH 2.2 ASCII: (points (N, 3), {element type: (rows (n, k) 0-based nodes, physical tags (n,))}, names
    {(dim, tag): name})."""
    lines = Path(path).read_text().splitlines()
    i = lines.index('$PhysicalNames')
    names = {}
    for row in lines[i + 2:i + 2 + int(lines[i + 1])]:
        dim, tag, name = row.split(maxsplit=2)
        names[(int(dim), int(tag))] = name.strip('"')
    j = lines.index('$Nodes')
    n = int(lines[j + 1])
    rows = [r.split() for r in lines[j + 2:j + 2 + n]]
    index = {int(r[0]): k for k, r in enumerate(rows)}
    points = np.array([[float(v) for v in r[1:4]] for r in rows])
    j = lines.index('$Elements')
    els: dict = {}
    for r in lines[j + 2:j + 2 + int(lines[j + 1])]:
        p = [int(v) for v in r.split()]
        typ, ntags = p[1], p[2]
        els.setdefault(typ, ([], []))
        els[typ][0].append([index[v] for v in p[3 + ntags:]])
        els[typ][1].append(p[3])
    return points, {t: (np.array(a), np.array(g)) for t, (a, g) in els.items()}, names


def conformity(folder):
    """{'over': faces in 3+ tets, 'loose': group triangles that are not tet faces, 'open': outside faces in no group,
    'tets', 'groups': {name: triangle count}, ...} of a mesh folder."""
    points, els, names = read_msh(folder / 'mesh.msh')
    tets = els[4][0]
    f = np.sort(np.concatenate([tets[:, [0, 1, 2]], tets[:, [0, 1, 3]], tets[:, [0, 2, 3]], tets[:, [1, 2, 3]]]), axis=1)
    keys, counts = np.unique(f, axis=0, return_counts=True)
    count = {tuple(k): c for k, c in zip(keys.tolist(), counts.tolist())}
    tris, tags = els[2]
    tri_keys = [tuple(sorted(t)) for t in tris.tolist()]
    by_group: dict = {}
    for k, tag in zip(tri_keys, tags.tolist()):
        by_group.setdefault(names[(2, tag)], set()).add(k)
    in_group = set(tri_keys)
    return {'over': int((counts > 2).sum()), 'loose': sum(1 for k in in_group if k not in count),
            'open': sum(1 for k, c in count.items() if c == 1 and k not in in_group), 'tets': len(tets),
            'groups': {n: len(v) for n, v in by_group.items()}, 'by_group': by_group, 'points': points,
            'tet_rows': tets, 'tet_tags': els[4][1], 'names': names}
