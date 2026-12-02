"""More /api/hpc routes through FastAPI's TestClient: the accounts' usage, the partitions' nodes, the file transfers and
stopping a running download.

The rules these routes follow:
- every route answers only this computer; a request forwarded from a LAN address is refused with 403;
- GET /api/hpc/account-usage?accounts=a,b asks the cluster once (squeue for the jobs now, sacct for the last days) and
  answers {'days', 'accounts': {name: {'now', 'recent', 'now_jobs', 'recent_jobs'}}}; blank names are dropped, a name
  that is not a plain Slurm account name is refused with 400 before anything runs, and a login is needed even for an
  empty list;
- GET /api/hpc/nodes?partitions=a,b reads the partitions' nodes (sinfo, then scontrol show node) and answers
  {'nodes': [...]}; no partition answers an empty list without asking the cluster; a bad partition name, a command
  that fails and a missing login are 400;
- POST /api/hpc/files/put {local, remote} uploads a local file or folder over SFTP (remote folders made as needed, '~'
  is the home folder) and answers {'files', 'bytes', 'remote'}; a missing local path, a Windows path as the remote
  folder, a failed upload and a missing login are 400; an empty or relative local path and an empty remote path are
  refused (422 or 400) before SFTP is opened, since '' and '.' mean the backend's own folder;
- POST /api/hpc/files/get {remote, local, exclude} downloads a remote file or folder and answers
  {'files', 'bytes', 'local'}; names matching `exclude` and names that are not plain file names here are left out; a
  missing remote path, a failed download and a missing login are 400; an empty or relative local destination and an
  empty remote path are refused (422 or 400) before SFTP is opened;
- POST /api/hpc/jobs/{id}/fetch/cancel stops the job's running download (its worker is told to stop) and answers the
  job; a download marked running that no process runs (the app restarted) is marked 'cancelled'; no running
  download or an unknown job is 400;
- a request body that does not match the route's model is 422.

The cluster is faked: the login in use (hpc.current) is a Session whose commands go to a recorder and whose SFTP client
is an in-memory file system. No SSH connection is made.
"""
from __future__ import annotations

import stat as st
import threading

import pytest

from backend.services import hpc

LAN = {'X-Forwarded-For': '192.168.1.50'}
HOME = '/home/alice'


class _Authed:
    def is_authenticated(self):
        return True


class _Attr:
    def __init__(self, name, mode, size=0):
        self.filename, self.st_mode, self.st_size, self.st_mtime = name, mode, size, 0


class MemSftp:
    """An SFTP server in memory: remote paths to bytes, and the set of remote folders."""

    def __init__(self):
        self.files: dict[str, bytes] = {}
        self.dirs = {'/', '/home', HOME}
        self.closed = 0
        self.fail_put = self.fail_get = None

    def normalize(self, p):
        return HOME if p == '.' else p

    def stat(self, p):
        if p in self.dirs:
            return _Attr(p.rsplit('/', 1)[-1], st.S_IFDIR)
        if p in self.files:
            return _Attr(p.rsplit('/', 1)[-1], st.S_IFREG, len(self.files[p]))
        raise OSError(2, 'No such file')

    def mkdir(self, p):
        self.dirs.add(p)

    def put(self, local, remote):
        if self.fail_put:
            raise self.fail_put
        assert remote.rsplit('/', 1)[0] in self.dirs, f'no folder for {remote}'
        with open(local, 'rb') as f:
            self.files[remote] = f.read()

    def get(self, remote, local, callback=None):
        if self.fail_get:
            raise self.fail_get
        with open(local, 'wb') as f:
            f.write(self.files[remote])
        if callback:  # as paramiko reports progress: bytes so far, total
            callback(len(self.files[remote]), len(self.files[remote]))

    def listdir_attr(self, p):
        kids = {}
        base = p.rstrip('/')
        for path in [*self.files, *self.dirs]:
            if path.startswith(base + '/') and path != p:
                name = path[len(base) + 1:].split('/')[0]
                kids[name] = st.S_IFDIR if f'{base}/{name}' in self.dirs else st.S_IFREG
        return [_Attr(n, m) for n, m in sorted(kids.items())]

    def close(self):
        self.closed += 1


