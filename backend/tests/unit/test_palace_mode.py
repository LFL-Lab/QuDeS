"""Palace mode analysis (problem type BoundaryMode): the 2D cross-section along the line drawn in the viewer, as the
manifest, the Palace config, a Gmsh triangle mesh and the parsed mode-kn.csv / mode-Z.csv.

Rules:
- the manifest of a mode analysis carries the cross-section and its own solver settings; the GDS is written beside it
- a missing line, a frequency of 0 or a line that crosses no signal conductor is an error saying what to change
- the config is a BoundaryMode problem: frequency, mode count, tolerance, optional target index, all conductors and the
  wall PEC, substrate and vacuum as materials; impedance voltage paths run across the gap to the nearest ground
- the mesh (real Gmsh, run here) has a substrate and a vacuum surface and one edge group per conductor and the wall;
  a flat sheet is a line inside the domain
- the runner turns Palace's CSV files into results.json (mode-kn: propagation constant, n_eff, errors; mode-Z per net)
"""
import json
import sys
from pathlib import Path

import pytest

import test_cross_section as tcs
from backend.services.palace import bundle, config, runner
from backend.services.palace import manifest as mf

SETTINGS = {'model': {**tcs.model(), 'project_name': 'chip', 'palace_sim': 'palace_mode'},
            'palace_mode': {'freq_ghz': 6.0, 'n_modes': 2}}


def settings(**mode):
    return {'model': dict(SETTINGS['model']), 'palace_mode': {**SETTINGS['palace_mode'], **mode}}


@pytest.fixture(scope='module')
def manifest(tmp_path_factory):
    return mf.build(tcs.design(), settings(), str(tmp_path_factory.mktemp('mode') / 'd.gds'))


@pytest.fixture(scope='module')
def coarse(manifest):
    """The same manifest with a coarse mesh: Gmsh then takes seconds, not tens of seconds (the default sizes make a very
    fine mesh next to a 150 nm thick conductor)."""
    return {**manifest, 'mesh': {'min_um': 0.5, 'max_um': 20}}


# ---------------------------------------------------------------- manifest

def test_mode_analysis_is_implemented_and_the_others_are_not():
    assert mf.sim_type({'model': {'palace_sim': 'palace_mode'}}) == 'mode'
    assert 'mode' in mf.IMPLEMENTED and 'electrostatic' in mf.IMPLEMENTED
    with pytest.raises(mf.PalaceError, match='not available yet'):
        mf.sim_type({'model': {'palace_sim': 'palace_transient'}})


def test_the_manifest_carries_the_cross_section_and_the_mode_solver_settings(manifest):
    assert manifest['kind'] == 'mode' and manifest['gds'] == 'design.gds'
    assert manifest['solver'] == {'freq_ghz': 6.0, 'n_modes': 2, 'target_index': None, 'tolerance': 1e-6, 'save_modes': 0,
                                  'impedance': True, 'order': 2}
    xs = manifest['cross_section']
    assert xs['length_um'] == pytest.approx(100) and xs['nets']['signals'] == ['cpw']
    assert manifest['domain']['side_margin_um'] == 0.0 and manifest['domain']['vacuum_above_um'] == 1000.0
    assert manifest['substrate']['thickness_um'] == 430.0
    json.dumps(manifest)  # it goes to the cluster as JSON


def test_the_tab_overrides_defaults_and_blank_fields_keep_them(tmp_path):
    m = mf.build(tcs.design(), settings(freq_ghz=None, target_index=2.1, order=3, side_margin_um=20, mesh_min_um=0.5,
                                        impedance=False, save_modes=1), str(tmp_path / 'd.gds'))
    assert m['solver']['freq_ghz'] == 5.0 and m['solver']['target_index'] == 2.1 and m['solver']['order'] == 3
    assert m['solver']['impedance'] is False and m['solver']['save_modes'] == 1
    assert m['domain']['side_margin_um'] == 20 and m['mesh'] == {'min_um': 0.5, 'max_um': None, 'rules': []}


