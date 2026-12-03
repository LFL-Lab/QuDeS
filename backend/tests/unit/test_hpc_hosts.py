"""Several clusters logged in at once (services/hpc.py: one Session per host).

- session_for(host) is the login to that host (case and spaces do not matter); `using(host)` makes it the one in use,
  and `session` / current() is it; without a host in use, the connected login (the last connected of several)
- a job's own actions (log, cancel, fetch, ...) run on the host stored in its record, whichever host is in use
- refresh() asks each live job's own host, while that host is logged in
- submit() stamps the host in use on the job, and its upload thread stays on that host
- the poller runs while any host is logged in
- the API: X-QuDeS-Hpc-Host picks the login a request is for; /connect logs in to its own host and leaves another
  host's login as it is; /sessions lists every host
"""
from __future__ import annotations

import time

import pytest
from fastapi.testclient import TestClient

from backend.services import hpc
from backend.tests.unit.test_hpc_jobs import AuthedTransport, FakeCluster, FakeSftp, _job, jobs_file  # noqa: F401


def _login(host, since):
    s = hpc.Session()
    s.transport = AuthedTransport()
    s.host, s.user, s.state, s.since = host, 'alice', 'connected', since
    c = FakeCluster(FakeSftp())
    s.run, s.sftp = c.run, c.sftp
    c.session = s
    return c


@pytest.fixture
def two(monkeypatch, jobs_file):  # noqa: F811
    a, b = _login('cpu.cluster.example', 1.0), _login('gpu.cluster.example', 2.0)
    monkeypatch.setattr(hpc, '_sessions', {'cpu.cluster.example': a.session, 'gpu.cluster.example': b.session})
    return a, b


def test_the_login_in_use_is_the_chosen_hosts_else_the_last_connected(two):
    a, b = two
    assert hpc.session_for(' CPU.Cluster.example ') is a.session
    assert hpc.current() is b.session and hpc.session.host == 'gpu.cluster.example'  # the later login
    with hpc.using('cpu.cluster.example') as s:
        assert s is a.session and hpc.session.host == 'cpu.cluster.example'
    assert hpc.current() is b.session
    b.session.state = 'disconnected'
    assert hpc.current() is a.session  # the one still connected
    assert [x['host'] for x in hpc.statuses()] == ['cpu.cluster.example', 'gpu.cluster.example']


def test_a_jobs_actions_run_on_its_own_host(two):
    a, b = two
    _job(id='d', host='cpu.cluster.example', slurm_id='11')
    _job(id='e', host='gpu.cluster.example', slurm_id='22')
    with hpc.using('gpu.cluster.example'):
        hpc.cancel('d')
        hpc.log('e')
    assert a.cmds == ['scancel 11'] and all('slurm-22' in c for c in b.cmds)


def test_refresh_asks_each_jobs_own_host(two):
    a, b = two
    _job(id='d', host='cpu.cluster.example', slurm_id='11')
    _job(id='e', host='gpu.cluster.example', slurm_id='22')
    _job(id='x', host='elsewhere.edu', slurm_id='33')  # not logged in: left alone
    a.reply(r'squeue', out='11|RUNNING|0:01\n')
    b.reply(r'squeue', out='22|RUNNING|0:02\n')
    jobs = {j['id']: j for j in hpc.refresh()}
    assert a.cmds == ['squeue -h -j 11 -o "%i|%T|%M"'] and b.cmds == ['squeue -h -j 22 -o "%i|%T|%M"']
    assert (jobs['d']['elapsed'], jobs['e']['elapsed'], jobs['x']['state']) == ('0:01', '0:02', 'PENDING')


def test_submit_goes_to_the_host_in_use_and_its_thread_stays_there(two, tmp_path, monkeypatch):
    a, b = two
    seen = []
    monkeypatch.setattr(hpc, '_submit_worker', lambda *args: seen.append(hpc.session.host))
    aedt = tmp_path / 'p.aedt'
    aedt.write_text('x')
    with hpc.using('cpu.cluster.example'):
        job = hpc.submit(str(aedt), '~/runs', {'partition': 'main', 'time': '01:00:00', 'ntasks': 1, 'cpus': 1,
                                               'mem': '4G'}, auto_fetch=False)
    deadline = time.time() + 5
    while not seen and time.time() < deadline:
        time.sleep(0.01)
    assert job['host'] == 'cpu.cluster.example' and seen == ['cpu.cluster.example']


