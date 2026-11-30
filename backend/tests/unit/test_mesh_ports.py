"""Ports and junctions in the initial mesh (spec.py, mesher.py), so a driven / eigenmode Palace run can use
them. The chip of ports_case.py: a lumped port across a pocket gap, a wave port on the chip's left edge, a drawn junction.

Rules:
- the spec's `ports` lists them in the GDS's coordinates (um), only when the design has any - a design without ports
  keeps its spec and signature; any change of a port changes the signature:
  - a lumped port: its sheet (the drawn rectangle) at its metal's exposed face, its integration line and direction
    (unit vector), impedance, renormalize / de-embed
  - a wave port: the side of the box it stands on, the face's x or y, its span along it, its z range (centered on the
    metal, or from its bottom z), its normal into the model; like Ansys's, it must be on the model's edge (margin 0 on
    that side) - else a clear error
  - a junction: the GDS junction sheet around its center, its current direction, Lj / Cj / Rj from the Model & GDS tab
  - a port with an error (ports.validate) stops the spec
- the vacuum box is the Ansys one (the chip box plus the margins): with margin 0 on a wave port's side its face is the
  chip edge, where the port stands; a margin there stops the spec (the port would be inside the box)
- the mesher meshes them: 'port_<name>' / 'junction_<key>' surface groups; the wave port's triangles are on the box's
  side face, exactly its rectangle, faces of one tetrahedron (the outer boundary) and not in the outer wall's groups
  ('<volume>___None', a solver's ground); a lumped port's and a junction's sheet lie in the metal plane, every triangle
  shared by two tetrahedra (conformal, inside the mesh); mesh_tags.json gives each such group [tag, dim, info] with its
  kind, integration line, direction and values
- the viewer lists them as kind 'port' (ports and junctions); export and Palace read the three-element entries; Palace's
  ground is every outer wall ('*___None') and the ground conductors, never a port
"""
import copy
import json
import os
import subprocess

import numpy as np
import pytest

from backend.services.mesh import local as mesh_local
from backend.services.mesh import mesher
from backend.services.mesh import spec as ms
from backend.services.mesh import view
from backend.services.palace import runner
from backend.tests.unit import ports_case as pc
from backend.tests.unit.mesh_conformity import conformity


def _spec(tmp_path, design=None, **mesh):
    settings = copy.deepcopy(pc.SETTINGS)
    settings['mesh'].update(mesh)
    return ms.build(design or pc.design(), settings, str(tmp_path / ms.GDS_NAME))[0]


def test_the_spec_lists_the_ports_and_the_junction_in_gds_coordinates(tmp_path):
    s = _spec(tmp_path)
    by = {p['group']: p for p in s['ports']}
    assert set(by) == {'port_L1', 'port_W1', 'junction_jj_J'}
    lumped = by['port_L1']
    assert lumped['kind'] == 'lumped' and lumped['z_um'] == 0.0
    assert lumped['polygon_um'] == [[-50.0, 45.0], [-100.0, 45.0], [-100.0, 55.0], [-50.0, 55.0]]
    assert lumped['line_um'] == [[-50.0, 50.0], [-100.0, 50.0]] and lumped['direction'] == [-1.0, 0.0, 0.0]
    assert lumped['impedance_ohm'] == 50.0
    wave = by['port_W1']
    assert (wave['side'], wave['face_um'], wave['span_um'], wave['z_um']) == ('xmin', -500.0, [-350.0, -250.0], [-50.0, 50.0])
    assert wave['normal'] == [1.0, 0.0, 0.0]
    jj = by['junction_jj_J']
    assert jj['center_um'] == [0.0, 150.0] and jj['direction'] == [0.0, 1.0, 0.0] and jj['gds_layer'] == 11
    assert (jj['lj'], jj['cj'], jj['key']) == ('12nH', '2fF', 'jj/J')


def test_ports_change_the_signature_and_a_design_without_them_has_none(tmp_path):
    bare = _spec(tmp_path, pc.design(wave=False, lumped=False, junction=False))
    assert 'ports' not in bare
    with_ports = _spec(tmp_path)
    assert ms.signature(with_ports) != ms.signature(bare)
    moved = pc.design()
    moved['ports'][0] = {**moved['ports'][0], 'impedance_ohm': 25.0}
    assert ms.signature(_spec(tmp_path, moved)) != ms.signature(with_ports)


def test_a_wave_port_needs_the_model_to_end_at_its_edge_and_a_bad_port_stops_the_spec(tmp_path):
    settings = copy.deepcopy(pc.SETTINGS)
    settings['model']['margin_x'] = 50
    with pytest.raises(ms.MeshSpecError, match='margin in x to 0'):
        ms.build(pc.design(), settings, str(tmp_path / 'a.gds'))
    d = pc.design(lumped=False, junction=False)
    d['ports'][0] = {**d['ports'][0], 'center': [0.7, 0.7]}  # not on the chip edge
    with pytest.raises(ms.MeshSpecError, match='Fix these ports first'):
        ms.build(d, pc.SETTINGS, str(tmp_path / 'b.gds'))


