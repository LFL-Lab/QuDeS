"""A new frequency sweep for a project that is already solved on the HPC (services/resweep.py + hpc.resweep).

The adaptive solution (mesh, matrices) of a solved HFSS setup does not depend on the sweeps, so a different sweep
needs no new adaptive solve and no upload: one Slurm job, in the first job's remote folder, backs the project up,
adds the sweep with an AEDT script, checks it is in the project, and runs the normal batch solve for that setup.

The AEDT script is written for AEDT 2025 R2's scripting interface (IronPython). The sweep it adds has the same
properties as a sweep the build makes. A script that fails still exits with code 0, which is why the job script greps
the project for the sweep.
"""
import re

import pytest
from test_hpc_jobs import FakeCluster, FakeSftp, _job, cluster, jobs_file  # noqa: F401 (fixtures)

from backend.services import hpc, resweep as rs

SWEEP = {'name': 'Sweep2', 'sweep_type': 'Interpolating', 'start': 3, 'stop': 9, 'points': 601}


# ---------------------------------------------------------------- the sweep spec

def test_normalize_sweep_checks_like_the_driven_modal_tab():
    s = rs.normalize_sweep({**SWEEP, 'save_fields': True})
    assert s == {'name': 'Sweep2', 'sweep_type': 'Interpolating', 'start': 3.0, 'stop': 9.0, 'points': 601,
                 'save_fields': False,  # only discrete sweeps save fields
                 'interp_tol': 0.5, 'interp_max_solutions': 250}  # HFSS's own defaults, as the HFSS tabs
    assert rs.normalize_sweep({**SWEEP, 'sweep_type': 'Discrete', 'save_fields': True})['save_fields'] is True
    assert rs.normalize_sweep({**SWEEP, 'interp_tol': '0.1', 'interp_max_solutions': '100'})['interp_tol'] == 0.1
    for bad, msg in [({'name': ''}, 'name'), ({'name': '2fast'}, 'name'), ({'name': 'a b'}, 'name'),
                     ({'sweep_type': 'Weird'}, 'type'), ({'start': 9}, 'below the stop'), ({'start': -1}, 'below'),
                     ({'points': 1}, 'between 2'), ({'points': 25001}, 'between 2'), ({'stop': None}, 'start and stop'),
                     ({'points': 'x'}, 'start and stop'), ({'interp_tol': -1}, 'positive'),
                     ({'interp_max_solutions': -5}, 'positive'), ({'interp_tol': 'abc'}, 'numbers')]:
        with pytest.raises(rs.ResweepError, match=msg):
            rs.normalize_sweep({**SWEEP, **bad})


def test_the_property_array_is_what_the_build_makes():
    """Same properties as create_linear_count_sweep: pyaedt's HFSS sweep defaults, LinearCount range in GHz,
    interpolation settings only for an interpolating sweep, 'NAME:<sweep>' first, 'Key:=' value pairs."""
    args = rs.sweep_args(rs.normalize_sweep(SWEEP))
    assert args[0] == 'NAME:Sweep2'
    props = dict(zip(args[1::2], args[2::2]))
    assert all(k.endswith(':=') for k in args[1::2])
    props = {k[:-2]: v for k, v in props.items()}
    assert props['Type'] == 'Interpolating' and props['RangeType'] == 'LinearCount'
    assert props['RangeStart'] == '3.0GHz' and props['RangeEnd'] == '9.0GHz' and props['RangeCount'] == 601
    assert props['InterpTolerance'] == 0.5 and props['InterpMaxSolns'] == 250 and props['SaveFields'] is False
    assert len(args) % 2 == 1 and len(props) >= 20  # the full set, like the sweeps the build makes
    discrete = dict(zip(*[iter(rs.sweep_args(rs.normalize_sweep({**SWEEP, 'sweep_type': 'Discrete',
                                                                  'save_fields': True}))[1:])] * 2))
    assert discrete['Type:='] == 'Discrete' and discrete['SaveFields:='] is True


