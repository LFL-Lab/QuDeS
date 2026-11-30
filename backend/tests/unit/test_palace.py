"""Palace on the HPC: manifest, config, runner helpers, Slurm script, bundle (no cluster, no Meshwell needed).

Rules:
- the manifest names every connected metal body: ground-plane bodies are ground, the others signal nets named after
  their components (unique); an all-ground design or no imported layer is an error
- electrostatic, eigenmode, driven and mode are implemented; magnetostatic and transient say so
- the layer stack comes from the Model & GDS rows (a missing row or thickness 0 = a sheet); substrate and box from model
- the Palace config has one numbered Terminal per signal net (manifest order), ground = wall + ground bodies, AMR only
  when iterations > 0; a net without a mesh surface is an error
- the runner matches GDS bodies to nets by layer + bounding box, reads Palace's terminal-C.csv, finds tags by name
- the Slurm script reuses the HPC page's resource checks and runs the shipped runner after the setup lines
- the bundle is the GDS, manifest and verbatim copies of config.py / runner.py
"""
import csv
import json
import re
from pathlib import Path

import pytest

from backend.services import hpc
from backend.services.geometry_export import compute_ground
from backend.services.mesh import mesher
from backend.services.palace import bundle, config, runner, slurm
from backend.services.palace import manifest as mf


def _sq(x0, y0, s):
    return [[[x0, y0], [x0 + s, y0], [x0 + s, y0 + s], [x0, y0 + s], [x0, y0]]]


def _shape(i, comp, el, polys, subtract=False, layer=1):
    return {'id': i, 'component': comp, 'element': el, 'kind': 'poly', 'layer': layer, 'chip': 'main',
            'subtract': subtract, 'helper': False, 'polygons': polys, 'lines': []}


@pytest.fixture
def design():
    shapes = [
        _shape(0, 'Q1', 'pad', [_sq(-0.3, -0.1, 0.2)]),
        _shape(1, 'Q1', 'pad2', [_sq(0.1, -0.1, 0.2)]),
        _shape(2, 'Q2', 'pad', [_sq(-0.3, 0.5, 0.2)]),
        _shape(3, 'Q1', 'pocket', [_sq(-0.4, -0.2, 0.8)], subtract=True),
        _shape(4, 'Q2', 'pocket', [_sq(-0.4, 0.4, 0.4)], subtract=True),
    ]
    chips = [{'name': 'main', 'bounds': [-1.0, -1.0, 1.0, 1.0]}]
    return {'units': 'mm', 'bounds': [-1, -1, 1, 1], 'chips': chips, 'layers': [1], 'shapes': shapes,
            'ground': compute_ground(chips, shapes), 'components': []}


SETTINGS = {'model': {'project_name': 'chip', 'palace_sim': 'palace_electrostatic', 'substrate_thickness': 300,
                      'layers': [{'layer': 1, 'include': True, 'name': 'metal L1', 'model': 'solid',
                                  'elevation': 0, 'thickness': 150, 'material': 'pec'}]}}


@pytest.fixture
def manifest(design, tmp_path):
    return mf.build(design, SETTINGS, str(tmp_path / 'd.gds'))


# ---------------------------------------------------------------- manifest

def test_nets_are_named_after_components_and_unique(manifest):
    names = [n['name'] for n in manifest['nets']['signals']]
    assert sorted(names) == ['Q1', 'Q1_2', 'Q2']
    assert len(manifest['nets']['ground']) >= 1


def test_ground_bodies_hold_the_ground_plane(manifest):
    big = max(manifest['nets']['ground'], key=lambda g: g['area_um2'])
    assert big['bbox_um'] == [-1000.0, -1000.0, 1000.0, 1000.0]
    assert all(s['area_um2'] < big['area_um2'] for s in manifest['nets']['signals'])


def test_manifest_stack_substrate_domain_and_solver(manifest):
    assert manifest['kind'] == 'electrostatic' and manifest['gds'] == 'design.gds'
    assert manifest['layers'] == [{'layer': 1, 'name': 'metal_L1', 'elevation_um': 0.0, 'thickness_um': 0.15,
                                   'sheet': False, 'material': 'pec'}]
    assert manifest['substrate'] == {'material': 'silicon', 'thickness_um': 300.0, 'permittivity': 11.45,
                                     'loss_tangent': 1e-7}
    assert manifest['domain']['metal_bounds_um'] == [-1000.0, -1000.0, 1000.0, 1000.0]
    assert manifest['domain']['vacuum_above_um'] == 1000.0
    assert manifest['solver']['order'] == 2


