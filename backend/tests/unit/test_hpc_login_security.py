"""The HPC login's safety checks, without a network: which host key is accepted, which answer answers a prompt, what
Disconnect does to a login still in progress, logging in with the SSH agent, and which login a job is acted on over.

paramiko's Transport is replaced by small fakes, as in test_hpc_session.py.
"""
from __future__ import annotations

import base64
import hashlib
import threading
import time

import paramiko
import pytest

from backend.services import hpc, site_config


def _wait(pred, timeout=5.0):
    t0 = time.time()
    while time.time() - t0 < timeout:
        if pred():
            return True
        time.sleep(0.005)
    return False


class Recorder:
    """A listener that records events and answers each prompt with the next of `answers` (naming the prompt's id)."""

    def __init__(self, session, answers=None):
        self.s, self.events, self.answers = session, [], list(answers or [])

    def __call__(self, event):
        self.events.append(event)
        if event['type'] == 'prompt' and self.answers:
            self.s.answer(self.answers.pop(0), prompt_id=event['id'])

    def prompts(self):
        return [e for e in self.events if e['type'] == 'prompt']


@pytest.fixture
def s():
    return hpc.Session()


@pytest.fixture(scope='module')
def keys():
    return paramiko.RSAKey.generate(1024), paramiko.RSAKey.generate(1024), paramiko.ECDSAKey.generate()


@pytest.fixture
def known_hosts(tmp_path, monkeypatch):
    """The app's known_hosts in tmp, a home without ~/.ssh, and no site fingerprints unless a test sets them."""
    kh = tmp_path / 'state' / 'known_hosts'
    monkeypatch.setattr(hpc, 'KNOWN_HOSTS', kh)
    home = tmp_path / 'home'
    home.mkdir()
    monkeypatch.setattr(hpc.Path, 'home', lambda: home)
    published = {}
    monkeypatch.setattr(site_config, 'host_fingerprints', lambda host, port: published.get((host, port), []))
    return kh, published


def _store(kh, line):
    kh.parent.mkdir(parents=True, exist_ok=True)
    with open(kh, 'a', encoding='utf-8') as fh:
        fh.write(line + '\n')


# ---------------------------------------------------------------- fingerprints and key types

def test_the_fingerprint_is_the_one_openssh_shows(keys):
    """SHA256 of the key blob, unpadded base64, as ssh-keygen -lf prints it (and as paramiko 3.2+ gives it)."""
    key = keys[0]
    want = 'SHA256:' + base64.b64encode(hashlib.sha256(key.asbytes()).digest()).decode().rstrip('=')
    assert hpc.fingerprint(key) == want
    if str(getattr(key, 'fingerprint', '')).startswith('SHA256:'):
        assert hpc.fingerprint(key) == key.fingerprint


def test_a_known_host_offering_a_key_of_another_type_is_refused_without_asking(s, keys, known_hosts):
    """The host is known with an RSA key; an ECDSA key now is not a 'new host' question but a refusal (a man in the
    middle would otherwise only need a key of a type the user never stored)."""
    kh, _ = known_hosts
    rsa, _, ecdsa = keys
    _store(kh, f'hpc.example ssh-rsa {rsa.get_base64()}')
    rec = Recorder(s, answers=[['yes']])
    s.add_listener(rec)
    with pytest.raises(hpc.HpcError, match='known with a ssh-rsa host key'):
        s._check_host_key('hpc.example', 22, ecdsa)
    assert rec.prompts() == []
    assert kh.read_text().count('\n') == 1


def test_a_hashed_known_hosts_entry_is_honored(s, keys, known_hosts):
    """OpenSSH's HashKnownHosts entries (|1|salt|hash) count like plain ones."""
    kh, _ = known_hosts
    entry = paramiko.HostKeys()
    entry.add(paramiko.HostKeys.hash_host('hpc.example'), 'ssh-rsa', keys[0])
    kh.parent.mkdir(parents=True)
    entry.save(str(kh))
    rec = Recorder(s)
    s.add_listener(rec)
    s._check_host_key('hpc.example', 22, keys[0])
    assert rec.prompts() == []
    with pytest.raises(hpc.HpcError, match='CHANGED'):
        s._check_host_key('hpc.example', 22, keys[1])