class Cluster:
    """The cluster's side of the login: every command is recorded; a reply is chosen by a substring of the command."""

    def __init__(self):
        self.cmds: list[str] = []
        self.replies: list[tuple[str, object]] = []
        self.sftp = MemSftp()

    def reply(self, needle, rc=0, out='', err='', exc=None):
        self.replies.append((needle, exc or (rc, out, err)))

    def run(self, cmd, timeout=60):
        self.cmds.append(cmd)
        for needle, answer in self.replies:
            if needle in cmd:
                if isinstance(answer, Exception):
                    raise answer
                return answer
        return 0, '', ''


@pytest.fixture
def cluster(monkeypatch):
    """A logged-in login to a fake cluster, as the login in use."""
    c = Cluster()
    s = hpc.Session()
    s.transport = _Authed()
    s.host, s.user, s.state = 'hpc.example', 'alice', 'connected'
    s.run = c.run
    s.sftp = lambda: c.sftp
    monkeypatch.setattr(hpc, 'current', lambda: s)
    return c


@pytest.fixture
def logged_out(monkeypatch):
    """A login that has not connected (no SSH transport)."""
    s = hpc.Session()
    monkeypatch.setattr(hpc, 'current', lambda: s)
    return s


@pytest.mark.parametrize('method, url, body', [
    ('get', '/api/hpc/account-usage?accounts=grp_a', None),
    ('get', '/api/hpc/nodes?partitions=main', None),
    ('post', '/api/hpc/files/put', {'local': '.', 'remote': '~/x'}),
    ('post', '/api/hpc/files/get', {'remote': '~/x', 'local': '.'}),
    ('post', '/api/hpc/jobs/j1/fetch/cancel', None),
])
def test_these_routes_refuse_a_lan_client_before_the_cluster_is_asked(client, cluster, method, url, body):
    kw = {'headers': LAN}
    if body is not None:
        kw['json'] = body
    res = getattr(client, method)(url, **kw)
    assert res.status_code == 403 and 'this computer' in res.json()['detail']
    assert cluster.cmds == []


# ---------------------------------------------------------------- account usage

def test_account_usage_reads_every_account_in_one_round_trip(client, cluster):
    cluster.reply('squeue', out='NOW=grp_a|alice|RUNNING\nNOW=grp_a|bob|PENDING\nNOW=grp_a|bob|PENDING\n'
                                'WEEK=grp_b|carol|COMPLETED\nWEEK=grp_b|carol|FAILED\nDONE=1\n')
    res = client.get('/api/hpc/account-usage', params={'accounts': 'grp_a,grp_b'})
    assert res.status_code == 200
    body = res.json()
    assert body['days'] == hpc.USAGE_DAYS
    assert body['accounts']['grp_a'] == {'now': [{'user': 'bob', 'running': 0, 'pending': 2},
                                                 {'user': 'alice', 'running': 1, 'pending': 0}],
                                         'recent': [], 'now_jobs': 3, 'recent_jobs': 0}
    assert body['accounts']['grp_b'] == {'now': [], 'recent': [{'user': 'carol', 'jobs': 2}], 'now_jobs': 0,
                                         'recent_jobs': 2}
    assert len(cluster.cmds) == 1
    assert '-A grp_a,grp_b' in cluster.cmds[0] and 'sacct' in cluster.cmds[0]


def test_account_usage_drops_blank_names_and_trims_the_rest(client, cluster):
    res = client.get('/api/hpc/account-usage', params={'accounts': ' grp_a , ,'})
    assert res.status_code == 200 and list(res.json()['accounts']) == ['grp_a']
    assert '-A grp_a ' in cluster.cmds[0]


def test_account_usage_without_accounts_asks_nothing(client, cluster):
    assert client.get('/api/hpc/account-usage').json() == {'days': hpc.USAGE_DAYS, 'accounts': {}}
    assert client.get('/api/hpc/account-usage', params={'accounts': ''}).json()['accounts'] == {}
    assert cluster.cmds == []


