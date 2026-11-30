"""Palace and the mesh made on the Mesh page (no Meshwell needed here; the mesher's own tests are in test_mesh_spec.py,
the real meshing in the integration tests).

Rules:
- the manifest is the mesh spec plus the solver: it carries the fine-mesh rules as refinement regions of the mesh
  (ground band divisions 'band', parts of a body 'region', gaps 'gap'); a rule covering a whole body puts its length on
  that net - only when the Mesh page's `use_mesh_rules` is on (off by default: the mesh sizes itself)
- a refinement piece is its own physical group named conductor_<net>@refine_..., which still counts as that net for the
  Palace terminals and as ground for the ground bodies
- the Mesh page's mesh (<project>_mesh/) goes up with the bundle only while its signature matches the manifest (and the
  Palace tab allows it); otherwise no mesh file is in the bundle and the job meshes with the shipped mesher
"""
import json

import numpy as np
import pytest
import shapely
from shapely.geometry import box

from backend.services import mesh_rules
from backend.services.mesh import local as mesh_local
from backend.services.mesh import mesher
from backend.services.palace import bundle, jobs, runner
from backend.services.palace import manifest as mf
from backend.tests.unit.test_palace import SETTINGS, design  # noqa: F401  (the design fixture)


def _ruled(design, rules):
    d = dict(design)
    d['mesh_rules'] = mesh_rules.normalize(rules, d)
    return d


GRADIENT = {'kind': 'metal', 'name': 'mesh1', 'shapes': [['Q1', 'pad']], 'length_um': 8, 'band': True,
            'band_steps': [{'width_um': 20, 'mesh_um': 10}, {'width_um': 40, 'mesh_um': 20}]}
GAP = {'kind': 'gap', 'name': 'g1', 'shapes': [['Q2', 'pocket']], 'length_um': 6}


RULES_ON = {**SETTINGS, 'mesh': {'use_mesh_rules': True}}


@pytest.fixture
def ruled(design):  # noqa: F811
    return _ruled(design, [GRADIENT, GAP])


def test_manifest_has_the_rules_as_refinement_regions(ruled, tmp_path):
    m = mf.build(ruled, RULES_ON, str(tmp_path / 'd.gds'))
    rules = m['mesh']['rules']
    kinds = [(r['kind'], r['mesh_um']) for r in rules]
    assert kinds.count(('band', 10.0)) >= 1 and kinds.count(('band', 20.0)) >= 1 and any(k == 'gap' for k, _ in kinds)
    for r in rules:
        assert set(r) == {'kind', 'layer', 'mesh_um', 'rule', 'polygon'}
        assert len(r['polygon']['exterior']) >= 3 and isinstance(r['polygon']['holes'], list)
    gap = next(r for r in rules if r['kind'] == 'gap')
    assert shapely.Polygon(gap['polygon']['exterior']).area > 0


def test_a_rule_on_a_whole_body_sets_the_nets_length(ruled, tmp_path):
    m = mf.build(ruled, RULES_ON, str(tmp_path / 'd.gds'))
    by = {n['name']: n for n in m['nets']['signals']}
    assert by['Q1']['mesh_um'] == 8.0
    assert 'mesh_um' not in by['Q2']


def test_use_mesh_rules_off_leaves_the_rules_out(ruled, tmp_path):
    s = {**SETTINGS, 'mesh': {'use_mesh_rules': False}}
    m = mf.build(ruled, s, str(tmp_path / 'd.gds'))
    assert m['mesh']['rules'] == [] and not any('mesh_um' in n for n in m['nets']['signals'] + m['nets']['ground'])
    default = mf.build(ruled, SETTINGS, str(tmp_path / 'e.gds'))  # off by default: the automatic sizing alone
    assert default['mesh']['rules'] == [] and not any('mesh_um' in n for n in default['nets']['signals'])


def test_a_design_without_rules_has_none(design, tmp_path):  # noqa: F811
    assert mf.build(design, SETTINGS, str(tmp_path / 'd.gds'))['mesh']['rules'] == []


# ---------------------------------------------------------------- cutting the conductors

def _rule(poly, mesh_um, kind='band'):
    return {'kind': kind, 'layer': 1, 'mesh_um': mesh_um, 'rule': 'r',
            'polygon': {'exterior': list(poly.exterior.coords)[:-1], 'holes': []}}


def test_split_body_cuts_pieces_and_keeps_the_rest():
    body = box(0, 0, 100, 10)
    rest, pieces = mesher.split_body([body], [_rule(box(0, 0, 30, 10), 5), _rule(box(30, 0, 60, 10), 10)])
    assert sorted(round(g.area) for _, g in pieces) == [300, 300]
    assert sum(g.area for g in rest) == pytest.approx(400)
    assert sum(g.area for g in rest) + sum(g.area for _, g in pieces) == pytest.approx(body.area)