def test_errors_say_what_to_change(tmp_path):
    bad = {'model': {**SETTINGS['model'], 'xsec_x1': None}, 'palace_mode': {}}
    with pytest.raises(mf.PalaceError, match='Draw the cross-section line'):
        mf.build(tcs.design(), bad, str(tmp_path / 'd.gds'))
    miss = {'model': {**SETTINGS['model'], 'xsec_y1': 0.45, 'xsec_y2': 0.45}, 'palace_mode': {}}
    with pytest.raises(mf.PalaceError, match='no signal conductor'):
        mf.build(tcs.design(), miss, str(tmp_path / 'd.gds'))
    with pytest.raises(mf.PalaceError, match='frequency above 0'):
        mf.build(tcs.design(), settings(freq_ghz=0), str(tmp_path / 'd.gds'))


def test_the_bundle_of_a_mode_analysis_has_the_same_files(tmp_path):
    script = tmp_path / 'chip_design.py'
    script.write_text('')
    out = bundle.write(tcs.design(), settings(), str(script))
    folder = tmp_path / 'simulations' / 'chip_palace'
    assert out['dir'] == str(folder)
    assert sorted(p.name for p in folder.iterdir()) == sorted(
        ['design.gds', 'manifest.json', 'qudes_palace_config.py', 'qudes_palace_run.py', 'qudes_palace_rf.py', 'qudes_palace_fields.py', 'qudes_mesh_export.py', 'qudes_mesh.py'])
    assert json.loads((folder / 'manifest.json').read_text())['kind'] == 'mode'
    assert out['manifest']['cross_section']['nets']['signals'] == ['cpw']


# ---------------------------------------------------------------- config

def test_the_config_is_a_boundary_mode_problem(manifest):
    cfg = config.build(manifest, mesh_file='mesh.msh', volume_tags={'substrate': 1, 'vacuum': 2}, pec_tags=[9, 5, 5, 7])
    assert cfg['Problem'] == {'Type': 'BoundaryMode', 'Verbose': 2, 'Output': 'postpro'}
    assert cfg['Model'] == {'Mesh': 'mesh.msh', 'L0': 1e-6}
    assert cfg['Solver'] == {'Device': 'CPU', 'Order': 2, 'BoundaryMode': {'Freq': 6.0, 'N': 2, 'Tol': 1e-6, 'Save': 0}}
    assert cfg['Boundaries']['PEC'] == {'Attributes': [5, 7, 9]}
    sub, vac = cfg['Domains']['Materials']
    assert sub == {'Attributes': [1], 'Permittivity': pytest.approx(11.45), 'LossTan': pytest.approx(1e-7)}
    assert vac == {'Attributes': [2], 'Permittivity': 1.0}


def test_a_target_index_is_passed_on_and_blank_leaves_it_to_palace(manifest):
    bm = lambda m: config.build(m, mesh_file='m', volume_tags={'substrate': 1, 'vacuum': 2}, pec_tags=[3])['Solver']['BoundaryMode']
    assert 'Target' not in bm(manifest)
    assert bm({**manifest, 'solver': {**manifest['solver'], 'target_index': 3.4}})['Target'] == 3.4


def test_the_impedance_voltage_path_crosses_the_gap_to_the_nearest_ground(manifest):
    cfg = config.build(manifest, mesh_file='m', volume_tags={'substrate': 1, 'vacuum': 2}, pec_tags=[3])
    (imp,) = cfg['Boundaries']['Postprocessing']['Impedance']
    # trace x 45..55, ground 0..39 and 61..100, layer 0..0.15 um: the gaps are 6 um each, the left one is taken (the path runs from the trace to its ground)
    assert imp['Index'] == 1
    (x0, z0), (x1, z1) = imp['VoltagePath']
    assert z0 == z1 == pytest.approx(0.075)
    assert (x0, x1) == (pytest.approx(44.999, abs=1e-3), pytest.approx(39.001, abs=1e-3))


def test_impedance_can_be_left_out_and_a_conductor_without_ground_has_none(manifest):
    off = {**manifest, 'solver': {**manifest['solver'], 'impedance': False}}
    assert 'Postprocessing' not in config.build(off, mesh_file='m', volume_tags={'substrate': 1, 'vacuum': 2},
                                                pec_tags=[3])['Boundaries']
    no_ground = json.loads(json.dumps(manifest))
    for row in no_ground['cross_section']['layers']:
        row['conductors'] = [c for c in row['conductors'] if not c['ground']]
    assert config.voltage_paths(no_ground) == []


