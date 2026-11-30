"""The mesh viewer's arrays (services/mesh/export.py): `python export.py <mesh folder> <out.npz>`, run by local.py in the
mesh sidecar environment (it needs meshio, which the main environment does not have) after the mesher. Skipped when the
sidecar is not set up. view.py in the main environment then reads the .npz (test_mesh_view.py).

Rules:
- input: mesh.msh (Gmsh MSH 2.2) and mesh_tags.json ({group name: [tag, dimension]}) in the folder
- output (.npz): points (N, 3) float32; tets (M, 4), tris (K, 3), lines (L, 2) int32 with 0-based point indices; for
  each element kind its group index (int16) - the position of its group in `groups`, a JSON list of
  {'name', 'tag', 'dim', 'count'} in mesh_tags.json order, where count is the number of elements of that group
- a group is (dimension, tag): a surface and a volume may share a tag number and still stay apart
- an element whose physical tag is in no listed group of its dimension is left out; points, vertices and other element
  types are ignored; a kind with no elements is an empty array of the right width (a 2D mesh has no tetrahedra)
- it prints a summary: {'points', 'tets', 'triangles', 'lines', 'groups'}
"""
import json
import subprocess

import numpy as np
import pytest

from backend.services.mesh import local as mesh_local

PY = mesh_local.mesh_python()
pytestmark = pytest.mark.skipif(PY is None, reason='the mesh environment is not set up')

NODES = ['$Nodes', '5', '1 0 0 0', '2 1 0 0', '3 0 1 0', '4 0 0 1', '5 1 1 1', '$EndNodes']


def _msh(folder, names, elements, tags):
    (folder / 'mesh.msh').write_text('\n'.join(
        ['$MeshFormat', '2.2 0 8', '$EndMeshFormat', '$PhysicalNames', str(len(names)), *names, '$EndPhysicalNames',
         *NODES, '$Elements', str(len(elements)), *elements, '$EndElements', '']))
    (folder / 'mesh_tags.json').write_text(json.dumps(tags))


def _export(folder):
    out = folder / 'view.npz'
    res = subprocess.run([str(PY), str(mesh_local.EXPORT_SCRIPT), str(folder), str(out)], capture_output=True,
                         text=True, timeout=120)
    assert res.returncode == 0, res.stderr[-3000:]
    with np.load(out) as z:
        data = {k: z[k] for k in z.files}
    return json.loads(res.stdout.strip().splitlines()[-1]), data


@pytest.fixture
def three_d(tmp_path):
    """Two tetrahedra in 'substrate' (3D tag 1), one in 'vacuum' (3D tag 2); a triangle in 'conductor_q' (2D tag 1 - the
    same number as the substrate) and one in 'substrate___vacuum' (2D tag 3); a triangle with a 2D tag no group has;
    a point element (ignored)."""
    names = ['3 1 "substrate"', '3 2 "vacuum"', '2 1 "conductor_q"', '2 3 "substrate___vacuum"']
    elements = ['1 4 2 1 1 1 2 3 4', '2 4 2 1 1 2 3 4 5', '3 4 2 2 2 1 3 4 5',
                '4 2 2 1 7 1 2 3', '5 2 2 3 8 2 3 4', '6 2 2 9 9 1 3 4', '7 15 2 1 1 5']
    tags = {'substrate': [1, 3], 'vacuum': [2, 3], 'conductor_q': [1, 2], 'substrate___vacuum': [3, 2]}
    _msh(tmp_path, names, elements, tags)
    return tmp_path


def test_the_summary_counts_what_was_kept(three_d):
    summary, _ = _export(three_d)
    assert summary == {'points': 5, 'tets': 3, 'triangles': 2, 'lines': 0, 'groups': 4}


def test_points_and_elements_are_compact_typed_arrays(three_d):
    _, d = _export(three_d)
    assert d['points'].dtype == np.float32 and d['points'].shape == (5, 3)
    assert d['points'][4].tolist() == [1.0, 1.0, 1.0]
    assert d['tets'].dtype == np.int32 and d['tets'].tolist() == [[0, 1, 2, 3], [1, 2, 3, 4], [0, 2, 3, 4]]
    assert d['tris'].tolist() == [[0, 1, 2], [1, 2, 3]]  # the triangle of an unknown group is left out
    assert d['lines'].shape == (0, 2) and d['line_group'].shape == (0,)


def test_each_element_points_at_its_group_by_dimension_and_tag(three_d):
    _, d = _export(three_d)
    groups = json.loads(str(d['groups']))
    assert [g['name'] for g in groups] == ['substrate', 'vacuum', 'conductor_q', 'substrate___vacuum']
    assert d['tet_group'].dtype == np.int16 and d['tet_group'].tolist() == [0, 0, 1]
    assert d['tri_group'].tolist() == [2, 3]  # 2D tag 1 is the conductor, not the substrate (3D tag 1)
    assert [(g['tag'], g['dim'], g['count']) for g in groups] == [(1, 3, 2), (2, 3, 1), (1, 2, 1), (3, 2, 1)]


def test_a_2d_mesh_has_lines_and_no_tetrahedra(tmp_path):
    """The mode analysis' cross-section: triangles in the substrate / vacuum surfaces, conductor outlines as lines."""
    names = ['2 1 "substrate"', '2 2 "vacuum"', '1 3 "conductor_a"', '1 4 "wall"']
    elements = ['1 2 2 1 1 1 2 3', '2 2 2 2 2 2 3 4', '3 1 2 3 5 1 2', '4 1 2 3 5 2 3', '5 1 2 4 6 3 4']
    _msh(tmp_path, names, elements, {'substrate': [1, 2], 'vacuum': [2, 2], 'conductor_a': [3, 1], 'wall': [4, 1]})
    summary, d = _export(tmp_path)
    assert summary == {'points': 5, 'tets': 0, 'triangles': 2, 'lines': 3, 'groups': 4}
    assert d['tets'].shape == (0, 4) and d['tet_group'].shape == (0,)
    assert d['lines'].tolist() == [[0, 1], [1, 2], [2, 3]] and d['line_group'].tolist() == [2, 2, 3]
    assert [g['count'] for g in json.loads(str(d['groups']))] == [1, 1, 2, 1]


def test_a_group_without_elements_is_listed_with_count_zero(tmp_path):
    names = ['3 1 "substrate"', '2 5 "conductor_ground"']
    _msh(tmp_path, names, ['1 4 2 1 1 1 2 3 4'], {'substrate': [1, 3], 'conductor_ground': [5, 2]})
    summary, d = _export(tmp_path)
    groups = json.loads(str(d['groups']))
    assert groups[1] == {'name': 'conductor_ground', 'tag': 5, 'dim': 2, 'count': 0}
    assert summary['triangles'] == 0 and d['tris'].shape == (0, 3)