def test_a_key_known_for_one_port_says_nothing_about_another(s, keys, known_hosts):
    """[host]:2222 and host (port 22) are separate entries: a key stored for one port is asked about on the other."""
    kh, _ = known_hosts
    _store(kh, f'[hpc.example]:2222 ssh-rsa {keys[0].get_base64()}')
    rec = Recorder(s, answers=[['yes']])
    s.add_listener(rec)
    s._check_host_key('hpc.example', 2222, keys[0])  # known there
    assert rec.prompts() == []
    s._check_host_key('hpc.example', 22, keys[0])  # not known on port 22
    assert len(rec.prompts()) == 1
    assert kh.read_text().splitlines()[-1].startswith('hpc.example ssh-rsa ')


def test_the_unknown_host_question_shows_the_sha256_fingerprint_and_how_to_check_it(s, keys, known_hosts):
    rec = Recorder(s, answers=[['no']])
    s.add_listener(rec)
    with pytest.raises(hpc.HpcError, match='not accepted'):
        s._check_host_key('hpc.example', 22, keys[0])
    (prompt,) = rec.prompts()
    assert hpc.fingerprint(keys[0]) in prompt['instructions']
    assert 'fingerprint your HPC admins publish' in prompt['instructions']


def test_a_key_the_site_publishes_is_accepted_without_asking_and_stored(s, keys, known_hosts):
    kh, published = known_hosts
    published[('hpc.example', 22)] = [hpc.fingerprint(keys[0])]
    rec = Recorder(s)
    s.add_listener(rec)
    s._check_host_key('hpc.example', 22, keys[0])
    assert rec.prompts() == []
    assert kh.read_text() == f'hpc.example ssh-rsa {keys[0].get_base64()}\n'


def test_a_key_the_site_does_not_publish_is_refused_without_asking(s, keys, known_hosts):
    kh, published = known_hosts
    published[('hpc.example', 22)] = [hpc.fingerprint(keys[0])]
    rec = Recorder(s, answers=[['yes']])
    s.add_listener(rec)
    with pytest.raises(hpc.HpcError, match='not one the site configuration lists'):
        s._check_host_key('hpc.example', 22, keys[1])
    assert rec.prompts() == [] and not kh.exists()


class _Options:
    def __init__(self):
        self.key_types = ('ssh-ed25519', 'ecdsa-sha2-nistp256', 'rsa-sha2-512', 'rsa-sha2-256', 'ssh-rsa')


class _OptionsTransport:
    def __init__(self):
        self.options = _Options()

    def get_security_options(self):
        return self.options


def test_the_handshake_asks_only_for_key_types_known_for_the_host(keys, known_hosts):
    """Known with an RSA key: the server may answer only with RSA algorithms. Unknown host, or another port: all."""
    kh, _ = known_hosts
    _store(kh, f'hpc.example ssh-rsa {keys[0].get_base64()}')
    t = _OptionsTransport()
    hpc._prefer_known_key_types(t, 'hpc.example', 22)
    assert t.options.key_types == ('rsa-sha2-512', 'rsa-sha2-256', 'ssh-rsa')
    for host, port in (('other.example', 22), ('hpc.example', 2222)):
        t = _OptionsTransport()
        hpc._prefer_known_key_types(t, host, port)
        assert t.options.key_types == _Options().key_types