def test_a_ground_to_the_left_is_found_too(manifest):
    m = json.loads(json.dumps(manifest))
    for row in m['cross_section']['layers']:
        row['conductors'] = [c for c in row['conductors'] if not c['ground']] + [
            {'net': 'ground', 'ground': True, 'components': [], 'intervals': [[0, 30]]}]
    (p,) = config.voltage_paths(m)
    assert p['path'][0][0] < 45 and p['path'][1][0] > 30 and p['path'][0][0] > p['path'][1][0]  # from the trace edge left to the ground


def test_config_errors(manifest):
    with pytest.raises(ValueError, match='missing domain tag'):
        config.build(manifest, mesh_file='m', volume_tags={'substrate': 1}, pec_tags=[1])
    with pytest.raises(ValueError, match='no conductor or wall edge'):
        config.build(manifest, mesh_file='m', volume_tags={'substrate': 1, 'vacuum': 2}, pec_tags=[])
    with pytest.raises(ValueError, match='not implemented'):
        config.build({**manifest, 'kind': 'transient'}, mesh_file='m')


# ---------------------------------------------------------------- the mesh (real Gmsh)

def test_the_domain_and_sizes_follow_the_cross_section(manifest):
    dom = runner.mode_domain(manifest)
    assert dom == {'x0': 0.0, 'x1': pytest.approx(100), 'z_top': 1000.0, 'z_bottom': -430.0 - 1000.0, 'substrate_um': 430.0}
    assert dom['z_bottom'] == -430.0 - manifest['domain']['vacuum_below_um']
    size = runner.mode_sizing(manifest)
    # the smallest feature is the 150 nm thickness: a third of it, but not below 0.1 um
    assert size['near_um'] == pytest.approx(0.1) and size['far_um'] == pytest.approx(10.0)
    override = runner.mode_sizing({**manifest, 'mesh': {'min_um': 0.4, 'max_um': 25}})
    assert (override['near_um'], override['far_um']) == (0.4, 25)


def test_a_cross_section_without_a_conductor_is_a_run_error_not_a_crash(manifest, monkeypatch):
    monkeypatch.setattr(runner, 'mode_shapes', lambda m: [])
    empty = {**manifest, 'mesh': {}}
    with pytest.raises(runner.RunError, match='crosses no conductor'):
        runner.mode_sizing(empty)
    assert runner.mode_sizing({**empty, 'mesh': {'min_um': 0.4}})['near_um'] == 0.4


def test_a_side_margin_widens_the_domain(tmp_path):
    m = mf.build(tcs.design(), settings(side_margin_um=30), str(tmp_path / 'd.gds'))
    dom = runner.mode_domain(m)
    assert dom['x0'] == -30 and dom['x1'] == pytest.approx(130)


def test_the_conductor_pieces_of_the_section(manifest):
    shapes = runner.mode_shapes(manifest)
    assert sorted((s['net'], round(s['rect'][0]), round(s['rect'][2])) for s in shapes) == [
        ('cpw', 45, 55), ('ground', 0, 39), ('ground', 61, 100)]
    assert all(s['sheet'] is False and s['rect'][3] == pytest.approx(0.15) for s in shapes)


def test_edges_are_matched_to_the_outline_of_a_conductor():
    rect = [45, 0, 55, 0.25]
    assert runner._on_edge((45, 0, 45, 0.25), rect)       # its left side
    assert runner._on_edge((47, 0.25, 53, 0.25), rect)    # a piece of its top
    assert not runner._on_edge((45, 0.1, 55, 0.1), rect)  # inside it
    assert not runner._on_edge((20, 0, 30, 0), rect)      # elsewhere on the same height
    assert not runner._on_edge((40, 0, 50, 0.2), rect)    # a slanted curve is nobody's edge


