"""/api/hpc/* through FastAPI's TestClient, with the HPC service faked.

Every endpoint is behind ``local_only``: the backend may listen on the LAN,
and an authenticated cluster shell must not be reachable from another
computer. TestClient's client host is 'testclient' (treated as local), so
the "remote" cases send an X-Forwarded-For header, like the Vite proxy
does for a LAN browser.

The endpoints are thin: they call services/hpc.py (or site_config /
aedt_file / file_dialog) and turn HpcError / ValueError into 400. So the
service functions are monkeypatched to record calls, and each test pins
the argument mapping and error mapping. hpc.session is replaced by a fresh
Session per test, so the app's real session is never touched.
"""
from __future__ import annotations

import json
import time

import pytest
from starlette.websockets import WebSocketDisconnect

from backend.api import hpc as hpc_api
from backend.services import aedt_file, file_dialog, hpc, local_guard, site_config

LAN = {'X-Forwarded-For': '192.168.1.50'}


@pytest.fixture
def session(monkeypatch):
    s = hpc.Session()
    monkeypatch.setattr(hpc, 'current', lambda: s)  # the login in use (hpc.session)
    return s


@pytest.fixture
def site(tmp_path, monkeypatch):
    """A site config in tmp via $ANSYS_SIM_SITE_CONFIG (the real
    config/site.json is never read)."""
    f = tmp_path / 'site.json'

    def put(data):
        f.write_text(data if isinstance(data, str) else json.dumps(data), encoding='utf-8')
        return f

    monkeypatch.setenv('ANSYS_SIM_SITE_CONFIG', str(f))
    put({'hpc': {'host': 'hpc.example', 'port': 2222, 'storage': [{'name': 'data', 'path': '/data/{user}'}]}})
    return put


def recorder(monkeypatch, target, name, result=None, exc=None):
    """Replace target.name with a function recording its args."""
    calls = []

    def fake(*a, **k):
        calls.append((a, k))
        if exc:
            raise exc
        return result

    monkeypatch.setattr(target, name, fake)
    return calls


# ---------------------------------------------------------------- local-only guard

ENDPOINTS = [
    ('get', '/api/hpc/status', None), ('post', '/api/hpc/connect', {'host': 'h', 'user': 'u'}),
    ('post', '/api/hpc/pick-aedt', {}), ('get', '/api/hpc/aedt-setups?path=x', None),
    ('get', '/api/hpc/config', None), ('get', '/api/hpc/user-info', None), ('get', '/api/hpc/queue?partition=main', None),
    ('get', '/api/hpc/ls', None),
    ('post', '/api/hpc/mkdir', {'parent': '/', 'name': 'x'}), ('post', '/api/hpc/disconnect', None),
    ('post', '/api/hpc/script', {'aedt_name': 'a.aedt'}), ('get', '/api/hpc/jobs', None),
    ('post', '/api/hpc/jobs', {'aedt_path': 'a.aedt'}), ('post', '/api/hpc/jobs/j/cancel', None),
    ('post', '/api/hpc/jobs/j/fetch', None), ('get', '/api/hpc/jobs/j/fetch-info', None),
    ('post', '/api/hpc/pick-folder', {}),
    ('post', '/api/hpc/jobs/j/resweep', {'design': 'D', 'setup': 'S', 'sweep': {}}), ('get', '/api/hpc/jobs/j/memory', None), ('post', '/api/hpc/jobs/j/rerun', {}), ('get', '/api/hpc/jobs/j/log', None),
    ('delete', '/api/hpc/jobs/j', None),
]


@pytest.mark.parametrize('method, url, body', ENDPOINTS)
def test_every_endpoint_rejects_lan_clients(client, session, monkeypatch, method, url, body):
    """A request forwarded from a LAN address gets 403 on every endpoint,
    before the handler runs (nothing on the session is touched)."""
    monkeypatch.setattr(session, 'connect', lambda *a: pytest.fail('handler ran'))
    kw = {'headers': LAN}
    if body is not None:
        kw['json'] = body
    res = getattr(client, method)(url, **kw)
    assert res.status_code == 403
    # refused by the app-wide guard (services/local_guard.py) or, with QUDES_LAN on, by the HPC router's own check
    assert 'this computer' in res.json()['detail']


