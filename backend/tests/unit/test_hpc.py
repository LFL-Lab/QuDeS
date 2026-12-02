"""HPC pieces that don't need a real cluster: the Slurm script, path
handling, the local-only guard, and the login-prompt relay."""
import threading

import pytest

from backend.api.hpc import _is_local
from backend.services import hpc


def test_slurm_script_defaults_and_options():
    s = hpc.slurm_script({'cpus': 8, 'mem': '32G'}, 'chip v1.aedt')
    assert s.startswith('#!/bin/bash\n')
    assert '#SBATCH --job-name="chip v1"' in s
    assert '#SBATCH --output=slurm-%j.out' in s
    # Only what was asked for.
    assert '#SBATCH --cpus-per-task=8' in s and '#SBATCH --mem=32G' in s
    assert not any(f'#SBATCH {f}' in s for f in ('--nodes', '--ntasks', '--mem-per-cpu'))
    assert 'list="$AEDT_MACHINES"' in s
    assert "-batchsolve 'chip v1.aedt'" in s  # quoted for the shell
    s = hpc.slurm_script({'partition': 'gpu', 'account': 'alice', 'cpus': 32, 'mem': '128G', 'time': '1-00:00:00',
                          'nodes': '', 'ntasks': None,
                          'extra_sbatch': '--exclusive\n#SBATCH --constraint=avx2',
                          'setup': 'module purge\nmodule load ansys/2025R2',
                          'solve_target': 'Q3D:Nominal:Setup1'}, 'chip.aedt')
    for line in ('#SBATCH --partition=gpu', '#SBATCH --account=alice', '#SBATCH --cpus-per-task=32',
                 '#SBATCH --mem=128G', '#SBATCH --time=1-00:00:00', '#SBATCH --exclusive',
                 '#SBATCH --constraint=avx2', 'module load ansys/2025R2'):
        assert line in s
    assert '-batchsolve Q3D:Nominal:Setup1 chip.aedt' in s
    # module lines come after the #SBATCH header
    assert s.index('module purge') > s.index('#SBATCH --output')


@pytest.mark.parametrize('name, written', [
    ('a#b', '"a#b"'),
    ('a"b', r'"a\"b"'),
    ('a\\b', r'"a\\b"'),
    ("a'b", '"a\'b"'),
    ('plain_name-1.x', 'plain_name-1.x'),
])
def test_slurm_job_name_is_quoted_only_when_it_needs_to_be(name, written):
    s = hpc.slurm_script({'job_name': name, 'cpus': 1, 'mem': '1G'}, 'chip.aedt')
    assert f'#SBATCH --job-name={written}\n' in s


def test_remote_path_expansion():
    assert hpc._expand('~/aedt_runs', '/home/u') == '/home/u/aedt_runs'
    assert hpc._expand('', '/home/u') == '/home/u/aedt_runs'
    assert hpc._expand('scratch/x', '/home/u') == '/home/u/scratch/x'
    assert hpc._expand('/scratch/u', '/home/u') == '/scratch/u'
    for bad in ('C:/Program Files/Git/project/x', 'D:\\runs', 'runs\\a'):
        with pytest.raises(hpc.HpcError, match='Windows path'):
            hpc._expand(bad, '/home/u')


def test_local_only_guard():
    assert _is_local('127.0.0.1', None)
    assert _is_local('127.0.0.1', '::1')
    assert _is_local('127.0.0.1', '::ffff:127.0.0.1')
    assert not _is_local('127.0.0.1', '192.168.1.20')  # through the Vite proxy from the LAN
    assert not _is_local('127.0.0.1', '127.0.0.1, 192.168.1.20')  # spoofed header + real LAN client
    assert not _is_local('192.168.1.20', '127.0.0.1')  # straight at the backend
    assert not _is_local(None, None)


def test_local_only_guard_in_a_codespace_skips_only_the_forwarded_hops(monkeypatch):
    """In a Codespace the port forwarding adds its own hops; the client itself must still be loopback."""
    monkeypatch.setenv('QUDES_CODESPACES', '1')
    monkeypatch.setenv('CODESPACE_NAME', 'example-space')
    assert _is_local('127.0.0.1', '203.0.113.7, 10.0.0.4')
    assert not _is_local('192.168.1.20', None)
    assert not _is_local(None, '127.0.0.1')


