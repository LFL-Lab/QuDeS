"""/api/mesh*: the Mesh page - the initial mesh of a design made here with Meshwell (the mesh sidecar environment) and
served to the viewer. Independent of Palace: Palace takes the mesh file as its input.

Needs tools/mesh_env (`uv sync --project tools/mesh_env`); the tests skip without it. The design is coarse on purpose.

Rules:
- /mesh writes the spec and meshes it in the background: status goes running -> done with the log; the mesh files, the
  viewer arrays and the signature land in <project>_mesh/ - no Palace file
- it does not depend on the Palace settings: any Palace simulation chosen (or none implemented) meshes the same
- the log reports the element sizes and the wavelength limit (solution frequency, elements per wavelength)
- a second /mesh while one runs is 409; bad settings are 400; cancel stops the job
- with the fine-mesh rules on, the mesh respects them: the elements of a refined piece are smaller than those of the plane
  around; with them off (the default) it sizes itself from the metal edges - no rule pieces, the helper edges dropped
- /mesh/info lists the groups (substrate, vacuum, the conductors, the refinement pieces, the gap) with kinds and counts
- /mesh/surface returns a group's triangles; /mesh/section the cut through the volumes
- /mesh/open finds a mesh made earlier and says whether it is stale
- the next Palace bundle of the same design carries that mesh (prebuilt), one with other mesh settings does not
"""
from __future__ import annotations

import base64
import json
import time

import numpy as np
import pytest
from fastapi.testclient import TestClient

from backend.api import mesh as mesh_api
from backend.api import palace as palace_api
from backend.main import app
from backend.services import mesh_rules
from backend.services.mesh import local as mesh_local
from backend.tests.unit.test_palace import SETTINGS, design  # noqa: F401  (the design fixture)

pytestmark = pytest.mark.skipif(mesh_local.mesh_python() is None, reason='the mesh environment is not set up')

RULES = [
    {'kind': 'metal', 'name': 'mesh1', 'shapes': [['Q1', 'pad']], 'length_um': 30, 'band': True,
     'band_steps': [{'width_um': 60, 'mesh_um': 60}, {'width_um': 120, 'mesh_um': 120}]},
    {'kind': 'gap', 'name': 'g1', 'shapes': [['Q2', 'pocket']], 'length_um': 40},
]
COARSE = {'mesh_min_um': 150, 'mesh_max_um': 600, 'use_mesh_rules': True}


def _settings(tmp_path, **mesh):
    return {**SETTINGS, 'model': {**SETTINGS['model'], 'project_dir': str(tmp_path), 'substrate_thickness': 100,
                                  'vacuum_above': 200, 'vacuum_below': 200, 'margin_x': 100, 'margin_y': 100},
            'palace_electrostatic': {'order': 1}, 'mesh': {**COARSE, **mesh}}


@pytest.fixture
def client(design, tmp_path, monkeypatch):  # noqa: F811
    ruled = dict(design)
    ruled['mesh_rules'] = mesh_rules.normalize(RULES, ruled)
    script = tmp_path / 'chip_design.py'
    script.write_text('')
    for api in (mesh_api, palace_api):
        monkeypatch.setattr(api.design_loader, 'current', lambda: {'design': ruled, 'script_path': str(script)})
        monkeypatch.setattr(api.design_loader, 'for_build', lambda d: d)
    mesh_local.set_current(None)
    return TestClient(app)


def _wait(client, timeout=240):
    t0 = time.time()
    while time.time() - t0 < timeout:
        st = client.get('/api/mesh/status').json()
        if st['state'] != 'running':
            return st
        time.sleep(0.5)
    pytest.fail('the mesh job did not finish')


def _f32(b):
    return np.frombuffer(base64.b64decode(b), dtype=np.float32)


@pytest.fixture
def meshed(client, tmp_path):
    s = _settings(tmp_path)
    r = client.post('/api/mesh', json={'settings': s})
    assert r.status_code == 200 and r.json()['state'] == 'running'
    st = _wait(client)
    assert st['state'] == 'done', st
    return client, s, tmp_path / 'chip_mesh'