@pytest.mark.parametrize('fwd', ['127.0.0.1', '::1', '::ffff:127.0.0.1', 'localhost', '127.0.0.1, ::1'])
def test_loopback_forwarded_clients_are_allowed(client, session, fwd):
    """Through the Vite proxy on this machine the forwarded client is a
    loopback address: allowed."""
    assert client.get('/api/hpc/status', headers={'X-Forwarded-For': fwd}).status_code == 200


@pytest.mark.parametrize('fwd', ['10.0.0.1', '127.0.0.1, 10.0.0.1', 'evil.example', '', ' , 127.0.0.1'])
def test_non_loopback_or_junk_forwarded_headers_are_rejected(client, session, fwd):
    """Any hop that isn't loopback - or isn't an IP at all, or is empty -
    rejects (fails closed)."""
    if fwd == '':
        # An empty header is treated like no header (only the client is checked).
        assert client.get('/api/hpc/status', headers={'X-Forwarded-For': fwd}).status_code == 200
        return
    assert client.get('/api/hpc/status', headers={'X-Forwarded-For': fwd}).status_code == 403


def test_is_local_client_host_rules():
    """_is_local on the raw client address: loopback v4/v6, 'localhost'
    and TestClient's 'testclient' are local; anything else is not."""
    for h in ('127.0.0.1', '127.8.9.10', '::1', 'localhost', 'testclient'):
        assert hpc_api._is_local(h, None)
    for h in ('192.168.0.2', '0.0.0.0', 'example.com', '', None):
        assert not hpc_api._is_local(h, None)


def test_the_test_client_names_are_local_only_while_testing(monkeypatch):
    monkeypatch.setattr(local_guard, '_testing', lambda: False)
    assert not hpc_api._is_local('testclient', None)
    assert not hpc_api._is_local('127.0.0.1', 'testclient')
    assert hpc_api._is_local('127.0.0.1', None)


# ---------------------------------------------------------------- session endpoints

def test_status_returns_session_status(client, session):
    """/status is the session's status event."""
    assert client.get('/api/hpc/status').json() == session.status()


def test_connect_maps_fields_and_returns_status(client, session, monkeypatch):
    """/connect trims host/user, defaults port 22, turns a blank key path /
    password into None, and returns the status right away (the login goes
    on in the background)."""
    calls = recorder(monkeypatch, session, 'connect')
    res = client.post('/api/hpc/connect', json={'host': ' hpc.example ', 'user': ' alice ', 'key_path': '  ',
                                                'password': ''})
    assert res.status_code == 200 and res.json()['type'] == 'status'
    assert calls == [(('hpc.example', 22, 'alice', None, None), {})]
    client.post('/api/hpc/connect', json={'host': 'h', 'port': 2222, 'user': 'u', 'key_path': ' ~/.ssh/id ',
                                          'password': 'pw'})
    assert calls[1] == (('h', 2222, 'u', '~/.ssh/id', 'pw'), {})


def test_connect_error_is_400(client, session, monkeypatch):
    """Already connected (HpcError) -> 400 with the message."""
    recorder(monkeypatch, session, 'connect', exc=hpc.HpcError('Already connected'))
    res = client.post('/api/hpc/connect', json={'host': 'h', 'user': 'u'})
    assert res.status_code == 400 and res.json()['detail'] == 'Already connected'


def test_connect_validation(client, session):
    """host and user are required (422 from pydantic)."""
    assert client.post('/api/hpc/connect', json={'host': 'h'}).status_code == 422


def test_disconnect(client, session, monkeypatch):
    """/disconnect calls session.disconnect and returns the new status."""
    calls = recorder(monkeypatch, session, 'disconnect')
    res = client.post('/api/hpc/disconnect')
    assert res.status_code == 200 and calls == [((), {})] and res.json()['state'] == 'disconnected'


# ---------------------------------------------------------------- local file helpers

def test_pick_aedt_uses_initial_dir_only_if_it_exists(client, tmp_path, monkeypatch):
    """/pick-aedt opens the native dialog filtered to *.aedt, starting in
    initial_dir when that is an existing folder (else the default)."""
    calls = recorder(monkeypatch, file_dialog, 'pick_file', result='C:/p/chip.aedt')
    res = client.post('/api/hpc/pick-aedt', json={'initial_dir': str(tmp_path)})
    assert res.json() == {'path': 'C:/p/chip.aedt'}
    assert calls[0][0] == ('Choose the AEDT project to run on the HPC', [('AEDT project', '*.aedt')], str(tmp_path))
    client.post('/api/hpc/pick-aedt', json={'initial_dir': str(tmp_path / 'missing')})
    client.post('/api/hpc/pick-aedt', json={})
    assert calls[1][0][2] is None and calls[2][0][2] is None