def test_the_poller_runs_while_any_host_is_logged_in(two, monkeypatch):
    a, b = two
    monkeypatch.setattr(hpc, 'POLL_S', 0)
    _job(id='d', host='cpu.cluster.example', slurm_id='11', state='RUNNING')
    calls = []

    def fake_refresh():
        calls.append(1)
        (a if len(calls) == 1 else b).session.transport = None  # one host logs out, then the other

    monkeypatch.setattr(hpc, 'refresh', fake_refresh)
    hpc._Poller()._run()
    assert len(calls) == 2


def test_the_api_picks_the_login_by_header_and_connects_hosts_separately(two, monkeypatch):
    from fastapi import FastAPI

    from backend.api import hpc as api

    a, b = two
    app = FastAPI()
    app.include_router(api.router)
    client = TestClient(app)
    head = {'X-QuDeS-Hpc-Host': 'cpu.cluster.example'}
    assert client.get('/api/hpc/status').json()['host'] == 'gpu.cluster.example'
    assert client.get('/api/hpc/status', headers=head).json()['host'] == 'cpu.cluster.example'
    calls = []
    monkeypatch.setattr(hpc.Session, 'connect', lambda self, *args: calls.append((self, args)))
    client.post('/api/hpc/connect', json={'host': 'new.cluster.edu', 'user': 'alice'})
    (s, args), = calls
    assert s is hpc.session_for('new.cluster.edu') and args[0] == 'new.cluster.edu'
    assert a.session.state == b.session.state == 'connected'  # the other logins stay
    monkeypatch.setattr(hpc.Session, 'disconnect', lambda self: setattr(self, 'state', 'disconnected'))
    client.post('/api/hpc/disconnect', headers=head)
    assert (a.session.state, b.session.state) == ('disconnected', 'connected')
    hosts = [x['host'] for x in client.get('/api/hpc/sessions').json()]
    assert hosts == ['cpu.cluster.example', 'gpu.cluster.example']  # new.cluster.edu: connect was a stand-in (no host)


# ---------------------------------------------------------------- more terminal tabs on one login

class _Chan:
    """A pty channel: what is sent comes back as output; closing it ends its output."""

    def __init__(self):
        import queue
        self.q, self.sent, self.closed, self.size = queue.Queue(), [], False, None

    def get_pty(self, term, width, height):
        self.size = (width, height)

    def invoke_shell(self):
        self.q.put(b'$ ')

    def recv(self, n):
        return self.q.get(timeout=5)

    def send(self, data):
        self.sent.append(data)
        self.q.put(data)

    def resize_pty(self, width, height):
        self.size = (width, height)

    def close(self):
        self.closed = True
        self.q.put(b'')


class _Transport(AuthedTransport):
    def __init__(self):
        self.chans = []

    def open_session(self):
        self.chans.append(_Chan())
        return self.chans[-1]


def _wait(cond):
    deadline = time.time() + 5
    while not cond() and time.time() < deadline:
        time.sleep(0.01)
    assert cond()


def test_each_terminal_tab_has_its_own_shell_on_the_same_login():
    s = hpc.Session()
    s.transport, s.host, s.state = _Transport(), 'cpu.cluster.example', 'connected'
    events = []
    s.add_listener(events.append)
    a = s.open_shell('t1')
    assert s.open_shell('t1') is a and len(s.transport.chans) == 1  # asked again: the same shell
    b = s.open_shell('t2')
    assert s.status()['shells'] == ['t1', 't2'] and events[-1]['shells'] == ['t1', 't2']  # the page hears of each
    out = []
    b.add_listener(out.append)
    b.send('ls\n')
    _wait(lambda: any('ls' in e['data'] for e in out))
    assert s.transport.chans[0].sent == []  # the other tab's shell got nothing
    a.resize(100, 40)
    assert s.transport.chans[0].size == (100, 40)
    s.close_shell('t1')
    assert s.transport.chans[0].closed and s.status()['shells'] == ['t2']
    s.transport.chans[1].close()  # the shell exits (logout): its tab is gone
    _wait(lambda: s.status()['shells'] == [])
    assert '[shell closed]' in b.scrollback.decode()


