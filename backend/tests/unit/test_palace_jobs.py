"""Palace jobs on the HPC (services/palace/jobs.py): upload a bundle, sbatch it, download the results - against the
fake cluster of test_hpc_jobs.py (scripted exec answers, an in-memory SFTP tree; no SSH).

A Palace job is an HPC job record like an AEDT one (same jobs file, same Jobs page) with kind 'palace',
local_aedt None and local_dir = the bundle folder. hpc.refresh() keeps its Slurm state and hands its download to
fetch() here.

Rules:
- submit checks, before anything goes up: the bundle has design.gds, manifest.json and qudes_palace_run.py (else
  'build the Palace bundle first'), the Slurm settings are valid, the HPC is connected. Then it stores the record (state
  UPLOADING, name = the job name or the bundle folder's name) first in the list and uploads in a background thread
- the upload: a new remote folder <remote base>/<bundle name>_<YYYYmmdd_HHMMSS> ('~' is the remote home), every bundle
  file that goes up (upload_names: the mesh and an earlier run's results only when the manifest says the mesh is
  prebuilt; a broken manifest counts as not prebuilt), then job.sh (slurm.job_script) and `sbatch --parsable job.sh`
  in that folder. The progress follows the bytes sent; the Slurm id is the output before ';'; the state becomes
  PENDING. Any failure (mkdir, a put, sbatch) is SUBMIT_FAILED with the reason; the SFTP session is always closed
- fetch_info / fetch need the remote folder. The download goes to <bundle>/results unless a folder is given; it lists
  the result files already there. A fetch that is already running is not started twice; a folder that cannot be made
  is an error
- the download brings back results.json, palace.json, mesh_tags.json, manifest.json, the slurm-* logs and the .csv /
  .json files of postpro/ - never the mesh or field files. No results.json remotely is a failed download ('did the job
  run?'); a stop request ends it 'cancelled' (files already copied stay); any other error is 'failed' with its message
"""
import json
import threading
import time
from pathlib import Path

import pytest

from backend.services import hpc
from backend.services.palace import jobs, slurm
from backend.tests.unit.test_hpc_jobs import FakeSftp, cluster, jobs_file  # noqa: F401  (fixtures)

OPTS = {'job_name': 'chip_es', 'ntasks': '8', 'mem_per_cpu': '2G'}


@pytest.fixture
def bundle(tmp_path):
    d = tmp_path / 'chip_palace'
    d.mkdir()
    (d / 'design.gds').write_bytes(b'G' * 300)
    (d / 'manifest.json').write_text(json.dumps({'kind': 'electrostatic', 'mesh': {}}))
    (d / slurm.RUNNER_NAME).write_text('print(1)')
    (d / 'qudes_palace_config.py').write_text('x = 1')
    (d / 'mesh.msh').write_text('stale mesh')  # an earlier local run's mesh: does not go up
    return d


def _record(**kw):
    job = {'id': 'p1', 'kind': 'palace', 'name': 'chip_palace', 'local_dir': kw.pop('local_dir', 'D:/x'),
           'local_aedt': None, 'remote_dir': '/home/alice/palace_runs/chip_palace_1', 'slurm_id': '7',
           'state': 'COMPLETED', 'progress': 1.0, 'fetch': None, 'opts': OPTS}
    job.update(kw)
    jobs_ = hpc._load_jobs()
    jobs_.insert(0, job)
    hpc._save_jobs(jobs_)
    return job


# ---------------------------------------------------------------- submit: the checks

@pytest.mark.parametrize('missing', ['design.gds', 'manifest.json', 'qudes_palace_run.py'])
def test_a_bundle_missing_a_file_is_refused(bundle, cluster, missing):  # noqa: F811
    (bundle / missing).unlink()
    with pytest.raises(hpc.HpcError, match=f'{missing} is missing in .* - build the Palace bundle first'):
        jobs.submit(str(bundle), '~/palace_runs', OPTS)
    assert hpc.list_jobs() == []


def test_bad_slurm_settings_are_refused_before_uploading(bundle, cluster):  # noqa: F811
    with pytest.raises(hpc.HpcError, match='Fix the job settings'):
        jobs.submit(str(bundle), '~/palace_runs', {'job_name': 'x'})
    assert hpc.list_jobs() == [] and cluster.cmds == []


def test_submitting_without_a_connection_is_refused(bundle, jobs_file, monkeypatch):  # noqa: F811
    monkeypatch.setattr(hpc, '_sessions', {})  # no login
    with pytest.raises(hpc.HpcError, match='Not connected to the HPC'):
        jobs.submit(str(bundle), '~/palace_runs', OPTS)
    assert hpc.list_jobs() == []