def test_pick_aedt_canceled_and_errors(client, monkeypatch):
    """A canceled dialog returns path None; a dialog that can't open (no
    display / Tk) is a 500 with the reason."""
    recorder(monkeypatch, file_dialog, 'pick_file', result=None)
    assert client.post('/api/hpc/pick-aedt', json={}).json() == {'path': None}
    recorder(monkeypatch, file_dialog, 'pick_file', exc=RuntimeError('no display'))
    res = client.post('/api/hpc/pick-aedt', json={})
    assert res.status_code == 500 and res.json()['detail'] == 'Could not open a file dialog: no display'


AEDT = """$begin 'AnsoftProject'
\t$begin 'HFSSModel'
\t\tName='D'
\t\t$begin 'SolveSetups'
\t\t\t$begin 'S1'
\t\t\t$end 'S1'
\t\t$end 'SolveSetups'
\t$end 'HFSSModel'
$end 'AnsoftProject'
"""


def test_aedt_setups_reads_the_file_and_adds_targets(client, tmp_path):
    """/aedt-setups returns the designs plus the -batchsolve targets; the
    path may come pasted with spaces/quotes (Windows 'Copy as path')."""
    f = tmp_path / 'p.aedt'
    f.write_text(AEDT, encoding='utf-8')
    res = client.get('/api/hpc/aedt-setups', params={'path': f' "{f}" '})
    assert res.status_code == 200
    body = res.json()
    assert [d['name'] for d in body['designs']] == ['D']
    assert [t['value'] for t in body['targets']] == ['D', 'D:Nominal:S1']


def test_aedt_setups_errors(client, tmp_path, monkeypatch):
    """Not an .aedt -> 400 with the parser's message; an OSError reading
    it -> 400 'Could not read'."""
    res = client.get('/api/hpc/aedt-setups', params={'path': str(tmp_path / 'x.aedt')})
    assert res.status_code == 400 and 'Not an .aedt project' in res.json()['detail']
    recorder(monkeypatch, aedt_file, 'list_setups', exc=PermissionError(13, 'denied'))
    res = client.get('/api/hpc/aedt-setups', params={'path': 'C:/p.aedt'})
    assert res.status_code == 400 and res.json()['detail'].startswith('Could not read C:/p.aedt')


# ---------------------------------------------------------------- config / user info / remote files

def test_config_returns_site_hpc(client, site):
    """/config is site_config.hpc()."""
    body = client.get('/api/hpc/config').json()
    assert (body['host'], body['port'], body['storage']) == ('hpc.example', 2222,
                                                             [{'name': 'data', 'path': '/data/{user}'}])


def test_config_malformed_is_400(client, site):
    """A broken site.json -> 400 naming the file (not a 500)."""
    site('{broken')
    res = client.get('/api/hpc/config')
    assert res.status_code == 400 and 'Could not read' in res.json()['detail']


def test_user_info_passes_site_storage(client, site, monkeypatch):
    """/user-info calls hpc.user_info with the site config's storage and folder roots."""
    calls = recorder(monkeypatch, hpc, 'user_info', result={'accounts': ['g'], 'default_account': 'g',
                                                             'storage': []})
    assert client.get('/api/hpc/user-info').json()['accounts'] == ['g']
    assert calls == [(([{'name': 'data', 'path': '/data/{user}'}], site_config.DEFAULT_PROBE_ROOTS), {})]


def test_user_info_errors(client, site, monkeypatch, session):
    """Not connected (the real hpc.user_info on a fresh session) -> 400;
    a malformed site config -> 400 too."""
    res = client.get('/api/hpc/user-info')
    assert res.status_code == 400 and 'Not connected' in res.json()['detail']
    site('nope')
    assert client.get('/api/hpc/user-info').status_code == 400