def test_split_body_gives_the_overlap_to_the_finer_rule():
    body = box(0, 0, 100, 10)
    rules = [_rule(box(0, 0, 60, 10), 20), _rule(box(40, 0, 100, 10), 5)]
    rest, pieces = mesher.split_body([body], rules)
    area = {k: sum(g.area for kk, g in pieces if kk == k) for k in (0, 1)}
    assert area[1] == pytest.approx(600) and area[0] == pytest.approx(400)  # the finer one (index 1) took 40-100
    assert not rest


def test_split_body_ignores_regions_off_the_body_and_slivers():
    body = box(0, 0, 100, 10)
    rest, pieces = mesher.split_body([body], [_rule(box(200, 0, 300, 10), 5), _rule(box(0, 0, 0.5, 0.01), 5)])
    assert pieces == [] and sum(g.area for g in rest) == pytest.approx(1000)


def arc_trace(r0, r1, n=400, jitter=0.0, seed=0):
    """A half-ring trace (um) from n arc points per side, each moved by `jitter` (um, random) - a curved resonator."""
    t = np.linspace(0, np.pi, n)
    pts = np.r_[np.c_[r1 * np.cos(t), r1 * np.sin(t)], np.c_[r0 * np.cos(t), r0 * np.sin(t)][::-1]]
    return shapely.Polygon(pts + jitter * np.random.default_rng(seed).standard_normal(pts.shape))


def shortest_edge(poly):
    rings = [np.asarray(r.coords) for r in (poly.exterior, *poly.interiors)]
    return min(np.hypot(*np.diff(c, axis=0).T).min() for c in rings)


def test_split_body_leaves_no_slivers_where_a_curved_rule_meets_the_gds_metal():
    # the metal as read from the 1 nm GDS, the band rule over it in design coordinates ~1e-4 um off: an exact cut
    # leaves a sliver surface between every pair of arc points where the rule dips inside the metal (Meshwell /
    # OpenCASCADE: 'BRep_API: command not done')
    body = shapely.set_precision(arc_trace(50, 60), 1e-3)
    band = arc_trace(50, 60, jitter=1e-4, seed=1)
    rule = {'kind': 'band', 'layer': 1, 'mesh_um': 1.0, 'rule': 'r',
            'polygon': {'exterior': list(band.exterior.coords)[:-1], 'holes': []}}
    rest, pieces = mesher.split_body([body], [rule])
    assert rest == [] and len(pieces) == 1
    assert pieces[0][1].area == pytest.approx(body.area, abs=0.05)
    assert shortest_edge(pieces[0][1]) >= mesher.GRID_UM * 0.999


def test_mesh_refinements_groups_by_kind():
    m = {'mesh': {'rules': [_rule(box(0, 0, 1, 1), 3, 'gap'), _rule(box(0, 0, 1, 1), 4, 'band'),
                            {'kind': 'band', 'mesh_um': None, 'layer': 1, 'polygon': {}}]}}
    out = mesher.mesh_refinements(m)
    assert [len(out[k]) for k in ('band', 'region', 'gap')] == [1, 0, 1]
    assert mesher.mesh_refinements({'mesh': {}}) == {'band': [], 'region': [], 'gap': []}


def test_refinement_pieces_still_count_as_their_net(design, tmp_path):  # noqa: F811
    m = mf.build(design, SETTINGS, str(tmp_path / 'd.gds'))
    groups = {'substrate': (1, 3), 'vacuum': (2, 3), 'conductor_Q1': (3, 2), 'conductor_Q1_2': (4, 2),
              'conductor_Q2': (5, 2), 'conductor_ground': (6, 2), 'conductor_ground@refine_band_1_0': (7, 2),
              'conductor_Q2@refine_region_1_0': (8, 2), 'refine_gap_1_0': (9, 2), 'substrate___vacuum': (10, 2),
              'vacuum___None': (11, 2)}
    _, ground, terminals = runner.tag_maps(m, groups)
    assert sorted(ground) == [6, 7, 11]
    assert sorted(terminals['Q2']) == [5, 8] and terminals['Q1'] == [3]


# ---------------------------------------------------------------- the local mesh goes up with the bundle

def _fake_local_mesh(folder, manifest, signature=None):
    """A mesh as the Mesh page leaves it in <project>_mesh/."""
    folder.mkdir(parents=True, exist_ok=True)
    for name in ('mesh.msh', 'mesh_tags.json'):
        (folder / name).write_text('x')
    (folder / mesh_local.SUBDIR).mkdir(exist_ok=True)
    (folder / mesh_local.SUBDIR / mesh_local.META_NAME).write_text(
        json.dumps({'signature': signature or mf.mesh_signature(manifest)}))


def _settings(tmp_path, mesh=None, **tab):
    return {**SETTINGS, 'model': {**SETTINGS['model'], 'project_dir': str(tmp_path)},
            'palace_electrostatic': {'order': 2, **tab}, 'mesh': mesh or {}}


