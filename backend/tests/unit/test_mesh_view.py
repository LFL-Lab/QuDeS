"""The mesh viewer's data (mesh/view.py): group kinds and labels, the outside surface of a volume, and the
section through the tetrahedra (marching tetrahedra on one plane).

Test mesh: a cube (side 10 um) cut into the six tetrahedra around its main diagonal, in two volume groups (the lower and
the upper half by centroid height) - an exact geometry, so the areas of the sections are known.
"""
import base64
import itertools
import json

import numpy as np
import pytest

from backend.services.mesh import view as mv


def _floats(b: str) -> np.ndarray:
    return np.frombuffer(base64.b64decode(b), dtype=np.float32)


def _ints(b: str) -> np.ndarray:
    return np.frombuffer(base64.b64decode(b), dtype=np.uint32)


def _tri_area(flat: np.ndarray) -> float:
    t = flat.reshape(-1, 3, 3).astype(np.float64)
    return float(np.linalg.norm(np.cross(t[:, 1] - t[:, 0], t[:, 2] - t[:, 0]), axis=1).sum() / 2)


@pytest.fixture
def mesh_file(tmp_path):
    side = 10.0
    pts = np.array(list(itertools.product([0, 1], repeat=3)), dtype=np.float32) * side  # index = 4x + 2y + z
    tets = []
    for perm in itertools.permutations([0, 1, 2]):  # one tetrahedron per ordering of the axes
        v = [0, 0, 0]
        chain = [4 * v[0] + 2 * v[1] + v[2]]
        for axis in perm:
            v[axis] = 1
            chain.append(4 * v[0] + 2 * v[1] + v[2])
        tets.append(chain)
    tets = np.array(tets, np.int32)
    center_z = pts[tets][:, :, 2].mean(axis=1)
    tet_group = np.where(center_z < side / 2, 0, 1).astype(np.int16)
    bottom = [(0, 2, 4), (2, 4, 6)]  # the two triangles of the z = 0 face
    groups = [{'name': 'substrate', 'tag': 1, 'dim': 3, 'count': int((tet_group == 0).sum())},
              {'name': 'vacuum', 'tag': 2, 'dim': 3, 'count': int((tet_group == 1).sum())},
              {'name': 'conductor_ground', 'tag': 3, 'dim': 2, 'count': 1},
              {'name': 'conductor_ground@refine_band_1_0', 'tag': 4, 'dim': 2, 'count': 1}]
    path = tmp_path / 'view.npz'
    np.savez_compressed(path, points=pts, tets=tets, tet_group=tet_group, tris=np.array(bottom, np.int32),
                        tri_group=np.array([2, 3], np.int16), lines=np.zeros((0, 2), np.int32),
                        line_group=np.zeros(0, np.int16), groups=np.array(json.dumps(groups)))
    return path


def test_groups_are_classified_and_labeled():
    assert mv.classify('substrate', 3) == ('volume', None, 'substrate')
    assert mv.classify('conductor_Q1', 2) == ('conductor', None, 'Q1')
    assert mv.classify('conductor_ground@refine_band_1_2', 2) == ('refine', 'conductor_ground', 'ground - band 3')
    assert mv.classify('conductor_Q1@refine_region_1_0', 2)[2] == 'Q1 - region 1'
    assert mv.classify('refine_gap_1_4', 2) == ('gap', None, 'gap 5')
    assert mv.classify('substrate___vacuum', 2)[0] == 'interface'
    assert mv.classify('vacuum___None', 2) == ('interface', None, 'outer wall')
    assert mv.classify('whatever', 2)[0] == 'other'


def test_info_lists_groups_counts_and_bounds(mesh_file):
    info = mv.load(mesh_file).info()
    assert info['tets'] == 6 and info['points'] == 8 and info['is_3d'] is True
    assert info['bounds'] == [[0, 0, 0], [10, 10, 10]]
    names = {g['name']: g for g in info['groups']}
    assert names['conductor_ground@refine_band_1_0']['parent'] == 'conductor_ground'
    assert names['substrate']['kind'] == 'volume'
    assert names['substrate']['count'] + names['vacuum']['count'] == 6