def test_a_tab_shell_needs_the_login_and_goes_with_it():
    s = hpc.Session()
    with pytest.raises(hpc.HpcError, match='Not connected'):
        s.open_shell('t1')
    s.transport, s.state = _Transport(), 'connected'
    s.open_shell('t1')
    chan = s.transport.chans[0]
    s.disconnect()
    assert chan.closed and s.shells == {}


def test_the_terminal_socket_with_a_shell_id_is_that_tabs_shell(two, monkeypatch):
    from fastapi import FastAPI

    from backend.api import hpc as api

    a, _b = two
    a.session.transport = _Transport()
    app = FastAPI()
    app.include_router(api.router)
    client = TestClient(app)
    with client.websocket_connect('/api/hpc/terminal?host=cpu.cluster.example&shell=t9') as ws:
        assert ws.receive_json() == {'type': 'output', 'data': '$ '}
        ws.send_json({'type': 'input', 'data': 'pwd\n'})
        assert ws.receive_json()['data'] == 'pwd\n'
    assert list(a.session.shells) == ['t9']  # the tab's shell stays when its socket closes (page reload)
    assert client.delete('/api/hpc/shells/t9', headers={'X-QuDeS-Hpc-Host': 'cpu.cluster.example'}).json()['shells'] == []


# ---------------------------------------------------------------- the cluster's limit of channels on one login

class _Full(_Transport):
    """A login whose server refuses `refusals` channels (sshd MaxSessions reached), then opens them again."""

    def __init__(self, refusals):
        super().__init__()
        self.refusals = refusals

    def open_session(self):
        import paramiko
        if self.refusals:
            self.refusals -= 1
            raise paramiko.ChannelException(2, 'Connect failed')
        chan = super().open_session()
        out = [b'ok']
        chan.exec_command = lambda cmd: chan.q.put(b'')
        chan.recv_ready = lambda: bool(out)
        chan.recv = lambda n: out.pop()
        chan.recv_stderr_ready = lambda: False
        chan.exit_status_ready = lambda: True
        chan.eof_received = True
        chan.recv_exit_status = lambda: 0
        chan.settimeout = lambda t: None
        return chan


def test_a_refused_channel_is_asked_for_again_then_reported_plainly(monkeypatch):
    monkeypatch.setattr(hpc, 'CHANNEL_RETRY_S', (0, 0))
    s = hpc.Session()
    s.host, s.state, s.transport = 'gpu.cluster.example', 'connected', _Full(refusals=2)
    assert s.run('squeue')[:2] == (0, 'ok')  # refused twice, the third try got one
    s.transport = _Full(refusals=3)
    with pytest.raises(hpc.HpcError, match='gpu.cluster.example refused another SSH channel.*Close a terminal tab'):
        s.run('sinfo')
    s.transport = _Full(refusals=3)
    with pytest.raises(hpc.HpcError, match='refused another SSH channel'):
        s.open_shell('t1')
    assert s.shells == {}


def test_the_apps_own_commands_use_at_most_a_few_channels_at_once(monkeypatch):
    import threading
    s = hpc.Session()
    s.host, s.state = 'gpu.cluster.example', 'connected'
    gate, inside, peak, lock = threading.Event(), [0], [0], threading.Lock()

    class _T(AuthedTransport):
        def open_session(self):
            with lock:
                inside[0] += 1
                peak[0] = max(peak[0], inside[0])
            gate.wait(5)
            raise RuntimeError('stop')  # the channel itself is not needed here

    s.transport = _T()

    def one():
        try:
            s.run('squeue')
        except RuntimeError:
            with lock:
                inside[0] -= 1

    threads = [threading.Thread(target=one) for _ in range(8)]
    [t.start() for t in threads]
    _wait(lambda: inside[0] == hpc.EXEC_CHANNELS)
    time.sleep(0.1)
    assert peak[0] == hpc.EXEC_CHANNELS
    gate.set()
    [t.join(5) for t in threads]
    assert peak[0] == hpc.EXEC_CHANNELS