def test_site_fingerprints_belong_to_their_own_host_and_port(monkeypatch):
    """Only SHA256 strings of the cluster on exactly that host and port; never the first cluster's for another host."""
    good = 'SHA256:' + 'A' * 43
    monkeypatch.setattr(site_config, 'load', lambda: {'hpc': {
        'host': 'a.example', 'host_keys': [good, 'MD5:aa:bb', ''],
        'clusters': [{'host': 'b.example', 'port': 2222, 'host_keys': good}]}})
    assert site_config.host_fingerprints('A.example', 22) == [good]
    assert site_config.host_fingerprints('b.example', 2222) == [good]
    assert site_config.host_fingerprints('b.example', 22) == []
    assert site_config.host_fingerprints('c.example', 22) == []
    assert site_config.hpc('b.example')['host_keys'] == [good]


# ---------------------------------------------------------------- prompts are answered by id

def test_only_an_answer_naming_the_waiting_prompt_counts(s):
    out = {}
    events = []
    s.add_listener(events.append)
    t = threading.Thread(target=lambda: out.update(a=s._ask('Unknown host', '', [('yes/no? ', True)])))
    t.start()
    assert _wait(lambda: s._pending_prompt is not None)
    (prompt,) = [e for e in events if e['type'] == 'prompt']
    assert s.answer(['no'], prompt_id='an-earlier-prompt') is False
    assert s.answer(['no'], prompt_id=None) is False
    assert s.answer(['yes'], prompt_id=prompt['id']) is True
    t.join(2)
    assert out['a'] == ['yes']
    assert s.answer(['late'], prompt_id=prompt['id']) is False  # nothing waits any more


def test_each_prompt_has_its_own_id(s):
    ids = []

    def listener(event):
        if event['type'] == 'prompt':
            ids.append(event['id'])
            s.answer(['x'], prompt_id=event['id'])

    s.add_listener(listener)
    s._ask('a', '', [('p', True)])
    s._ask('b', '', [('p', True)])
    assert len(set(ids)) == 2


# ---------------------------------------------------------------- Disconnect during a login

class _SlowTransport:
    """A transport whose handshake waits until it is closed (a server that never answers)."""

    def __init__(self, sock):
        self.closed = threading.Event()
        self.options = _Options()

    def get_security_options(self):
        return self.options

    def start_client(self, timeout):
        if not self.closed.wait(5):
            raise AssertionError('the handshake was never closed')
        raise paramiko.SSHException('Negotiation failed: connection closed')

    def close(self):
        self.closed.set()

    def is_authenticated(self):
        return False


@pytest.fixture
def slow_net(monkeypatch):
    made = []

    def transport(sock):
        made.append(_SlowTransport(sock))
        return made[-1]

    monkeypatch.setattr(hpc.socket, 'create_connection', lambda addr, timeout: 'SOCK')
    monkeypatch.setattr(paramiko, 'Transport', transport)
    monkeypatch.setattr(hpc, '_poller', type('P', (), {'start': lambda self: None})())
    return made


def test_disconnect_closes_a_handshake_in_progress(s, slow_net):
    """Disconnect while the server has not answered yet: the handshake is closed (not left to finish later and log in
    after all), the password is dropped, and the state stays 'disconnected' (the ended login adds no error)."""
    rec = []
    s.add_listener(rec.append)
    s.connect('h', 22, 'u', password='pw-secret')
    assert _wait(lambda: slow_net and s._handshake is slow_net[0])
    s.disconnect()
    assert slow_net[0].closed.is_set()
    assert s._password is None
    time.sleep(0.1)  # the login thread ends meanwhile
    assert s.state == 'disconnected' and s.transport is None
    assert [e['state'] for e in rec if e['type'] == 'status'][-1] == 'disconnected'
    assert 'pw-secret' not in str(rec)