@pytest.mark.parametrize('name', ['grp_a; rm -rf ~', 'grp a', '$(id)', 'x' * 65])
def test_account_usage_refuses_a_name_that_is_not_an_account_before_running_anything(client, cluster, name):
    res = client.get('/api/hpc/account-usage', params={'accounts': f'grp_a,{name}'})
    assert res.status_code == 400 and res.json()['detail'].startswith('Invalid account name')
    assert cluster.cmds == []


def test_account_usage_of_a_failed_command_shows_no_jobs(client, cluster):
    """The script ends in `true`, so a failure means the cluster refused it: the accounts are listed with no jobs."""
    cluster.reply('squeue', rc=1, out='NOW=grp_a|alice|RUNNING\n')
    res = client.get('/api/hpc/account-usage', params={'accounts': 'grp_a'})
    assert res.status_code == 200
    assert res.json()['accounts']['grp_a'] == {'now': [], 'recent': [], 'now_jobs': 0, 'recent_jobs': 0}


def test_account_usage_when_the_cluster_does_not_answer_is_400(client, cluster):
    cluster.reply('squeue', exc=hpc.HpcError('hpc.example did not answer within 60 s (squeue).'))
    res = client.get('/api/hpc/account-usage', params={'accounts': 'grp_a'})
    assert res.status_code == 400 and 'did not answer' in res.json()['detail']


def test_account_usage_needs_a_login_even_for_no_accounts(client, logged_out):
    for params in ({'accounts': 'grp_a'}, {}):
        res = client.get('/api/hpc/account-usage', params=params)
        assert res.status_code == 400 and 'Not connected' in res.json()['detail']


# ---------------------------------------------------------------- nodes

NODES = ('NodeName=g01 Arch=x86_64 CPUAlloc=16 CPUTot=48 RealMemory=384000 AllocMem=196608 Gres=gpu:a100:2 '
         'AvailableFeatures=epyc,a100 State=MIXED Partitions=gpu AllocTRES=cpu=16,mem=192G,gres/gpu=1\n'
         'NodeName=c01 Arch=x86_64 CPUAlloc=0 CPUTot=64 RealMemory=256000 AllocMem=0 Gres=(null) '
         'AvailableFeatures=(null) State=IDLE Partitions=cpu,debug\n')


def test_nodes_describes_each_node_of_the_partitions(client, cluster):
    cluster.reply('scontrol', out=NODES)
    res = client.get('/api/hpc/nodes', params={'partitions': 'cpu,gpu'})
    assert res.status_code == 200
    gpu, cpu = res.json()['nodes']
    assert gpu == {'name': 'g01', 'partitions': ['gpu'], 'arch': 'x86_64', 'cpus': 48, 'cpus_alloc': 16,
                   'memory_mb': 384000, 'memory_alloc_mb': 196608, 'gpus': [{'type': 'a100', 'count': 2}],
                   'gpus_alloc': 1, 'features': ['epyc', 'a100'], 'state': 'MIXED'}
    assert cpu['name'] == 'c01' and cpu['gpus'] == [] and cpu['features'] == [] and cpu['partitions'] == ['cpu', 'debug']
    assert len(cluster.cmds) == 1 and "sinfo -h -N -p cpu,gpu" in cluster.cmds[0]


def test_nodes_without_partitions_is_an_empty_list_and_asks_nothing(client, cluster):
    assert client.get('/api/hpc/nodes').json() == {'nodes': []}
    assert client.get('/api/hpc/nodes', params={'partitions': ' , '}).json() == {'nodes': []}
    assert cluster.cmds == []


def test_nodes_of_partitions_without_nodes_is_an_empty_list(client, cluster):
    """sinfo names no node: scontrol is not run and nothing is printed."""
    assert client.get('/api/hpc/nodes', params={'partitions': 'empty'}).json() == {'nodes': []}


@pytest.mark.parametrize('name', ['main;reboot', 'a b', '$(id)'])
def test_nodes_refuses_a_bad_partition_name_before_running_anything(client, cluster, name):
    res = client.get('/api/hpc/nodes', params={'partitions': f'main,{name}'})
    assert res.status_code == 400 and res.json()['detail'].startswith('Invalid partition name')
    assert cluster.cmds == []