def test_the_aedt_script_inserts_the_sweep_and_refuses_a_wrong_project():
    """The AEDT script (IronPython-safe: plain Python + ScriptEnv): opens the project from the job folder, finds the
    design and the setup, refuses a sweep name that exists, inserts, saves, closes. It is valid Python."""
    src = rs.aedt_script('chip.aedt', 'HFSS_DrivenModal', 'Setup1', rs.normalize_sweep(SWEEP))
    compile(src, 'add_sweep.py', 'exec')
    assert 'ScriptEnv.Initialize("Ansoft.ElectronicsDesktop")' in src
    assert "DESIGN = 'HFSS_DrivenModal'" in src and "SETUP = 'Setup1'" in src and "SWEEP = 'Sweep2'" in src
    assert "PROJECT = os.path.abspath('chip.aedt')" in src
    for needle in ('oProject.SetActiveDesign(DESIGN)', 'oDesign.GetModule("AnalysisSetup")', 'GetSetups()', 'GetSweeps(SETUP)',
                   'already has a sweep named', 'oModule.InsertFrequencySweep(SETUP, ARGS)', 'oProject.Save()',
                   'oDesktop.CloseProject('):
        assert needle in src
    assert "'RangeStart:=', '3.0GHz'" in src  # the array is spelled out in the script


def test_the_solve_target_is_the_setup_of_the_design():
    assert rs.solve_target('HFSS_DrivenModal', 'Setup1') == 'HFSS_DrivenModal:Nominal:Setup1'


def test_the_job_script_backs_up_adds_checks_then_solves():
    """Order matters: backup -> AEDT script -> grep check (the script can fail with exit code 0) -> the usual
    batch solve for the setup only. Nothing is uploaded or copied from elsewhere."""
    opts = {'partition': 'main', 'cpus': 16, 'mem': '64G', 'time': '02:00:00',
            'solve_target': rs.solve_target('D', 'Setup1'), 'command': rs.command(hpc.DEFAULT_COMMAND, 'Sweep2')}
    script = hpc.slurm_script(opts, 'chip.aedt')
    steps = ['cp -f chip.aedt chip.aedt.pre_sweep', '-RunScriptAndExit add_sweep.py',
             "grep -q \"\\$begin 'Sweep2'\" chip.aedt ||", 'Solving the new sweep', '-batchsolve D:Nominal:Setup1 chip.aedt']
    pos = [script.index(s) for s in steps]
    assert pos == sorted(pos)
    assert 'exit 1' in script and 'sweep Sweep2 is not in the project' in script
    assert '#SBATCH --time=02:00:00' in script and '#SBATCH --cpus-per-task=16' in script
    assert 'scp' not in script and 'rsync' not in script
    assert re.search(r'-distributed "includeTypes=Variations,Frequencies"', script)  # the normal solve step, unchanged


# ---------------------------------------------------------------- hpc.resweep

REMOTE = '/home/alice/aedt_runs/chip_1'


def _solved_job(cluster, **kw):
    """A finished job whose project and results are still on the cluster."""
    cluster.sftp_obj.add_file(f'{REMOTE}/chip.aedt', b'project')
    cluster.sftp_obj.add_file(f'{REMOTE}/chip.aedtresults/x.dat', b'results')
    job = dict(id='a', name='chip', local_aedt='D:/p/chip.aedt', remote_dir=REMOTE, state='COMPLETED',
               opts={'partition': 'main', 'cpus': 8, 'mem': '32G', 'time': '04:00:00', 'account': 'proj'},
               auto_fetch=True, fetch={'state': 'done'})
    job.update(kw)
    return _job(**job)


def _sbatch(cluster, out='555\n'):
    cluster.reply(r'sbatch', out=out)
    cluster.reply(r'grep -c', out='0\n')