def test_a_login_canceled_by_disconnect_does_not_disturb_the_next_one(s, slow_net):
    """Connect, Disconnect, connect again: the first login's thread ending late changes nothing of the second's."""
    s.connect('h', 22, 'u', password='first')
    assert _wait(lambda: len(slow_net) == 1 and s._handshake is slow_net[0])
    s.disconnect()
    s.connect('h', 22, 'u', password='second')
    assert _wait(lambda: len(slow_net) == 2 and s._handshake is slow_net[1])
    time.sleep(0.1)
    assert s.state == 'connecting' and s._password == 'second'
    s.disconnect()


def test_a_failed_login_keeps_the_password_out_of_status_events_and_logs(s, monkeypatch, caplog):
    """The status (what /api/hpc/status and /sessions return, and the error shown), the terminal's events and the log
    never carry the password; it is dropped once the login has failed."""
    def refuse(addr, timeout):
        raise OSError('Connection refused')

    monkeypatch.setattr(hpc.socket, 'create_connection', refuse)
    events = []
    s.add_listener(events.append)
    caplog.set_level('DEBUG')
    s.connect('h', 22, 'u', password='pw-never-shown')
    assert _wait(lambda: s.state == 'error')
    assert s._password is None
    seen = str(s.status()) + str(events) + caplog.text + str(hpc.statuses())
    assert 'pw-never-shown' not in seen and 'Connection refused' in seen


# ---------------------------------------------------------------- SSH agent

class _AgentAuth:
    """Server side: accepts only the key `good`."""

    def __init__(self, good):
        self.good, self.tried, self.ok = good, [], False

    def auth_publickey(self, user, key):
        self.tried.append(key)
        if key is not self.good:
            raise paramiko.AuthenticationException('no')
        self.ok = True
        return []

    def is_authenticated(self):
        return self.ok


class _Agent:
    def __init__(self, keys):
        self.keys, self.closed = keys, False

    def get_keys(self):
        return self.keys

    def close(self):
        self.closed = True


def test_without_a_key_file_the_agents_keys_are_tried(s, monkeypatch):
    k1, k2 = object(), object()
    agent = _Agent([k1, k2])
    monkeypatch.setattr(hpc, '_open_agent', lambda: agent)
    t = _AgentAuth(good=k2)
    assert s._try_agent(t, 'u', ['publickey', 'password']) == []
    assert t.tried == [k1, k2] and t.ok and agent.closed


def test_at_most_a_few_agent_keys_are_tried_then_the_password(s, monkeypatch):
    many = [object() for _ in range(hpc.AGENT_KEYS + 2)]
    monkeypatch.setattr(hpc, '_open_agent', lambda: _Agent(many))
    t = _AgentAuth(good=many[-1])
    assert s._try_agent(t, 'u', ['publickey', 'password']) == ['publickey', 'password']
    assert len(t.tried) == hpc.AGENT_KEYS and not t.ok


def test_the_agent_switched_off_changes_nothing(s, monkeypatch):
    monkeypatch.setenv('QUDES_HPC_NO_AGENT', '1')
    assert hpc._open_agent() is None
    assert s._try_agent(_AgentAuth(good=None), 'u', ['password']) == ['password']


# ---------------------------------------------------------------- a job is acted on over its own login

def test_a_job_is_refused_over_a_login_to_another_port(monkeypatch):
    """The job was submitted over port 2222; the login to that host name is on port 22 now: the job's actions refuse
    (they would run on another sshd, maybe another machine). A record without a port (older) works as before."""
    login = hpc.session_for('twin.example')
    login.host, login.port = 'twin.example', 22
    jobs = {'new': {'id': 'new', 'host': 'twin.example', 'port': 2222}, 'old': {'id': 'old', 'host': 'twin.example'}}
    monkeypatch.setattr(hpc, 'get_job', lambda job_id: jobs[job_id])
    ran = []

    @hpc.on_job_host
    def act(job_id):
        ran.append(job_id)

    with pytest.raises(hpc.HpcError, match='port 2222'):
        act('new')
    act('old')
    assert ran == ['old']
    login.port = 2222
    act('new')
    assert ran == ['old', 'new']
