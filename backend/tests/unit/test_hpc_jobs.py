"""HPC job pipeline in services/hpc.py with a fake cluster (no network):
exec commands (sbatch / squeue / sacct / scancel / tail) are scripted
answers, SFTP is an in-memory file tree.

The pipeline, as these tests pin it:

1. ``submit()`` validates locally first (is an .aedt, no ``.aedt.lock``,
   Slurm settings OK, connected), writes a job record (state UPLOADING) to
   JOBS_FILE and starts ``_submit_worker`` on a thread.
2. ``_submit_worker`` makes ``<remote_base>/<stem>_<YYYYmmdd_HHMMSS>``
   (``mkdir -p``), uploads the .aedt with a progress callback, writes
   ``job.sh`` and runs ``sbatch --parsable job.sh`` in that folder; the Slurm
   id is the part of the output before ';'. Any failure -> SUBMIT_FAILED.
3. ``refresh()`` (and the background ``_Poller``) asks one ``squeue`` for
   all live jobs of a host, one ``sacct`` for those that left the queue; a
   COMPLETED job with auto_fetch starts ``fetch()``. Refreshes are coalesced:
   one at a time, and a caller that waited takes the result of a refresh that
   began after it asked.
4. ``fetch()`` -> ``_fetch_worker`` downloads ``<stem>.aedtresults`` into a
   temp folder, the solved .aedt and the Slurm log, then swaps them in next
   to the local project, keeping the old project as ``<stem>.aedt.pre_hpc``.
5. ``cancel()`` = scancel, ``log()`` = tail of slurm-<id>.out,
   ``forget()`` drops the record.

The job records live in JOBS_FILE (JSON list, newest first); every test
points it at tmp.
"""
from __future__ import annotations

import os
import posixpath
import re
import stat
import subprocess
import threading
import sys
import time
from pathlib import Path

import pytest

from backend.services import hpc


# ---------------------------------------------------------------- fakes

class Attr:
    def __init__(self, name, is_dir, size=0, link=False):
        self.filename = name
        self.st_mode = stat.S_IFLNK if link else (stat.S_IFDIR if is_dir else stat.S_IFREG)
        self.st_size = size
        self.st_mtime = 1700000000.0