def test_local_only_guard_outside_a_codespace_checks_the_hops(monkeypatch):
    """Without both QUDES_CODESPACES=1 and a Codespace name, and with QUDES_LAN=1, every hop still counts."""
    monkeypatch.setenv('QUDES_LAN', '1')
    monkeypatch.setenv('CODESPACE_NAME', 'example-space')
    monkeypatch.delenv('QUDES_CODESPACES', raising=False)
    assert not _is_local('127.0.0.1', '203.0.113.7')
    monkeypatch.setenv('QUDES_CODESPACES', '1')
    monkeypatch.delenv('CODESPACE_NAME', raising=False)
    assert not _is_local('127.0.0.1', '203.0.113.7')


def test_login_prompt_relay_and_cancel():
    s = hpc.Session()
    events = []
    s.add_listener(events.append)
    out = {}

    def ask():
        out['answers'] = s._ask('Unknown host', 'Host key', [('Passphrase: ', False), ('Continue connecting (yes/no)? ', True)])

    t = threading.Thread(target=ask)
    t.start()
    for _ in range(100):
        if any(e['type'] == 'prompt' for e in events):
            break
        threading.Event().wait(0.01)
    prompt = next(e for e in events if e['type'] == 'prompt')
    assert [p['echo'] for p in prompt['prompts']] == [False, True]
    s.answer(['secret', 'yes'])
    t.join(2)
    assert out['answers'] == ['secret', 'yes']
    assert 'secret' not in str(events)  # answers are never echoed back as events

    def ask_and_cancel():
        try:
            s._ask('x', '', [('p', True)])
        except hpc.HpcError as exc:
            out['err'] = exc

    t = threading.Thread(target=ask_and_cancel)
    t.start()
    threading.Event().wait(0.05)
    s.answer(cancel=True)
    t.join(2)
    assert isinstance(out.get('err'), hpc.HpcError)


def test_jobs_require_a_connection(tmp_path, monkeypatch):
    aedt = tmp_path / 'p.aedt'
    aedt.write_text('x', encoding='utf-8')
    with pytest.raises(hpc.HpcError, match='Not connected'):
        hpc.submit(str(aedt), '~/runs', {'cpus': 8, 'mem': '32G'})
    (tmp_path / 'p.aedt.lock').write_text('', encoding='utf-8')
    with pytest.raises(hpc.HpcError, match='open in AEDT'):
        hpc.submit(str(aedt), '~/runs', {'cpus': 8, 'mem': '32G'})


class _FakeTransport:
    """Keyboard-interactive: a password prompt."""

    def __init__(self, good='pw', rounds=None):
        self.good, self.ok, self.seen = good, False, []
        self.rounds = rounds or [[('Password: ', False)]]

    def auth_none(self, user):
        import paramiko
        raise paramiko.BadAuthenticationType('no', ['keyboard-interactive'])

    def auth_interactive(self, user, handler):
        answers = [handler('', '', r) for r in self.rounds]
        self.seen.append(answers)
        if answers[0] != [self.good]:
            return ['keyboard-interactive']
        self.ok = True
        return []

    def is_authenticated(self):
        return self.ok


def test_password_from_the_page_answers_the_password_prompt():
    s = hpc.Session()
    events = []
    s.add_listener(events.append)
    s._password = 'pw'
    t = _FakeTransport()
    s._authenticate(t, 'u', None)
    assert t.ok and t.seen == [[['pw']]]
    assert not [e for e in events if e['type'] == 'prompt']
    assert 'pw' not in str(events) and s._password is None


def test_wrong_password_is_not_asked_again():
    s = hpc.Session()
    s._password = 'bad'
    t = _FakeTransport(rounds=[[('Password: ', False)]])
    with pytest.raises(hpc.HpcError, match='Password not accepted'):
        s._authenticate(t, 'u', None)


def test_storage_is_resolved_on_the_cluster(monkeypatch):
    s = hpc.Session()
    monkeypatch.setattr(hpc, '_sessions', {'hpc.example': s})  # a login of its own, not the global one
    monkeypatch.setattr(s, 'user', 'alice')
    monkeypatch.setattr(s, '_require', lambda: None)
    ran = {}

    def fake(cmd, timeout=30):
        ran['cmd'] = cmd
        return '/home/alice\n/project/grp_1\n'

    monkeypatch.setattr(s, 'run_quiet', fake)
    res = hpc.storage([{'name': 'home'}, {'name': 'grp_1'}, {'name': 'nope'}, {'name': 'mine', 'path': '/data/{user}'}])
    assert res == [{'name': 'home', 'path': '/home/alice', 'exists': True},
                   {'name': 'grp_1', 'path': '/project/grp_1', 'exists': True},
                   {'name': 'nope', 'path': '/nope/alice', 'exists': False},
                   {'name': 'mine', 'path': '/data/alice', 'exists': False}]