def test_layer_without_row_or_zero_thickness_is_a_sheet():
    stack = mf.layer_stack({'layers': [{'layer': 2, 'thickness': 0}]}, [1, 2])
    assert [(s['layer'], s['sheet']) for s in stack] == [(1, True), (2, True)]


def test_unticked_layer_is_not_imported():
    assert mf.layer_stack({'layers': [{'layer': 1, 'include': False}]}, [1]) == []


def test_palace_tab_overrides_defaults_and_the_mesh_comes_from_the_mesh_tab(design, tmp_path):
    s = {**SETTINGS, 'palace_electrostatic': {'order': 3, 'amr_iterations': 0, 'mesh_min_um': 9},
         'mesh': {'mesh_min_um': 2}}
    m = mf.build(design, s, str(tmp_path / 'd.gds'))
    assert m['solver']['order'] == 3 and m['solver']['amr_iterations'] == 0 and m['mesh']['min_um'] == 2


@pytest.mark.parametrize('kind', ['magnetostatic', 'transient'])
def test_other_palace_types_are_not_available(kind):
    with pytest.raises(mf.PalaceError, match='not available yet'):
        mf.sim_type({'model': {'palace_sim': f'palace_{kind}'}})


def test_settings_without_a_type_run_the_frontends_default_problem():
    schema = Path(__file__).resolve().parents[3] / 'frontend' / 'src' / 'sim' / 'simSchema.js'
    default = re.search(r"DEFAULT_PALACE_SIM = '(\w+)'", schema.read_text(encoding='utf-8')).group(1)
    assert default == 'palace_eigenmode'
    assert mf.sim_type({}) == mf.sim_type({'model': {}}) == 'eigenmode'
    assert f'palace_{mf.sim_type({})}' == default


def test_unknown_type_is_an_error():
    with pytest.raises(mf.PalaceError, match='Unknown'):
        mf.sim_type({'model': {'palace_sim': 'palace_nope'}})


def test_no_imported_layer_is_an_error(design, tmp_path):
    s = {'model': {**SETTINGS['model'], 'layers': [{'layer': 1, 'include': False}]}}
    with pytest.raises(mf.PalaceError, match='No GDS layer'):
        mf.build(design, s, str(tmp_path / 'd.gds'))


def test_empty_design_is_an_error(tmp_path):
    chips = [{'name': 'main', 'bounds': [-1.0, -1.0, 1.0, 1.0]}]
    d = {'units': 'mm', 'bounds': [-1, -1, 1, 1], 'chips': chips, 'layers': [1], 'shapes': [],
         'ground': compute_ground(chips, []), 'components': []}
    with pytest.raises(mf.PalaceError, match='Nothing to export'):
        mf.build(d, SETTINGS, str(tmp_path / 'd.gds'))


def test_all_ground_bodies_leave_no_signal_net():
    body = {'bbox_um': [0, 0, 1, 1], 'area_um2': 1.0, 'components': [], 'is_ground': True}
    assert mf.nets_from_bodies({1: [body]}, {1}) == {'ground': [{'layer': 1, 'bbox_um': [0, 0, 1, 1],
                                                                  'area_um2': 1.0}], 'signals': []}


# ---------------------------------------------------------------- config

def test_electrostatic_config_terminals_follow_net_order(manifest):
    names = config.terminal_order(manifest)
    cfg = config.build(manifest, mesh_file='mesh.msh', volume_tags={'substrate': 1, 'vacuum': 2}, ground_tags=[9, 8, 9],
                       terminal_tags={n: [10 + i] for i, n in enumerate(names)})
    assert cfg['Problem']['Type'] == 'Electrostatic'
    assert cfg['Model']['L0'] == 1e-6
    assert [t['Index'] for t in cfg['Boundaries']['Terminal']] == [1, 2, 3]
    assert [t['Attributes'] for t in cfg['Boundaries']['Terminal']] == [[10], [11], [12]]
    assert cfg['Boundaries']['Ground']['Attributes'] == [8, 9]
    eps = {m['Attributes'][0]: m['Permittivity'] for m in cfg['Domains']['Materials']}
    assert eps == {1: 11.45, 2: 1.0}
    assert cfg['Model']['Refinement']['MaxIts'] == 3