def test_a_triangle_group_is_its_own_surface(mesh_file):
    s = mv.load(mesh_file).surface('conductor_ground')
    assert len(_ints(s['indices'])) == 3 and len(_floats(s['positions'])) == 9  # one triangle, three vertices
    assert s['dim'] == 2


def test_a_volumes_surface_has_each_face_once(mesh_file):
    data = mv.load(mesh_file)
    for name in ('substrate', 'vacuum'):
        s = data.surface(name)
        idx = _ints(s['indices']).reshape(-1, 3)
        pos = _floats(s['positions']).reshape(-1, 3)
        local = {tuple(sorted(tuple(pos[i]) for i in f)) for f in idx.tolist()}
        assert len(local) == len(idx), name  # no face twice
    # the two halves close the cube: its 6 faces (each cut into triangles) once, the shared interface twice
    areas = []
    for name in ('substrate', 'vacuum'):
        s = data.surface(name)
        areas.append(_tri_area(_floats(s['positions']).reshape(-1, 3)[_ints(s['indices'])]))
    assert sum(areas) > 600


def test_section_through_the_middle_has_the_area_of_the_cube_face(mesh_file):
    out = mv.load(mesh_file).section('z', 5.0, ['substrate', 'vacuum'])
    area = sum(_tri_area(_floats(g['triangles'])) for g in out['groups'].values())
    assert area == pytest.approx(100.0, rel=1e-4)  # the whole 10 x 10 slice, split between the two groups
    assert out['groups']['substrate']['cells'] > 0 and out['groups']['vacuum']['cells'] > 0


@pytest.mark.parametrize('axis', ['x', 'y', 'z'])
@pytest.mark.parametrize('pos', [0.5, 2.5, 7.5, 9.5])
def test_every_axis_and_position_cuts_the_full_square(mesh_file, axis, pos):
    out = mv.load(mesh_file).section(axis, pos, ['substrate', 'vacuum'])
    area = sum(_tri_area(_floats(g['triangles'])) for g in out['groups'].values())
    assert area == pytest.approx(100.0, rel=1e-4)


def test_section_lines_outline_the_cut_polygons(mesh_file):
    out = mv.load(mesh_file).section('x', 5.0, ['substrate', 'vacuum'])
    for g in out['groups'].values():
        seg = _floats(g['lines']).reshape(-1, 2, 3)
        assert np.allclose(seg[:, :, 0], 5.0, atol=1e-4)  # in the plane
        assert len(seg) >= 3


def test_section_outside_the_mesh_is_empty(mesh_file):
    out = mv.load(mesh_file).section('z', 50.0, ['substrate'])
    assert out['groups']['substrate']['cells'] == 0


def test_section_rejects_bad_input(mesh_file):
    data = mv.load(mesh_file)
    with pytest.raises(mv.MeshViewError, match="'x', 'y' or 'z'"):
        data.section('w', 0, ['substrate'])
    with pytest.raises(mv.MeshViewError, match='no group'):
        data.surface('nope')


def test_loading_a_missing_mesh_says_to_generate_it(tmp_path):
    with pytest.raises(mv.MeshViewError, match='generate it first'):
        mv.load(tmp_path / 'view.npz')


def test_the_loaded_mesh_is_cached_until_the_file_changes(mesh_file):
    a = mv.load(mesh_file)
    assert mv.load(mesh_file) is a


def test_outside_faces_are_found_with_millions_of_points():
    """Two tetrahedra share the face (a, b, c); with point numbers near 3 million a single integer key would overflow."""
    a, b, c, d, e = 3_000_001, 3_000_002, 3_000_003, 3_000_004, 3_000_005
    data = type('Data', (), {})()
    data.tets = np.array([[a, b, c, d], [c, b, a, e]], np.int64)
    data.tet_group = np.zeros(2, np.int16)
    data._faces = {}
    faces = mv.MeshData._boundary_faces(data, 0)
    assert len(faces) == 6
    assert not any(set(face) == {a, b, c} for face in faces.tolist())