def test_nodes_when_the_command_fails_is_400_with_what_the_cluster_said(client, cluster):
    cluster.reply('scontrol', rc=1, err='slurm_load_node error: Invalid node name specified\n')
    res = client.get('/api/hpc/nodes', params={'partitions': 'main'})
    assert res.status_code == 400 and res.json()['detail'] == 'slurm_load_node error: Invalid node name specified'


def test_nodes_when_the_command_fails_silently_is_400_with_its_exit_code(client, cluster):
    cluster.reply('scontrol', rc=2)
    res = client.get('/api/hpc/nodes', params={'partitions': 'main'})
    assert res.status_code == 400 and res.json()['detail'] == 'scontrol failed (exit 2).'


def test_nodes_needs_a_login(client, logged_out):
    res = client.get('/api/hpc/nodes', params={'partitions': 'main'})
    assert res.status_code == 400 and 'Not connected' in res.json()['detail']


# ---------------------------------------------------------------- upload

def test_put_uploads_a_folder_with_everything_in_it(client, cluster, tmp_path):
    src = tmp_path / 'run'
    (src / 'pass_1').mkdir(parents=True)
    (src / 'pass_1' / 'result.json').write_text('{"C": 1}')
    (src / 'geo.json').write_text('{}')
    res = client.post('/api/hpc/files/put', json={'local': str(src), 'remote': '~/sims/run'})
    assert res.status_code == 200
    assert res.json() == {'files': 2, 'bytes': 10, 'remote': f'{HOME}/sims/run'}
    assert cluster.sftp.files == {f'{HOME}/sims/run/geo.json': b'{}', f'{HOME}/sims/run/pass_1/result.json': b'{"C": 1}'}
    assert cluster.sftp.closed == 1


def test_put_uploads_one_file_to_the_remote_path(client, cluster, tmp_path):
    f = tmp_path / 'job.sh'
    f.write_bytes(b'#!/bin/bash\n')
    res = client.post('/api/hpc/files/put', json={'local': str(f), 'remote': '/scratch/alice/job.sh'})
    assert res.json() == {'files': 1, 'bytes': 12, 'remote': '/scratch/alice/job.sh'}
    assert cluster.sftp.files['/scratch/alice/job.sh'] == b'#!/bin/bash\n' and '/scratch/alice' in cluster.sftp.dirs


def test_put_of_a_relative_remote_path_goes_in_the_home_folder(client, cluster, tmp_path):
    f = tmp_path / 'a.txt'
    f.write_text('a')
    assert client.post('/api/hpc/files/put', json={'local': str(f), 'remote': 'in/a.txt'}).json()['remote'] == f'{HOME}/in/a.txt'


def test_put_of_an_empty_folder_uploads_nothing(client, cluster, tmp_path):
    (tmp_path / 'empty').mkdir()
    res = client.post('/api/hpc/files/put', json={'local': str(tmp_path / 'empty'), 'remote': '~/e'})
    assert res.json() == {'files': 0, 'bytes': 0, 'remote': f'{HOME}/e'}


def test_put_of_a_missing_local_path_is_400_and_opens_no_sftp(client, cluster, tmp_path):
    res = client.post('/api/hpc/files/put', json={'local': str(tmp_path / 'missing'), 'remote': '~/x'})
    assert res.status_code == 400 and res.json()['detail'].startswith('No such local file or folder')
    assert cluster.sftp.closed == 0


@pytest.mark.parametrize('remote', ['C:/Program Files/Git/work/x', 'D:\\runs', 'runs\\a'])
def test_put_to_a_windows_path_is_400(client, cluster, tmp_path, remote):
    """A shell such as Git Bash may rewrite a cluster path into a Windows one: refused, never put in the home folder."""
    f = tmp_path / 'a.txt'
    f.write_text('a')
    res = client.post('/api/hpc/files/put', json={'local': str(f), 'remote': remote})
    assert res.status_code == 400 and 'Windows path' in res.json()['detail']
    assert cluster.sftp.files == {} and cluster.sftp.closed == 1