def test_no_refinement_block_without_amr(manifest):
    manifest['solver']['amr_iterations'] = 0
    cfg = config.build(manifest, mesh_file='m', volume_tags={'substrate': 1, 'vacuum': 2}, ground_tags=[1],
                       terminal_tags={n: [5] for n in config.terminal_order(manifest)})
    assert 'Refinement' not in cfg['Model']


def test_config_errors(manifest):
    kw = {'mesh_file': 'm', 'volume_tags': {'substrate': 1, 'vacuum': 2}}
    with pytest.raises(ValueError, match='no mesh surface'):
        config.build(manifest, ground_tags=[1], terminal_tags={}, **kw)
    full = {n: [5] for n in config.terminal_order(manifest)}
    with pytest.raises(ValueError, match='no ground surface'):
        config.build(manifest, ground_tags=[], terminal_tags=full, **kw)
    with pytest.raises(ValueError, match='missing volume tag'):
        config.build(manifest, mesh_file='m', volume_tags={'substrate': 1}, ground_tags=[1], terminal_tags=full)


# ---------------------------------------------------------------- runner helpers

def test_match_bodies_by_layer_and_bbox(manifest):
    nets = manifest['nets']
    q2 = next(n for n in nets['signals'] if n['name'] == 'Q2')
    jitter = tuple(v + 0.01 for v in q2['bbox_um'])
    ground = nets['ground'][0]
    got = mesher.match_bodies([(1, jitter), (1, tuple(ground['bbox_um'])), (1, (0, 0, 1, 1)), (2, tuple(q2['bbox_um']))],
                              nets)
    assert got == ['Q2', 'ground', None, None]


def test_sizing_defaults_and_overrides(manifest):
    s = mesher.sizing(manifest)
    assert s['min_um'] == mesher.FLOOR_UM and s['edge_cells'] == 4 and s['growth'] == 0.3 and s['far_um'] > 100
    manifest['mesh'] = {'min_um': 1.5, 'max_um': 90, 'edge_cells': 6, 'growth': 0.5}
    s = mesher.sizing(manifest)
    assert (s['min_um'], s['far_um'], s['substrate_um'], s['edge_cells'], s['growth']) == (1.5, 90, 45, 6, 0.5)


def test_domain_box(manifest):
    d = mesher.domain(manifest)
    assert d['footprint'] == [-1000.0, -1000.0, 1000.0, 1000.0]  # the chip box
    assert d['box'] == d['footprint']  # no margins
    assert d['z_bottom'] == -300 - 1000 and d['z_top'] == 1000  # the default vacuum below / above


def test_parse_terminal_c(tmp_path):
    p = tmp_path / 'terminal-C.csv'
    with open(p, 'w', newline='') as fh:
        w = csv.writer(fh)
        w.writerow(['i', 'C[i][1] (F)', 'C[i][2] (F)'])
        w.writerow([1, 1e-13, -2e-14])
        w.writerow([2, -2e-14, 3e-13])
    out = runner.parse_terminal_c(p, ['A', 'B'])
    assert out['nets'] == ['A', 'B'] and out['matrix_F'][1] == [-2e-14, 3e-13] and out['kind'] == 'maxwell'
    with pytest.raises(runner.RunError, match='expected 3x3'):
        runner.parse_terminal_c(p, ['A', 'B', 'C'])


def test_tag_maps_from_physical_groups(manifest):
    names = config.terminal_order(manifest)
    groups = {'substrate': (1, 3), 'vacuum': (2, 3), 'vacuum___None': (7, 2), 'conductor_ground': (8, 2),
              'substrate___vacuum': (9, 2), **{f'conductor_{n}': (20 + i, 2) for i, n in enumerate(names)}}
    volumes, ground, terminals = runner.tag_maps(manifest, groups)
    assert volumes == {'substrate': 1, 'vacuum': 2} and sorted(ground) == [7, 8]
    assert terminals == {n: [20 + i] for i, n in enumerate(names)}
    del groups['vacuum']
    with pytest.raises(runner.RunError, match='no 3D group'):
        runner.tag_maps(manifest, groups)


# ---------------------------------------------------------------- slurm