def test_resweep_writes_the_script_and_job_into_the_existing_folder_and_submits(cluster):
    """No upload: only add_sweep.py and job_<id>.sh are written next to the project; sbatch is run there. The new
    job record shares the remote folder (so a download brings the project with the new sweep) and says what it is."""
    _solved_job(cluster)
    _sbatch(cluster)
    job = hpc.resweep('a', 'HFSS_DrivenModal', 'Setup1', SWEEP, {'time': '01:00:00'})
    files = cluster.sftp_obj.files
    assert 'add_sweep.py' in {k.rsplit('/', 1)[1] for k in files if k.startswith(REMOTE)}
    job_sh = next(k for k in files if k.startswith(f'{REMOTE}/job_') and k.endswith('.sh'))
    script = files[job_sh].decode()
    assert '#SBATCH --time=01:00:00' in script and '#SBATCH --account=proj' in script  # first job's settings + override
    assert '-batchsolve HFSS_DrivenModal:Nominal:Setup1 chip.aedt' in script
    assert "SWEEP = 'Sweep2'" in files[f'{REMOTE}/add_sweep.py'].decode()
    assert not any(c.startswith('rsync') or ' put' in c for c in cluster.cmds)
    assert any(c.startswith(f'cd {REMOTE} && sbatch --parsable job_') for c in cluster.cmds)
    assert job['slurm_id'] == '555' and job['state'] == 'PENDING' and job['remote_dir'] == REMOTE
    assert job['name'] == 'chip + Sweep2' and job['fetch'] is None and job['auto_fetch'] is False
    assert job['resweep']['of'] == 'a' and job['resweep']['sweep']['points'] == 601
    assert job['queued_at'] and job['resweep']['solve_cmd']  # the queue wait counts from now; the solve command is kept
    assert 'nothing was uploaded' in job['message']
    assert hpc.get_job(job['id'])['slurm_id'] == '555'  # stored like any job, so refresh/log/fetch work on it
    assert hpc.get_job('a')['fetch'] == {'state': 'done'}  # the first job is untouched


def test_resweep_refuses_while_the_job_or_another_job_in_the_folder_is_still_running(cluster):
    _solved_job(cluster, id='run', state='RUNNING')
    with pytest.raises(hpc.HpcError, match='wait until it has finished'):
        hpc.resweep('run', 'D', 'S', SWEEP)
    _solved_job(cluster, id='done')
    _job(id='busy', remote_dir=REMOTE, state='PENDING')
    with pytest.raises(hpc.HpcError, match='Another job is still working'):
        hpc.resweep('done', 'D', 'S', SWEEP)


def test_resweep_needs_the_project_and_results_on_the_cluster(cluster):
    _job(id='nodir', remote_dir=None, state='COMPLETED')
    with pytest.raises(hpc.HpcError, match='no remote folder'):
        hpc.resweep('nodir', 'D', 'S', SWEEP)
    cluster.sftp_obj.add_file(f'{REMOTE}/chip.aedt', b'project')  # results folder missing
    _job(id='a', local_aedt='D:/p/chip.aedt', remote_dir=REMOTE, state='COMPLETED')
    with pytest.raises(hpc.HpcError, match=r'chip.aedtresults is missing from .* submit the project again'):
        hpc.resweep('a', 'D', 'S', SWEEP)
    _job(id='gone', local_aedt='D:/p/chip.aedt', remote_dir='/scratch/removed', state='COMPLETED')
    with pytest.raises(hpc.HpcError, match='Cannot read /scratch/removed'):
        hpc.resweep('gone', 'D', 'S', SWEEP)


def test_resweep_checks_the_sweep_before_anything_is_written(cluster):
    _solved_job(cluster)
    with pytest.raises(hpc.HpcError, match='below the stop'):
        hpc.resweep('a', 'D', 'S', {**SWEEP, 'start': 9, 'stop': 3})
    with pytest.raises(hpc.HpcError, match='Choose the design and setup'):
        hpc.resweep('a', '', 'S', SWEEP)
    with pytest.raises(hpc.HpcError, match='Fix the job settings'):
        hpc.resweep('a', 'D', 'S', SWEEP, {'cpus': 0})
    cluster.reply(r'grep -c', out='1\n')  # the project on the cluster already has that name
    with pytest.raises(hpc.HpcError, match='already has something named Sweep2'):
        hpc.resweep('a', 'D', 'S', SWEEP)
    assert not any(k.endswith('add_sweep.py') for k in cluster.sftp_obj.files)
    assert not any('sbatch' in c for c in cluster.cmds)