def test_put_that_the_cluster_refuses_is_400(client, cluster, tmp_path):
    f = tmp_path / 'a.txt'
    f.write_text('a')
    cluster.sftp.fail_put = PermissionError(13, 'Permission denied')
    res = client.post('/api/hpc/files/put', json={'local': str(f), 'remote': '/root/a.txt'})
    assert res.status_code == 400 and res.json()['detail'] == 'Upload to /root/a.txt failed: Permission denied'
    assert cluster.sftp.closed == 1


def test_put_releases_the_transfer_lock_after_a_failure(client, cluster, tmp_path):
    f = tmp_path / 'a.txt'
    f.write_text('a')
    cluster.sftp.fail_put = OSError('broken pipe')
    assert client.post('/api/hpc/files/put', json={'local': str(f), 'remote': '~/a.txt'}).status_code == 400
    cluster.sftp.fail_put = None
    assert client.post('/api/hpc/files/put', json={'local': str(f), 'remote': '~/a.txt'}).status_code == 200
    assert not hpc._transfer_lock.locked()


def test_put_needs_a_login(client, logged_out, tmp_path):
    res = client.post('/api/hpc/files/put', json={'local': str(tmp_path), 'remote': '~/x'})
    assert res.status_code == 400 and 'Not connected' in res.json()['detail']


@pytest.mark.parametrize('body', [{}, {'local': 'a'}, {'remote': 'b'}, {'local': None, 'remote': 'b'}])
def test_put_without_both_paths_is_422(client, cluster, body):
    assert client.post('/api/hpc/files/put', json=body).status_code == 422


@pytest.mark.parametrize('local', ['', '   ', '.', 'user_data', 'sub/a.txt', 'C:a.txt'])
def test_put_of_an_empty_or_relative_local_path_is_refused_and_opens_no_sftp(client, cluster, local):
    """A blank or relative path resolves against the backend's working directory, the app folder: an empty string would
    upload all of it and hold the transfer lock for every other session."""
    res = client.post('/api/hpc/files/put', json={'local': local, 'remote': '~/x'})
    assert 400 <= res.status_code < 500
    assert cluster.sftp.files == {} and cluster.sftp.closed == 0 and not hpc._transfer_lock.locked()


@pytest.mark.parametrize('remote', ['', '  '])
def test_put_to_an_empty_remote_path_is_refused_and_opens_no_sftp(client, cluster, tmp_path, remote):
    f = tmp_path / 'a.txt'
    f.write_text('a')
    res = client.post('/api/hpc/files/put', json={'local': str(f), 'remote': remote})
    assert 400 <= res.status_code < 500
    assert cluster.sftp.files == {} and cluster.sftp.closed == 0


def test_put_of_an_absolute_file_path_still_uploads(client, cluster, tmp_path):
    f = tmp_path / 'a.txt'
    f.write_text('abc')
    assert f.is_absolute()
    res = client.post('/api/hpc/files/put', json={'local': str(f), 'remote': '~/a.txt'})
    assert res.status_code == 200 and res.json() == {'files': 1, 'bytes': 3, 'remote': f'{HOME}/a.txt'}
    assert cluster.sftp.files == {f'{HOME}/a.txt': b'abc'}


def test_put_of_a_blank_or_relative_local_path_says_what_is_wrong(client, cluster):
    res = client.post('/api/hpc/files/put', json={'local': '  ', 'remote': '~/x'})
    assert res.status_code == 400 and 'absolute path' in res.json()['detail']
    res = client.post('/api/hpc/files/put', json={'local': 'user_data', 'remote': '~/x'})
    assert res.status_code == 400 and "not 'user_data'" in res.json()['detail']


# ---------------------------------------------------------------- download

def _remote_run(sftp):
    sftp.dirs |= {f'{HOME}/run', f'{HOME}/run/pass_1'}
    sftp.files.update({f'{HOME}/run/geo.json': b'{}', f'{HOME}/run/pass_1/result.json': b'{"C": 1}',
                       f'{HOME}/run/pass_1/mesh.msh': b'x' * 100})