class FakeSftp:
    """In-memory remote file system: ``files`` maps absolute path -> bytes;
    ``dirs`` holds folders; ``links`` maps a link path -> its target."""

    def __init__(self, home='/home/alice'):
        self.home = home
        self.files: dict[str, bytes] = {}
        self.dirs = {'/', home}
        self.links: dict[str, str] = {}
        self.closed = 0
        self.fail_get = set()
        self.fail_put = False
        self.progress_seen = []

    def add_file(self, path, data=b''):
        self.files[path] = data if isinstance(data, bytes) else data.encode()
        d = posixpath.dirname(path)
        while d not in self.dirs:
            self.dirs.add(d)
            d = posixpath.dirname(d)

    # paramiko.SFTPClient's surface used by hpc.py
    def normalize(self, p):
        return self.home if p == '.' else (posixpath.normpath(p) if p != '/' else '/')

    def _children(self, p):
        p = p.rstrip('/') or '/'
        if p not in self.dirs:
            raise FileNotFoundError(2, 'No such file')
        names = {}
        for d in self.dirs:
            if d != p and posixpath.dirname(d) == p:
                names[posixpath.basename(d)] = Attr(posixpath.basename(d), True)
        for f, data in self.files.items():
            if posixpath.dirname(f) == p:
                names[posixpath.basename(f)] = Attr(posixpath.basename(f), False, len(data))
        for lnk in self.links:
            if posixpath.dirname(lnk) == p:
                names[posixpath.basename(lnk)] = Attr(posixpath.basename(lnk), False, link=True)
        return [names[n] for n in sorted(names)]

    def listdir(self, p):
        return [a.filename for a in self._children(p)]

    def listdir_attr(self, p):
        return self._children(p)

    def stat(self, p):
        target = self.links.get(p, p)
        if target in self.dirs:
            return Attr(posixpath.basename(p), True)
        if target in self.files:
            return Attr(posixpath.basename(p), False, len(self.files[target]))
        raise FileNotFoundError(2, 'No such file')

    def get(self, remote, local, callback=None):
        if remote in self.fail_get:
            raise OSError(5, 'I/O error')
        Path(local).write_bytes(self.files[remote])
        if callback:
            callback(len(self.files[remote]), len(self.files[remote]))

    def put(self, local, remote, callback=None):
        if self.fail_put:
            raise OSError(28, 'Disk quota exceeded')
        data = Path(local).read_bytes()
        if callback:
            callback(len(data) // 2, len(data))
            self.progress_seen.append(get_state())
            callback(len(data), len(data))
        self.add_file(remote, data)

    def open(self, path, mode='r'):
        sftp = self

        class W:
            def __enter__(self):
                self.buf = []
                return self

            def write(self, s):
                self.buf.append(s)

            def __exit__(self, *exc):
                sftp.add_file(path, ''.join(self.buf))

        return W()

    def mkdir(self, p):
        if p in self.dirs or p in self.files:
            raise OSError(17, 'File exists')
        if posixpath.dirname(p) not in self.dirs:
            raise FileNotFoundError(2, 'No such file')
        self.dirs.add(p)

    def close(self):
        self.closed += 1


class FakeCluster:
    """Scripted exec: ``replies`` is a list of (regex, (rc, out, err)) -
    the first regex that matches the command answers it (a callable reply
    gets the command). Every command is recorded in ``cmds``."""

    def __init__(self, sftp):
        self.sftp_obj = sftp
        self.replies = []
        self.cmds = []

    def reply(self, pattern, rc=0, out='', err=''):
        self.replies.append((pattern, (rc, out, err)))

    def run(self, cmd, timeout=60):
        self.cmds.append(cmd)
        for pat, rep in self.replies:
            if re.search(pat, cmd):
                if callable(rep):
                    return rep(cmd)
                if isinstance(rep, Exception):
                    raise rep
                return rep
        return 0, '', ''

    def sftp(self):
        return self.sftp_obj


class AuthedTransport:
    def is_authenticated(self):
        return True


_current_job = {}


def get_state():
    return hpc.get_job(_current_job['id'])['progress']


@pytest.fixture
def jobs_file(tmp_path, monkeypatch):
    f = tmp_path / 'state' / 'jobs.json'
    monkeypatch.setattr(hpc, 'JOBS_FILE', f)
    monkeypatch.setattr(hpc, '_refresh_started', float('-inf'))
    return f


@pytest.fixture
def cluster(monkeypatch, jobs_file):
    """hpc.session replaced by a logged-in Session whose run/sftp go to
    the fake cluster."""
    s = hpc.Session()
    s.transport = AuthedTransport()
    s.host, s.user, s.state = 'hpc.example', 'alice', 'connected'
    sftp = FakeSftp()
    c = FakeCluster(sftp)
    s.run = c.run
    s.sftp = c.sftp
    monkeypatch.setattr(hpc, '_sessions', {'hpc.example': s})  # the one login (hpc.session)
    c.session = s
    return c


@pytest.fixture
def no_threads(monkeypatch):
    """Record the background workers submit()/fetch() would start instead
    of running them (they are tested directly)."""
    started = []
    monkeypatch.setattr(hpc, '_submit_worker', lambda *a: started.append(('submit', a)))
    monkeypatch.setattr(hpc, '_fetch_worker', lambda *a: started.append(('fetch', a)))
    return started


def _job(**kw):
    """Store one job record (the shape submit() writes) and return it."""
    job = {'id': kw.pop('id', 'j1'), 'name': 'p', 'local_aedt': '', 'host': 'hpc.example', 'user': 'alice',
           'remote_dir': '/home/alice/aedt_runs/p_1', 'slurm_id': '101', 'state': 'PENDING', 'progress': 1.0,
           'submitted_at': 1.0, 'finished_at': None, 'elapsed': None, 'message': '', 'auto_fetch': True,
           'fetch': None, 'opts': {}}
    job.update(kw)
    jobs = hpc._load_jobs()
    jobs.insert(0, job)
    hpc._save_jobs(jobs)
    return job


GOOD = {'cpus': 4, 'mem': '8G'}


@pytest.fixture
def aedt(tmp_path):
    p = tmp_path / 'local' / 'chip.aedt'
    p.parent.mkdir()
    p.write_bytes(b'0123456789' * 10)
    return p


# ---------------------------------------------------------------- persistence

def test_jobs_file_missing_or_corrupt_reads_as_empty(jobs_file):
    """No file yet, or a truncated/corrupt one: an empty list, not a crash
    (the jobs page must still load)."""
    assert hpc.list_jobs() == []
    jobs_file.parent.mkdir(parents=True)
    jobs_file.write_text('[{"id": ', encoding='utf-8')
    assert hpc.list_jobs() == []


def test_save_creates_the_state_folder_and_round_trips(jobs_file):
    """_save_jobs creates the folder; list_jobs reads back the same list;
    get_job finds by id and raises for unknown ids."""
    _job(id='a')
    _job(id='b')
    assert jobs_file.is_file()
    assert [j['id'] for j in hpc.list_jobs()] == ['b', 'a']  # newest first
    assert hpc.get_job('a')['id'] == 'a'
    with pytest.raises(hpc.HpcError, match='Unknown HPC job nope'):
        hpc.get_job('nope')


def test_update_merges_fields_and_persists(jobs_file):
    """_update changes only the given fields of that job, saves, and
    returns the updated record; unknown id -> HpcError."""
    _job(id='a', message='x')
    _job(id='b')
    j = hpc._update('a', message='y', state='RUNNING')
    assert (j['message'], j['state'], j['slurm_id']) == ('y', 'RUNNING', '101')
    assert hpc.get_job('a')['state'] == 'RUNNING' and hpc.get_job('b')['state'] == 'PENDING'
    with pytest.raises(hpc.HpcError):
        hpc._update('zzz', state='X')


def test_forget_removes_only_that_job(jobs_file):
    """forget() drops one record; an unknown id is a no-op."""
    _job(id='a')
    _job(id='b')
    hpc.forget('a')
    hpc.forget('nope')
    assert [j['id'] for j in hpc.list_jobs()] == ['b']


def test_jobs_file_lives_in_ANSYS_SIM_STATE_DIR(tmp_path):
    """JOBS_FILE and KNOWN_HOSTS are placed in $ANSYS_SIM_STATE_DIR (read at
    import), so tests and installs can keep state out of the temp folder.
    Checked in a fresh interpreter so this process's module is untouched."""
    root = Path(hpc.__file__).resolve().parents[2]
    code = ('from backend.services import hpc; print(hpc.JOBS_FILE); print(hpc.KNOWN_HOSTS)')
    out = subprocess.run([sys.executable, '-c', code], cwd=root, capture_output=True, text=True, timeout=60,
                         env={**os.environ, 'ANSYS_SIM_STATE_DIR': str(tmp_path)})
    assert out.returncode == 0, out.stderr
    jobs, known = out.stdout.split()
    assert Path(jobs) == tmp_path / 'ansys_sim_hpc_jobs.json'
    assert Path(known) == tmp_path / 'ansys_sim_hpc_known_hosts'


# ---------------------------------------------------------------- submit

def test_submit_validates_before_anything_else(tmp_path, jobs_file, no_threads):
    """Order of checks: not an .aedt -> lock file -> Slurm settings ->
    connection. Nothing is recorded or started when any fails."""
    with pytest.raises(hpc.HpcError, match='Not an .aedt'):
        hpc.submit(str(tmp_path / 'missing.aedt'), '~', GOOD)
    txt = tmp_path / 'x.txt'
    txt.write_text('x')
    with pytest.raises(hpc.HpcError, match='Not an .aedt'):
        hpc.submit(str(txt), '~', GOOD)
    p = tmp_path / 'p.aedt'
    p.write_text('x')
    with pytest.raises(hpc.HpcError, match='Fix the job settings'):  # before 'Not connected'
        hpc.submit(str(p), '~', {})
    (tmp_path / 'p.aedt.lock').write_text('')
    with pytest.raises(hpc.HpcError, match='open in AEDT'):  # before the settings check
        hpc.submit(str(p), '~', {})
    assert hpc.list_jobs() == [] and no_threads == []


def test_submit_records_the_job_and_starts_the_worker(cluster, aedt, no_threads):
    """A valid submit returns (and stores, newest first) a record in state
    UPLOADING with host/user from the session, and hands the upload to
    _submit_worker(job_id, aedt, remote_base, opts)."""
    _job(id='older')
    job = hpc.submit(str(aedt), '~/runs', {**GOOD, 'job_name': 'nightly'}, auto_fetch=False)
    assert re.fullmatch(r'[0-9a-f]{10}', job['id'])
    assert {k: job[k] for k in ('name', 'local_aedt', 'host', 'user', 'remote_dir', 'slurm_id', 'state',
                                'progress', 'finished_at', 'elapsed', 'message', 'auto_fetch', 'fetch')} == {
        'name': 'nightly', 'local_aedt': str(aedt), 'host': 'hpc.example', 'user': 'alice', 'remote_dir': None,
        'slurm_id': None, 'state': 'UPLOADING', 'progress': 0.0, 'finished_at': None, 'elapsed': None,
        'message': '', 'auto_fetch': False, 'fetch': None}
    assert job['opts'] == {**GOOD, 'job_name': 'nightly'}
    assert abs(job['submitted_at'] - time.time()) < 5
    assert [j['id'] for j in hpc.list_jobs()] == [job['id'], 'older']
    assert no_threads == [('submit', (job['id'], aedt, '~/runs', {**GOOD, 'job_name': 'nightly'}))]


def test_submit_name_defaults_to_project_stem(cluster, aedt, no_threads):
    """No job_name: the record is named after the project."""
    assert hpc.submit(str(aedt), '~', GOOD)['name'] == 'chip'


def test_submit_requires_connection(jobs_file, aedt, monkeypatch, no_threads):
    """Valid settings but no login: 'Not connected', nothing recorded."""
    monkeypatch.setattr(hpc, '_sessions', {})  # no login
    with pytest.raises(hpc.HpcError, match='Not connected'):
        hpc.submit(str(aedt), '~', GOOD)
    assert hpc.list_jobs() == []


# ---------------------------------------------------------------- _submit_worker

def _record(aedt, **kw):
    job = _job(id='sub1', local_aedt=str(aedt), remote_dir=None, slurm_id=None, state='UPLOADING', progress=0.0,
               **kw)
    _current_job['id'] = job['id']
    return job


def test_submit_worker_uploads_writes_script_and_sbatches(cluster, aedt):
    """Happy path: remote folder <base>/<stem>_<timestamp> is created with
    mkdir -p, the project is uploaded (progress reported during the
    upload), job.sh is the slurm_script, sbatch runs in that folder and
    '4242;cluster' gives Slurm id 4242 -> state PENDING, progress 1."""
    _record(aedt)
    cluster.reply(r'sbatch', out='4242;cpu\n')
    hpc._submit_worker('sub1', aedt, '~/runs', GOOD)
    job = hpc.get_job('sub1')
    assert re.fullmatch(r'/home/alice/runs/chip_\d{8}_\d{6}', job['remote_dir'])
    rd = job['remote_dir']
    assert cluster.cmds == [f'mkdir -p {rd}', f'cd {rd} && sbatch --parsable job.sh']
    sftp = cluster.sftp_obj
    assert sftp.files[f'{rd}/chip.aedt'] == aedt.read_bytes()
    assert sftp.files[f'{rd}/job.sh'] == hpc.slurm_script(GOOD, 'chip.aedt').encode()
    assert sftp.progress_seen == [0.5]  # half-way callback was stored
    assert (job['slurm_id'], job['state'], job['progress']) == ('4242', 'PENDING', 1.0)
    assert job['message'] == 'Submitted as Slurm job 4242'
    assert sftp.closed == 1


def test_submit_worker_plain_parsable_output_and_absolute_base(cluster, aedt):
    """sbatch output without a cluster name ('77') works too; an absolute
    remote base is used as is; paths with spaces are shell-quoted."""
    _record(aedt)
    cluster.reply(r'sbatch', out='77\n')
    hpc._submit_worker('sub1', aedt, '/scratch/alice/my runs', GOOD)
    job = hpc.get_job('sub1')
    assert job['remote_dir'].startswith('/scratch/alice/my runs/chip_')
    assert cluster.cmds[0] == f"mkdir -p '{job['remote_dir']}'"
    assert job['slurm_id'] == '77'


def test_submit_worker_progress_is_throttled(cluster, aedt, monkeypatch):
    """Progress is written at most once per second (each write rewrites the
    whole jobs file): two callbacks within the same second store one."""
    _record(aedt)
    monkeypatch.setattr(hpc.time, 'time', lambda: 1000.0)
    cluster.reply(r'sbatch', out='1\n')
    hpc._submit_worker('sub1', aedt, '~', GOOD)
    assert cluster.sftp_obj.progress_seen == [0.5]


def test_submit_worker_mkdir_failure(cluster, aedt):
    """mkdir -p fails (quota, permissions): SUBMIT_FAILED with its stderr;
    nothing uploaded, sbatch not run, SFTP closed."""
    _record(aedt)
    cluster.reply(r'^mkdir', rc=1, err='mkdir: Permission denied\n')
    hpc._submit_worker('sub1', aedt, '/root', GOOD)
    job = hpc.get_job('sub1')
    assert job['state'] == 'SUBMIT_FAILED' and job['message'] == 'mkdir failed: mkdir: Permission denied'
    assert not any('sbatch' in c for c in cluster.cmds)
    assert cluster.sftp_obj.closed == 1 and not cluster.sftp_obj.files


def test_submit_worker_upload_failure(cluster, aedt):
    """An SFTP error during the upload -> SUBMIT_FAILED with the error;
    the remote folder is recorded (so the user can look), no sbatch."""
    _record(aedt)
    cluster.sftp_obj.fail_put = True
    hpc._submit_worker('sub1', aedt, '~', GOOD)
    job = hpc.get_job('sub1')
    assert job['state'] == 'SUBMIT_FAILED' and 'Disk quota exceeded' in job['message']
    assert job['remote_dir'] and not any('sbatch' in c for c in cluster.cmds)
    assert cluster.sftp_obj.closed == 1


@pytest.mark.parametrize('out, err, shown', [('', 'sbatch: error: invalid partition\n', 'sbatch: error: invalid partition'),
                                             ('only stdout\n', '', 'only stdout')])
def test_submit_worker_sbatch_failure(cluster, aedt, out, err, shown):
    """sbatch rc != 0: SUBMIT_FAILED with stderr (or stdout if stderr is
    empty); no Slurm id."""
    _record(aedt)
    cluster.reply(r'sbatch', rc=1, out=out, err=err)
    hpc._submit_worker('sub1', aedt, '~', GOOD)
    job = hpc.get_job('sub1')
    assert job['state'] == 'SUBMIT_FAILED' and job['message'] == f'sbatch failed: {shown}'
    assert job['slurm_id'] is None


def test_submit_worker_connection_lost(jobs_file, aedt, monkeypatch):
    """Session dropped between submit and the worker: SUBMIT_FAILED with
    the 'Not connected' message instead of an unhandled thread error."""
    monkeypatch.setattr(hpc, '_sessions', {})  # no login
    _record(aedt)
    hpc._submit_worker('sub1', aedt, '~', GOOD)
    job = hpc.get_job('sub1')
    assert job['state'] == 'SUBMIT_FAILED' and 'Not connected' in job['message']


# ---------------------------------------------------------------- refresh / polling

def test_refresh_without_connection_just_lists(jobs_file, monkeypatch):
    """Disconnected: refresh() returns the stored jobs and runs nothing."""
    monkeypatch.setattr(hpc, '_sessions', {})  # no login
    _job(id='a', state='RUNNING')
    assert [j['state'] for j in hpc.refresh()] == ['RUNNING']


def test_refresh_skips_final_unsubmitted_and_foreign_jobs(cluster):
    """Only jobs with a Slurm id, not yet final, on the connected host
    are queried (a job from another cluster can't be looked up here)."""
    _job(id='done', state='COMPLETED', slurm_id='1')
    _job(id='nosid', state='UPLOADING', slurm_id=None)
    _job(id='other', state='RUNNING', slurm_id='2', host='other.example')
    _job(id='live', state='PENDING', slurm_id='3')
    cluster.reply(r'squeue', out='3|RUNNING|0:42\n')
    hpc.refresh()
    assert cluster.cmds == ['squeue -h -j 3 -o "%i|%T|%M"']


def test_refresh_live_job_from_squeue(cluster):
    """In the queue: state and elapsed from squeue '%i|%T|%M'; sacct not
    asked; not finished."""
    _job(id='a', state='PENDING', slurm_id='55')
    cluster.reply(r'squeue', out='55|RUNNING|1:23:45\n')
    (job,) = hpc.refresh()
    assert (job['state'], job['elapsed'], job['finished_at']) == ('RUNNING', '1:23:45', None)
    assert not any(c.startswith('sacct') for c in cluster.cmds)


# ---------------------------------------------------------------- how long a job waited in the queue

def test_the_queue_wait_is_recorded_when_the_job_is_first_seen_started(cluster, monkeypatch):
    """queued_at is the moment sbatch answered. The first look that finds the job started (squeue state not PENDING)
    works out when it started from squeue's time used (%M) and stores wait_s = start - queued_at, once."""
    monkeypatch.setattr(hpc.time, 'time', lambda: 10_000.0)
    _job(id='a', state='PENDING', slurm_id='55', queued_at=10_000.0 - 3600 - 600, submitted_at=1.0)
    cluster.reply(r'squeue', out='55|RUNNING|10:00\n')  # running for 10 min; queued 1 h 10 min ago -> waited 1 h
    (job,) = hpc.refresh()
    assert job['state'] == 'RUNNING' and job['wait_s'] == 3600
    monkeypatch.setattr(hpc.time, 'time', lambda: 20_000.0)
    cluster.replies.clear()
    cluster.reply(r'squeue', out='55|RUNNING|2:46:50\n')
    assert hpc.refresh()[0]['wait_s'] == 3600  # not recomputed


def test_a_pending_job_has_no_wait_yet_and_falls_back_to_the_submit_time(cluster, monkeypatch):
    monkeypatch.setattr(hpc.time, 'time', lambda: 5_000.0)
    _job(id='p', state='PENDING', slurm_id='1', queued_at=100.0)
    cluster.reply(r'squeue', out='1|PENDING|0:00\n')
    assert 'wait_s' not in hpc.refresh()[0] or hpc.refresh()[0]['wait_s'] is None
    _job(id='old', state='PENDING', slurm_id='2', submitted_at=4_000.0)  # a record without queued_at
    cluster.replies.clear()
    cluster.reply(r'squeue', out='1|PENDING|0:00\n2|RUNNING|00:01:00\n')
    old = next(j for j in hpc.refresh() if j['id'] == 'old')
    assert old['wait_s'] == 5_000 - 60 - 4_000


def test_a_job_that_started_and_ended_between_two_looks_gets_its_wait_from_sacct(cluster):
    """Never seen running: Slurm's Submit and Start times (the cluster's own clock, so a difference) give the wait."""
    _job(id='a', state='PENDING', slurm_id='55', auto_fetch=False)
    cluster.reply(r'sacct -n -X -P -j 55 -o JobID,State,Elapsed,Submit,Start',
                  out='55|COMPLETED|00:10:00|2026-10-05T09:00:00|2026-10-05T10:30:30\n')
    (job,) = hpc.refresh()
    assert job['state'] == 'COMPLETED' and job['wait_s'] == 90 * 60 + 30
    assert len(cluster.cmds) == 2  # squeue, then one sacct that also gives the wait


def _no_download(monkeypatch):
    monkeypatch.setattr(hpc, 'fetch', lambda jid: pytest.fail('a download was started'))


def _assert_state_unknown(job, state):
    assert job['state'] == state and job['finished_at'] is None
    assert job['message'].startswith('Final state unknown')


def test_a_failing_sacct_does_not_mark_the_job_completed(cluster, monkeypatch):
    _no_download(monkeypatch)
    _job(id='a', state='RUNNING', slurm_id='55')
    cluster.reply(r'squeue', rc=0, out='')
    cluster.reply(r'sacct', rc=1, out='')
    (job,) = hpc.refresh()
    _assert_state_unknown(job, 'RUNNING')


def test_an_empty_sacct_answer_is_unknown_not_completed(cluster, monkeypatch):
    _no_download(monkeypatch)
    _job(id='a', state='RUNNING', slurm_id='55')
    cluster.reply(r'squeue', rc=0, out='')
    cluster.reply(r'sacct', rc=0, out='')
    (job,) = hpc.refresh()
    _assert_state_unknown(job, 'RUNNING')


def test_a_failing_squeue_changes_nothing(cluster, monkeypatch):
    _no_download(monkeypatch)
    _job(id='a', state='RUNNING', slurm_id='55')
    cluster.reply(r'squeue', rc=1, err='slurm_load_jobs error: Unable to contact slurm controller')
    (job,) = hpc.refresh()
    assert not any(c.startswith('sacct') for c in cluster.cmds)
    assert job['state'] == 'RUNNING' and job['finished_at'] is None
    assert job['message'].startswith('Status check failed')


def test_sacct_running_does_not_set_finished_at(cluster, monkeypatch):
    _no_download(monkeypatch)
    _job(id='a', state='PENDING', slurm_id='55')
    cluster.reply(r'squeue', rc=0, out='')
    cluster.reply(r'sacct', out='55|RUNNING|00:01:00||\n')
    (job,) = hpc.refresh()
    assert job['state'] == 'PENDING' and job['finished_at'] is None


def test_submit_failed_is_a_final_state(cluster):
    assert 'SUBMIT_FAILED' in hpc.FINAL_STATES
    _job(id='a', state='SUBMIT_FAILED', slurm_id='55')
    (job,) = hpc.refresh()
    assert job['state'] == 'SUBMIT_FAILED' and cluster.cmds == []


def test_an_unreadable_start_time_leaves_the_wait_unknown(cluster):
    _job(id='a', state='PENDING', slurm_id='55')
    # canceled while pending: never started
    cluster.reply(r'sacct', out='55|CANCELLED by 1|00:00:00|2026-10-05T09:00:00|Unknown\n')
    (job,) = hpc.refresh()
    assert job['state'] == 'CANCELLED' and job.get('wait_s') is None


def test_sbatch_stamps_queued_at(cluster, aedt, monkeypatch):
    """The wait is counted from the moment Slurm accepted the job, not from the start of the upload."""
    monkeypatch.setattr(hpc.time, 'time', lambda: 7_777.0)
    cluster.reply(r'sbatch', out='4242\n')
    job = _job(id='a', state='UPLOADING', slurm_id=None, local_aedt=str(aedt))
    _current_job.update(job)
    hpc._submit_worker('a', aedt, '~/runs', GOOD)
    assert hpc.get_job('a')['queued_at'] == 7_777.0 and hpc.get_job('a')['state'] == 'PENDING'


def test_refresh_finished_job_from_sacct_starts_auto_fetch(cluster, monkeypatch):
    """Left the queue: sacct gives the final state + elapsed, finished_at
    is set, and COMPLETED with auto_fetch starts fetch()."""
    fetched = []
    monkeypatch.setattr(hpc, 'fetch', lambda jid: fetched.append(jid))
    _job(id='a', state='RUNNING', slurm_id='55')
    cluster.reply(r'sacct', out='55|COMPLETED|00:10:00|2026-10-05T09:00:00|2026-10-05T09:00:05\n')
    (job,) = hpc.refresh()
    assert (job['state'], job['elapsed']) == ('COMPLETED', '00:10:00') and job['finished_at']
    assert 'sacct -n -X -P -j 55 -o JobID,State,Elapsed,Submit,Start' in cluster.cmds
    assert fetched == ['a']


@pytest.mark.parametrize('kw', [{'auto_fetch': False}, {'fetch': {'state': 'done'}}])
def test_refresh_no_auto_fetch_when_off_or_already_fetched(cluster, monkeypatch, kw):
    """No fetch if the user turned auto-fetch off or it already ran."""
    monkeypatch.setattr(hpc, 'fetch', lambda jid: pytest.fail('should not fetch'))
    _job(id='a', state='RUNNING', slurm_id='9', **kw)
    cluster.reply(r'sacct', out='9|COMPLETED|1:00||\n')
    assert hpc.refresh()[0]['state'] == 'COMPLETED'


def test_refresh_errors_are_recorded_not_raised(cluster):
    """A failing status check (connection hiccup) is stored in the job's
    message; the state is left as it was and the list still returns."""
    _job(id='a', state='RUNNING', slurm_id='9')
    cluster.replies.append((r'squeue', OSError('Socket is closed')))
    (job,) = hpc.refresh()
    assert job['state'] == 'RUNNING' and job['message'] == 'Status check failed: Socket is closed'


def test_poller_refreshes_only_while_connected_and_jobs_are_live(cluster, monkeypatch):
    """_Poller._run: while the session has a transport, refresh() every
    POLL_S if some job is still live; stops when disconnected."""
    monkeypatch.setattr(hpc, 'POLL_S', 0)
    _job(id='a', state='RUNNING', slurm_id='9')
    calls = []

    def fake_refresh():
        calls.append(1)
        if len(calls) == 2:
            cluster.session.transport = None

    monkeypatch.setattr(hpc, 'refresh', fake_refresh)
    hpc._Poller()._run()
    assert len(calls) == 2


def test_poller_idle_without_live_jobs(cluster, monkeypatch):
    """Nothing live (all final / unsubmitted): no squeue traffic."""
    monkeypatch.setattr(hpc, 'POLL_S', 0)
    _job(id='a', state='COMPLETED', slurm_id='9')
    _job(id='b', state='UPLOADING', slurm_id=None)
    monkeypatch.setattr(hpc, 'refresh', lambda: pytest.fail('refreshed'))
    seen = []
    real = hpc.list_jobs

    def list_then_stop():
        seen.append(1)
        cluster.session.transport = None
        return real()

    monkeypatch.setattr(hpc, 'list_jobs', list_then_stop)
    hpc._Poller()._run()
    assert seen == [1]


def test_poller_start_runs_one_thread_at_a_time(monkeypatch):
    """start() while the poll thread is alive doesn't start a second one
    (connect() calls it on every login)."""
    import threading
    gate = threading.Event()
    p = hpc._Poller()
    runs = []
    monkeypatch.setattr(p, '_run', lambda: (runs.append(1), gate.wait(5)))
    p.start()
    p.start()
    gate.set()
    p._thread.join(5)
    assert runs == [1]


def test_poller_survives_refresh_errors(cluster, monkeypatch):
    """An exception inside refresh() doesn't kill the poll loop."""
    monkeypatch.setattr(hpc, 'POLL_S', 0)
    _job(id='a', state='RUNNING', slurm_id='9')
    calls = []

    def boom():
        calls.append(1)
        if len(calls) == 2:
            cluster.session.transport = None
        raise RuntimeError('x')

    monkeypatch.setattr(hpc, 'refresh', boom)
    hpc._Poller()._run()
    assert len(calls) == 2


# ---------------------------------------------------------------- cancel / log

def test_cancel_runs_scancel(cluster):
    """cancel() = scancel <slurm id>; the job message says so (the state
    changes on the next refresh)."""
    _job(id='a', slurm_id='31')
    job = hpc.cancel('a')
    assert cluster.cmds == ['scancel 31'] and job['message'] == 'Cancel requested'


def test_cancel_errors(cluster):
    """No Slurm id yet (still uploading), scancel failing, unknown id."""
    _job(id='a', slurm_id=None)
    with pytest.raises(hpc.HpcError, match='no Slurm id'):
        hpc.cancel('a')
    _job(id='b', slurm_id='5')
    cluster.reply(r'scancel', rc=1, err='scancel: error: Kill job error on job id 5\n')
    with pytest.raises(hpc.HpcError, match='scancel failed: scancel: error: Kill job error'):
        hpc.cancel('b')
    with pytest.raises(hpc.HpcError, match='Unknown HPC job'):
        hpc.cancel('zzz')


def test_log_tails_the_slurm_out_and_err_files(cluster):
    """log() = tail -n <lines> of <remote_dir>/slurm-<id>.out and .err (quoted),
    returned together with their paths."""
    _job(id='a', slurm_id='8', remote_dir='/home/alice/my runs/p_1')
    cluster.reply(r'slurm-8\.out', out='line1\nline2\n')
    cluster.reply(r'slurm-8\.err', out='warning: x\n')
    res = hpc.log('a', lines='50')
    assert res == {'log': 'line1\nline2\n', 'err': 'warning: x\n',
                   'out_path': '/home/alice/my runs/p_1/slurm-8.out', 'err_path': '/home/alice/my runs/p_1/slurm-8.err'}
    assert cluster.cmds == ["tail -n 50 '/home/alice/my runs/p_1/slurm-8.out'",
                            "tail -n 50 '/home/alice/my runs/p_1/slurm-8.err'"]


def test_log_of_a_job_without_an_err_file(cluster):
    """A job without an .err file (stderr is in the .out), or an .err not created yet: err is None, not an error;
    an empty existing .err is '' (the page tells the two apart)."""
    _job(id='old', slurm_id='3')
    cluster.reply(r'\.out', out='all output')
    cluster.reply(r'\.err', rc=1, err="tail: cannot open '/x/slurm-3.err' for reading: No such file or directory\n")
    assert hpc.log('old')['err'] is None and hpc.log('old')['log'] == 'all output'
    cluster.replies.clear()
    cluster.reply(r'\.out', out='o')
    cluster.reply(r'\.err', out='')
    assert hpc.log('old')['err'] == ''


def test_log_before_submission_or_on_error(cluster):
    """No folder/id yet: empty without touching the cluster; tail failing
    (log not written yet): its stderr is shown instead; an .err that exists
    but cannot be read shows why."""
    _job(id='a', slurm_id=None)
    assert hpc.log('a') == {'log': '', 'err': None, 'out_path': None, 'err_path': None} and cluster.cmds == []
    _job(id='b', slurm_id='3')
    cluster.reply(r'\.out', rc=1, err='tail: cannot open ...: No such file\n')
    cluster.reply(r'\.err', rc=1, err='tail: cannot open ...: Permission denied\n')
    res = hpc.log('b')
    assert 'No such file' in res['log'] and 'Permission denied' in res['err']


# ---------------------------------------------------------------- fetch

def test_fetch_checks_and_starts_the_download(cluster, aedt, no_threads):
    """fetch(): needs a remote folder; refuses while the local project is
    open in AEDT; marks fetch running and starts _fetch_worker; a second
    fetch while one runs returns the job without starting another."""
    _job(id='nodir', remote_dir=None)
    with pytest.raises(hpc.HpcError, match='no remote folder'):
        hpc.fetch('nodir')
    _job(id='a', local_aedt=str(aedt))
    Path(f'{aedt}.lock').write_text('')
    with pytest.raises(hpc.HpcError, match='open in AEDT locally'):
        hpc.fetch('a')
    Path(f'{aedt}.lock').unlink()
    job = hpc.fetch('a')
    started = job['fetch'].pop('started_at')
    assert started > 0
    assert job['fetch'] == {'state': 'running', 'done_bytes': 0, 'total_bytes': None, 'message': 'Starting download',
                            'dest_dir': str(aedt.parent)}
    assert no_threads == [('fetch', (job, None))]
    assert hpc.fetch('a')['fetch']['state'] == 'running' and len(no_threads) == 1


def _remote_project(sftp, rd='/home/alice/aedt_runs/chip_1', log=True):
    sftp.add_file(f'{rd}/chip.aedt', b'SOLVED PROJECT')
    sftp.add_file(f'{rd}/chip.aedtresults/HFSS.results/a.dat', b'aaaa')
    sftp.add_file(f'{rd}/chip.aedtresults/HFSS.results/deep/b.dat', b'bb')
    sftp.add_file(f'{rd}/chip.aedtresults/top.txt', b't')
    if log:
        sftp.add_file(f'{rd}/slurm-101.out', b'solver log')
    sftp.add_file(f'{rd}/job.sh', b'#!/bin/bash')
    return rd


def test_fetch_worker_swaps_in_results_and_keeps_backup(cluster, aedt):
    """The download replaces the local .aedtresults entirely (stale files
    gone), replaces the .aedt with the solved one, keeps the old project
    as chip.aedt.pre_hpc, saves the Slurm log as chip_slurm-<id>.out, and
    leaves no *.hpc_download temp files; fetch state 'done' with the byte
    count."""
    rd = _remote_project(cluster.sftp_obj)
    old = aedt.read_bytes()
    stale = aedt.with_name('chip.aedtresults') / 'stale.txt'
    stale.parent.mkdir()
    stale.write_text('old')
    job = _job(id='a', local_aedt=str(aedt), remote_dir=rd)
    hpc._fetch_worker(job)
    res = aedt.with_name('chip.aedtresults')
    assert sorted(str(p.relative_to(res)).replace('\\', '/') for p in res.rglob('*') if p.is_file()) == [
        'HFSS.results/a.dat', 'HFSS.results/deep/b.dat', 'top.txt']
    assert (res / 'HFSS.results' / 'deep' / 'b.dat').read_bytes() == b'bb'
    assert aedt.read_bytes() == b'SOLVED PROJECT'
    assert aedt.with_name('chip.aedt.pre_hpc').read_bytes() == old
    assert aedt.with_name('chip_slurm-101.out').read_bytes() == b'solver log'
    assert not list(aedt.parent.glob('*.hpc_download'))
    f = hpc.get_job('a')['fetch']
    # 7 B of results + the 14 B solved project + the 10 B Slurm log = what came over the wire
    assert f['state'] == 'done' and f['done_bytes'] == 7 + 14 + 10
    assert f['message'] == f'Downloaded 31 B to {res}' and f['dest_dir'] == str(aedt.parent)
    assert cluster.sftp_obj.closed == 1


def test_fetch_info_reports_the_size_and_default_folder(cluster, aedt, monkeypatch):
    """fetch_info(): one `du -sb` over the results folder and the solved .aedt
    (summed), plus the local project's folder as the default destination -
    nothing is downloaded. An unreadable size is None, not an error."""
    _job(id='a', local_aedt=str(aedt), remote_dir='/r/chip_1')
    seen = []

    def run(cmd, timeout=60):
        seen.append(cmd)
        return 0, '1048576\t/r/chip_1/chip.aedtresults\n2048\t/r/chip_1/chip.aedt\n', ''
    monkeypatch.setattr(hpc.session, 'run', run)
    info = hpc.fetch_info('a')
    assert info == {'bytes': 1048576 + 2048, 'remote_path': '/r/chip_1/chip.aedtresults',
                    'default_dir': str(aedt.parent), 'name': 'chip',
                    'existing': [{'name': 'chip.aedt', 'path': str(aedt), 'kind': 'project',
                                  'bytes': len(aedt.read_bytes()), 'modified': aedt.stat().st_mtime}]}
    assert seen[0].startswith('du -sb ') and '/r/chip_1/chip.aedtresults' in seen[0]
    monkeypatch.setattr(hpc.session, 'run', lambda cmd, timeout=60: (1, '', 'du: cannot access'))
    assert hpc.fetch_info('a')['bytes'] is None
    _job(id='nodir', remote_dir=None)
    with pytest.raises(hpc.HpcError, match='no remote folder'):
        hpc.fetch_info('nodir')


def test_existing_downloads_lists_only_what_would_be_replaced(cluster, aedt, tmp_path):
    """existing_downloads(): the results folder (with its total size), the .aedt and the saved Slurm log that
    already exist in the target folder - nothing for a folder with none of them. None = next to the project."""
    job = _job(id='a', local_aedt=str(aedt), slurm_id='101')
    res = aedt.with_name('chip.aedtresults')
    (res / 'deep').mkdir(parents=True)
    (res / 'a.dat').write_bytes(b'aaaa')
    (res / 'deep' / 'b.dat').write_bytes(b'bb')
    aedt.with_name('chip_slurm-101.out').write_bytes(b'log')
    found = {f['kind']: f for f in hpc.existing_downloads(job, None)}
    assert sorted(found) == ['log', 'project', 'results']
    assert found['results']['bytes'] == 6 and found['results']['name'] == 'chip.aedtresults'
    assert found['project']['bytes'] == len(aedt.read_bytes()) and found['log']['bytes'] == 3
    assert hpc.existing_downloads(job, str(aedt.parent)) == hpc.existing_downloads(job, None)  # same folder
    fresh = tmp_path / 'fresh'
    assert hpc.existing_downloads(job, str(fresh)) == []  # a new folder: nothing to replace, even if absent
    fresh.mkdir()
    (fresh / 'chip.aedtresults').mkdir()
    assert [f['kind'] for f in hpc.existing_downloads(job, str(fresh))] == ['results']


def test_fetch_info_reports_existing_files_of_the_chosen_folder(cluster, aedt, tmp_path, monkeypatch):
    """fetch_info(id, dest_dir) lists what already exists in dest_dir (not in the project folder)."""
    _job(id='a', local_aedt=str(aedt), remote_dir='/r/chip_1')
    monkeypatch.setattr(hpc.session, 'run', lambda cmd, timeout=60: (0, '10\t/r/x\n', ''))
    other = tmp_path / 'other'
    other.mkdir()
    (other / 'chip.aedt').write_bytes(b'old')
    assert [f['name'] for f in hpc.fetch_info('a', str(other))['existing']] == ['chip.aedt']
    assert hpc.fetch_info('a', str(tmp_path / 'empty'))['existing'] == []


def test_fetch_to_another_folder_leaves_the_local_project_alone(cluster, aedt, tmp_path, no_threads):
    """fetch(dest_dir=<elsewhere>) creates the folder, records it, and is not
    blocked by the local project being open in AEDT (it is not touched).
    dest_dir equal to the project's folder behaves like no dest_dir."""
    _job(id='a', local_aedt=str(aedt))
    Path(f'{aedt}.lock').write_text('')
    dest = tmp_path / 'saved' / 'run1'
    job = hpc.fetch('a', str(dest))
    assert dest.is_dir() and job['fetch']['dest_dir'] == str(dest)
    assert no_threads == [('fetch', (job, str(dest)))]
    (tmp_path / 'afile').write_text('x')
    _job(id='b', local_aedt=str(aedt))
    with pytest.raises(hpc.HpcError, match='not a folder'):
        hpc.fetch('b', str(tmp_path / 'afile'))
    with pytest.raises(hpc.HpcError, match='open in AEDT locally'):
        hpc.fetch('b', str(aedt.parent))


def test_fetch_worker_into_another_folder(cluster, aedt, tmp_path):
    """With a destination folder the results, the solved project and the log are
    saved there; the local project and its old results stay exactly as they were;
    the message names the final size and the folder."""
    rd = _remote_project(cluster.sftp_obj)
    before = aedt.read_bytes()
    dest = tmp_path / 'elsewhere'
    dest.mkdir()
    job = _job(id='a', local_aedt=str(aedt), remote_dir=rd)
    hpc._fetch_worker(job, str(dest))
    assert (dest / 'chip.aedtresults' / 'HFSS.results' / 'deep' / 'b.dat').read_bytes() == b'bb'
    assert (dest / 'chip.aedt').read_bytes() == b'SOLVED PROJECT'
    assert (dest / 'chip_slurm-101.out').read_bytes() == b'solver log'
    assert not list(dest.glob('*.hpc_download'))
    assert aedt.read_bytes() == before and not aedt.with_name('chip.aedtresults').exists()
    f = hpc.get_job('a')['fetch']
    assert f['state'] == 'done' and f['done_bytes'] == 31 and f['dest_dir'] == str(dest)
    assert f['message'] == f"Downloaded 31 B to {dest / 'chip.aedtresults'}"


def test_fmt_bytes():
    """Human sizes used in the final message."""
    sizes = (0, 999, 1024, 1536, 5 * 1024 ** 2, 3 * 1024 ** 3, 2048 * 1024 ** 3)
    assert [hpc._fmt_bytes(n) for n in sizes] == ['0 B', '999 B', '1.0 KB', '1.5 KB', '5.0 MB', '3.0 GB', '2048.0 GB']


def test_fetch_worker_without_log_and_without_local_project(cluster, tmp_path):
    """No Slurm log remotely: skipped. Local .aedt deleted meanwhile: the
    solved one is still put in place, just without a .pre_hpc backup."""
    rd = _remote_project(cluster.sftp_obj, log=False)
    local = tmp_path / 'chip.aedt'
    job = _job(id='a', local_aedt=str(local), remote_dir=rd)
    hpc._fetch_worker(job)
    assert hpc.get_job('a')['fetch']['state'] == 'done'
    assert local.read_bytes() == b'SOLVED PROJECT'
    assert not (tmp_path / 'chip.aedt.pre_hpc').exists()
    assert not list(tmp_path.glob('*slurm*'))


def test_fetch_worker_no_results_remotely(cluster, aedt):
    """No <stem>.aedtresults in the remote folder (the solve never ran):
    fetch 'failed' pointing at the Slurm log; local files untouched."""
    rd = '/home/alice/aedt_runs/chip_1'
    cluster.sftp_obj.add_file(f'{rd}/slurm-101.out', b'error')
    before = aedt.read_bytes()
    job = _job(id='a', local_aedt=str(aedt), remote_dir=rd)
    hpc._fetch_worker(job)
    f = hpc.get_job('a')['fetch']
    assert f['state'] == 'failed' and 'No chip.aedtresults in' in f['message'] and 'Slurm log' in f['message']
    assert aedt.read_bytes() == before and not aedt.with_name('chip.aedt.pre_hpc').exists()


def test_fetch_worker_download_error_keeps_local_results(cluster, aedt):
    """A download failing half-way leaves the existing local results and
    project as they were (the swap only happens after a full download)."""
    rd = _remote_project(cluster.sftp_obj)
    cluster.sftp_obj.fail_get.add(f'{rd}/chip.aedtresults/top.txt')
    res = aedt.with_name('chip.aedtresults')
    res.mkdir()
    (res / 'keep.txt').write_text('mine')
    before = aedt.read_bytes()
    job = _job(id='a', local_aedt=str(aedt), remote_dir=rd)
    hpc._fetch_worker(job)
    assert hpc.get_job('a')['fetch']['state'] == 'failed'
    assert (res / 'keep.txt').read_text() == 'mine' and aedt.read_bytes() == before
    assert cluster.sftp_obj.closed == 1


def test_fetch_worker_clears_a_leftover_temp_download(cluster, aedt):
    """A .hpc_download folder left by an earlier failed fetch is removed
    first, so its files can't leak into the new results."""
    rd = _remote_project(cluster.sftp_obj)
    tmp = aedt.with_name('chip.aedtresults.hpc_download')
    tmp.mkdir()
    (tmp / 'leftover.txt').write_text('x')
    job = _job(id='a', local_aedt=str(aedt), remote_dir=rd)
    hpc._fetch_worker(job)
    assert not (aedt.with_name('chip.aedtresults') / 'leftover.txt').exists()


def test_a_running_download_can_be_stopped_and_leaves_nothing_behind(cluster, aedt):
    """cancel_fetch() sets the stop flag; the worker raises out of the next progress report, removes the partial
    .hpc_download files, leaves the local results as they were and ends in state 'cancelled'."""
    rd = _remote_project(cluster.sftp_obj)
    (aedt.with_name('chip.aedtresults')).mkdir(exist_ok=True)
    (aedt.with_name('chip.aedtresults') / 'old.txt').write_text('keep')
    job = _job(id='a', local_aedt=str(aedt), remote_dir=rd, fetch={'state': 'running', 'done_bytes': 0})
    hpc._fetch_events['a'] = threading.Event()
    real_get = cluster.sftp_obj.get

    def get_then_stop(remote, local, callback=None):
        real_get(remote, local, callback=callback)
        hpc.cancel_fetch('a')

    cluster.sftp_obj.get = get_then_stop
    hpc._fetch_worker(job)
    f = hpc.get_job('a')['fetch']
    assert f['state'] == 'cancelled' and 'nothing local was changed' in f['message']
    assert not list(aedt.parent.glob('*.hpc_download'))
    assert (aedt.with_name('chip.aedtresults') / 'old.txt').read_text() == 'keep'
    assert 'a' not in hpc._fetch_events


def test_cancel_fetch_needs_a_running_download(cluster):
    _job(id='a')
    with pytest.raises(hpc.HpcError, match='No download is running'):
        hpc.cancel_fetch('a')


def test_download_tree_recurses_and_counts_bytes(tmp_path):
    """_download_tree mirrors a remote folder tree and reports each file's
    size to on_bytes."""
    sftp = FakeSftp()
    sftp.add_file('/r/x/1.bin', b'123')
    sftp.add_file('/r/2.bin', b'45')
    sftp.dirs.add('/r/empty')
    sizes = []
    hpc._download_tree(sftp, '/r', tmp_path / 'out', sizes.append)
    assert sorted(n for n in sizes if n) == [2, 3]
    assert (tmp_path / 'out' / 'x' / '1.bin').read_bytes() == b'123'
    assert (tmp_path / 'out' / 'empty').is_dir()


# ---------------------------------------------------------------- listdir / mkdir edge cases

def test_listdir_root_home_relative_and_tilde(cluster):
    """'/' has no parent; '~/x' and 'x' are relative to the remote home;
    blank is the home itself."""
    sftp = cluster.sftp_obj
    sftp.dirs |= {'/home/alice/runs', '/home'}
    assert hpc.listdir('/')['parent'] is None
    assert hpc.listdir('~/runs')['path'] == '/home/alice/runs'
    assert hpc.listdir('runs')['path'] == '/home/alice/runs'
    assert hpc.listdir('~')['path'] == '/home/alice'
    assert hpc.listdir('  ')['path'] == '/home/alice'


def test_listdir_links_hidden_and_sizes(cluster):
    """Links to folders browse as folders, broken/file links as files;
    dot entries are hidden; folders have size None, files their size;
    folders sort first, case-insensitively."""
    sftp = cluster.sftp_obj
    sftp.dirs |= {'/data', '/data/Zeta', '/data/.cache', '/target'}
    sftp.add_file('/data/b.txt', b'12345')
    sftp.add_file('/data/.env', b'x')
    sftp.links.update({'/data/alink': '/target', '/data/broken': '/nowhere'})
    r = hpc.listdir('/data')
    assert [(e['name'], e['dir'], e['size']) for e in r['entries']] == [
        ('alink', True, None), ('Zeta', True, None), ('b.txt', False, 5), ('broken', False, 0)]
    assert r['truncated'] is False and r['entries'][0]['mtime'] == 1700000000.0
    assert sftp.closed == 1


def test_listdir_truncates_huge_folders(cluster, monkeypatch):
    """At most MAX_LIST entries are returned, with truncated=True."""
    monkeypatch.setattr(hpc, 'MAX_LIST', 2)
    for n in 'abc':
        cluster.sftp_obj.add_file(f'/home/alice/{n}', b'')
    r = hpc.listdir('')
    assert len(r['entries']) == 2 and r['truncated'] is True


def test_listdir_missing_folder_closes_sftp(cluster):
    """Missing folder: HpcError naming it; the SFTP session is still closed."""
    with pytest.raises(hpc.HpcError, match='Cannot open /nope on the cluster: No such file'):
        hpc.listdir('/nope')
    assert cluster.sftp_obj.closed == 1


def test_listdir_and_mkdir_need_a_connection(jobs_file, monkeypatch):
    """Both go through session.sftp() -> 'Not connected' when logged out."""
    monkeypatch.setattr(hpc, '_sessions', {})  # no login
    with pytest.raises(hpc.HpcError, match='Not connected'):
        hpc.listdir('/')
    with pytest.raises(hpc.HpcError, match='Not connected'):
        hpc.mkdir('/', 'x')


@pytest.mark.parametrize('name', ['', '   ', '.', '..', 'a/b'])
def test_mkdir_rejects_non_plain_names(cluster, name):
    """Only a plain folder name is allowed - checked before SFTP opens."""
    with pytest.raises(hpc.HpcError, match='plain name'):
        hpc.mkdir('/home/alice', name)
    assert cluster.sftp_obj.closed == 0


def test_mkdir_relative_parent_trimmed_name_and_errors(cluster):
    """The name is trimmed; a relative/~ parent is under the home; an
    existing folder is reported as 'Cannot create'."""
    assert hpc.mkdir('~', '  new ') == '/home/alice/new'
    assert '/home/alice/new' in cluster.sftp_obj.dirs
    with pytest.raises(hpc.HpcError, match='Cannot create /home/alice/new: File exists'):
        hpc.mkdir('/home/alice', 'new')
    assert cluster.sftp_obj.closed == 2


def test_blank_parent_means_default_runs_folder(cluster):
    """_expand('') is ~/aedt_runs (the default remote base), so a blank
    mkdir parent creates inside it."""
    cluster.sftp_obj.dirs.add('/home/alice/aedt_runs')
    assert hpc.mkdir('', 'x') == '/home/alice/aedt_runs/x'


# ---------------------------------------------------------------- user info / storage edge cases

def test_parse_user_info_dedupes_and_disambiguates():
    """Same path twice (scratch listed as home) is kept once; two places
    with the same top-level name get '(path)' added; a default account
    not in the account list is still listed first."""
    out = ('HOME=/home/alice\nSCRATCH=/home/alice\nSCRATCH=/data/alice\nPROJ=data=/project/data\n'
           'DEFACCT=main\nACCT=b\nACCT=b\n')
    info = hpc.parse_user_info(out)
    assert info['accounts'] == ['main', 'b'] and info['default_account'] == 'main'
    assert [(x['name'], x['path'], x['kind']) for x in info['storage']] == [
        ('home', '/home/alice', 'home'), ('data', '/data/alice', 'scratch'),
        ('data (/project/data)', '/project/data', 'project')]


def test_parse_user_info_ignores_noise_and_defaults_account():
    """Lines without a value (MOTD, errors) are ignored; without DEFACCT
    the first account is the default."""
    info = hpc.parse_user_info('Welcome!\n  \nACCT=\nACCT=x\nACCT=y\nHOME=\n')
    assert info == {'accounts': ['x', 'y'], 'default_account': 'x', 'fairshare': {}, 'storage': [],
                    'partitions': [], 'default_partition': None}
    assert hpc.parse_user_info('') == {'accounts': [], 'default_account': None, 'fairshare': {}, 'storage': [],
                    'partitions': [], 'default_partition': None}


def test_parse_user_info_reads_the_fairshare_of_each_account():
    """sshare's FairShare per account (first row wins when there are several
    clusters); a value that is not a number, or an account the user is not
    in, is left out."""
    out = ('DEFACCT=a\nACCT=a\nACCT=b\nACCT=c\n'
           'FS=a=0.75\nFS=b=0.05\nFS=b=0.9\nFS=c=inf?\nFS=zz=1.0\n')
    info = hpc.parse_user_info(out)
    assert info['fairshare'] == {'a': 0.75, 'b': 0.05}


def test_user_info_needs_a_connection(monkeypatch):
    """user_info()/storage() check the login first."""
    monkeypatch.setattr(hpc, '_sessions', {})  # no login
    with pytest.raises(hpc.HpcError, match='Not connected'):
        hpc.user_info()
    with pytest.raises(hpc.HpcError, match='Not connected'):
        hpc.storage([{'name': 'x'}])


def test_user_info_skips_extras_already_found(cluster):
    """Site-config extras whose path or name the cluster already reported
    are not listed twice; new ones are tagged kind 'config'."""
    cluster.replies.append((r'HOME=', (0, 'HOME=/home/alice\nSCRATCH=/scratch/alice\n', '')))
    cluster.reply(r'^for d in', out='/scratch/alice\n/home/alice\n/proj/x\n')
    info = hpc.user_info([{'name': 'myhome', 'path': '/home/{user}'}, {'name': 'scratch', 'path': '/elsewhere'},
                          {'name': 'x', 'path': '/proj/x'}])
    assert [(x['name'], x['kind']) for x in info['storage']] == [('home', 'home'), ('scratch', 'scratch'),
                                                                  ('x', 'config')]


def test_user_info_without_extras_runs_one_command(cluster):
    """No extras: just the one USER_INFO_SCRIPT round trip."""
    cluster.reply(r'HOME=', out='HOME=/h/alice\n')
    hpc.user_info(None)
    assert cluster.cmds == [hpc.USER_INFO_SCRIPT]


def test_user_info_script_failure_gives_empty_info(cluster):
    """If the probe script fails (rc != 0) the result is just empty."""
    cluster.reply(r'HOME=', rc=1, out='HOME=/h/alice\n')
    assert hpc.user_info() == {'accounts': [], 'default_account': None, 'fairshare': {}, 'storage': [],
                    'partitions': [], 'default_partition': None}


def test_storage_candidates_and_tilde(cluster):
    """Without a path: /<name>/<user>, /project/<name>,
    /<name> - first that exists wins (one shell round trip for all).
    A '~' path counts as existing without a check."""
    cluster.reply(r'^for d in', out='/project/grp\n/grp\n')
    res = hpc.storage([{'name': 'grp'}, {'name': 'home', 'path': '~/work'}])
    assert res == [{'name': 'grp', 'path': '/project/grp', 'exists': True},
                   {'name': 'home', 'path': '~/work', 'exists': True}]
    (cmd,) = cluster.cmds
    assert '~/work' not in cmd and "/grp/alice" in cmd and cmd.endswith('; done; true')


def test_storage_with_only_tilde_paths_runs_nothing(cluster):
    """Nothing to check on the cluster -> no command at all."""
    assert hpc.storage([{'name': 'h', 'path': '~'}]) == [{'name': 'h', 'path': '~', 'exists': True}]
    assert hpc.storage([]) == []
    assert cluster.cmds == []


# ------------------------------------------------------- queue_ahead (jobs ahead of me + ETA)
#
# queue_ahead(partition, cpus) answers "what would a job submitted now wait
# behind?" for one partition: counts (PENDING = ahead, RUNNING), the time
# allocated to them (squeue's time limit / time left) and an ETA from
# simulate_queue, using the partition's cores from sinfo. Times are UPPER
# bounds: every job is assumed to use its whole time limit.

H = 3600


def test_slurm_duration_formats():
    """squeue prints D-HH:MM:SS / HH:MM:SS; sbatch also accepts MM, MM:SS,
    D-HH and D-HH:MM. UNLIMITED / INFINITE / N/A / junk -> None."""
    d = hpc.slurm_duration
    assert d('04:00:00') == 4 * H and d('1-02:03:04') == 86400 + 2 * H + 3 * 60 + 4
    assert d('30:00') == 1800 and d('45') == 45 * 60 and d('2-12') == 2 * 86400 + 12 * H
    assert d('1-06:30') == 86400 + 6 * H + 30 * 60 and d(' 00:00:10 ') == 10
    for bad in ('UNLIMITED', 'INFINITE', 'N/A', 'NOT_SET', '', None, 'x:y', '1-'):
        assert d(bad) is None


def test_simulate_queue_new_job_fits_now():
    """Free cores at once -> starts in 0 s; done = when the last running job ends."""
    sim = hpc.simulate_queue(100, running=[(2 * H, 40), (5 * H, 20)], pending=[], my_cpus=30)
    assert sim == {'start_s': 0, 'done_s': 5 * H}


def test_simulate_queue_waits_for_running_jobs_to_free_cores():
    """100 cores; two running jobs hold 45 each until +1 h and +3 h (10 free).
    5 cores fit now; 20 need the first release (+1 h); 60 need both (+3 h)."""
    running = [(1 * H, 45), (3 * H, 45)]
    assert hpc.simulate_queue(100, running, [], my_cpus=5)['start_s'] == 0
    assert hpc.simulate_queue(100, running, [], my_cpus=20)['start_s'] == 1 * H
    assert hpc.simulate_queue(100, running, [], my_cpus=60)['start_s'] == 3 * H
    assert hpc.simulate_queue(100, running, [], my_cpus=100)['start_s'] == 3 * H


def test_simulate_queue_pending_jobs_start_in_order_and_hold_their_limit():
    """Full partition (100 cores) until +2 h. Ahead: A (100 cores, 4 h), B (100
    cores, 1 h). A starts +2 h, ends +6 h; B starts +6 h, ends +7 h; the new
    job (10 cores) starts after B at +7 h (strict order, no backfill)."""
    sim = hpc.simulate_queue(100, running=[(2 * H, 100)], pending=[(4 * H, 100), (1 * H, 100)], my_cpus=10)
    assert sim == {'start_s': 7 * H, 'done_s': 7 * H}


def test_simulate_queue_small_pending_jobs_share_the_partition():
    """100 cores, a 20-core job running for 3 h. Ahead: 40 cores for 1 h and 40
    cores for 2 h - both start at once (100 busy). The new 10-core job waits
    for the first of them to end (+1 h); everything is done at +3 h."""
    sim = hpc.simulate_queue(100, running=[(3 * H, 20)], pending=[(1 * H, 40), (2 * H, 40)], my_cpus=10)
    assert sim == {'start_s': 1 * H, 'done_s': 3 * H}


def test_simulate_queue_edge_cases():
    """Unknown capacity -> no start estimate (done only when nobody waits); a
    job wider than the partition is capped to it; cores held by a job with no
    end (UNLIMITED) are never freed (start None); a pending job with no limit
    is assumed as long as the longest known one."""
    assert hpc.simulate_queue(None, [(H, 8)], [], 4) == {'start_s': None, 'done_s': H}
    assert hpc.simulate_queue(None, [(H, 8)], [(H, 8)], 4) == {'start_s': None, 'done_s': None}
    assert hpc.simulate_queue(64, [], [], my_cpus=500)['start_s'] == 0
    assert hpc.simulate_queue(64, [(None, 64)], [], my_cpus=4)['start_s'] is None
    sim = hpc.simulate_queue(10, [], [(None, 10), (2 * H, 10)], my_cpus=10)  # None -> 2 h (longest known)
    assert sim['start_s'] == 4 * H


def test_queue_ahead_counts_times_and_eta(cluster):
    """One squeue (this partition only, one line per job, -r: array tasks count
    each, priority order) plus one sinfo for the cores. Running: 8 cores (1 h
    left of 4 h) and 64 cores (3 h left of 4 h). Waiting: 16 cores / 2 h, then
    8 cores / 30 min. sinfo: 100 cores of which 10 are down -> capacity 90, 18
    free: the 16-core job starts now; the 8-core one at +1 h (when the running
    8 cores free up) and ends +1.5 h; my 8 cores then start at +1.5 h."""
    cluster.reply(r'^squeue ', out='RUNNING|8|04:00:00|01:00:00\nRUNNING|64|04:00:00|03:00:00\n'
                                   'PENDING|16|02:00:00|2:00:00\nPENDING|8|00:30:00|30:00\nCOMPLETING|1|1:00|0:10\n\n')
    cluster.reply(r'^sinfo ', out='72/18/10/100\n')
    res = hpc.queue_ahead('gpu', cpus=8)
    assert cluster.cmds == ['squeue -h -r -p gpu --sort=-p -o "%T|%C|%l|%L"', 'sinfo -h -p gpu -o "%C"']
    assert (res['partition'], res['ahead'], res['running'], res['cpus'], res['capacity_cpus']) == ('gpu', 2, 2, 8, 90)
    assert res['ahead_limit_total_s'] == 2 * H + 1800 and res['ahead_limit_max_s'] == 2 * H
    assert res['running_left_max_s'] == 3 * H
    assert res['start_eta_s'] == 90 * 60
    assert res['done_eta_s'] == 3 * H
    assert res['unlimited'] is False and isinstance(res['checked_at'], float)
    assert [j['state'] for j in res['jobs']] == ['RUNNING', 'RUNNING', 'PENDING', 'PENDING']  # COMPLETING ignored
    assert res['jobs'][0] == {'state': 'RUNNING', 'cpus': 8, 'limit_s': 4 * H, 'left_s': H}
    assert res['jobs'][2] == {'state': 'PENDING', 'cpus': 16, 'limit_s': 2 * H, 'left_s': None}


def test_queue_ahead_without_sinfo_and_with_unlimited_jobs(cluster):
    """sinfo failing (or unreadable) leaves the counts and allocated times but no
    start estimate; UNLIMITED time limits are flagged, not counted as time."""
    cluster.reply(r'^squeue ', out='RUNNING|4|UNLIMITED|INFINITE\nPENDING|4|UNLIMITED|UNLIMITED\nPENDING|4|01:00:00|1:00:00\n')
    cluster.reply(r'^sinfo ', rc=1, err='sinfo: error')
    res = hpc.queue_ahead('main')
    assert (res['ahead'], res['running'], res['cpus']) == (2, 1, 1)
    assert res['capacity_cpus'] is None and res['start_eta_s'] is None and res['done_eta_s'] is None
    assert res['unlimited'] is True and res['ahead_limit_total_s'] == H and res['running_left_max_s'] == 0


def test_queue_ahead_a_running_job_without_time_left_uses_its_limit(cluster):
    """Time left N/A -> the whole limit is the safe bound (partition of 4 cores, all busy)."""
    cluster.reply(r'^squeue ', out='RUNNING|4|02:00:00|N/A\n')
    cluster.reply(r'^sinfo ', out='4/0/0/4\n')
    res = hpc.queue_ahead('main', cpus=4)
    assert res['running_left_max_s'] == 2 * H and res['start_eta_s'] == 2 * H


def test_queue_ahead_empty_queue(cluster):
    """Nobody ahead: start at once, nothing to wait for."""
    cluster.reply(r'^sinfo ', out='0/64/0/64\n')
    res = hpc.queue_ahead('main', cpus=8)
    assert (res['ahead'], res['running'], res['start_eta_s'], res['done_eta_s']) == (0, 0, 0, 0)


def test_queue_ahead_sums_the_sinfo_lines(cluster):
    """sinfo prints one line per node group of the partition: capacities add up."""
    cluster.reply(r'^sinfo ', out='10/30/0/40\n5/15/4/24\n')
    assert hpc.queue_ahead('main')['capacity_cpus'] == 40 + 20


def test_queue_ahead_rejects_unsafe_partition_names_before_running_anything(cluster):
    """The name goes into a shell command: only letters, digits, _ . - (up to
    64 chars) are accepted; nothing is sent otherwise."""
    for bad in ['', '  ', 'a b', 'main;rm -rf ~', '$(id)', 'x' * 65, 'a\nb']:
        with pytest.raises(hpc.HpcError, match='Invalid partition'):
            hpc.queue_ahead(bad)
    assert cluster.cmds == []
    hpc.queue_ahead('  main.q-1_x  ')  # surrounding blanks are trimmed
    assert cluster.cmds[0] == 'squeue -h -r -p main.q-1_x --sort=-p -o "%T|%C|%l|%L"'


def test_queue_ahead_reports_squeue_failures(cluster):
    """A non-zero squeue exit raises HpcError with squeue's own message (stderr first)."""
    cluster.reply(r'^squeue ', rc=1, err='squeue: error: Invalid partition name specified\n')
    with pytest.raises(hpc.HpcError, match='Invalid partition name specified'):
        hpc.queue_ahead('nope')
    cluster.replies.clear()
    cluster.reply(r'^squeue ', rc=2)
    with pytest.raises(hpc.HpcError, match='exit 2'):
        hpc.queue_ahead('nope')


def test_queue_ahead_caps_the_job_list_and_floors_cpus(cluster):
    """At most MAX_QUEUE_JOBS rows go to the page (the counts stay exact); cpus < 1 means 1."""
    cluster.reply(r'^squeue ', out='PENDING|1|01:00:00|1:00:00\n' * 350)
    res = hpc.queue_ahead('main', cpus=0)
    assert res['ahead'] == 350 and len(res['jobs']) == hpc.MAX_QUEUE_JOBS and res['cpus'] == 1


def test_queue_ahead_needs_a_login():
    """Without a login (fresh session) it says so, like the other cluster calls."""
    with pytest.raises(hpc.HpcError, match='Not connected'):
        hpc.queue_ahead('main')


def test_parse_account_usage_counts_jobs_per_user():
    """squeue rows (now) count running and pending jobs per user; sacct rows
    (the last days) count jobs per user; busiest first; accounts matched
    without case, other accounts and broken rows ignored."""
    out = ('NOW=grp_a|alice|RUNNING\nNOW=grp_a|bob|PENDING\nNOW=GRP_A|bob|RUNNING\nNOW=grp_a|bob|PENDING\n'
           'NOW=other|zed|RUNNING\nNOW=grp_a|\nWEEK=grp_a|alice|COMPLETED\nWEEK=grp_a|bob|FAILED\n'
           'WEEK=grp_a|bob|CANCELLED by 123\nWEEK=grp_a|bob|RUNNING\nWEEK=grp_b|carol|COMPLETED\nDONE=1\n')
    use = hpc.parse_account_usage(out, ['grp_a', 'grp_b'])
    assert use['grp_a']['now'] == [{'user': 'bob', 'running': 1, 'pending': 2}, {'user': 'alice', 'running': 1, 'pending': 0}]
    assert use['grp_a']['now_jobs'] == 4
    assert use['grp_a']['recent'] == [{'user': 'bob', 'jobs': 3}, {'user': 'alice', 'jobs': 1}]
    assert use['grp_a']['recent_jobs'] == 4
    assert use['grp_b'] == {'now': [], 'recent': [{'user': 'carol', 'jobs': 1}], 'now_jobs': 0, 'recent_jobs': 1}


def test_account_usage_asks_squeue_and_sacct_once_for_all_accounts(cluster):
    cluster.reply(r'squeue', out='NOW=grp_a|alice|RUNNING\nWEEK=grp_b|bob|COMPLETED\n')
    use = hpc.account_usage(['grp_a', 'grp_b'])
    assert use['days'] == 7
    assert use['accounts']['grp_a']['now'] == [{'user': 'alice', 'running': 1, 'pending': 0}]
    assert use['accounts']['grp_b']['recent'] == [{'user': 'bob', 'jobs': 1}]
    assert len(cluster.cmds) == 1 and "-A grp_a,grp_b" in cluster.cmds[0] and 'sacct' in cluster.cmds[0]
    with pytest.raises(hpc.HpcError, match='Invalid account'):
        hpc.account_usage(['grp_a; rm -rf ~'])
    assert hpc.account_usage([]) == {'days': 7, 'accounts': {}}


# ---------------------------------------------------------------- one query per host, refreshes coalesced

def _live(n_running, n_gone):
    for i in range(n_running):
        _job(id=f'r{i}', state='RUNNING', slurm_id=str(100 + i), auto_fetch=False)
    for i in range(n_gone):
        _job(id=f'g{i}', state='RUNNING', slurm_id=str(200 + i), auto_fetch=False)


def test_one_squeue_and_one_sacct_answer_for_every_live_job_of_a_host(cluster):
    """Ten live jobs, three of which left the queue: two commands (it used to be one squeue per job plus one or two
    sacct per finished job, 13 to 16 commands)."""
    _live(7, 3)
    cluster.reply(r'^squeue', out=''.join(f'{100 + i}|RUNNING|1:0{i}\n' for i in range(7)))
    cluster.reply(r'^sacct', out='200|COMPLETED|1:00|2026-10-05T09:00:00|2026-10-05T09:00:10\n'
                                 '201|FAILED|0:10|2026-10-05T09:00:00|2026-10-05T09:01:00\n'
                                 '202|TIMEOUT|9:00|2026-10-05T09:00:00|2026-10-05T09:00:00\n')
    jobs = {j['id']: j for j in hpc.refresh()}
    assert cluster.cmds == ['squeue -h -j 100,101,102,103,104,105,106,200,201,202 -o "%i|%T|%M"',
                            'sacct -n -X -P -j 200,201,202 -o JobID,State,Elapsed,Submit,Start']
    assert [jobs[f'r{i}']['elapsed'] for i in range(7)] == [f'1:0{i}' for i in range(7)]
    assert [(jobs[f'g{i}']['state'], jobs[f'g{i}']['wait_s']) for i in range(3)] == [
        ('COMPLETED', 10), ('FAILED', 60), ('TIMEOUT', 0)]


def test_a_job_sacct_does_not_know_is_unknown_and_the_others_settle(cluster, monkeypatch):
    _no_download(monkeypatch)
    _live(0, 2)
    cluster.reply(r'^sacct', out='200|CANCELLED|0:01||\n')
    jobs = {j['id']: j for j in hpc.refresh()}
    assert jobs['g0']['state'] == 'CANCELLED' and jobs['g0']['finished_at']
    _assert_state_unknown(jobs['g1'], 'RUNNING')


def test_if_slurm_refuses_a_list_with_a_job_it_no_longer_knows_each_job_is_asked_alone(cluster):
    """A single job that left the queue is "Invalid job id"; should squeue refuse a whole list for one such job, the
    jobs are asked about one by one instead, so the live ones are not taken for finished."""
    _live(1, 1)

    def squeue(cmd):
        if ',' in cmd or '200' in cmd:
            return 1, '', 'slurm_load_jobs error: Invalid job id specified'
        return 0, '100|RUNNING|5:00\n', ''
    cluster.replies.append((r'^squeue', squeue))
    cluster.reply(r'^sacct', out='200|COMPLETED|1:00||\n')
    jobs = {j['id']: j for j in hpc.refresh()}
    assert (jobs['r0']['state'], jobs['r0']['elapsed'], jobs['g0']['state']) == ('RUNNING', '5:00', 'COMPLETED')
    assert [c.split(' -o')[0] for c in cluster.cmds] == ['squeue -h -j 100,200', 'squeue -h -j 100',
                                                         'squeue -h -j 200', 'sacct -n -X -P -j 200']


def test_job_ids_are_quoted_in_the_commands(cluster):
    _job(id='a', state='RUNNING', slurm_id='7;touch x')
    hpc.refresh()
    assert cluster.cmds[0] == 'squeue -h -j ' + "'7;touch x'" + ' -o "%i|%T|%M"'


def test_refreshes_asked_for_together_cost_at_most_two_rounds(cluster):
    """While one refresh asks the cluster, four more are asked for (the poller, the page, the assistant): the first of
    them runs once it may, since the cluster may have changed after the running one began, and the other three take
    its result."""
    _live(2, 0)
    inside, release = threading.Event(), threading.Event()

    def slow_squeue(cmd):
        inside.set()
        release.wait(5)
        return 0, '100|RUNNING|1:00\n101|RUNNING|1:00\n', ''
    cluster.replies.append((r'^squeue', slow_squeue))
    first = threading.Thread(target=hpc.refresh)
    first.start()
    assert inside.wait(5)
    waiting = [threading.Thread(target=hpc.refresh) for _ in range(4)]
    [t.start() for t in waiting]
    time.sleep(0.1)
    release.set()
    [t.join(5) for t in (first, *waiting)]
    assert len(cluster.cmds) == 2


def test_a_refresh_asked_for_after_another_ended_asks_the_cluster_again(cluster):
    """No reuse of an earlier result: a Refresh after a Cancel shows the cluster after the Cancel."""
    _live(1, 0)
    cluster.reply(r'^squeue', out='100|RUNNING|1:00\n')
    hpc.refresh()
    hpc.refresh()
    assert len(cluster.cmds) == 2


def test_a_job_squeue_still_lists_as_completed_is_finished_and_fetched(cluster, monkeypatch):
    """squeue keeps a job for a few minutes after it ended (MinJobAge) as COMPLETED: that is not a live state, so it goes
    the sacct way (finished_at set, the automatic download started) instead of being stored as COMPLETED and skipped."""
    fetched = []
    monkeypatch.setattr(hpc, 'fetch', lambda jid: fetched.append(jid))
    _job(id='a', state='RUNNING', slurm_id='55')
    cluster.reply(r'squeue', out='55|COMPLETED|00:10:00')
    cluster.reply(r'sacct', out='55|COMPLETED|00:10:00||')
    (job,) = hpc.refresh()
    assert job['state'] == 'COMPLETED' and job['finished_at']
    assert fetched == ['a']


def test_a_download_is_claimed_once_and_a_stale_one_can_start_again(cluster):
    """The poller and the page's Refresh may both see a job finish: only one download starts. One marked running with
    no worker behind it (the server restarted) is stale: it may start again, and Stop clears it."""
    _job(id='d', state='COMPLETED', slurm_id='9', fetch={'state': 'running', 'done_bytes': 3})
    hpc._fetch_events.pop('d', None)
    assert hpc.claim_fetch('d') is True  # stale: no worker
    hpc._update('d', fetch={'state': 'running', 'done_bytes': 0})
    assert hpc.claim_fetch('d') is False  # a live one now
    hpc._fetch_events.pop('d', None)
    assert hpc.cancel_fetch('d')['fetch']['state'] == 'cancelled'


def test_a_second_claim_in_the_gap_before_the_state_is_running_is_refused(cluster):
    """The fetch state becomes 'running' only after the claim: a second refresh in that gap must not claim it too, or two
    workers would write into one folder. A claim whose worker never started is released."""
    _job(id='g', state='COMPLETED', slurm_id='9')
    hpc._fetch_events.pop('g', None)
    try:
        assert hpc.claim_fetch('g') is True
        assert hpc.get_job('g').get('fetch') is None  # still not marked running
        assert hpc.claim_fetch('g') is False
    finally:
        hpc._fetch_events.pop('g', None)