def test_a_login_holds_at_most_a_few_more_shells(monkeypatch):
    monkeypatch.setattr(hpc, 'MAX_SHELLS', 2)
    s = hpc.Session()
    s.transport, s.host, s.state = _Transport(), 'gpu.cluster.example', 'connected'
    s.open_shell('a')
    s.open_shell('b')
    assert s.open_shell('a') is s.shells['a']  # one already open is just returned
    with pytest.raises(hpc.HpcError, match=r'already has 2 more shells open on this login \(a, b\).*Close one'):
        s.open_shell('c')
    assert len(s.transport.chans) == 2  # no channel was asked for
    s.close_shell('a')
    s.open_shell('c')
    assert list(s.shells) == ['b', 'c']


def test_a_refused_tab_socket_shows_why_and_closes_with_4409(two, monkeypatch):
    from fastapi import FastAPI
    from starlette.websockets import WebSocketDisconnect

    from backend.api import hpc as api

    a, _b = two
    a.session.transport = _Transport()
    monkeypatch.setattr(hpc, 'MAX_SHELLS', 0)
    app = FastAPI()
    app.include_router(api.router)
    with TestClient(app).websocket_connect('/api/hpc/terminal?host=cpu.cluster.example&shell=t1') as ws:
        assert 'more shells open on this login' in ws.receive_json()['data']
        with pytest.raises(WebSocketDisconnect) as closed:
            ws.receive_json()
    assert closed.value.code == 4409


def test_closing_a_shell_without_a_host_finds_the_login_that_has_it(two):
    from fastapi import FastAPI

    from backend.api import hpc as api

    a, b = two
    a.session.transport = _Transport()
    a.session.open_shell('q1')  # on the CPU cluster; the default login (no header) is the GPU one, the last connected
    app = FastAPI()
    app.include_router(api.router)
    client = TestClient(app)
    r = client.delete('/api/hpc/shells/q1')
    assert r.status_code == 200 and r.json()['host'] == 'cpu.cluster.example' and a.session.shells == {}
    assert client.delete('/api/hpc/shells/q1').status_code == 404  # nobody has it: said so, not a silent 200


def test_run_goes_to_the_named_cluster_in_a_login_shell_and_keeps_the_last_lines(two):
    """POST /api/hpc/run (the assistant's hpc_run): the header's host runs it, wrapped in bash -lc; each stream keeps its
    last `lines` lines and says so; a dropped login is a 400 the model can read."""
    from fastapi import FastAPI

    from backend.api import hpc as api

    a, b = two
    a.replies.append((r'squeue', (0, '\n'.join(f'job{i}' for i in range(10)), '')))
    app = FastAPI()
    app.include_router(api.router)
    client = TestClient(app)
    r = client.post('/api/hpc/run', json={'command': "squeue -u alice -o '%i'", 'lines': 3},
                    headers={'X-QuDeS-Hpc-Host': 'cpu.cluster.example'})
    assert r.status_code == 200
    body = r.json()
    assert body['host'] == 'cpu.cluster.example' and body['exit_code'] == 0
    assert body['stdout'] == 'job7\njob8\njob9' and 'truncated' in body
    assert a.cmds == ["bash -lc 'squeue -u alice -o '\"'\"'%i'\"'\"''"] and b.cmds == []
    r = client.post('/api/hpc/run', json={'command': 'hostname'})  # no header: the last connected (the GPU cluster)
    assert r.json()['host'] == 'gpu.cluster.example' and b.cmds == ["bash -lc hostname"]
    b.replies.append((r'hostname', hpc.HpcError('The connection to gpu.cluster.example dropped')))
    r = client.post('/api/hpc/run', json={'command': 'hostname'})
    assert r.status_code == 400 and 'dropped' in r.json()['detail']
    assert client.post('/api/hpc/run', json={'command': 'x', 'timeout_s': 3600}).status_code == 422