def test_generating_writes_the_mesh_the_viewer_arrays_and_the_signature(meshed):
    client, s, folder = meshed
    for name in ('mesh.msh', 'mesh_tags.json', 'spec.json', 'design.gds'):
        assert (folder / name).is_file(), name
    assert not (folder / 'palace.json').exists() and not (folder / 'manifest.json').exists()
    assert mesh_local.view_path(folder).is_file()
    meta = mesh_local.read_meta(folder)
    assert meta['rules'] >= 3 and meta['mesh_bytes'] > 0
    log = ' '.join(client.get('/api/mesh/status').json()['log'])
    assert 'mesh rules:' in log and 'wrote mesh.msh' in log
    assert 'wavelength limit at 10 GHz, 3 elements per wavelength' in log


@pytest.mark.parametrize('sim', ['palace_eigenmode', 'palace_driven', None])
def test_the_palace_simulation_chosen_does_not_matter(client, tmp_path, sim):
    s = _settings(tmp_path)
    s['model'] = {**s['model'], 'palace_sim': sim}
    assert client.post('/api/mesh', json={'settings': s}).status_code == 200
    assert _wait(client)['state'] == 'done'


def test_info_lists_the_groups_with_kinds(meshed):
    client, _, _ = meshed
    info = client.get('/api/mesh/info').json()
    assert info['is_3d'] and info['tets'] > 100
    kinds = {g['name']: g['kind'] for g in info['groups']}
    assert kinds['substrate'] == kinds['vacuum'] == 'volume'
    assert kinds['conductor_Q1'] == 'conductor' and kinds['conductor_ground'] == 'conductor'
    assert any(k == 'refine' for k in kinds.values()) and any(k == 'gap' for k in kinds.values())
    assert kinds['vacuum___None'] == 'interface'
    assert info['meta']['rules'] >= 3


def test_the_rules_make_the_elements_smaller(meshed):
    client, _, folder = meshed
    z = np.load(mesh_local.view_path(folder))
    groups = json.loads(str(z['groups']))
    pts = z['points'].astype(np.float64)

    def mean_edge(name):
        gi = next(i for i, g in enumerate(groups) if g['name'] == name)
        t = pts[z['tris'][z['tri_group'] == gi]]
        return float(np.linalg.norm(t[:, 0] - t[:, 1], axis=1).mean())

    q1, plane, wall = mean_edge('conductor_Q1'), mean_edge('conductor_ground'), mean_edge('vacuum___None')
    assert q1 < 45 and q1 < plane < wall  # Q1's own 30 um length, the plane coarser, the outer wall coarsest
    band = [g['name'] for g in groups if '@refine_band' in g['name']]
    assert band and mean_edge(band[0]) < plane


def test_without_the_rules_the_mesh_sizes_itself_from_the_metal_edges(client, tmp_path):
    s = _settings(tmp_path, use_mesh_rules=False, mesh_min_um=10, edge_cells=1)
    assert client.post('/api/mesh', json={'settings': s}).status_code == 200
    st = _wait(client)
    assert st['state'] == 'done', st
    log = ' '.join(st['log'])
    assert 'metal edges:' in log and 'size class' in log and 'mesh rules:' not in log
    folder = tmp_path / 'chip_mesh'
    names = set(json.loads((folder / 'mesh_tags.json').read_text()))
    assert not any('refine' in n or 'metal_edges' in n for n in names)  # no rule pieces, the helper edges dropped
    z = np.load(mesh_local.view_path(folder))
    groups = json.loads(str(z['groups']))
    pts = z['points'].astype(np.float64)

    def mean_edge(name):
        gi = next(i for i, g in enumerate(groups) if g['name'] == name)
        t = pts[z['tris'][z['tri_group'] == gi]]
        return float(np.linalg.norm(t[:, 0] - t[:, 1], axis=1).mean())

    assert mean_edge('conductor_Q1') < mean_edge('vacuum___None')  # fine at the metal, coarse at the outer wall