def test_site_config_file_and_fallback(tmp_path, monkeypatch):
    from backend.services import site_config

    f = tmp_path / 'site.json'
    f.write_text('{"hpc": {"host": "h.example", "storage": ["a", {"name": "b", "path": "/b/{user}"}], '
                 '"partitions": [{"name": "p1", "purpose": "x"}, "p2"], "default_partition": "p2"}}')
    monkeypatch.setenv('ANSYS_SIM_SITE_CONFIG', str(f))
    h = site_config.hpc()
    assert h['host'] == 'h.example' and h['port'] == 22 and h['default_subfolder'] == 'aedt_runs'
    assert h['storage'] == [{'name': 'a'}, {'name': 'b', 'path': '/b/{user}'}]
    assert h['partitions'] == [{'name': 'p1', 'purpose': 'x'}, {'name': 'p2', 'purpose': ''}]
    assert h['default_partition'] == 'p2'
    # The committed example has only placeholders.
    import json
    ex = json.loads((site_config.ROOT / 'config' / 'site.example.json').read_text())
    assert all(h.endswith('example.edu') for h in [ex['hpc']['host'], *(c['host'] for c in ex['hpc'].get('clusters') or [])] if h)


class _Attr:
    def __init__(self, name, mode, size=0):
        self.filename, self.st_mode, self.st_size, self.st_mtime = name, mode, size, 1.0


class _FakeSftp:
    def __init__(self):
        self.made = []

    def normalize(self, p):
        return '/home/alice' if p == '.' else p.rstrip('/') or '/'

    def listdir_attr(self, p):
        import stat as st
        if p == '/nope':
            raise OSError(2, 'No such file')
        return [_Attr('runs', st.S_IFDIR), _Attr('b.aedt', st.S_IFREG, 10), _Attr('.hidden', st.S_IFDIR),
                _Attr('A', st.S_IFDIR)]

    def mkdir(self, p):
        self.made.append(p)

    def close(self):
        pass


def test_remote_listdir_and_mkdir(monkeypatch):
    fake = _FakeSftp()
    monkeypatch.setattr(hpc.session, 'sftp', lambda: fake)
    r = hpc.listdir('/scratch/alice')
    assert r['path'] == '/scratch/alice' and r['parent'] == '/scratch'
    assert [(e['name'], e['dir']) for e in r['entries']] == [('A', True), ('runs', True), ('b.aedt', False)]
    assert hpc.listdir('')['path'] == '/home/alice'  # blank: home
    with pytest.raises(hpc.HpcError, match='Cannot open /nope'):
        hpc.listdir('/nope')
    assert hpc.mkdir('/scratch/alice', 'new') == '/scratch/alice/new' and fake.made == ['/scratch/alice/new']
    with pytest.raises(hpc.HpcError):
        hpc.mkdir('/scratch/alice', 'a/b')


def test_user_info_from_the_cluster():
    out = ('HOME=/home/alice\nSCRATCH=/scratch/alice\nSCRATCH=/scratch2/alice\nDEFACCT=grp_2\n'
           'ACCT=grp_1\nPROJ=grp_1=/project/grp_1\nACCT=grp_2\nPROJ=grp_2=/project/grp_2\nACCT=grp_3\n')
    info = hpc.parse_user_info(out)
    assert info['accounts'] == ['grp_2', 'grp_1', 'grp_3'] and info['default_account'] == 'grp_2'
    assert [(x['name'], x['path'], x['kind']) for x in info['storage']] == [
        ('home', '/home/alice', 'home'), ('scratch', '/scratch/alice', 'scratch'),
        ('scratch2', '/scratch2/alice', 'scratch'), ('grp_1', '/project/grp_1', 'project'),
        ('grp_2', '/project/grp_2', 'project')]
    # No Slurm tools: still home; no default account.
    info = hpc.parse_user_info('HOME=/home/bob\n')
    assert info['accounts'] == [] and info['default_account'] is None
    assert info['storage'] == [{'name': 'home', 'path': '/home/bob', 'kind': 'home', 'exists': True}]


