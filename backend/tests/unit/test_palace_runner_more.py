"""The Palace runner of an electrostatic job (services/palace/runner.py, shipped as qudes_palace_run.py), end to end
without a cluster: Palace is a stand-in script (QUDES_PALACE_CMD) and the meshing is faked or skipped.

`python qudes_palace_run.py manifest.json [--mesh-only]` in the job's folder (the bundle, uploaded):
1. the mesh: the Mesh page's mesh when the manifest says `mesh.prebuilt` AND mesh.msh and mesh_tags.json are both in
   the folder; otherwise it reads the GDS and meshes the manifest's spec itself with the shipped mesher, with
   $SLURM_CPUS_PER_TASK threads (1 when unset), and writes mesh_tags.json
2. palace.json from the mesh's group tags (config.py); the device is $QUDES_PALACE_DEVICE (CPU when unset)
3. unless --mesh-only: runs `<$QUDES_PALACE_CMD or palace> -np <$SLURM_NTASKS or 1> palace.json` in the folder; a
   non-zero exit is an error, so is no postpro/terminal-C.csv; that matrix becomes results.json ({'nets' in terminal
   order, 'matrix_F', 'unit': 'F', 'kind': 'maxwell'})
As a script next to its shipped siblings (no webapp on the path) it imports qudes_palace_config and qudes_mesh, and a
RunError / MeshRunError ends with '[qudes-palace] ERROR: <message>' and exit code 2.
"""
import csv
import json
import os
import subprocess
import sys
from pathlib import Path

import pytest

from backend.services.mesh import mesher
from backend.services.palace import bundle, runner
from backend.services.palace import manifest as mf
from backend.tests.unit.test_palace import SETTINGS, design  # noqa: F401  (the design fixture)

NETS = ['Q1', 'Q1_2', 'Q2']
TAGS = {'substrate': [1, 3], 'vacuum': [2, 3], 'conductor_Q1': [3, 2], 'conductor_Q1_2': [4, 2], 'conductor_Q2': [5, 2],
        'conductor_ground': [6, 2], 'vacuum___None': [7, 2]}


@pytest.fixture
def job(design, tmp_path):  # noqa: F811
    """A job folder: the manifest (its GDS beside it) and, by default, a prebuilt mesh."""
    folder = tmp_path / 'job'
    folder.mkdir()
    m = mf.build(design, SETTINGS, str(folder / mf.GDS_NAME))
    m['mesh']['prebuilt'] = True
    (folder / 'manifest.json').write_text(json.dumps(m))
    (folder / 'mesh.msh').write_text('$MeshFormat')
    (folder / 'mesh_tags.json').write_text(json.dumps(TAGS))
    return folder


def _palace(tmp_path, monkeypatch, body):
    """Palace's stand-in: a Python script getting '-np N palace.json' (written to argv.json) in the job folder."""
    fake = tmp_path / 'fake_palace.py'
    fake.write_text('import json, pathlib, sys\npathlib.Path("argv.json").write_text(json.dumps(sys.argv[1:]))\n' + body)
    monkeypatch.setenv('QUDES_PALACE_CMD', f'"{Path(sys.executable).as_posix()}" "{fake.as_posix()}"')


WRITE_C = ('out = pathlib.Path("postpro"); out.mkdir(exist_ok=True)\n'
           '(out / "terminal-C.csv").write_text("i,C1,C2,C3\\n1,3e-13,-1e-14,-2e-14\\n2,-1e-14,4e-13,-3e-14\\n'
           '3,-2e-14,-3e-14,5e-13\\n")\n')