def test_the_mesh_has_the_domains_and_an_edge_group_per_conductor_and_the_wall(coarse, tmp_path):
    groups = runner.build_mode_mesh(coarse, tmp_path / 'mesh.msh')
    assert {n: d for n, (t, d) in groups.items()} == {'substrate': 2, 'vacuum': 2, 'conductor_cpw': 1, 'conductor_ground': 1,
                                                       'wall': 1}
    assert len({t for t, d in groups.values()}) == len(groups)  # every group its own tag
    text = (tmp_path / 'mesh.msh').read_text()
    assert text.startswith('$MeshFormat\n2.2')
    for name in groups:
        assert f'"{name}"' in text
    assert text.count('$Elements') == 1


def test_the_mesh_refines_next_to_the_metal(coarse, tmp_path):
    import gmsh

    runner.build_mode_mesh(coarse, tmp_path / 'mesh.msh')
    gmsh.initialize()
    try:
        gmsh.option.setNumber('General.Terminal', 0)
        gmsh.open(str(tmp_path / 'mesh.msh'))
        tags, coords, _ = gmsh.model.mesh.getNodes()
        pts = coords.reshape(-1, 3)
        near = sum(1 for x, y, _ in pts if 40 < x < 60 and abs(y) < 5)
        far = sum(1 for x, y, _ in pts if 40 < x < 60 and 500 < y < 505)
        assert near > 50 and far < 5
    finally:
        gmsh.finalize()


def test_a_sheet_layer_is_a_line_inside_the_domain(tmp_path):
    sheet = {**tcs.model(), 'layers': [{'layer': 1, 'name': 'M', 'include': True, 'thickness': 0, 'model': 'solid',
                                         'elevation': 0, 'material': 'pec'}], 'project_name': 'chip', 'palace_sim': 'palace_mode'}
    m = mf.build(tcs.design(), {'model': sheet, 'palace_mode': {'freq_ghz': 5, 'mesh_min_um': 0.5, 'mesh_max_um': 20}},
                 str(tmp_path / 'd.gds'))
    assert all(s['sheet'] and s['rect'][1] == s['rect'][3] for s in runner.mode_shapes(m))
    groups = runner.build_mode_mesh(m, tmp_path / 'mesh.msh')
    assert groups['conductor_cpw'][1] == 1 and groups['substrate'][1] == 2 and groups['vacuum'][1] == 2


def test_run_writes_the_mesh_tags_and_the_config_with_mesh_only(coarse, tmp_path):
    (tmp_path / 'manifest.json').write_text(json.dumps(coarse))
    assert runner.run(tmp_path / 'manifest.json', mesh_only=True) == 0
    groups = json.loads((tmp_path / 'mesh_tags.json').read_text())
    cfg = json.loads((tmp_path / 'palace.json').read_text())
    edge_tags = sorted(t for t, d in groups.values() if d == 1)
    assert cfg['Boundaries']['PEC']['Attributes'] == edge_tags
    assert cfg['Domains']['Materials'][0]['Attributes'] == [groups['substrate'][0]]
    assert (tmp_path / 'mesh.msh').is_file() and not (tmp_path / 'results.json').exists()


# ---------------------------------------------------------------- results

KN = ('            m,   Re{kn} (1/m),   Im{kn} (1/m),   Re{n_eff},   Im{n_eff},   Error (Bkwd.),   Error (Abs.)\n'
      ' 1.000000e+00,  1.300000e+03, 0.000000e+00,  2.700000e+00,  0.000000e+00,  1.000000e-12,  2.000000e-10\n'
      ' 2.000000e+00,  9.000000e+02, 1.000000e+00,  1.900000e+00,  2.000000e-03,  1.000000e-11,  3.000000e-10\n')
Z = ('            m,   Z_PV[1] (Ohm),   L_PV[1] (H/m),   C_PV[1] (F/m)\n'
     ' 1.000000e+00,  5.000000e+01,  4.500000e-07,  1.800000e-10\n'
     ' 2.000000e+00,  6.000000e+01,  3.000000e-07,  9.000000e-11\n')