def test_signature_ignores_the_solver_and_prebuilt_but_not_the_mesh(design, tmp_path):  # noqa: F811
    a = mf.build(design, _settings(tmp_path), str(tmp_path / 'a.gds'))
    b = mf.build(design, _settings(tmp_path, order=3, amr_iterations=0), str(tmp_path / 'b.gds'))
    assert mf.mesh_signature(a) == mf.mesh_signature(b)
    a['mesh']['prebuilt'] = True
    assert mf.mesh_signature(a) == mf.mesh_signature(b)
    c = mf.build(design, _settings(tmp_path, mesh={'mesh_min_um': 3}), str(tmp_path / 'c.gds'))
    assert mf.mesh_signature(a) != mf.mesh_signature(c)
    d = mf.build(design, _settings(tmp_path, mesh={'freq_ghz': 20}), str(tmp_path / 'd.gds'))
    assert mf.mesh_signature(a) != mf.mesh_signature(d)


def test_a_matching_local_mesh_is_marked_prebuilt_and_listed(design, tmp_path):  # noqa: F811
    s = _settings(tmp_path)
    first = bundle.write(design, s, str(tmp_path / 'chip_design.py'))
    assert 'prebuilt' not in first['manifest']['mesh']
    _fake_local_mesh(tmp_path / 'chip_mesh', first['manifest'])
    again = bundle.write(design, s, str(tmp_path / 'chip_design.py'))
    assert again['manifest']['mesh']['prebuilt'] is True
    assert 'mesh.msh' in again['files'] and 'mesh_tags.json' in again['files'] and 'qudes_mesh.py' in again['files']
    assert (tmp_path / 'chip_palace' / 'mesh.msh').is_file()  # copied from the Mesh page's folder
    assert json.loads((tmp_path / 'chip_palace' / 'manifest.json').read_text())['mesh']['prebuilt'] is True


def test_a_stale_or_switched_off_local_mesh_is_not_used(design, tmp_path):  # noqa: F811
    s = _settings(tmp_path)
    folder = tmp_path / 'chip_mesh'
    first = bundle.write(design, s, str(tmp_path / 'chip_design.py'))
    _fake_local_mesh(folder, first['manifest'], signature='something-else')
    assert 'prebuilt' not in bundle.write(design, s, str(tmp_path / 'chip_design.py'))['manifest']['mesh']
    assert not (tmp_path / 'chip_palace' / 'mesh.msh').exists()
    _fake_local_mesh(folder, first['manifest'])
    off = _settings(tmp_path, use_local_mesh=False)
    assert 'prebuilt' not in bundle.write(design, off, str(tmp_path / 'chip_design.py'))['manifest']['mesh']
    # the mesh settings changed since the mesh was made: it no longer belongs to the manifest
    finer = _settings(tmp_path, mesh={'mesh_min_um': 1})
    assert 'prebuilt' not in bundle.write(design, finer, str(tmp_path / 'chip_design.py'))['manifest']['mesh']


def test_upload_carries_the_mesh_only_when_the_job_uses_it(design, tmp_path):  # noqa: F811
    s = _settings(tmp_path)
    folder = tmp_path / 'chip_palace'
    first = bundle.write(design, s, str(tmp_path / 'chip_design.py'))
    _fake_local_mesh(tmp_path / 'chip_mesh', first['manifest'], signature='stale')
    bundle.write(design, s, str(tmp_path / 'chip_design.py'))
    assert {'mesh.msh', 'mesh_tags.json', 'palace.json'}.isdisjoint(jobs.upload_names(folder))
    assert {'design.gds', 'manifest.json', 'qudes_mesh.py'} <= jobs.upload_names(folder)
    _fake_local_mesh(tmp_path / 'chip_mesh', first['manifest'])
    bundle.write(design, s, str(tmp_path / 'chip_design.py'))
    assert {'mesh.msh', 'mesh_tags.json'} <= jobs.upload_names(folder)


def test_the_cluster_runner_uses_a_prebuilt_mesh_without_meshing(design, tmp_path, monkeypatch):  # noqa: F811
    s = _settings(tmp_path)
    first = bundle.write(design, s, str(tmp_path / 'chip_design.py'))
    folder = tmp_path / 'chip_palace'
    _fake_local_mesh(tmp_path / 'chip_mesh', first['manifest'])
    (tmp_path / 'chip_mesh' / 'mesh_tags.json').write_text(json.dumps({
        'substrate': [1, 3], 'vacuum': [2, 3], 'conductor_Q1': [3, 2], 'conductor_Q1_2': [4, 2], 'conductor_Q2': [5, 2],
        'conductor_ground': [6, 2], 'vacuum___None': [7, 2]}))
    bundle.write(design, s, str(tmp_path / 'chip_design.py'))
    monkeypatch.setattr(mesher, 'build_mesh', lambda *a, **k: pytest.fail('meshed again'))
    monkeypatch.setattr(mesher, 'read_bodies', lambda *a, **k: pytest.fail('read the GDS'))
    assert runner.run(folder / 'manifest.json', mesh_only=True) == 0
    cfg = json.loads((folder / 'palace.json').read_text())
    assert cfg['Model']['Mesh'] == 'mesh.msh'
    assert sorted(cfg['Boundaries']['Ground']['Attributes']) == [6, 7]