def test_submit_stores_an_uploading_palace_record_and_starts_the_upload(bundle, cluster, monkeypatch):  # noqa: F811
    started = []
    monkeypatch.setattr(jobs, '_submit_worker', lambda *a: started.append(a))
    job = jobs.submit(str(bundle), '~/palace_runs', OPTS, auto_fetch=False)
    assert job['kind'] == 'palace' and job['state'] == 'UPLOADING' and job['local_aedt'] is None
    assert job['name'] == 'chip_es' and job['local_dir'] == str(bundle) and job['opts'] == OPTS
    assert (job['host'], job['user'], job['auto_fetch'], job['slurm_id']) == ('hpc.example', 'alice', False, None)
    assert hpc.list_jobs()[0]['id'] == job['id']
    for _ in range(50):
        if started:
            break
        time.sleep(0.02)
    assert started == [(job['id'], bundle, '~/palace_runs', OPTS)]


def test_without_a_job_name_the_job_is_named_after_the_bundle(bundle, cluster, monkeypatch):  # noqa: F811
    monkeypatch.setattr(jobs, '_submit_worker', lambda *a: None)
    assert jobs.submit(str(bundle), '~/r', {**OPTS, 'job_name': ''})['name'] == 'chip_palace'


# ---------------------------------------------------------------- the upload

def _uploaded(cluster, bundle, remote_base='~/palace_runs', opts=OPTS):  # noqa: F811
    job = _record(id='u1', state='UPLOADING', remote_dir=None, slurm_id=None, progress=0.0, local_dir=str(bundle))
    jobs._submit_worker(job['id'], bundle, remote_base, opts)
    return hpc.get_job('u1')


def test_the_upload_makes_a_dated_folder_sends_the_bundle_and_sbatches(bundle, cluster):  # noqa: F811
    cluster.reply(r'sbatch', out='4242;cluster1\n')
    job = _uploaded(cluster, bundle)
    remote = job['remote_dir']
    assert remote.startswith('/home/alice/palace_runs/chip_palace_') and len(remote.rsplit('_', 2)[-2]) == 8
    assert cluster.cmds[0] == f'mkdir -p {remote}'
    assert cluster.cmds[1] == f'cd {remote} && sbatch --parsable job.sh'
    sent = {p.rsplit('/', 1)[1] for p in cluster.sftp_obj.files if p.startswith(remote + '/')}
    assert sent == {'design.gds', 'manifest.json', 'qudes_palace_run.py', 'qudes_palace_config.py', 'job.sh'}
    assert cluster.sftp_obj.files[f'{remote}/job.sh'].decode() == slurm.job_script(OPTS)
    assert (job['state'], job['slurm_id'], job['progress']) == ('PENDING', '4242', 1.0)
    assert job['message'] == 'Submitted as Slurm job 4242' and cluster.sftp_obj.closed == 1


def test_an_absolute_remote_base_is_used_as_it_is(bundle, cluster):  # noqa: F811
    cluster.reply(r'sbatch', out='5')
    job = _uploaded(cluster, bundle, remote_base='/scratch/alice/runs')
    assert job['remote_dir'].startswith('/scratch/alice/runs/chip_palace_') and job['slurm_id'] == '5'


def test_a_prebuilt_mesh_goes_up_with_the_bundle(bundle, cluster):  # noqa: F811
    (bundle / 'manifest.json').write_text(json.dumps({'mesh': {'prebuilt': True}}))
    (bundle / 'mesh_tags.json').write_text('{}')
    cluster.reply(r'sbatch', out='6')
    job = _uploaded(cluster, bundle)
    assert f"{job['remote_dir']}/mesh.msh" in cluster.sftp_obj.files
    assert f"{job['remote_dir']}/mesh_tags.json" in cluster.sftp_obj.files


def test_a_broken_manifest_counts_as_no_prebuilt_mesh(bundle):
    (bundle / 'manifest.json').write_text('{oops')
    (bundle / 'results.json').write_text('{}')
    names = jobs.upload_names(bundle)
    assert 'mesh.msh' not in names and 'results.json' not in names and 'design.gds' in names