def test_ls_and_mkdir(client, monkeypatch):
    """/ls?path= -> hpc.listdir(path) (blank default); /mkdir -> hpc.mkdir
    and returns the new path; HpcError -> 400 on both."""
    calls = recorder(monkeypatch, hpc, 'listdir', result={'path': '/h', 'parent': '/', 'entries': [],
                                                          'truncated': False})
    assert client.get('/api/hpc/ls').json()['path'] == '/h'
    client.get('/api/hpc/ls', params={'path': '/scratch'})
    assert [c[0] for c in calls] == [('',), ('/scratch',)]
    mk = recorder(monkeypatch, hpc, 'mkdir', result='/scratch/new')
    assert client.post('/api/hpc/mkdir', json={'parent': '/scratch', 'name': 'new'}).json() == {'path': '/scratch/new'}
    assert mk[0][0] == ('/scratch', 'new')
    recorder(monkeypatch, hpc, 'listdir', exc=hpc.HpcError('Cannot open /x'))
    recorder(monkeypatch, hpc, 'mkdir', exc=hpc.HpcError('plain name'))
    assert client.get('/api/hpc/ls', params={'path': '/x'}).status_code == 400
    assert client.post('/api/hpc/mkdir', json={'parent': '/', 'name': 'a/b'}).status_code == 400


def test_ls_when_disconnected_is_400(client, session):
    """With the real listdir: no login -> 400 'Not connected'."""
    res = client.get('/api/hpc/ls')
    assert res.status_code == 400 and 'Not connected' in res.json()['detail']


# ---------------------------------------------------------------- script / jobs

def test_script_preview(client):
    """/script returns the real slurm_script for the settings."""
    res = client.post('/api/hpc/script', json={'aedt_name': 'chip.aedt', 'slurm': {'cpus': 4, 'mem': '8G'}})
    assert res.status_code == 200
    assert res.json()['script'] == hpc.slurm_script({'cpus': 4, 'mem': '8G'}, 'chip.aedt')


def test_script_bad_settings_is_400(client):
    """Invalid resources -> 400 with the list of problems."""
    res = client.post('/api/hpc/script', json={'aedt_name': 'chip.aedt', 'slurm': {'cpus': 0}})
    assert res.status_code == 400 and res.json()['detail'].startswith('Fix the job settings')


def test_jobs_list_and_refresh(client, monkeypatch):
    """GET /jobs lists stored jobs; ?refresh=true asks the cluster first."""
    recorder(monkeypatch, hpc, 'list_jobs', result=[{'id': 'a'}])
    refreshed = recorder(monkeypatch, hpc, 'refresh', result=[{'id': 'a', 'state': 'RUNNING'}])
    assert client.get('/api/hpc/jobs').json() == [{'id': 'a'}] and refreshed == []
    assert client.get('/api/hpc/jobs', params={'refresh': 'true'}).json()[0]['state'] == 'RUNNING'
    assert len(refreshed) == 1


def test_submit_maps_request_and_defaults(client, monkeypatch):
    """POST /jobs -> hpc.submit(aedt_path, remote_base, slurm, auto_fetch)
    with defaults '~/aedt_runs', {}, True."""
    calls = recorder(monkeypatch, hpc, 'submit', result={'id': 'new'})
    assert client.post('/api/hpc/jobs', json={'aedt_path': 'C:/p.aedt'}).json() == {'id': 'new'}
    client.post('/api/hpc/jobs', json={'aedt_path': 'C:/p.aedt', 'remote_base': '/scratch/u', 'slurm': {'cpus': 2},
                                       'auto_fetch': False})
    assert [c[0] for c in calls] == [('C:/p.aedt', '~/aedt_runs', {}, True),
                                     ('C:/p.aedt', '/scratch/u', {'cpus': 2}, False)]


def test_submit_validation_error_is_400(client, tmp_path, session):
    """The real submit on a missing file -> 400 before anything uploads."""
    res = client.post('/api/hpc/jobs', json={'aedt_path': str(tmp_path / 'none.aedt')})
    assert res.status_code == 400 and 'Not an .aedt project' in res.json()['detail']


@pytest.mark.parametrize('name, url', [('cancel', '/api/hpc/jobs/j9/cancel'), ('fetch', '/api/hpc/jobs/j9/fetch')])
def test_cancel_and_fetch(client, monkeypatch, name, url):
    """cancel / fetch call hpc.<name>(job_id) and return the job; HpcError
    -> 400."""
    calls = recorder(monkeypatch, hpc, name, result={'id': 'j9'})
    assert client.post(url).json() == {'id': 'j9'}
    assert [c[0][0] for c in calls] == ['j9']
    recorder(monkeypatch, hpc, name, exc=hpc.HpcError('Unknown HPC job j9.'))
    res = client.post(url)
    assert res.status_code == 400 and res.json()['detail'] == 'Unknown HPC job j9.'