def test_get_downloads_a_folder_leaving_out_the_excluded_names(client, cluster, tmp_path):
    _remote_run(cluster.sftp)
    out = tmp_path / 'back'
    res = client.post('/api/hpc/files/get', json={'remote': '~/run', 'local': str(out), 'exclude': ['*.msh']})
    assert res.status_code == 200
    assert res.json() == {'files': 2, 'bytes': 10, 'local': str(out)}
    assert (out / 'pass_1' / 'result.json').read_text() == '{"C": 1}' and (out / 'geo.json').read_text() == '{}'
    assert not (out / 'pass_1' / 'mesh.msh').exists()
    assert cluster.sftp.closed == 1


def test_get_without_exclude_downloads_everything(client, cluster, tmp_path):
    _remote_run(cluster.sftp)
    res = client.post('/api/hpc/files/get', json={'remote': f'{HOME}/run', 'local': str(tmp_path / 'all')})
    assert res.json()['files'] == 3 and (tmp_path / 'all' / 'pass_1' / 'mesh.msh').stat().st_size == 100


def test_get_of_one_file_saves_it_under_the_local_name(client, cluster, tmp_path):
    _remote_run(cluster.sftp)
    res = client.post('/api/hpc/files/get', json={'remote': '~/run/geo.json', 'local': str(tmp_path / 'g.json')})
    assert res.json() == {'files': 1, 'bytes': 2, 'local': str(tmp_path / 'g.json')}
    assert (tmp_path / 'g.json').read_text() == '{}'


def test_get_of_one_file_into_an_existing_folder_keeps_its_name(client, cluster, tmp_path):
    _remote_run(cluster.sftp)
    (tmp_path / 'dest').mkdir()
    res = client.post('/api/hpc/files/get', json={'remote': '~/run/geo.json', 'local': str(tmp_path / 'dest')})
    assert res.status_code == 200 and (tmp_path / 'dest' / 'geo.json').read_text() == '{}'


@pytest.mark.parametrize('bad', ['a\\..\\..\\evil.txt', 'c:evil.txt'])
def test_get_skips_names_that_are_not_plain_file_names_here(client, cluster, tmp_path, bad):
    """A Linux file name may hold a backslash or a colon, which Windows reads as a folder or a drive."""
    _remote_run(cluster.sftp)
    cluster.sftp.files[f'{HOME}/run/{bad}'] = b'nope'
    out = tmp_path / 'deep' / 'back'
    res = client.post('/api/hpc/files/get', json={'remote': '~/run', 'local': str(out)})
    assert res.json()['files'] == 3
    assert not (tmp_path / 'evil.txt').exists() and not (out / 'evil.txt').exists()
    assert sorted(p.name for p in out.rglob('*') if p.is_file()) == ['geo.json', 'mesh.msh', 'result.json']


def test_get_of_a_missing_remote_path_is_400(client, cluster, tmp_path):
    res = client.post('/api/hpc/files/get', json={'remote': '~/nope', 'local': str(tmp_path / 'x')})
    assert res.status_code == 400 and res.json()['detail'] == f'No such file or folder on the cluster: {HOME}/nope'
    assert not (tmp_path / 'x').exists() and cluster.sftp.closed == 1


def test_get_that_fails_on_the_way_is_400(client, cluster, tmp_path):
    _remote_run(cluster.sftp)
    cluster.sftp.fail_get = OSError(5, 'Input/output error')
    res = client.post('/api/hpc/files/get', json={'remote': '~/run', 'local': str(tmp_path / 'x')})
    assert res.status_code == 400 and res.json()['detail'] == 'Download of ~/run failed: Input/output error'
    assert not hpc._transfer_lock.locked()


def test_get_from_a_windows_path_is_400(client, cluster, tmp_path):
    res = client.post('/api/hpc/files/get', json={'remote': 'C:/Program Files/Git/home/x', 'local': str(tmp_path)})
    assert res.status_code == 400 and 'Windows path' in res.json()['detail']