@pytest.mark.parametrize('pattern, reply, message', [
    (r'mkdir', (1, '', 'Permission denied\n'), 'mkdir failed: Permission denied'),
    (r'sbatch', (1, '', 'sbatch: error: invalid partition\n'), 'sbatch failed: sbatch: error: invalid partition'),
    (r'sbatch', (1, 'only stdout\n', ''), 'sbatch failed: only stdout'),
])
def test_a_failing_step_marks_the_job_submit_failed(bundle, cluster, pattern, reply, message):  # noqa: F811
    cluster.reply(pattern, *reply)
    job = _uploaded(cluster, bundle)
    assert job['state'] == 'SUBMIT_FAILED' and job['message'] == message and cluster.sftp_obj.closed == 1


def test_a_failed_upload_marks_the_job_submit_failed(bundle, cluster):  # noqa: F811
    cluster.sftp_obj.fail_put = True
    job = _uploaded(cluster, bundle)
    assert job['state'] == 'SUBMIT_FAILED' and 'Disk quota exceeded' in job['message']
    assert not any('sbatch' in c for c in cluster.cmds) and cluster.sftp_obj.closed == 1


def test_the_upload_progress_follows_the_bytes_sent(bundle, cluster, monkeypatch):  # noqa: F811
    seen = []
    real = hpc._update

    def spy(job_id, **fields):
        if 'progress' in fields:
            seen.append(fields['progress'])
        return real(job_id, **fields)
    monkeypatch.setattr(hpc, '_update', spy)
    cluster.reply(r'sbatch', out='1')
    _uploaded(cluster, bundle)
    uploads = seen[:-1]  # the last is the 1.0 of the submitted job
    assert uploads == sorted(uploads) and uploads[-1] == 1.0 and len(uploads) == 4


# ---------------------------------------------------------------- fetch_info and fetch

def test_fetch_needs_the_remote_folder(jobs_file):  # noqa: F811
    _record(remote_dir=None)
    with pytest.raises(hpc.HpcError, match='no remote folder'):
        jobs.fetch_info('p1')
    with pytest.raises(hpc.HpcError, match='no remote folder'):
        jobs.fetch('p1')


def test_fetch_info_names_the_default_folder_and_what_is_already_there(jobs_file, tmp_path):  # noqa: F811
    _record(local_dir=str(tmp_path))
    (tmp_path / 'results').mkdir()
    (tmp_path / 'results' / 'results.json').write_text('{"a": 1}')
    (tmp_path / 'results' / 'other.txt').write_text('x')
    info = jobs.fetch_info('p1')
    assert info['default_dir'] == str(tmp_path / 'results') and info['remote_path'] == '/home/alice/palace_runs/chip_palace_1'
    assert info['bytes'] is None and info['name'] == 'chip_palace'
    assert [(e['name'], e['kind'], e['bytes']) for e in info['existing']] == [('results.json', 'results', 8)]
    other = jobs.fetch_info('p1', str(tmp_path / 'elsewhere'))
    assert other['default_dir'] == str(tmp_path / 'elsewhere') and other['existing'] == []
    assert jobs.fetch_info('p1', '   ')['default_dir'] == str(tmp_path / 'results')  # blank: the default


def test_fetch_starts_a_background_download_into_the_results_folder(jobs_file, tmp_path, monkeypatch):  # noqa: F811
    _record(local_dir=str(tmp_path))
    started = []
    monkeypatch.setattr(jobs, '_fetch_worker', lambda job, target: started.append((job['id'], target)))
    job = jobs.fetch('p1')
    assert job['fetch']['state'] == 'running' and job['fetch']['dest_dir'] == str(tmp_path / 'results')
    assert (tmp_path / 'results').is_dir() and isinstance(hpc._fetch_events['p1'], threading.Event)
    for _ in range(50):
        if started:
            break
        time.sleep(0.02)
    assert started == [('p1', tmp_path / 'results')]


def test_a_running_fetch_is_not_started_twice(jobs_file, tmp_path, monkeypatch):  # noqa: F811
    _record(local_dir=str(tmp_path), fetch={'state': 'running', 'message': 'Got results.json'})  # it makes <dir>/results
    monkeypatch.setattr(jobs, '_fetch_worker', lambda *a: pytest.fail('started twice'))
    assert jobs.fetch('p1')['fetch']['message'] == 'Got results.json'


def test_a_folder_that_cannot_be_made_is_an_error(jobs_file, tmp_path):  # noqa: F811
    blocker = tmp_path / 'file.txt'
    blocker.write_text('')
    _record()
    with pytest.raises(hpc.HpcError, match='Cannot use'):
        jobs.fetch('p1', str(blocker / 'sub'))


# ---------------------------------------------------------------- the download

REMOTE = '/home/alice/palace_runs/chip_palace_1'