def test_fetch_passes_the_destination_folder(client, monkeypatch):
    """POST /jobs/{id}/fetch {dest_dir} -> hpc.fetch(id, dest_dir); no body = None
    (next to the local project)."""
    calls = recorder(monkeypatch, hpc, 'fetch', result={'id': 'j9'})
    client.post('/api/hpc/jobs/j9/fetch', json={'dest_dir': 'D:/results/run1'})
    client.post('/api/hpc/jobs/j9/fetch')
    assert [c[0] for c in calls] == [('j9', 'D:/results/run1'), ('j9', None)]


def test_rerun(client, monkeypatch):
    """POST /jobs/{id}/rerun {slurm} -> hpc.rerun(id, slurm); no body = None; HpcError -> 400."""
    calls = recorder(monkeypatch, hpc, 'rerun', result={'id': 'n2'})
    assert client.post('/api/hpc/jobs/j9/rerun', json={'slurm': {'time': '08:00:00'}}).json() == {'id': 'n2'}
    client.post('/api/hpc/jobs/j9/rerun')
    assert [c[0] for c in calls] == [('j9', {'time': '08:00:00'}), ('j9', None)]
    recorder(monkeypatch, hpc, 'rerun', exc=hpc.HpcError('This job did not add a sweep'))
    res = client.post('/api/hpc/jobs/j9/rerun')
    assert res.status_code == 400 and 'did not add a sweep' in res.json()['detail']


def test_job_memory(client, monkeypatch):
    """GET /jobs/{id}/memory -> hpc.peak_memory(id) as is; HpcError -> 400."""
    got = {'adaptive_gb': 150.0, 'sweep_gb': 52.5, 'peak_solve_gb': 170.0, 'node_gb': 256.0}
    calls = recorder(monkeypatch, hpc, 'peak_memory', result=got)
    assert client.get('/api/hpc/jobs/j9/memory').json() == got and calls[0][0] == ('j9',)
    recorder(monkeypatch, hpc, 'peak_memory', exc=hpc.HpcError('The job has no Slurm output yet.'))
    assert client.get('/api/hpc/jobs/j9/memory').status_code == 400


def test_resweep(client, monkeypatch):
    """POST /jobs/{id}/resweep {design, setup, sweep, slurm} -> hpc.resweep(id, design, setup, sweep, slurm) and the
    new job; HpcError -> 400; slurm is optional."""
    calls = recorder(monkeypatch, hpc, 'resweep', result={'id': 'n1'})
    body = {'design': 'D', 'setup': 'Setup1', 'sweep': {'name': 'Sweep2', 'start': 3, 'stop': 9, 'points': 11}}
    assert client.post('/api/hpc/jobs/j9/resweep', json={**body, 'slurm': {'time': '01:00:00'}}).json() == {'id': 'n1'}
    client.post('/api/hpc/jobs/j9/resweep', json=body)
    assert [c[0] for c in calls] == [('j9', 'D', 'Setup1', body['sweep'], {'time': '01:00:00'}),
                                     ('j9', 'D', 'Setup1', body['sweep'], None)]
    recorder(monkeypatch, hpc, 'resweep', exc=hpc.HpcError('Another job is still working in this folder'))
    res = client.post('/api/hpc/jobs/j9/resweep', json=body)
    assert res.status_code == 400 and 'still working' in res.json()['detail']
    assert client.post('/api/hpc/jobs/j9/resweep', json={'design': 'D'}).status_code == 422  # setup / sweep missing


def test_fetch_info(client, monkeypatch):
    """GET /jobs/{id}/fetch-info -> hpc.fetch_info(id) as is; HpcError -> 400."""
    info = {'bytes': 123, 'remote_path': '/r/x.aedtresults', 'default_dir': 'D:/p', 'name': 'x'}
    calls = recorder(monkeypatch, hpc, 'fetch_info', result=info)
    assert client.get('/api/hpc/jobs/j9/fetch-info').json() == info and calls[0][0] == ('j9', None)
    client.get('/api/hpc/jobs/j9/fetch-info', params={'dest_dir': 'E:/out'})
    assert calls[1][0] == ('j9', 'E:/out')  # the chosen folder, to report what it already holds
    recorder(monkeypatch, hpc, 'fetch_info', exc=hpc.HpcError('no remote folder'))
    assert client.get('/api/hpc/jobs/j9/fetch-info').status_code == 400