OPTS = {'job_name': 'chip', 'partition': 'compute', 'ntasks': '16', 'cpus': '2', 'mem_per_cpu': '4G',
        'time': '02:00:00', 'setup': 'module load python\nsource ~/v/bin/activate\n', 'palace_cmd': 'apptainer exec p.sif palace'}


def test_job_script_runs_the_runner_after_setup():
    text = slurm.job_script(OPTS)
    lines = text.splitlines()
    assert '#SBATCH --ntasks=16' in lines and '#SBATCH --cpus-per-task=2' in lines and '#SBATCH --time=02:00:00' in lines
    assert lines.index('module load python') < lines.index("export QUDES_PALACE_CMD='apptainer exec p.sif palace'")
    assert '"${QUDES_PYTHON:-python3}" qudes_palace_run.py manifest.json' in lines
    assert text.startswith('#!/bin/bash') and 'set -e' in lines


def test_job_script_mesh_only_and_bad_resources():
    assert 'manifest.json --mesh-only' in slurm.job_script({**OPTS, 'mesh_only': True})
    with pytest.raises(hpc.HpcError, match='Fix the job settings'):
        slurm.job_script({'job_name': 'x'})


# ---------------------------------------------------------------- bundle

def test_bundle_files_and_verbatim_copies(design, tmp_path):
    script = tmp_path / 'chip_design.py'
    script.write_text('')
    out = bundle.write(design, SETTINGS, str(script))
    folder = tmp_path / 'simulations' / 'chip_palace'  # a design's sims go in its simulations folder
    assert out['dir'] == str(folder)
    assert sorted(p.name for p in folder.iterdir()) == sorted(
        ['design.gds', 'manifest.json', 'qudes_palace_config.py', 'qudes_palace_run.py', 'qudes_palace_rf.py', 'qudes_palace_fields.py', 'qudes_mesh_export.py', 'qudes_mesh.py'])
    assert json.loads((folder / 'manifest.json').read_text())['nets'] == out['manifest']['nets']
    assert (folder / 'qudes_palace_config.py').read_text() == (bundle.HERE / 'config.py').read_text()
    assert (folder / 'qudes_palace_run.py').read_text() == (bundle.HERE / 'runner.py').read_text()
    assert (folder / 'qudes_mesh.py').read_text() == (bundle.mesh_local.MESHER_SCRIPT).read_text()


def test_bundle_needs_a_project_name(design, tmp_path):
    with pytest.raises(mf.PalaceError, match='Project name'):
        bundle.write(design, {'model': {}}, str(tmp_path / 's.py'))


def test_blank_palace_fields_keep_their_defaults(design, tmp_path):
    s = {**SETTINGS, 'palace_electrostatic': {'order': None, 'mesh_min_um': None}}
    m = mf.build(design, s, str(tmp_path / 'd.gds'))
    assert m['solver']['order'] == 2 and m['mesh']['min_um'] is None


def test_palace_needs_the_vacuum_box(design, tmp_path):
    s = {**SETTINGS, 'model': {**SETTINGS['model'], 'include_vacuum_box': False}}
    with pytest.raises(mf.PalaceError, match="needs the vacuum box.*Include vacuum box"):
        mf.build(design, s, str(tmp_path / 'd.gds'))
    assert mf.build(design, SETTINGS, str(tmp_path / 'd.gds'))['kind'] == 'electrostatic'  # on by default


def test_the_bundle_info_the_hpc_page_shows(design, tmp_path):
    from fastapi.testclient import TestClient

    from backend.main import app
    script = tmp_path / 'chip_design.py'
    script.write_text('')
    out = bundle.write(design, SETTINGS, str(script))
    c = TestClient(app)
    r = c.get('/api/palace/bundle-info', params={'dir': out['dir']}).json()
    assert r['kind'] == 'electrostatic' and r['mesh'] == {'prebuilt': False, 'mesher': 'meshwell'}
    assert r['signals'] == [s['name'] for s in out['manifest']['nets']['signals']]
    assert r['ports'] == {'lumped': 0, 'wave': 0, 'junction': 0} and all(r['files'].values())
    bad = c.get('/api/palace/bundle-info', params={'dir': str(tmp_path)})
    assert bad.status_code == 400 and 'not a Palace bundle' in bad.json()['detail']