def test_a_failed_sbatch_is_reported_and_leaves_no_job_record(cluster):
    _solved_job(cluster)
    cluster.reply(r'sbatch', rc=1, err='Invalid account')
    with pytest.raises(hpc.HpcError, match='sbatch failed: Invalid account'):
        hpc.resweep('a', 'D', 'S', SWEEP)
    assert [j['id'] for j in hpc.list_jobs()] == ['a']


def test_a_memory_override_replaces_the_first_jobs_memory_and_a_per_cpu_request(cluster):
    """The page sends {mem, mem_per_cpu: ''} when the user types a memory: the job asks for --mem only (Slurm takes
    one of the two), and a first job's per-CPU request does not survive next to it."""
    _solved_job(cluster, opts={'partition': 'main', 'cpus': 8, 'mem_per_cpu': '4G', 'time': '04:00:00'})
    _sbatch(cluster)
    hpc.resweep('a', 'D', 'S', SWEEP, {'mem': '256G', 'mem_per_cpu': ''})
    script = next(v for k, v in cluster.sftp_obj.files.items() if k.startswith(f'{REMOTE}/job_')).decode()
    assert '#SBATCH --mem=256G' in script and '#SBATCH --mem-per-cpu' not in script
    assert hpc.list_jobs()[0]['opts']['mem'] == '256G'
    hpc._update(hpc.list_jobs()[0]['id'], state='COMPLETED')  # the new job is done: the folder is free again
    with pytest.raises(hpc.HpcError, match='not both'):  # both set: refused before anything is written
        hpc.resweep('a', 'D', 'S', {**SWEEP, 'name': 'Sweep3'}, {'mem': '256G'})
    with pytest.raises(hpc.HpcError, match='whole number'):
        hpc.resweep('a', 'D', 'S', {**SWEEP, 'name': 'Sweep4'}, {'mem': 'lots', 'mem_per_cpu': ''})


def test_a_custom_solve_command_of_the_first_job_is_kept_for_the_solve_step(cluster):
    _solved_job(cluster, opts={'cpus': 4, 'mem': '8G', 'command': 'mysolver {target}{aedt}'})
    _sbatch(cluster)
    hpc.resweep('a', 'D', 'S', SWEEP)
    script = next(v for k, v in cluster.sftp_obj.files.items() if k.startswith(f'{REMOTE}/job_')).decode()
    assert 'mysolver D:Nominal:S chip.aedt' in script
    assert '-RunScriptAndExit add_sweep.py' in script  # the sweep is still added first


# ---------------------------------------------------------------- the memory the first job used

# Lines as AEDT writes them into the Slurm output of a job.
LOG = """
[info] node-01 [256000 MB]: RAM: 90%, task0:64 cores, num gpus:0, gpu indexes:
[info] Project:c, Setup1 : [PROFILE] Matrix Solve : Real Time 00:03:10 : CPU Time 00:40:00 : Memory 42.0 G : Type: DCS, Cores: 64, Matrix size: 5000000
[info] Project:c, Setup1 : [PROFILE] Matrix Solve : Real Time 00:12:00 : CPU Time 02:30:00 : Memory 170 G : Type: DCS, Cores: 64, Matrix size: 15000000
[info] Project:c, Setup1 : [PROFILE] Matrix Solve : Real Time 00:01:00 : CPU Time 00:12:00 : Memory 800 M : Type: DCS, Cores: 64, Matrix size: 1
[info] Project:c, Setup1 : [PROFILE] Adaptive Meshing : Elapsed Time: 01:30:00, Average memory/process: 140 GB, Max memory/process: 150 GB, Max number of processes/frequency: 1, Total number of cores: 64 (10:00:00 AM  Jan 05, 2026)
[info] Project:c, Setup1 : [PROFILE] Frequency Sweep : Elapsed Time: 00:45:00, Average memory/process: 45.0 GB, Max memory/process: 52.5 GB, Max number of processes/frequency: 1, Total number of cores: 64 (10:00:00 AM  Jan 05, 2026)
"""