def test_pick_folder(client, monkeypatch):
    """POST /pick-folder -> the native folder dialog's path; initial_dir is only
    passed on if it exists; a dialog failure is a 500 with the reason."""
    from backend.services import file_dialog
    seen = []
    monkeypatch.setattr(file_dialog, 'pick_folder', lambda title, start=None: seen.append(start) or 'D:/out')
    assert client.post('/api/hpc/pick-folder', json={'initial_dir': '/does/not/exist'}).json() == {'path': 'D:/out'}
    assert seen == [None]

    def boom(title, start=None):
        raise RuntimeError('no display')
    monkeypatch.setattr(file_dialog, 'pick_folder', boom)
    res = client.post('/api/hpc/pick-folder', json={})
    assert res.status_code == 500 and 'no display' in res.json()['detail']


def test_job_log(client, monkeypatch):
    """GET /jobs/{id}/log -> hpc.log(id, lines) as is ({log: the .out text, err:
    the .err text or null, out_path, err_path}), lines default 200; HpcError -> 400."""
    result = {'log': 'tail text', 'err': 'warn', 'out_path': '/r/slurm-1.out', 'err_path': '/r/slurm-1.err'}
    calls = recorder(monkeypatch, hpc, 'log', result=result)
    assert client.get('/api/hpc/jobs/j1/log').json() == result
    client.get('/api/hpc/jobs/j1/log', params={'lines': 20})
    assert [c[0] for c in calls] == [('j1', 200), ('j1', 20)]
    recorder(monkeypatch, hpc, 'log', exc=hpc.HpcError('Unknown'))
    assert client.get('/api/hpc/jobs/j1/log').status_code == 400


def test_forget_is_204(client, monkeypatch):
    """DELETE /jobs/{id} forgets the record; 204 with no body."""
    calls = recorder(monkeypatch, hpc, 'forget')
    res = client.delete('/api/hpc/jobs/j1')
    assert res.status_code == 204 and res.content == b'' and calls == [(('j1',), {})]


def test_jobs_endpoints_with_real_store(client, tmp_path, monkeypatch, session):
    """With the real job store in tmp: a stored job is listed, forgotten,
    and then unknown to cancel (400)."""
    monkeypatch.setattr(hpc, 'JOBS_FILE', tmp_path / 'jobs.json')
    hpc._save_jobs([{'id': 'a', 'slurm_id': '1', 'state': 'RUNNING', 'host': 'h'}])
    assert [j['id'] for j in client.get('/api/hpc/jobs', params={'refresh': 'true'}).json()] == ['a']
    assert client.delete('/api/hpc/jobs/a').status_code == 204
    assert client.get('/api/hpc/jobs').json() == []
    assert client.post('/api/hpc/jobs/a/cancel').status_code == 400


# ---------------------------------------------------------------- websocket terminal

def _wait(pred, timeout=5):
    t0 = time.time()
    while time.time() - t0 < timeout:
        if pred():
            return True
        time.sleep(0.01)
    return False


def test_terminal_sends_status_scrollback_and_live_output(client, session):
    """On connect the terminal gets the status, then the scrollback; later
    session output is pushed live."""
    session._output('earlier output')
    with client.websocket_connect('/api/hpc/terminal') as ws:
        assert ws.receive_json() == session.status()
        assert ws.receive_json() == {'type': 'output', 'data': 'earlier output'}
        assert _wait(lambda: len(session._listeners) == 1)
        session._output('live!')
        assert ws.receive_json() == {'type': 'output', 'data': 'live!'}