def test_a_full_run_turns_the_capacitance_matrix_into_results(job, tmp_path, monkeypatch):
    _palace(tmp_path, monkeypatch, WRITE_C)
    monkeypatch.setenv('SLURM_NTASKS', '16')
    monkeypatch.setenv('QUDES_PALACE_DEVICE', 'GPU')
    monkeypatch.setattr(mesher, 'build_mesh', lambda *a, **k: pytest.fail('meshed although the mesh came along'))
    assert runner.run(job / 'manifest.json') == 0
    assert json.loads((job / 'argv.json').read_text()) == ['-np', '16', 'palace.json']
    cfg = json.loads((job / 'palace.json').read_text())
    assert cfg['Solver']['Device'] == 'GPU' and cfg['Model']['Mesh'] == 'mesh.msh'
    assert [t['Attributes'] for t in cfg['Boundaries']['Terminal']] == [[3], [4], [5]]
    res = json.loads((job / 'results.json').read_text())
    assert res == {'nets': NETS, 'matrix_F': [[3e-13, -1e-14, -2e-14], [-1e-14, 4e-13, -3e-14], [-2e-14, -3e-14, 5e-13]],
                   'unit': 'F', 'kind': 'maxwell'}


def test_without_slurm_settings_palace_runs_on_one_task_on_the_cpu(job, tmp_path, monkeypatch):
    _palace(tmp_path, monkeypatch, WRITE_C)
    for var in ('SLURM_NTASKS', 'QUDES_PALACE_DEVICE'):
        monkeypatch.delenv(var, raising=False)
    runner.run(job / 'manifest.json')
    assert json.loads((job / 'argv.json').read_text()) == ['-np', '1', 'palace.json']
    assert json.loads((job / 'palace.json').read_text())['Solver']['Device'] == 'CPU'


def test_palace_failing_is_an_error_and_writes_no_results(job, tmp_path, monkeypatch):
    _palace(tmp_path, monkeypatch, 'sys.exit(3)\n')
    with pytest.raises(runner.RunError, match='Palace exited with code 3'):
        runner.run(job / 'manifest.json')
    assert not (job / 'results.json').exists() and (job / 'palace.json').is_file()


def test_palace_writing_no_matrix_is_an_error(job, tmp_path, monkeypatch):
    _palace(tmp_path, monkeypatch, '')
    with pytest.raises(runner.RunError, match=r'Palace finished but wrote no postpro.terminal-C\.csv'):
        runner.run(job / 'manifest.json')


def test_a_matrix_of_the_wrong_size_is_an_error(job, tmp_path, monkeypatch):
    _palace(tmp_path, monkeypatch, 'out = pathlib.Path("postpro"); out.mkdir()\n'
                                   '(out / "terminal-C.csv").write_text("i,C1\\n1,1e-13\\n")\n')
    with pytest.raises(runner.RunError, match='terminal-C.csv is 1x1, expected 3x3'):
        runner.run(job / 'manifest.json')


# ---------------------------------------------------------------- meshing on the cluster

@pytest.fixture
def fake_mesher(monkeypatch):
    calls = {}

    def read_bodies(manifest, gds):
        calls['gds'] = gds
        return {'ground': [], 'Q1': []}

    def build_mesh(manifest, bodies, mesh_path, threads):
        calls.update(bodies=bodies, mesh_path=mesh_path, threads=threads)
        return {k: tuple(v) for k, v in TAGS.items()}
    monkeypatch.setattr(mesher, 'read_bodies', read_bodies)
    monkeypatch.setattr(mesher, 'build_mesh', build_mesh)
    return calls


def test_without_a_prebuilt_mesh_the_job_meshes_the_spec_itself(job, fake_mesher, monkeypatch):
    m = json.loads((job / 'manifest.json').read_text())
    m['mesh'].pop('prebuilt')
    (job / 'manifest.json').write_text(json.dumps(m))
    (job / 'mesh_tags.json').write_text('{"stale": [9, 2]}')  # an old run's tags are not trusted
    monkeypatch.setenv('SLURM_CPUS_PER_TASK', '6')
    assert runner.run(job / 'manifest.json', mesh_only=True) == 0
    assert fake_mesher['gds'] == job / 'design.gds' and fake_mesher['mesh_path'] == job / 'mesh.msh'
    assert fake_mesher['threads'] == 6
    assert json.loads((job / 'mesh_tags.json').read_text()) == TAGS
    assert (job / 'palace.json').is_file() and not (job / 'results.json').exists()