def test_parse_peak_memory_reads_the_adaptive_sweep_and_biggest_solve_figures():
    """AEDT's summary gives the max memory per process of the adaptive meshing and of the frequency sweep; the biggest
    single matrix solve and the node RAM come from the other [PROFILE] / allocation lines. Units K/M/G/T -> GB."""
    assert hpc.parse_peak_memory(LOG) == {'adaptive_gb': 150.0, 'sweep_gb': 52.5, 'peak_solve_gb': 170.0, 'node_gb': 256.0}
    assert hpc.parse_peak_memory('Max memory/process: 512 MB') == {
        'adaptive_gb': None, 'sweep_gb': None, 'peak_solve_gb': None, 'node_gb': None}  # no stage name: not claimed
    assert hpc.parse_peak_memory('') == {'adaptive_gb': None, 'sweep_gb': None, 'peak_solve_gb': None, 'node_gb': None}
    tb = hpc.parse_peak_memory('[PROFILE] Adaptive Meshing : Elapsed Time: 1, Average memory/process: 1 TB, Max memory/process: 1.5 TB, x')
    assert tb['adaptive_gb'] == 1536.0


def test_peak_memory_greps_the_jobs_slurm_output_on_the_cluster(cluster):
    _solved_job(cluster, slurm_id='123456')
    cluster.reply(r'grep -h -E', out=LOG)
    got = hpc.peak_memory('a')
    assert got['adaptive_gb'] == 150.0 and got['sweep_gb'] == 52.5
    cmd = next(c for c in cluster.cmds if c.startswith('grep -h -E'))
    assert f'{REMOTE}/slurm-123456.out' in cmd and 'Max memory/process' in cmd
    cluster.reply(r'grep -h -E', rc=1, out='')  # no matching line (job still starting): empty, not an error
    cluster.replies.insert(0, cluster.replies.pop())
    assert hpc.peak_memory('a')['adaptive_gb'] is None
    cluster.replies.insert(0, (r'grep -h -E', (2, '', 'No such file')))
    with pytest.raises(hpc.HpcError, match='Could not read'):
        hpc.peak_memory('a')
    _job(id='nolog', remote_dir=None, slurm_id=None)
    with pytest.raises(hpc.HpcError, match='no Slurm output'):
        hpc.peak_memory('nolog')


# ---------------------------------------------------------------- run a new-sweep job again (timeout, out of memory)

def _timed_out_resweep(cluster, **kw):
    """The record resweep() writes, ended TIMEOUT: the project on the cluster already has Sweep2."""
    cluster.sftp_obj.add_file(f'{REMOTE}/chip.aedt', b'project $begin \'Sweep2\'')
    cluster.sftp_obj.add_file(f'{REMOTE}/chip.aedtresults/x.dat', b'results')
    cluster.reply(r'grep -c', out='1\n')
    job = dict(id='sw1', name='chip + Sweep2', local_aedt='D:/p/chip.aedt', remote_dir=REMOTE, state='TIMEOUT', fetch=None,
               opts={'partition': 'main', 'cpus': 64, 'mem': '150G', 'time': '01:00:00', 'solve_target': 'D:Nominal:S',
                     'command': 'the resweep command (add + solve)'},
               resweep={'of': 'a', 'design': 'D', 'setup': 'S', 'sweep': {'name': 'Sweep2'}, 'solve_cmd': 'mysolver {target}{aedt}'})
    job.update(kw)
    return _job(**job)