def test_terminal_routes_client_messages_to_the_session(client, session, monkeypatch):
    """input -> send(data); resize -> resize(cols, rows) (defaults 120x32);
    answers -> answer([str...]); cancel -> answer(cancel=True); unknown
    types are ignored. Each fake emits an event so the test can wait for
    the (async) handler."""
    got = []

    def track(name):
        def fn(*a, **k):
            got.append((name, a, k))
            session._emit({'type': 'output', 'data': name})
        return fn

    for name in ('send', 'resize', 'answer'):
        monkeypatch.setattr(session, name, track(name))
    with client.websocket_connect('/api/hpc/terminal') as ws:
        ws.receive_json()  # status
        for msg in ({'type': 'input', 'data': 'ls\r'}, {'type': 'input'}, {'type': 'resize', 'cols': 90, 'rows': 20},
                    {'type': 'resize'}, {'type': 'bogus'}, {'type': 'answers', 'id': 'p1', 'answers': ['yes', 1]},
                    {'type': 'answers'}, {'type': 'cancel', 'id': 'p1'}):
            ws.send_json(msg)
        for _ in range(7):  # every message but 'bogus' produced one event
            ws.receive_json()
    assert got == [('send', ('ls\r',), {}), ('send', ('',), {}), ('resize', (90, 20), {}), ('resize', (120, 32), {}),
                   ('answer', (['yes', '1'],), {'prompt_id': 'p1'}), ('answer', ([],), {'prompt_id': None}),
                   ('answer', (), {'cancel': True, 'prompt_id': 'p1'})]


def test_terminal_prompt_is_forwarded_and_answered(client, session):
    """A login prompt reaches the browser as a 'prompt' event and the
    browser's 'answers' message unblocks the waiting login thread."""
    import threading
    out = {}
    with client.websocket_connect('/api/hpc/terminal') as ws:
        ws.receive_json()
        assert _wait(lambda: len(session._listeners) == 1)
        t = threading.Thread(target=lambda: out.update(a=session._ask('Unknown host', 'x', [('Continue connecting (yes/no)? ', True)])))
        t.start()
        events = [ws.receive_json(), ws.receive_json()]
        assert events[0]['state'] == 'auth' and events[1]['type'] == 'prompt'
        ws.send_json({'type': 'answers', 'id': 'not-this-prompt', 'answers': ['no']})  # dropped: another prompt's
        ws.send_json({'type': 'answers', 'answers': ['no']})  # dropped: names no prompt
        ws.send_json({'type': 'answers', 'id': events[1]['id'], 'answers': ['yes']})
        t.join(5)
    assert out['a'] == ['yes']


def test_terminal_listener_removed_on_close(client, session):
    """Closing the socket removes its listener (no events sent to a dead
    socket, no leak)."""
    with client.websocket_connect('/api/hpc/terminal') as ws:
        ws.receive_json()
        assert _wait(lambda: len(session._listeners) == 1)
    assert _wait(lambda: session._listeners == [])


def test_terminal_rejects_lan_clients(client, session):
    """A forwarded LAN client is closed with code 4403 before accept; no
    listener is ever added."""
    with pytest.raises(WebSocketDisconnect) as e:
        with client.websocket_connect('/api/hpc/terminal', headers=LAN) as ws:
            ws.receive_json()
    assert e.value.code == 4403
    assert session._listeners == []


def test_queue_passes_the_partition(client, monkeypatch):
    """GET /queue?partition= -> hpc.queue_ahead(partition): the jobs a job
    submitted now would wait behind, for that partition only."""
    calls = recorder(monkeypatch, hpc, 'queue_ahead', result={'partition': 'gpu', 'ahead': 3, 'running': 1})
    res = client.get('/api/hpc/queue', params={'partition': 'gpu'})
    assert res.status_code == 200 and res.json()['ahead'] == 3
    assert calls == [(('gpu', 1), {})]  # cpus defaults to 1
    client.get('/api/hpc/queue', params={'partition': 'gpu', 'cpus': 16})
    assert calls[-1] == (('gpu', 16), {})  # the cores of the job to be submitted (for the ETA)


def test_queue_needs_a_partition(client):
    """The partition is a required query parameter (422 without it)."""
    assert client.get('/api/hpc/queue').status_code == 422
    assert client.get('/api/hpc/queue', params={'partition': 'main', 'cpus': 0}).status_code == 422


def test_queue_errors_are_400(client, session):
    """Not connected (real hpc.queue_ahead on a fresh session) and a bad
    partition name both come back as 400 with the message."""
    res = client.get('/api/hpc/queue', params={'partition': 'main'})
    assert res.status_code == 400 and 'Not connected' in res.json()['detail']
    res = client.get('/api/hpc/queue', params={'partition': 'a b; rm -rf ~'})
    assert res.status_code == 400 and 'Invalid partition' in res.json()['detail']