def test_get_needs_a_login(client, logged_out, tmp_path):
    res = client.post('/api/hpc/files/get', json={'remote': '~/run', 'local': str(tmp_path / 'x')})
    assert res.status_code == 400 and 'Not connected' in res.json()['detail']


@pytest.mark.parametrize('body', [{}, {'remote': 'a'}, {'local': 'b'}, {'remote': 'a', 'local': 'b', 'exclude': '*.msh'}])
def test_get_without_both_paths_or_with_a_bad_exclude_is_422(client, cluster, body):
    assert client.post('/api/hpc/files/get', json=body).status_code == 422


@pytest.mark.parametrize('local', ['', '   ', '.', 'back', 'C:back'])
def test_get_to_an_empty_or_relative_local_path_is_refused_and_opens_no_sftp(client, cluster, local):
    """A blank or relative destination would write into the backend's working directory, the app folder."""
    _remote_run(cluster.sftp)
    res = client.post('/api/hpc/files/get', json={'remote': '~/run', 'local': local})
    assert 400 <= res.status_code < 500
    assert cluster.sftp.closed == 0 and not hpc._transfer_lock.locked()


@pytest.mark.parametrize('remote', ['', '  '])
def test_get_of_an_empty_remote_path_is_refused_and_opens_no_sftp(client, cluster, tmp_path, remote):
    """A blank remote path would mean the whole home folder."""
    res = client.post('/api/hpc/files/get', json={'remote': remote, 'local': str(tmp_path / 'x')})
    assert 400 <= res.status_code < 500
    assert cluster.sftp.closed == 0 and not (tmp_path / 'x').exists()


# ---------------------------------------------------------------- stopping a download

@pytest.fixture
def jobs(tmp_path, monkeypatch):
    """The job store in tmp and no download running; store(**job) adds a job."""
    monkeypatch.setattr(hpc, 'JOBS_FILE', tmp_path / 'state' / 'jobs.json')
    monkeypatch.setattr(hpc, '_fetch_events', {})

    def store(**kw):
        job = {'id': 'j1', 'name': 'chip', 'host': 'hpc.example', 'state': 'COMPLETED', 'fetch': None, **kw}
        hpc._save_jobs([job, *hpc._load_jobs()])
        return job
    return store


def test_cancel_fetch_tells_the_running_download_to_stop(client, jobs):
    jobs(fetch={'state': 'running', 'done_bytes': 10, 'total_bytes': 100})
    event = hpc._fetch_events['j1'] = threading.Event()
    res = client.post('/api/hpc/jobs/j1/fetch/cancel')
    assert res.status_code == 200
    assert res.json()['fetch'] == {'state': 'running', 'done_bytes': 10, 'total_bytes': 100,
                                   'message': 'Stopping the download'}
    assert event.is_set()
    assert hpc.get_job('j1')['fetch']['message'] == 'Stopping the download'


def test_cancel_fetch_of_a_download_the_restart_ended_marks_it_canceled(client, jobs):
    jobs(fetch={'state': 'running', 'done_bytes': 10})
    res = client.post('/api/hpc/jobs/j1/fetch/cancel')
    assert res.status_code == 200
    assert res.json()['fetch'] == {'state': 'running', 'done_bytes': 10} | {
        'state': 'cancelled', 'message': 'The download stopped when the app restarted'}


@pytest.mark.parametrize('fetch', [None, {'state': 'done'}, {'state': 'cancelled'}, {'state': 'error', 'message': 'x'}])
def test_cancel_fetch_without_a_running_download_is_400_and_changes_nothing(client, jobs, fetch):
    jobs(fetch=fetch)
    res = client.post('/api/hpc/jobs/j1/fetch/cancel')
    assert res.status_code == 400 and res.json()['detail'] == 'No download is running for this job.'
    assert hpc.get_job('j1')['fetch'] == fetch


def test_cancel_fetch_of_an_unknown_job_is_400(client, jobs):
    jobs()
    res = client.post('/api/hpc/jobs/other/fetch/cancel')
    assert res.status_code == 400 and res.json()['detail'] == 'Unknown HPC job other.'