def test_rerun_solves_the_sweep_again_with_new_settings_without_adding_it_again(cluster):
    """Nothing is added or uploaded: the job script checks the sweep is in the project, removes a stale lock and runs the
    first job's own solve command; time, cores and memory come from the overrides. The new job shares the folder and
    remembers it is a re-run (so it can be re-run too)."""
    _timed_out_resweep(cluster)
    cluster.reply(r'sbatch', out='777\n')
    job = hpc.rerun('sw1', {'time': '06:00:00', 'cpus': 32, 'ntasks': 2, 'mem': '240G'})
    files = cluster.sftp_obj.files
    script = next(v for k, v in files.items() if k.startswith(f'{REMOTE}/job_')).decode()
    assert '#SBATCH --time=06:00:00' in script and '#SBATCH --mem=240G' in script and '#SBATCH --ntasks=2' in script
    assert 'rm -f chip.aedt.lock' in script
    assert "grep -q \"\\$begin 'Sweep2'\" chip.aedt ||" in script
    assert 'mysolver D:Nominal:S chip.aedt' in script  # the first run's own solve command, with the same target
    assert '-RunScriptAndExit' not in script and 'pre_sweep' not in script  # nothing is added again
    assert not any(k.endswith('add_sweep.py') for k in files)
    assert job['name'] == 'chip + Sweep2 (again)' and job['slurm_id'] == '777' and job['state'] == 'PENDING'
    assert job['remote_dir'] == REMOTE and job['resweep']['rerun_of'] == 'sw1' and job['resweep']['sweep']['name'] == 'Sweep2'
    assert 'nothing was uploaded' in job['message'] and job['opts']['time'] == '06:00:00'
    assert hpc.get_job('sw1')['state'] == 'TIMEOUT'  # the old record is untouched
    assert job['queued_at']


def test_rerun_of_a_job_without_a_stored_solve_command_uses_the_default(cluster):
    rec = _timed_out_resweep(cluster)
    rec_info = {k: v for k, v in rec['resweep'].items() if k != 'solve_cmd'}
    hpc._update('sw1', resweep=rec_info)
    cluster.reply(r'sbatch', out='1\n')
    hpc.rerun('sw1')
    script = next(v for k, v in cluster.sftp_obj.files.items() if k.startswith(f'{REMOTE}/job_')).decode()
    assert '-batchsolve D:Nominal:S chip.aedt' in script and '-distributed' in script


def test_rerun_again_of_a_rerun_keeps_one_again_suffix(cluster):
    _timed_out_resweep(cluster, name='chip + Sweep2 (again)')
    cluster.reply(r'sbatch', out='1\n')
    assert hpc.rerun('sw1')['name'] == 'chip + Sweep2 (again)'


def test_rerun_refuses_what_it_cannot_do(cluster):
    _job(id='plain', state='FAILED')
    with pytest.raises(hpc.HpcError, match='did not add a sweep'):
        hpc.rerun('plain')
    _timed_out_resweep(cluster, id='run', state='RUNNING')
    with pytest.raises(hpc.HpcError, match='wait until it has finished'):
        hpc.rerun('run')
    hpc.forget('run')
    _timed_out_resweep(cluster, id='sw2')
    _job(id='busy', remote_dir=REMOTE, state='PENDING')
    with pytest.raises(hpc.HpcError, match='Another job is still working'):
        hpc.rerun('sw2')
    hpc.forget('busy')
    cluster.replies.clear()
    cluster.reply(r'grep -c', out='0\n')  # the sweep is gone from the project on the cluster
    with pytest.raises(hpc.HpcError, match='does not have the sweep Sweep2'):
        hpc.rerun('sw2')
    with pytest.raises(hpc.HpcError, match='Fix the job settings'):
        cluster.replies.clear()
        cluster.reply(r'grep -c', out='1\n')
        hpc.rerun('sw2', {'cpus': 0})
    cluster.sftp_obj.files.pop(f'{REMOTE}/chip.aedtresults/x.dat')
    cluster.sftp_obj.dirs.discard(f'{REMOTE}/chip.aedtresults')
    with pytest.raises(hpc.HpcError, match=r'chip.aedtresults is missing from .* submit the project again'):
        hpc.rerun('sw2')
    assert not any('sbatch' in c for c in cluster.cmds)


def test_a_new_sweep_with_a_name_that_a_timed_out_job_added_points_at_run_again(cluster):
    """A new sweep whose name a timed-out job already added says which job added it and to use Run again."""
    _timed_out_resweep(cluster)
    _job(id='first', name='chip', local_aedt='D:/p/chip.aedt', remote_dir=REMOTE, state='COMPLETED', opts={'cpus': 8, 'mem': '8G'})
    with pytest.raises(hpc.HpcError, match=r"already has the sweep Sweep2, added by the job 'chip \+ Sweep2' \(TIMEOUT\).*Run again"):
        hpc.resweep('first', 'D', 'S', SWEEP)