def test_the_wavelength_limit_makes_the_far_field_finer(client, tmp_path):
    """At 150 GHz and 10 elements per wavelength an element is at most 200 um in the vacuum (and 59 um in silicon):
    finer than the 600 um asked for far from the metal."""
    s = _settings(tmp_path, freq_ghz=150, per_wavelength=10)
    assert client.post('/api/mesh', json={'settings': s}).status_code == 200
    assert _wait(client)['state'] == 'done'
    log = ' '.join(client.get('/api/mesh/status').json()['log'])
    assert 'vacuum 200 um, substrate 59 um' in log
    z = np.load(mesh_local.view_path(tmp_path / 'chip_mesh'))
    groups = json.loads(str(z['groups']))
    gi = next(i for i, g in enumerate(groups) if g['name'] == 'vacuum___None')
    t = z['points'].astype(np.float64)[z['tris'][z['tri_group'] == gi]]
    assert np.linalg.norm(t[:, 0] - t[:, 1], axis=1).max() < 200 * 1.5


def test_surface_of_a_conductor_and_of_a_volume(meshed):
    client, _, _ = meshed
    c = client.get('/api/mesh/surface', params={'name': 'conductor_Q1'}).json()
    pos, idx = _f32(c['positions']).reshape(-1, 3), np.frombuffer(base64.b64decode(c['indices']), np.uint32)
    assert len(idx) % 3 == 0 and idx.max() < len(pos) and np.allclose(pos[:, 2], 0, atol=1e-3)  # on the substrate top
    v = client.get('/api/mesh/surface', params={'name': 'substrate'}).json()
    assert len(base64.b64decode(v['indices'])) > 0
    assert client.get('/api/mesh/surface', params={'name': 'nope'}).status_code == 400


def test_section_cuts_the_volumes(meshed):
    client, _, _ = meshed
    r = client.get('/api/mesh/section', params={'axis': 'z', 'pos': -50, 'groups': 'substrate,vacuum'}).json()
    # z = -50 is inside the substrate; the vacuum box (the chip plus the 100 um margins) surrounds it: both are cut
    assert r['groups']['substrate']['cells'] > 0 and r['groups']['vacuum']['cells'] > 0
    lines = _f32(r['groups']['substrate']['lines']).reshape(-1, 2, 3)
    assert np.allclose(lines[:, :, 2], -50, atol=1e-3)
    above = client.get('/api/mesh/section', params={'axis': 'z', 'pos': 100, 'groups': 'substrate,vacuum'}).json()
    assert above['groups']['substrate']['cells'] == 0 and above['groups']['vacuum']['cells'] > 0
    bad = client.get('/api/mesh/section', params={'axis': 'q', 'pos': 0, 'groups': 'substrate'})
    assert bad.status_code == 400


def test_open_finds_the_mesh_again_and_flags_changed_mesh_settings(meshed, tmp_path):
    client, s, folder = meshed
    mesh_local.set_current(None)
    assert client.get('/api/mesh/info').status_code == 404
    r = client.post('/api/mesh/open', json={'settings': s}).json()
    assert r['exists'] and not r['stale'] and r['dir'] == str(folder)
    assert client.get('/api/mesh/info').json()['tets'] > 0
    for changed in (_settings(tmp_path, mesh_min_um=100), _settings(tmp_path, freq_ghz=20)):
        o = client.post('/api/mesh/open', json={'settings': changed}).json()
        assert o['exists'] and o['stale']


def test_the_next_palace_bundle_carries_the_mesh_while_it_matches(meshed, tmp_path):
    client, s, _ = meshed
    bundle_dir = tmp_path / 'chip_palace'
    assert client.post('/api/palace/bundle', json={'settings': s}).status_code == 200
    assert json.loads((bundle_dir / 'manifest.json').read_text())['mesh']['prebuilt'] is True
    assert (bundle_dir / 'mesh.msh').read_bytes() == (tmp_path / 'chip_mesh' / 'mesh.msh').read_bytes()
    client.post('/api/palace/bundle', json={'settings': _settings(tmp_path, mesh_min_um=100)})
    assert 'prebuilt' not in json.loads((bundle_dir / 'manifest.json').read_text())['mesh']
    assert not (bundle_dir / 'mesh.msh').exists()