def test_user_info_adds_config_extras(monkeypatch):
    s = hpc.session
    monkeypatch.setattr(s, 'user', 'alice')
    monkeypatch.setattr(s, '_require', lambda: None)

    def fake(cmd, timeout=30):
        if cmd is hpc.USER_INFO_SCRIPT:
            return 'HOME=/home/alice\nACCT=g\n'
        return '/data/alice\n'

    monkeypatch.setattr(s, 'run_quiet', fake)
    info = hpc.user_info([{'name': 'data', 'path': '/data/{user}'}, {'name': 'home'}])
    assert [(x['name'], x['kind']) for x in info['storage']] == [('home', 'home'), ('data', 'config')]
    assert info['accounts'] == ['g']


def test_user_info_script_looks_under_the_sites_roots():
    assert hpc.user_info_script(None) is hpc.USER_INFO_SCRIPT
    assert hpc.user_info_script(hpc.DEFAULT_PROBE_ROOTS) is hpc.USER_INFO_SCRIPT
    script = hpc.user_info_script({'scratch': ['/fast', '/tmp*/'], 'project': ['/groups']})
    assert 'for d in /fast/"$USER" /tmp*/"$USER"; do' in script
    assert 'for d in /groups/"$a"; do' in script
    assert '/scratch*' not in script and '/project*' not in script
    with pytest.raises(hpc.HpcError, match='folder root'):
        hpc.user_info_script({'scratch': ['/a; touch x']})
    with pytest.raises(hpc.HpcError, match='folder root'):
        hpc.user_info_script({'project': ['relative']})


def test_slurm_resources_only_when_set_and_checked():
    s = hpc.slurm_script({'nodes': 2, 'ntasks_per_node': 4, 'cpus': '8', 'mem_per_cpu': '4G', 'ntasks': ''}, 'c.aedt')
    for line in ('#SBATCH --nodes=2', '#SBATCH --ntasks-per-node=4', '#SBATCH --cpus-per-task=8',
                 '#SBATCH --mem-per-cpu=4G'):
        assert line in s
    assert '--ntasks=' not in s and '--mem=' not in s
    # The machine list is built from the allocation, before the solve.
    assert s.index('AEDT_MACHINES=$(scontrol show hostnames') < s.index('ansysedt ')
    with pytest.raises(hpc.HpcError, match='not both'):
        hpc.slurm_script({'mem': '32G', 'mem_per_cpu': '4G'}, 'c.aedt')
    with pytest.raises(hpc.HpcError, match='whole number'):
        hpc.slurm_script({'nodes': '1.5'}, 'c.aedt')


@pytest.mark.parametrize('opts, msg', [
    ({}, 'how many cores'),
    ({'cpus': 8}, 'how much memory'),
    ({'mem': '32G'}, 'how many cores'),
    ({'cpus': 8, 'mem': '32 GB'}, 'like 32G'),
    ({'cpus': 8, 'mem': '32G', 'time': '4 hours'}, 'Time limit'),
    ({'ntasks': 10, 'nodes': 2, 'ntasks_per_node': 4, 'mem_per_cpu': '2G'}, 'do not fit'),
    ({'ntasks': 1, 'nodes': 2, 'mem': '8G'}, 'cannot spread'),
    ({'cpus': 0, 'mem': '8G'}, 'whole number'),
])
def test_resource_check_before_the_script(opts, msg):
    assert any(msg in m for m in hpc.check_resources(opts))
    with pytest.raises(hpc.HpcError, match='Fix the job settings'):
        hpc.slurm_script(opts, 'c.aedt')


def test_resource_check_accepts_sensible_settings():
    assert hpc.check_resources({'cpus': 8, 'mem': '32G', 'time': '1-00:00:00'}) == []
    assert hpc.check_resources({'nodes': 2, 'ntasks_per_node': 4, 'cpus': 2, 'mem_per_cpu': '4g', 'time': '90'}) == []


def test_the_partitions_are_read_from_the_cluster():
    # every partition sinfo lists, its default marked *
    info = hpc.parse_user_info('HOME=/home/alice\nPART=main*\nPART=gpu\nPART=debug\nPART=gpu\n')
    assert info['partitions'] == ['main', 'gpu', 'debug'] and info['default_partition'] == 'main'
    # a cluster with group-owned partitions: the partitions of the user's associations (their group's) come first and alone
    info = hpc.parse_user_info('APART=grp_shared\nPART=main*\nPART=grp_shared\nPART=other_shared\n')
    assert info['partitions'] == ['grp_shared'] and info['default_partition'] is None
    assert hpc.parse_user_info('HOME=/h\n')['partitions'] == []
    assert 'sinfo' in hpc.USER_INFO_SCRIPT and 'format=partition' in hpc.USER_INFO_SCRIPT