def test_the_wave_port_stands_on_the_box_face(tmp_path):
    s = _spec(tmp_path)
    dom = mesher.domain(s)
    (wave,) = [p for p in s['ports'] if p['kind'] == 'wave']
    assert dom['box'] == dom['footprint']  # margins 0: the box face is the chip edge
    assert wave['side'] == 'xmin' and wave['face_um'] == dom['box'][0]
    settings = copy.deepcopy(pc.SETTINGS)
    settings['model']['margin_y'] = 40  # a margin on the other axis: the port's side still ends at the chip edge
    other = ms.build(pc.design(), settings, str(tmp_path / 'y.gds'))[0]
    box = mesher.domain(other)['box']
    assert box[0] == wave['face_um'] and box[1] == dom['box'][1] - 40 and box[3] == dom['box'][3] + 40


def test_the_viewer_and_palace_read_the_port_entries():
    assert view.classify('port_L1', 2) == ('port', None, 'port L1')
    assert view.classify('junction_jj_J', 2) == ('port', None, 'junction jj_J')
    groups = {'substrate': (1, 3), 'vacuum': (2, 3), 'conductor_ground': (3, 2), 'conductor_Q': (4, 2),
              'vacuum___None': (5, 2), 'substrate___None': (6, 2),
              'port_W1': (7, 2, {'kind': 'wave'}), 'port_L1': (8, 2, {'kind': 'lumped', 'direction': [-1, 0, 0]})}
    manifest = {'nets': {'signals': [{'name': 'Q'}]}}
    volumes, ground, terminals = runner.tag_maps(manifest, groups)
    assert volumes == {'substrate': 1, 'vacuum': 2} and sorted(ground) == [3, 5, 6] and terminals == {'Q': [4]}


@pytest.mark.skipif(mesh_local.mesh_python() is None, reason='the mesh environment is not set up')
def test_the_mesher_meshes_the_ports(tmp_path):
    s = _spec(tmp_path)
    (tmp_path / 'spec.json').write_text(json.dumps(s))
    env = {'TMP': str(tmp_path), 'TEMP': str(tmp_path)}  # Meshwell's scratch files: not in the system temp
    res = subprocess.run([str(mesh_local.mesh_python()), str(mesh_local.MESHER_SCRIPT), 'spec.json'], cwd=str(tmp_path),
                         capture_output=True, text=True, timeout=600, env={**os.environ, **env})
    assert res.returncode == 0, res.stdout[-3000:] + res.stderr[-3000:]
    assert 'ports: 1 wave port(s) on the box, 2 lumped port / junction sheet(s)' in res.stdout
    tags = json.loads((tmp_path / 'mesh_tags.json').read_text())
    assert tags['port_L1'][2] == {'kind': 'lumped', 'name': 'L1', 'direction': [-1.0, 0.0, 0.0],
                                  'line_um': [[-50.0, 50.0], [-100.0, 50.0]], 'impedance_ohm': 50.0,
                                  'renormalize': True, 'deembed': True}
    assert tags['junction_jj_J'][2]['lj'] == '12nH' and tags['junction_jj_J'][2]['direction'] == [0.0, 1.0, 0.0]
    assert tags['port_W1'][2]['kind'] == 'wave' and tags['port_W1'][2]['normal'] == [1.0, 0.0, 0.0]
    c = conformity(tmp_path)
    assert c['over'] == 0 and c['loose'] == 0 and c['open'] == 0
    pts, tets = c['points'], c['tet_rows']
    faces = np.sort(np.concatenate([tets[:, [0, 1, 2]], tets[:, [0, 1, 3]], tets[:, [0, 2, 3]], tets[:, [1, 2, 3]]]), axis=1)
    keys, counts = np.unique(faces, axis=0, return_counts=True)
    count = {tuple(k): n for k, n in zip(keys.tolist(), counts.tolist())}

    def area(t):
        p = pts[np.array(sorted(t))]
        return float(0.5 * np.linalg.norm(np.cross(p[:, 1] - p[:, 0], p[:, 2] - p[:, 0]), axis=1).sum())

    wave = c['by_group']['port_W1']
    wp = pts[np.array(sorted(wave))]
    assert np.allclose(wp[:, :, 0], -500.0, atol=1e-6)  # on the box's side face: the chip edge
    assert wp[:, :, 1].min() == pytest.approx(-350) and wp[:, :, 1].max() == pytest.approx(-250)
    assert wp[:, :, 2].min() == pytest.approx(-50) and wp[:, :, 2].max() == pytest.approx(50)
    assert area(wave) == pytest.approx(100 * 100)
    assert all(count[t] == 1 for t in wave)  # the outer boundary
    walls = set().union(*[v for n, v in c['by_group'].items() if n.endswith('___None')])
    assert not wave & walls  # not ground
    for group, a in (('port_L1', 10 * 50), ('junction_jj_J', 4 * 2)):
        sheet = c['by_group'][group]
        assert np.allclose(pts[np.array(sorted(sheet))][:, :, 2], 0.0)
        assert area(sheet) == pytest.approx(a)
        assert all(count[t] == 2 for t in sheet)  # inside the mesh, conformal on both sides
    # the viewer's arrays keep the info; the viewer lists the sheets as ports
    out = tmp_path / 'view.npz'
    res = subprocess.run([str(mesh_local.mesh_python()), str(mesh_local.EXPORT_SCRIPT), str(tmp_path), str(out)],
                         capture_output=True, text=True, timeout=300)
    assert res.returncode == 0, res.stderr[-3000:]
    info = {g['name']: g for g in view.MeshData(out).info()['groups']}
    assert info['port_L1']['kind'] == 'port' and info['port_L1']['info']['direction'] == [-1.0, 0.0, 0.0]
    assert 'info' not in info['substrate']