def test_parse_mode_csv(tmp_path):
    (tmp_path / 'a.csv').write_text(KN)
    table = runner.parse_mode_csv(tmp_path / 'a.csv')
    assert table['columns'][:3] == ['m', 'Re{kn} (1/m)', 'Im{kn} (1/m)'] and table['rows'][1][3] == 1.9
    (tmp_path / 'empty.csv').write_text('')
    with pytest.raises(runner.RunError, match='empty'):
        runner.parse_mode_csv(tmp_path / 'empty.csv')


def test_the_results_have_every_mode_and_the_impedance_per_net(manifest, tmp_path):
    (tmp_path / 'mode-kn.csv').write_text(KN)
    (tmp_path / 'mode-Z.csv').write_text(Z)
    res = runner.mode_results(manifest, tmp_path)
    assert res['kind'] == 'mode' and res['freq_ghz'] == 6.0 and len(res['modes']) == 2
    m1, m2 = res['modes']
    assert (m1['index'], m1['kn_re_per_m'], m1['n_eff_re'], m1['error_backward'], m1['error_absolute']) == (1, 1300.0, 2.7, 1e-12, 2e-10)
    assert m2['kn_im_per_m'] == 1.0 and m2['n_eff_im'] == 2e-3
    assert m1['impedance'] == {'cpw': {'Z_PV': 50.0, 'L_PV': 4.5e-7, 'C_PV': 1.8e-10}}
    assert m2['impedance']['cpw']['Z_PV'] == 60.0


def test_results_without_impedance_files_have_only_the_propagation(manifest, tmp_path):
    (tmp_path / 'mode-kn.csv').write_text(KN)
    res = runner.mode_results(manifest, tmp_path)
    assert all('impedance' not in m for m in res['modes'])
    off = {**manifest, 'solver': {**manifest['solver'], 'impedance': False}}
    (tmp_path / 'mode-Z.csv').write_text(Z)
    assert all('impedance' not in m for m in runner.mode_results(off, tmp_path)['modes'])


def test_a_full_run_with_a_stand_in_for_palace(coarse, tmp_path, monkeypatch):
    """The runner meshes, writes palace.json, runs the command on it and collects the CSV files it wrote."""
    fake = tmp_path / 'fake_palace.py'
    fake.write_text(
        'import json, pathlib, sys\n'
        'cfg = json.load(open("palace.json"))\n'
        'assert cfg["Problem"]["Type"] == "BoundaryMode", cfg\n'
        'out = pathlib.Path(cfg["Problem"]["Output"]); out.mkdir(exist_ok=True)\n'
        f'(out / "mode-kn.csv").write_text({KN!r})\n'
        f'(out / "mode-Z.csv").write_text({Z!r})\n')
    monkeypatch.setenv('QUDES_PALACE_CMD', f'"{Path(sys.executable).as_posix()}" "{fake.as_posix()}"')
    # the stand-in gets "-np 1 palace.json" after the script; it reads palace.json from the working directory
    (tmp_path / 'manifest.json').write_text(json.dumps(coarse))
    assert runner.run(tmp_path / 'manifest.json') == 0
    res = json.loads((tmp_path / 'results.json').read_text())
    assert res['modes'][0]['n_eff_re'] == 2.7 and res['modes'][0]['impedance']['cpw']['Z_PV'] == 50.0


def test_palace_failing_or_writing_nothing_is_an_error(coarse, tmp_path, monkeypatch):
    (tmp_path / 'manifest.json').write_text(json.dumps(coarse))
    ok = tmp_path / 'ok.py'
    ok.write_text('pass\n')
    monkeypatch.setenv('QUDES_PALACE_CMD', f'"{Path(sys.executable).as_posix()}" "{ok.as_posix()}"')
    with pytest.raises(runner.RunError, match='no postpro/mode-kn.csv'):
        runner.run(tmp_path / 'manifest.json')
    bad = tmp_path / 'bad.py'
    bad.write_text('import sys\nsys.exit(3)\n')
    monkeypatch.setenv('QUDES_PALACE_CMD', f'"{Path(sys.executable).as_posix()}" "{bad.as_posix()}"')
    with pytest.raises(runner.RunError, match='exited with code 3'):
        runner.run(tmp_path / 'manifest.json')