def _remote(cluster, results=True):  # noqa: F811
    s = cluster.sftp_obj
    files = {'palace.json': b'{}', 'mesh_tags.json': b'{"substrate": [1, 3]}', 'manifest.json': b'{"m": 1}',
             'slurm-7.out': b'log', 'slurm-7.err': b'', 'mesh.msh': b'M' * 1000, 'job.sh': b'#!/bin/bash',
             'postpro/terminal-C.csv': b'i,C\n', 'postpro/domain-E.json': b'{}', 'postpro/paraview.pvd': b'<x/>'}
    if results:
        files['results.json'] = b'{"kind": "maxwell"}'
    for name, data in files.items():
        s.add_file(f'{REMOTE}/{name}', data)
    s.dirs.add(f'{REMOTE}/postpro/sub.csv')  # a folder named like a result file: skipped


def _fetch(tmp_path):
    job = _record(local_dir=str(tmp_path), fetch={'state': 'running', 'started_at': 1.0})
    target = tmp_path / 'results'
    target.mkdir(exist_ok=True)
    hpc._fetch_events.pop('p1', None)
    jobs._fetch_worker(job, target)
    return hpc.get_job('p1')['fetch'], target


def test_a_finished_download_releases_its_claim_so_the_next_one_can_start(cluster, tmp_path):  # noqa: F811
    _remote(cluster)
    _fetch(tmp_path)
    assert 'p1' not in hpc._fetch_events
    assert hpc.claim_fetch('p1') is True
    hpc._fetch_events.pop('p1', None)


def test_a_download_that_cannot_start_releases_its_claim(jobs_file, tmp_path, monkeypatch):  # noqa: F811
    _record(local_dir=str(tmp_path))
    hpc._fetch_events.pop('p1', None)

    def refuse(*args, **kwargs):
        raise RuntimeError('no thread')

    monkeypatch.setattr(hpc, '_thread', refuse)
    with pytest.raises(RuntimeError, match='no thread'):
        jobs.fetch('p1')
    assert 'p1' not in hpc._fetch_events


def test_the_download_brings_back_the_results_and_inputs_not_the_mesh(cluster, tmp_path):  # noqa: F811
    _remote(cluster)
    fetch, target = _fetch(tmp_path)
    got = sorted(str(p.relative_to(target)).replace('\\', '/') for p in target.rglob('*') if p.is_file())
    assert got == ['manifest.json', 'mesh_tags.json', 'palace.json', 'postpro/domain-E.json',
                   'postpro/terminal-C.csv', 'results.json', 'slurm-7.err', 'slurm-7.out']
    assert fetch['state'] == 'done' and fetch['message'] == f'Downloaded 8 file(s) to {target}'
    assert fetch['done_bytes'] == sum(p.stat().st_size for p in target.rglob('*') if p.is_file())
    assert (target / 'results.json').read_text() == '{"kind": "maxwell"}' and cluster.sftp_obj.closed == 1


def test_no_results_json_remotely_fails_the_download(cluster, tmp_path):  # noqa: F811
    _remote(cluster, results=False)
    fetch, _ = _fetch(tmp_path)
    assert fetch['state'] == 'failed'
    assert fetch['message'] == f'No results.json in {REMOTE} - did the job run? See the Slurm log.'


def test_a_stop_request_ends_the_download_canceled(cluster, tmp_path):  # noqa: F811
    _remote(cluster)
    job = _record(local_dir=str(tmp_path), fetch={'state': 'running'})
    hpc._fetch_events['p1'] = threading.Event()
    hpc._fetch_events['p1'].set()
    (tmp_path / 'results').mkdir()
    jobs._fetch_worker(job, tmp_path / 'results')
    fetch = hpc.get_job('p1')['fetch']
    assert fetch['state'] == 'cancelled' and fetch['done_bytes'] == 0
    assert fetch['message'] == 'Download stopped (files already copied stay in the folder)'
    hpc._fetch_events.pop('p1', None)


def test_a_failing_file_fails_the_download_with_its_reason(cluster, tmp_path):  # noqa: F811
    _remote(cluster)
    cluster.sftp_obj.fail_get = {f'{REMOTE}/results.json'}
    fetch, _ = _fetch(tmp_path)
    assert fetch['state'] == 'failed' and 'I/O error' in fetch['message']


def test_a_missing_remote_folder_fails_the_download(cluster, tmp_path):  # noqa: F811
    fetch, _ = _fetch(tmp_path)  # nothing on the cluster
    assert fetch['state'] == 'failed' and fetch['message']
    assert Path(fetch['dest_dir']) == tmp_path / 'results'