def test_errors(client, tmp_path):
    bad = {**_settings(tmp_path), 'model': {**_settings(tmp_path)['model'], 'include_vacuum_box': False}}
    r = client.post('/api/mesh', json={'settings': bad})
    assert r.status_code == 400 and 'vacuum box' in r.json()['detail']
    assert client.get('/api/mesh/info').status_code == 404


def test_a_second_request_while_meshing_is_409(client, tmp_path):
    s = _settings(tmp_path)
    assert client.post('/api/mesh', json={'settings': s}).status_code == 200
    again = client.post('/api/mesh', json={'settings': s})
    assert again.status_code == 409 and 'already' in again.json()['detail']
    _wait(client)


def test_cancel_stops_the_job(client, tmp_path):
    client.post('/api/mesh', json={'settings': _settings(tmp_path, mesh_min_um=3, mesh_max_um=60)})
    time.sleep(1.0)
    client.post('/api/mesh/cancel')
    st = _wait(client, timeout=60)  # the whole process tree goes: the job ends at once, not after meshing
    assert st['state'] == 'error' and st['error']


def _plane_faces(z):
    """The z = 0 triangles of the mesh (sorted node triples) with the groups each is in, and every tetrahedron face."""
    pts = z['points'].astype(np.float64)
    groups = json.loads(str(z['groups']))
    own: dict = {}
    for t, g in zip(z['tris'], z['tri_group']):
        if np.all(np.abs(pts[t][:, 2]) < 1e-6):
            own.setdefault(tuple(sorted(int(v) for v in t)), set()).add(groups[g]['name'])
    faces = set()
    for t in z['tets']:
        a, b, c, d = (int(v) for v in t)
        faces.update(tuple(sorted(f)) for f in ((a, b, c), (a, b, d), (a, c, d), (b, c, d)))
    return own, faces


def test_the_mesh_is_conformal_and_the_metal_layer_has_no_holes(meshed):
    """Every triangle of the metal plane (z = 0) is a face of the volume mesh (no loose sheet), every edge inside the plane
    is shared by two of them (no hanging node), each is in the interface and at most one other group, and the helper
    edges stay out of the file - the rings of the rules (a pocket's gap bands) included."""
    _, _, folder = meshed
    z = np.load(mesh_local.view_path(folder))
    own, faces = _plane_faces(z)
    assert own and all(k in faces for k in own), 'a surface of the metal plane is not part of the volume mesh'
    # each in the interface and at most one other group (metal, a piece, a gap; bare substrate where no rule is): written
    # once per group, never twice
    assert all('substrate___vacuum' in v and len(v) <= 2 for v in own.values())
    names = {n for v in own.values() for n in v}
    assert {n for n in names if n.startswith('conductor_Q1')} and any(n.startswith('refine_gap') for n in names)
    pts = z['points'].astype(np.float64)
    plane = pts[np.unique(np.array(list(own)))]
    x0, x1, y0, y1 = plane[:, 0].min(), plane[:, 0].max(), plane[:, 1].min(), plane[:, 1].max()
    edges: dict = {}
    for a, b, c in own:
        for e in ((a, b), (b, c), (a, c)):
            edges[e] = edges.get(e, 0) + 1
    def on_outline(e):
        p, q = pts[e[0]], pts[e[1]]
        return any(abs(p[i] - v) < 1e-3 and abs(q[i] - v) < 1e-3 for i, v in ((0, x0), (0, x1), (1, y0), (1, y1)))
    assert not [e for e, n in edges.items() if n != 2 and not on_outline(e)], 'hanging nodes in the metal plane'
    assert 'metal_edges' not in (folder / 'mesh.msh').read_text(), 'the helper edges stay out of the mesh file'


def test_the_progress_ends_done_and_the_log_skips_gmsh_per_entity_lines(meshed):
    client, _, _ = meshed
    st = client.get('/api/mesh/status').json()
    assert st['progress'] == {'fraction': 1.0, 'stage': 'Done'}
    assert not any('%]' in line for line in st['log'])
    assert any('Meshing 3D' in line for line in st['log'])