def test_a_prebuilt_flag_without_the_mesh_files_meshes_too(job, fake_mesher, monkeypatch):
    (job / 'mesh_tags.json').unlink()
    monkeypatch.delenv('SLURM_CPUS_PER_TASK', raising=False)
    runner.run(job / 'manifest.json', mesh_only=True)
    assert fake_mesher['threads'] == 1 and (job / 'mesh_tags.json').is_file()


def test_mesh_only_stops_before_palace(job, tmp_path, monkeypatch):
    _palace(tmp_path, monkeypatch, 'raise SystemExit("palace must not run")\n')
    assert runner.run(job / 'manifest.json', mesh_only=True) == 0
    assert not (job / 'argv.json').exists()


# ---------------------------------------------------------------- as the shipped script

def _shipped(design, tmp_path, tags):  # noqa: F811
    settings = {**SETTINGS, 'model': {**SETTINGS['model'], 'project_dir': str(tmp_path)}}
    folder = Path(bundle.write(design, settings, str(tmp_path / 'chip_design.py'))['dir'])
    m = json.loads((folder / 'manifest.json').read_text())
    m['mesh']['prebuilt'] = True
    (folder / 'manifest.json').write_text(json.dumps(m))
    (folder / 'mesh.msh').write_text('$MeshFormat')
    (folder / 'mesh_tags.json').write_text(json.dumps(tags))
    env = {k: v for k, v in os.environ.items() if k not in ('PYTHONPATH', 'QUDES_PALACE_CMD')}
    return subprocess.run([sys.executable, 'qudes_palace_run.py', 'manifest.json', '--mesh-only'], cwd=folder,
                          capture_output=True, text=True, env=env, timeout=120), folder


def test_the_shipped_runner_works_from_its_siblings_alone(design, tmp_path):  # noqa: F811
    res, folder = _shipped(design, tmp_path, TAGS)
    assert res.returncode == 0, res.stdout + res.stderr
    assert '[qudes-palace] using the mesh made on the Mesh page (mesh.msh)' in res.stdout
    assert '[qudes-palace] wrote mesh.msh, mesh_tags.json, palace.json' in res.stdout
    assert json.loads((folder / 'palace.json').read_text())['Problem']['Type'] == 'Electrostatic'


def test_the_shipped_runner_reports_a_bad_mesh_with_code_2(design, tmp_path):  # noqa: F811
    tags = {k: v for k, v in TAGS.items() if k != 'vacuum'}
    res, _ = _shipped(design, tmp_path, tags)
    assert res.returncode == 2
    assert "[qudes-palace] ERROR: the mesh has no 3D group 'vacuum'" in res.stdout and 'Traceback' not in res.stderr


def test_terminal_c_rows_may_have_blank_lines(tmp_path):
    p = tmp_path / 'terminal-C.csv'
    with open(p, 'w', newline='') as fh:
        w = csv.writer(fh)
        w.writerow(['i', 'C[i][1] (F)'])
        w.writerow([])
        w.writerow([1, 2e-13])
    assert runner.parse_terminal_c(p, ['A'])['matrix_F'] == [[2e-13]]


def test_the_mesh_view_is_written_when_no_fields_were_saved(tmp_path, monkeypatch):
    # no postpro fields -> no view/ from the field export: the mesh view must still find its folder
    class Export:
        @staticmethod
        def export(here, out):
            out.write_bytes(b'npz')

    monkeypatch.setattr(runner, 'mesh_exporter', lambda: Export)
    runner.views(tmp_path, {'kind': 'driven', 'solver': {'save_step': 0}})
    assert (tmp_path / 'view' / 'mesh.npz').read_bytes() == b'npz'