def test_a_site_with_several_clusters(tmp_path, monkeypatch):
    from backend.services import site_config

    f = tmp_path / 'site.json'
    f.write_text('{"hpc": {"name": "Main", "host": "main.example", "storage": ["a"], "default_setup": ["module load x"],'
                 ' "partitions": ["p1"], "resources": {"title": "Main nodes"},'
                 ' "clusters": [{"name": "Cluster B", "host": "clusterb.example", "port": 2222, "jobs": ["palace", "x"]},'
                 ' {"name": "no host"}]}}')
    monkeypatch.setenv('ANSYS_SIM_SITE_CONFIG', str(f))
    first = site_config.hpc()
    assert first['name'] == 'Main' and first['host'] == 'main.example'
    assert first['clusters'] == [{'name': 'Main', 'host': 'main.example', 'port': 22, 'jobs': ['aedt', 'palace']},
                                 {'name': 'Cluster B', 'host': 'clusterb.example', 'port': 2222, 'jobs': ['palace']}]
    cluster_b = site_config.hpc(' CLUSTERB.example ')
    assert cluster_b['name'] == 'Cluster B' and cluster_b['port'] == 2222 and cluster_b['jobs'] == ['palace']  # not inherited
    # what the clusters share comes from the first (storage, setup); partitions and resources are each one's own
    assert cluster_b['storage'] == [{'name': 'a'}] and cluster_b['default_setup'] == 'module load x'
    assert cluster_b['partitions'] == [] and cluster_b['resources'] is None
    assert site_config.hpc('elsewhere.example')['host'] == 'main.example'  # an unknown host: the first cluster's settings


SCONTROL = (
    'SPART=PartitionName=main AllowGroups=ALL AllowAccounts=ALL AllowQos=ALL Default=YES Hidden=NO State=UP\n'
    'SPART=PartitionName=grp_shared AllowGroups=ALL AllowAccounts=grp_123,grp_456 Default=NO State=UP\n'
    'SPART=PartitionName=other_shared AllowGroups=ALL AllowAccounts=other_789 Default=NO State=UP\n'
    'SPART=PartitionName=group_only AllowGroups=lab_grp,admins AllowAccounts=ALL State=UP\n'
    'SPART=PartitionName=secret AllowGroups=ALL AllowAccounts=ALL Hidden=YES State=UP\n'
    'SPART=PartitionName=denied AllowGroups=ALL AllowAccounts=ALL DenyAccounts=grp_123 State=UP\n'
)


def test_only_the_partitions_open_to_the_user_are_offered():
    out = 'ACCT=grp_123\nGROUPS=alice lab_grp\nPART=main*\nPART=grp_shared\nPART=other_shared\nPART=group_only\n' + SCONTROL
    info = hpc.parse_user_info(out)
    # another group's partition, a hidden one and one that denies the only account are left out
    assert info['partitions'] == ['main', 'grp_shared', 'group_only'] and info['default_partition'] == 'main'
    # not in the group: its group-only partition is not offered either
    assert hpc.parse_user_info(out.replace('GROUPS=alice lab_grp', 'GROUPS=alice'))['partitions'] == ['main', 'grp_shared']
    # associations that name partitions narrow it further
    assert hpc.parse_user_info(out + 'APART=grp_shared\n')['partitions'] == ['grp_shared']
    # no scontrol: sinfo's list
    assert hpc.parse_user_info('PART=main*\nPART=gpu\n')['partitions'] == ['main', 'gpu']


def test_the_nodes_of_a_partition_from_scontrol():
    line = ('NodeName=node-01 Arch=x86_64 CoresPerSocket=32 CPUAlloc=16 CPUEfctv=64 CPUTot=64 CPULoad=5.09 '
            'AvailableFeatures=epyc,a100,ib ActiveFeatures=epyc,a100,ib Gres=gpu:a100:2 '
            'NodeAddr=node-01 OS=Linux 5.14.0-1.el9.x86_64 #1 SMP PREEMPT_DYNAMIC Thu Jan 1 2026 '
            'RealMemory=262144 AllocMem=65536 FreeMem=196608 State=MIXED Partitions=gpu '
            'CfgTRES=cpu=64,mem=262144M,gres/gpu=2 AllocTRES=cpu=16,mem=64G,gres/gpu=1,gres/gpu:a100=1\n'
            'NodeName=node-02 Arch=x86_64 CPUAlloc=0 CPUTot=64 RealMemory=131072 AllocMem=0 Gres=(null) '
            'AvailableFeatures=(null) State=IDLE Partitions=shared,main\n')
    gpu, cpu = hpc.parse_nodes(line)
    assert gpu == {'name': 'node-01', 'partitions': ['gpu'], 'arch': 'x86_64', 'cpus': 64, 'cpus_alloc': 16,
                   'memory_mb': 262144, 'memory_alloc_mb': 65536, 'gpus': [{'type': 'a100', 'count': 2}],
                   'gpus_alloc': 1, 'features': ['epyc', 'a100', 'ib'], 'state': 'MIXED'}
    assert cpu['gpus'] == [] and cpu['features'] == [] and cpu['partitions'] == ['shared', 'main']
    with pytest.raises(hpc.HpcError, match='Invalid partition'):
        hpc.partition_nodes(['bad name; rm'])
    assert hpc.partition_nodes([]) == []


class _MemSftp:
    """An SFTP server in memory: put/get/stat/mkdir/listdir_attr on a dict of remote paths."""

    def __init__(self):
        self.files, self.dirs = {}, {'/', '/home', '/home/alice'}

    def normalize(self, p):
        return '/home/alice' if p == '.' else p

    def stat(self, p):
        import stat as st
        if p in self.dirs:
            return _Attr(p.rsplit('/', 1)[-1], st.S_IFDIR)
        if p in self.files:
            return _Attr(p.rsplit('/', 1)[-1], st.S_IFREG, len(self.files[p]))
        raise OSError(2, 'No such file')

    def mkdir(self, p):
        self.dirs.add(p)

    def put(self, local, remote):
        assert remote.rsplit('/', 1)[0] in self.dirs, f'no folder for {remote}'
        self.files[remote] = open(local, 'rb').read()

    def get(self, remote, local, callback=None):
        open(local, 'wb').write(self.files[remote])
        if callback:  # as paramiko reports progress: bytes so far, total
            callback(len(self.files[remote]), len(self.files[remote]))

    def listdir_attr(self, p):
        import stat as st
        kids = {}
        for path in [*self.files, *self.dirs]:
            if path.startswith(p.rstrip('/') + '/') and path != p:
                name = path[len(p.rstrip('/')) + 1:].split('/')[0]
                full = p.rstrip('/') + '/' + name
                kids[name] = st.S_IFDIR if full in self.dirs else st.S_IFREG
        return [_Attr(n, m) for n, m in sorted(kids.items())]

    def close(self):
        pass


def test_files_put_and_get_a_folder_round_trip(monkeypatch, tmp_path):
    """A local folder goes up (folders made on the way) and comes back the same, an excluded pattern left behind."""
    fake = _MemSftp()
    monkeypatch.setattr(hpc.session, 'sftp', lambda: fake)
    src = tmp_path / 'run'
    (src / 'pass_1').mkdir(parents=True)
    (src / 'pass_1' / 'result.json').write_text('{"C": 1}')
    (src / 'pass_1' / 'mesh.msh').write_bytes(b'x' * 1000)
    (src / 'geo.json').write_text('{}')
    up = hpc.put_files(str(src), '~/sims/run')
    assert up['files'] == 3 and up['remote'] == '/home/alice/sims/run'
    assert '/home/alice/sims/run/pass_1/mesh.msh' in fake.files
    down = hpc.get_files('/home/alice/sims/run', str(tmp_path / 'back'), exclude=['*.msh'])
    assert down['files'] == 2
    assert (tmp_path / 'back' / 'pass_1' / 'result.json').read_text() == '{"C": 1}'
    assert not (tmp_path / 'back' / 'pass_1' / 'mesh.msh').exists()
    one = hpc.get_files('/home/alice/sims/run/geo.json', str(tmp_path / 'g.json'))
    assert one['files'] == 1 and (tmp_path / 'g.json').read_text() == '{}'
    with pytest.raises(hpc.HpcError, match='No such file or folder'):
        hpc.get_files('/home/alice/nope', str(tmp_path / 'x'))
    with pytest.raises(hpc.HpcError, match='No such local'):
        hpc.put_files(str(tmp_path / 'missing'), '/home/alice/x')
