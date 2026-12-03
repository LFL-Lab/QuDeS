"""hpc.Session - the one SSH login the HPC page works through - without a
network: paramiko's Transport / channels are replaced by small fakes.

How the session works (read this first):

* ``connect()`` only records host/user/password and starts ``_connect`` on a
  thread. ``_connect`` walks the state machine
  ``disconnected -> connecting -> (auth while a prompt waits) -> connected``
  or ``-> error``; every state change is emitted to the listeners (the web
  terminals) as ``{'type': 'status', ...}``.
* Anything the server (or the host-key check) wants to ask is relayed with
  ``_ask()``: a ``{'type': 'prompt'}`` event goes out and the calling thread
  blocks until ``answer()`` (from the browser) or ``PROMPT_TIMEOUT_S``.
  In these tests a *listener* answers synchronously as the prompt is
  emitted, so no timing is involved.
* ``_authenticate`` tries ``auth_none``, then a key, then keyboard-interactive
  / password. The password typed on the page answers exactly one password
  prompt; a second password prompt means it was wrong, and is an error
  rather than a re-ask. Any other question fails the login with a plain message.
* Shell output is kept in a bounded scrollback so a terminal that opens later
  sees what happened before.
"""
from __future__ import annotations

import io
import threading
import time

import paramiko
import pytest

from backend.services import hpc


# ---------------------------------------------------------------- helpers

def _wait(pred, timeout=5.0):
    t0 = time.time()
    while time.time() - t0 < timeout:
        if pred():
            return True
        time.sleep(0.005)
    return False


class Recorder:
    """A listener that records events and answers prompts from a script.

    ``answers`` is a list; each prompt event pops the next item, which is a
    list of strings (answers) or the string 'cancel'. Answering inside the
    listener happens before ``_ask`` starts waiting, so it is deterministic."""

    def __init__(self, session, answers=None):
        self.s = session
        self.events = []
        self.answers = list(answers or [])

    def __call__(self, event):
        self.events.append(event)
        if event['type'] == 'prompt' and self.answers:
            a = self.answers.pop(0)
            if a == 'cancel':
                self.s.answer(cancel=True)
            else:
                self.s.answer(a)

    def of(self, kind):
        return [e for e in self.events if e['type'] == kind]

    def states(self):
        return [e['state'] for e in self.of('status')]

    def output(self):
        return ''.join(e['data'] for e in self.of('output'))


@pytest.fixture
def s():
    return hpc.Session()


@pytest.fixture(scope='module')
def rsa_keys():
    # 1024 bits: fast to generate; only used as host/user keys of fakes.
    return paramiko.RSAKey.generate(1024), paramiko.RSAKey.generate(1024)


class FakeAuthTransport:
    """Scripted server side of the SSH authentication.

    * ``none``: what ``auth_none`` does - 'ok' (accepted), a list (raise
      BadAuthenticationType with those allowed methods) or 'ssh' (raise a
      plain SSHException, e.g. a server that closes on 'none').
    * ``kbd_rounds``: per auth_interactive call, a list of prompt lists passed
      to the handler; ``kbd_check(answers_per_round)`` returns the allowed
      list afterwards ([] = success).
    * ``pw_ok``: the password auth_password accepts.
    * ``pubkey_result``: what auth_publickey returns ([] = done, else the
      remaining methods of a partial success)."""

    def __init__(self, none, kbd_rounds=None, kbd_check=None, pw_ok=None, pubkey_result=None):
        self.none = none
        self.kbd_rounds = kbd_rounds or []
        self.kbd_check = kbd_check
        self.pw_ok = pw_ok
        self.pubkey_result = pubkey_result
        self.ok = False
        self.calls = []

    def auth_none(self, user):
        self.calls.append(('none', user))
        if self.none == 'ok':
            self.ok = True
            return []
        if self.none == 'ssh':
            raise paramiko.SSHException('server said no')
        raise paramiko.BadAuthenticationType('no', list(self.none))

    def auth_publickey(self, user, key):
        self.calls.append(('publickey', user, key))
        if not self.pubkey_result:
            self.ok = True
            return []
        return list(self.pubkey_result)

    def auth_interactive(self, user, handler):
        rounds = self.kbd_rounds.pop(0) if self.kbd_rounds else []
        answers = [handler('', '', r) for r in rounds]
        self.calls.append(('kbd', answers))
        allowed = self.kbd_check(answers) if self.kbd_check else []
        if not allowed:
            self.ok = True
        return allowed

    def auth_password(self, user, pw):
        self.calls.append(('password', user, pw))
        if pw == self.pw_ok:
            self.ok = True
            return []
        return ['password']

    def is_authenticated(self):
        return self.ok


# ---------------------------------------------------------------- events, listeners, scrollback

def test_new_session_is_disconnected_and_status_has_the_documented_shape(s):
    """status() is what /api/hpc/status returns and what every status event
    carries: type/state/message/host/user/port, and the ids of the other terminal tabs' shells."""
    assert s.status() == {'type': 'status', 'state': 'disconnected', 'message': '', 'host': None, 'user': None,
                          'port': 22, 'shells': []}


def test_add_listener_replays_status_scrollback_and_pending_prompt(s):
    """A terminal opened later (page reload, second tab) must catch up:
    current status first, then the scrollback, then any prompt still
    waiting for an answer - otherwise a pending host-key prompt would be lost."""
    s._output('hello ')
    s._output('world')
    s._pending_prompt = {'type': 'prompt', 'title': 'Unknown host', 'instructions': '', 'prompts': []}
    rec = Recorder(s)
    s.add_listener(rec)
    assert [e['type'] for e in rec.events] == ['status', 'output', 'prompt']
    assert rec.events[1]['data'] == 'hello world'  # scrollback replayed as one chunk


def test_add_listener_without_history_gets_only_status(s):
    """No scrollback and no pending prompt: just the status event."""
    rec = Recorder(s)
    s.add_listener(rec)
    assert [e['type'] for e in rec.events] == ['status']


def test_scrollback_is_bounded(s, monkeypatch):
    """The scrollback keeps only the newest SCROLLBACK_BYTES, so a long
    session can't grow memory without limit."""
    monkeypatch.setattr(hpc, 'SCROLLBACK_BYTES', 10)
    s._output('0123456789')
    s._output('abcde')
    assert bytes(s._scrollback) == b'56789abcde'


def test_output_is_emitted_live_to_listeners(s):
    """_output both stores and emits: live terminals see output at once."""
    rec = Recorder(s)
    s.add_listener(rec)
    s._output('x')
    assert rec.of('output') == [{'type': 'output', 'data': 'x'}]


def test_remove_listener_stops_events_and_is_idempotent(s):
    """A closed terminal is removed; removing twice (or an unknown
    listener) is harmless - the websocket's finally block relies on that."""
    rec = Recorder(s)
    s.add_listener(rec)
    s.remove_listener(rec)
    s.remove_listener(rec)
    s.remove_listener(lambda e: None)
    s._output('x')
    assert rec.of('output') == []


def test_a_failing_listener_does_not_break_the_others(s):
    """_emit swallows listener errors: one broken websocket must not stop
    output reaching the other terminals (or crash the SSH pump)."""
    def bad(event):
        if event['type'] == 'output':
            raise RuntimeError('socket gone')

    rec = Recorder(s)
    s.add_listener(bad)
    s.add_listener(rec)
    s._output('still here')
    assert rec.output() == 'still here'


# ---------------------------------------------------------------- _ask / answer

def test_ask_emits_prompt_sets_auth_state_and_returns_answers(s):
    """_ask relays a prompt (with each field's echo flag) and returns the
    answers; while it waits the state is 'auth'; afterwards no prompt is
    pending."""
    rec = Recorder(s, answers=[['a', 'b']])
    s.add_listener(rec)
    out = s._ask('T', 'I', [('One: ', False), ('Two: ', True)])
    assert out == ['a', 'b']
    (prompt,) = rec.of('prompt')
    prompt_id = prompt.pop('id')
    assert len(prompt_id) == 32  # a new id per prompt: an answer must name it (see the answer tests)
    assert prompt == {'type': 'prompt', 'title': 'T', 'instructions': 'I',
                      'prompts': [{'text': 'One: ', 'echo': False}, {'text': 'Two: ', 'echo': True}]}
    assert rec.states()[-1] == 'auth'
    assert s._pending_prompt is None and s._answer is None


def test_ask_pads_missing_answers_and_drops_extra_ones(s):
    """The answer list always matches the prompt count (paramiko needs one
    response per prompt): missing -> '', extra -> dropped."""
    rec = Recorder(s, answers=[['only'], ['1', '2', '3']])
    s.add_listener(rec)
    assert s._ask('t', '', [('a', True), ('b', True)]) == ['only', '']
    assert s._ask('t', '', [('a', True)]) == ['1']


def test_ask_cancel_raises(s):
    """The terminal's Cancel button answers with cancel=True: the login
    fails with 'Login canceled.' instead of waiting."""
    s.add_listener(Recorder(s, answers=['cancel']))
    with pytest.raises(hpc.HpcError, match='Login canceled'):
        s._ask('t', '', [('p', True)])
    assert s._pending_prompt is None


def test_ask_times_out(s, monkeypatch):
    """Nobody answers: after PROMPT_TIMEOUT_S the login fails (a forgotten or slow answer must not hold the connect
    thread forever) and the prompt is not pending."""
    monkeypatch.setattr(hpc, 'PROMPT_TIMEOUT_S', 0.05)
    with pytest.raises(hpc.HpcError, match='Timed out'):
        s._ask('t', '', [('p', True)])
    assert s._pending_prompt is None


def test_stale_answer_from_before_the_prompt_is_ignored(s, monkeypatch):
    """_ask clears any earlier answer first, so an answer sent before the
    prompt (e.g. a double click) can't answer the next prompt."""
    monkeypatch.setattr(hpc, 'PROMPT_TIMEOUT_S', 0.05)
    s.answer(['stale'])
    with pytest.raises(hpc.HpcError, match='Timed out'):
        s._ask('t', '', [('p', True)])


def test_answers_are_never_emitted(s):
    """What the user types (password, key passphrase) is not echoed back as an event."""
    rec = Recorder(s, answers=[['s3cret-phrase']])
    s.add_listener(rec)
    s._ask('Unknown host', '', [('Continue connecting (yes/no)? ', True)])
    assert 's3cret-phrase' not in str(rec.events)


# ---------------------------------------------------------------- host key check

@pytest.fixture
def known_hosts(tmp_path, monkeypatch):
    """The app's own known_hosts in tmp, and a home without ~/.ssh (so the
    real user's known_hosts is never read)."""
    kh = tmp_path / 'state' / 'known_hosts'
    monkeypatch.setattr(hpc, 'KNOWN_HOSTS', kh)
    home = tmp_path / 'home'
    home.mkdir()
    monkeypatch.setattr(hpc.Path, 'home', lambda: home)
    return kh, home


def test_unknown_host_asks_and_yes_stores_the_key(s, rsa_keys, known_hosts):
    """Unknown host: asked like ssh ('Continue connecting (yes/no)?', shown
    as typed); 'yes' appends the key to the app's known_hosts, so the next
    connect doesn't ask again."""
    kh, _ = known_hosts
    key, _ = rsa_keys
    rec = Recorder(s, answers=[['yes']])
    s.add_listener(rec)
    s._check_host_key('hpc.example', 22, key)
    (prompt,) = rec.of('prompt')
    assert prompt['title'] == 'Unknown host'
    assert "host 'hpc.example'" in prompt['instructions']
    assert prompt['prompts'] == [{'text': 'Continue connecting (yes/no)? ', 'echo': True}]
    assert kh.read_text() == f'hpc.example ssh-rsa {key.get_base64()}\n'
    s._check_host_key('hpc.example', 22, key)  # now known: no second prompt
    assert len(rec.of('prompt')) == 1


def test_non_default_port_uses_bracketed_known_hosts_name(s, rsa_keys, known_hosts):
    """Like OpenSSH, a host on another port is stored as [host]:port."""
    kh, _ = known_hosts
    s.add_listener(Recorder(s, answers=[['Y']]))  # 'y' in any case counts as yes
    s._check_host_key('10.0.0.1', 2222, rsa_keys[0])
    assert kh.read_text().startswith('[10.0.0.1]:2222 ssh-rsa ')


@pytest.mark.parametrize('answer', [['no'], [''], ['yess']])
def test_unknown_host_refused_unless_yes(s, rsa_keys, known_hosts, answer):
    """Anything but yes/y refuses the key and stores nothing."""
    kh, _ = known_hosts
    s.add_listener(Recorder(s, answers=[answer]))
    with pytest.raises(hpc.HpcError, match='Host key not accepted'):
        s._check_host_key('hpc.example', 22, rsa_keys[0])
    assert not kh.exists()


def test_host_in_users_ssh_known_hosts_is_trusted(s, rsa_keys, known_hosts):
    """~/.ssh/known_hosts is honored too: a host the user already trusts
    with plain ssh connects without a prompt."""
    _, home = known_hosts
    key, _ = rsa_keys
    (home / '.ssh').mkdir()
    (home / '.ssh' / 'known_hosts').write_text(f'hpc.example ssh-rsa {key.get_base64()}\n')
    rec = Recorder(s)
    s.add_listener(rec)
    s._check_host_key('hpc.example', 22, key)
    assert rec.of('prompt') == []


def test_changed_host_key_is_refused_without_asking(s, rsa_keys, known_hosts):
    """A different key for a known host is the man-in-the-middle case:
    refuse outright (no 'continue?' prompt) and say so."""
    kh, _ = known_hosts
    old, new = rsa_keys
    kh.parent.mkdir(parents=True)
    kh.write_text(f'hpc.example ssh-rsa {old.get_base64()}\n')
    rec = Recorder(s)
    s.add_listener(rec)
    with pytest.raises(hpc.HpcError, match='CHANGED'):
        s._check_host_key('hpc.example', 22, new)
    assert rec.of('prompt') == []
    assert kh.read_text().count('\n') == 1  # the old entry is not replaced


def test_unreadable_known_hosts_is_ignored(s, rsa_keys, known_hosts, monkeypatch):
    """A known_hosts file paramiko can't load doesn't break connecting; the
    host is then just treated as unknown (asked)."""
    kh, _ = known_hosts
    kh.parent.mkdir(parents=True)
    kh.write_text('whatever')

    def boom(self, filename):
        raise IOError('bad file')

    monkeypatch.setattr(paramiko.HostKeys, 'load', boom)
    rec = Recorder(s, answers=[['yes']])
    s.add_listener(rec)
    s._check_host_key('hpc.example', 22, rsa_keys[0])
    assert len(rec.of('prompt')) == 1


# ---------------------------------------------------------------- _authenticate

def test_auth_none_accepted_skips_everything_else(s):
    """Some servers accept 'none' (e.g. GSSAPI-trusted hosts): nothing is
    asked and no other method is tried."""
    t = FakeAuthTransport(none='ok')
    s._authenticate(t, 'u', '/some/key')
    assert t.calls == [('none', 'u')]


def test_auth_none_ssh_exception_assumes_all_methods(s):
    """If 'none' fails without listing methods, every method is assumed
    possible - here keyboard-interactive is tried."""
    s._password = 'pw'
    t = FakeAuthTransport(none='ssh', kbd_rounds=[[[('Password: ', False)]]])
    s._authenticate(t, 'u', None)
    assert t.calls[-1] == ('kbd', [['pw']])


def test_publickey_partial_success_then_password(s, monkeypatch):
    """Key plus password: auth_publickey returns the methods still needed
    (partial success); the key is loaded once and then keyboard-interactive
    answers the password prompt. 'Public key accepted.' is shown in the terminal."""
    key = object()
    s._password = 'pw'
    monkeypatch.setattr(s, '_load_key', lambda path: key)
    t = FakeAuthTransport(none=['publickey', 'keyboard-interactive'], pubkey_result=['keyboard-interactive'],
                          kbd_rounds=[[[('Password: ', False)]]])
    rec = Recorder(s)
    s.add_listener(rec)
    s._authenticate(t, 'u', '~/.ssh/id_rsa')
    assert t.calls[1] == ('publickey', 'u', key)
    assert t.calls[2] == ('kbd', [['pw']])
    assert 'Public key accepted.' in rec.output()


def test_publickey_full_success_needs_nothing_more(s, monkeypatch):
    """A key alone is enough on some clusters: no prompt at all."""
    monkeypatch.setattr(s, '_load_key', lambda path: 'KEY')
    t = FakeAuthTransport(none=['publickey', 'keyboard-interactive'], pubkey_result=[])
    rec = Recorder(s)
    s.add_listener(rec)
    s._authenticate(t, 'u', 'id')
    assert [c[0] for c in t.calls] == ['none', 'publickey'] and rec.of('prompt') == []


def test_key_not_used_when_server_does_not_offer_publickey(s, monkeypatch):
    """A key path is only used when the server offers publickey - it is not
    even loaded otherwise (no passphrase prompt for nothing)."""
    def fail(path):
        raise AssertionError('key loaded')

    monkeypatch.setattr(s, '_load_key', fail)
    s._password = 'pw'
    t = FakeAuthTransport(none=['keyboard-interactive'], kbd_rounds=[[[('Password: ', False)]]])
    s._authenticate(t, 'u', 'id_rsa')
    assert t.calls[-1] == ('kbd', [['pw']])


def test_page_password_answers_every_field_of_one_password_round(s):
    """A round with only password fields (all hidden and saying
    'password') is answered with the page password, without a prompt."""
    s._password = 'pw'
    t = FakeAuthTransport(none=['keyboard-interactive'], kbd_rounds=[[[('Password: ', False), ('password again', False)]]])
    rec = Recorder(s)
    s.add_listener(rec)
    s._authenticate(t, 'u', None)
    assert t.calls[-1] == ('kbd', [['pw', 'pw']])
    assert rec.of('prompt') == [] and s._password is None


def test_empty_info_request_gets_empty_answer(s):
    """Servers may send a keyboard-interactive round with no prompts (just
    a banner); the handler answers [] without asking the page."""
    t = FakeAuthTransport(none=['keyboard-interactive'], kbd_rounds=[[[]]])
    rec = Recorder(s)
    s.add_listener(rec)
    s._authenticate(t, 'u', None)
    assert t.calls[-1] == ('kbd', [[]]) and rec.of('prompt') == []


def test_no_page_password_fails_without_asking(s):
    """The password comes from the login form only: with none given, a
    password prompt fails the login and nothing is asked on the page."""
    t = FakeAuthTransport(none=['keyboard-interactive'], kbd_rounds=[[[('Password: ', False)]]])
    rec = Recorder(s)
    s.add_listener(rec)
    with pytest.raises(hpc.HpcError, match='Enter a password'):
        s._authenticate(t, 'u', None)
    assert rec.of('prompt') == []


def test_second_password_prompt_means_the_password_was_wrong(s):
    """If the server asks for the password again, that is an error - the
    user is not asked in a loop."""
    s._password = 'bad'
    t = FakeAuthTransport(none=['keyboard-interactive'],
                          kbd_rounds=[[[('Password: ', False)]], [[('Password: ', False)]]],
                          kbd_check=lambda answers: ['keyboard-interactive'])
    rec = Recorder(s)
    s.add_listener(rec)
    with pytest.raises(hpc.HpcError, match='Password not accepted'):
        s._authenticate(t, 'u', None)
    assert rec.of('prompt') == []


@pytest.mark.parametrize('extra', [
    [('Extra question: ', True)],
    [('Extra question: ', False)],
    [('Password: ', False), ('Extra question: ', True)],
])
def test_a_server_asking_for_more_than_a_password_fails_neutrally(s, extra):
    """Any prompt that is not a password prompt fails the login with a plain
    message. Nothing is relayed to the page and the page password is not sent."""
    s._password = 'pw'
    t = FakeAuthTransport(none=['keyboard-interactive'], kbd_rounds=[[extra]])
    rec = Recorder(s)
    s.add_listener(rec)
    with pytest.raises(hpc.HpcError, match='asked for more than a password'):
        s._authenticate(t, 'u', None)
    assert rec.of('prompt') == [] and t.calls == [('none', 'u')]


def test_password_method_with_page_password(s):
    """Plain 'password' auth: the page password is sent and cleared."""
    s._password = 'pw'
    t = FakeAuthTransport(none=['password'], pw_ok='pw')
    s._authenticate(t, 'alice', None)
    assert t.calls[-1] == ('password', 'alice', 'pw') and s._password is None


def test_password_method_without_a_password_fails(s):
    """No page password: the login fails and nothing is asked on the page."""
    t = FakeAuthTransport(none=['password'], pw_ok='typed')
    rec = Recorder(s)
    s.add_listener(rec)
    with pytest.raises(hpc.HpcError, match='Enter a password'):
        s._authenticate(t, 'alice', None)
    assert rec.of('prompt') == [] and t.calls == [('none', 'alice')]


def test_password_method_wrong_password_is_not_asked_again(s):
    """A wrong page password with 'password' auth fails on the second
    round instead of prompting."""
    s._password = 'bad'
    t = FakeAuthTransport(none=['password'], pw_ok='good')
    rec = Recorder(s)
    s.add_listener(rec)
    with pytest.raises(hpc.HpcError, match='Password not accepted'):
        s._authenticate(t, 'alice', None)
    assert rec.of('prompt') == []


@pytest.mark.parametrize('allowed, shown', [(['publickey'], 'publickey'), (['gssapi-with-mic', 'hostbased'],
                                                                           'gssapi-with-mic, hostbased')])
def test_no_supported_method(s, allowed, shown):
    """Server offers only methods we can't do (publickey without a key):
    a clear error listing what it offers."""
    t = FakeAuthTransport(none=allowed)
    with pytest.raises(hpc.HpcError, match=f'server offers: {shown}'):
        s._authenticate(t, 'u', None)


def test_gives_up_after_four_rounds(s):
    """A server that keeps asking (never authenticates) is abandoned after
    4 rounds with 'Authentication failed.'."""
    t = FakeAuthTransport(none=['keyboard-interactive'], kbd_rounds=[[[]]] * 5,
                          kbd_check=lambda answers: ['keyboard-interactive'])
    with pytest.raises(hpc.HpcError, match='Authentication failed'):
        s._authenticate(t, 'u', None)
    assert len([c for c in t.calls if c[0] == 'kbd']) == 4


def test_is_password_rule():
    """_is_password: hidden AND mentions 'password' (any case)."""
    assert hpc._is_password('Password: ', False)
    assert hpc._is_password('alice@x PASSWORD:', False)
    assert not hpc._is_password('Password: ', True)
    assert not hpc._is_password('Favorite color: ', False)
    assert not hpc._is_password(None, False)


# ---------------------------------------------------------------- _load_key

def test_load_key_missing_file(s, tmp_path):
    """A key path that doesn't exist is a clear error, not a paramiko trace."""
    with pytest.raises(hpc.HpcError, match='Key file not found'):
        s._load_key(tmp_path / 'nope')


def test_load_unencrypted_key(s, tmp_path, rsa_keys):
    """An unencrypted key loads without asking anything."""
    p = tmp_path / 'id_rsa'
    rsa_keys[0].write_private_key_file(str(p))
    rec = Recorder(s)
    s.add_listener(rec)
    assert s._load_key(p).get_base64() == rsa_keys[0].get_base64()
    assert rec.of('prompt') == []


def test_encrypted_key_asks_for_passphrase(s, tmp_path, rsa_keys):
    """An encrypted key: the passphrase is asked (hidden) on the page, the
    key loads with it, and the passphrase never appears in events."""
    p = tmp_path / 'id_rsa'
    rsa_keys[0].write_private_key_file(str(p), password='phrase-123')
    rec = Recorder(s, answers=[['phrase-123']])
    s.add_listener(rec)
    assert s._load_key(p).get_base64() == rsa_keys[0].get_base64()
    (prompt,) = rec.of('prompt')
    assert prompt['title'] == 'Key passphrase'
    assert prompt['prompts'] == [{'text': 'Passphrase for id_rsa: ', 'echo': False}]
    assert 'phrase-123' not in str(rec.events)


# ---------------------------------------------------------------- connect / disconnect state machine

class FakeShell:
    """The interactive shell channel: recv() blocks on a queue the test feeds;
    b'' means the server closed the shell."""

    def __init__(self):
        import queue
        self.q = queue.Queue()
        self.sent = []
        self.pty = None
        self.resized = []
        self.closed = False

    def get_pty(self, term, width, height):
        self.pty = (term, width, height)

    def invoke_shell(self):
        pass

    def recv(self, n):
        return self.q.get(timeout=5)

    def send(self, data):
        self.sent.append(data)

    def resize_pty(self, width, height):
        self.resized.append((width, height))

    def close(self):
        self.closed = True
        self.q.put(b'')


class FakeConnTransport:
    def __init__(self, sock):
        self.sock = sock
        self.shell = FakeShell()
        self.keepalive = None
        self.closed = False
        self.authenticated = True
        self.options = type('Options', (), {'key_types': ('ssh-ed25519', 'rsa-sha2-512', 'ssh-rsa')})()

    def get_security_options(self):
        return self.options

    def start_client(self, timeout):
        pass

    def get_remote_server_key(self):
        return 'HOSTKEY'

    def set_keepalive(self, n):
        self.keepalive = n

    def open_session(self):
        return self.shell

    def is_authenticated(self):
        return self.authenticated and not self.closed

    def close(self):
        self.closed = True


@pytest.fixture
def fake_net(monkeypatch):
    """Socket + paramiko.Transport replaced; host-key check and auth
    recorded (they are tested above); the job poller is not started."""
    made = {}

    def create_connection(addr, timeout):
        made['addr'] = addr
        if addr[0] == 'unreachable':
            raise OSError('Connection refused')
        return 'SOCK'

    def transport(sock):
        made['t'] = FakeConnTransport(sock)
        return made['t']

    monkeypatch.setattr(hpc.socket, 'create_connection', create_connection)
    monkeypatch.setattr(paramiko, 'Transport', transport)
    polls = []
    monkeypatch.setattr(hpc, '_poller', type('P', (), {'start': lambda self: polls.append(1)})())
    made['polls'] = polls
    return made


def _patch_login(s, monkeypatch, seen, auth_error=None):
    monkeypatch.setattr(s, '_check_host_key', lambda host, port, key: seen.append(('hostkey', host, port, key)))

    def auth(t, user, key_path):
        seen.append(('auth', user, key_path, s._password))
        if auth_error:
            raise auth_error

    monkeypatch.setattr(s, '_authenticate', auth)


def test_connect_success_walks_connecting_to_connected(s, fake_net, monkeypatch):
    """connect() returns at once; the thread goes connecting -> connected,
    opens an xterm pty at the terminal size, sets keepalive, starts the job
    poller and clears the password once logged in."""
    seen = []
    _patch_login(s, monkeypatch, seen)
    rec = Recorder(s)
    s.add_listener(rec)
    s.resize(100, 40)
    s.connect('hpc.example', 2222, 'alice', key_path='k', password='pw')
    assert _wait(lambda: s.state == 'connected')
    t = fake_net['t']
    assert fake_net['addr'] == ('hpc.example', 2222)
    assert seen == [('hostkey', 'hpc.example', 2222, 'HOSTKEY'), ('auth', 'alice', 'k', 'pw')]
    assert rec.states() == ['disconnected', 'connecting', 'connected']
    assert s.status()['message'] == 'Connected to hpc.example' and (s.host, s.user) == ('hpc.example', 'alice')
    assert t.shell.pty == ('xterm-256color', 100, 40) and t.keepalive == 30
    assert s.transport is t and s.shell is t.shell
    assert _wait(lambda: fake_net['polls'] == [1])  # started right after 'connected'
    assert s._password is None
    assert 'pw' not in str(rec.events)
    s.disconnect()


def test_shell_output_send_resize_and_remote_close(s, fake_net, monkeypatch):
    """Shell bytes become output events; send() writes UTF-8 to the shell;
    resize() clamps to at least 20x5 and resizes the pty; when the server
    closes the shell the session says so and goes 'disconnected'."""
    _patch_login(s, monkeypatch, [])
    rec = Recorder(s)
    s.add_listener(rec)
    s.connect('h', 22, 'u')
    assert _wait(lambda: s.state == 'connected')
    shell = fake_net['t'].shell
    shell.q.put('héllo $ '.encode('utf-8'))
    assert _wait(lambda: 'héllo $ ' in rec.output())
    s.send('ls é\r')
    assert shell.sent == ['ls é\r'.encode('utf-8')]
    s.resize(5, 2)
    assert shell.resized == [(20, 5)] and s._size == (20, 5)
    shell.q.put(b'')
    assert _wait(lambda: s.state == 'disconnected')
    assert '[connection closed]' in rec.output()
    assert s.message == 'Connection closed' and s.transport is None and fake_net['t'].closed


def test_connect_failure_goes_to_error_and_clears_password(s, fake_net, monkeypatch):
    """A failure anywhere in _connect (here: auth) ends in state 'error'
    with the message (also printed red in the terminal), the transport
    closed, and the password dropped."""
    _patch_login(s, monkeypatch, [], auth_error=hpc.HpcError('Password not accepted - check it'))
    rec = Recorder(s)
    s.add_listener(rec)
    s.connect('h', 22, 'u', password='hunter2-secret')
    assert _wait(lambda: s.state == 'error')
    assert s.message.startswith('Password not accepted')
    assert '\x1b[31mPassword not accepted' in rec.output()
    assert s.transport is None and s._password is None
    assert fake_net['polls'] == []
    assert 'hunter2-secret' not in str(rec.events)


def test_failed_login_closes_the_half_open_transport(s, fake_net, monkeypatch):
    """After a failed login the SSH transport that was opened for it should
    be closed (socket and paramiko's reader thread released)."""
    _patch_login(s, monkeypatch, [], auth_error=hpc.HpcError('Authentication failed.'))
    s.connect('h', 22, 'u')
    assert _wait(lambda: s.state == 'error')
    assert fake_net['t'].closed


def test_unreachable_host_is_an_error(s, fake_net):
    """Network errors (socket) also end in 'error' with their message."""
    s.connect('unreachable', 22, 'u')
    assert _wait(lambda: s.state == 'error')
    assert 'Connection refused' in s.message


def test_connect_while_connected_or_connecting_is_refused(s):
    """Only one login at a time: connect() in connecting/auth/connected
    raises; after an error or disconnect it is allowed again."""
    for state in ('connecting', 'auth', 'connected'):
        s.state = state
        with pytest.raises(hpc.HpcError, match='Already connected'):
            s.connect('h', 22, 'u')


def test_connect_clears_scrollback_and_defaults_port(s, fake_net, monkeypatch):
    """A new connect starts a fresh scrollback, and port 0/None means 22."""
    _patch_login(s, monkeypatch, [])
    s._output('old session text')
    s.connect('h', None, 'u')
    assert b'old session text' not in bytes(s._scrollback)
    assert _wait(lambda: s.state == 'connected')
    assert fake_net['addr'] == ('h', 22)
    s.disconnect()


def test_disconnect_cancels_a_waiting_prompt(s, fake_net, monkeypatch):
    """Disconnect while the login waits for a host-key answer: the waiting prompt is
    canceled (the connect thread ends instead of hanging), and the final
    state is 'disconnected' - not left in 'auth'."""
    monkeypatch.setattr(s, '_check_host_key', lambda *a: None)
    monkeypatch.setattr(s, '_authenticate', lambda t, u, k: s._ask('Unknown host', '', [('Continue connecting (yes/no)? ', True)]))
    rec = Recorder(s)
    s.add_listener(rec)
    s.connect('h', 22, 'u')
    assert _wait(lambda: s._pending_prompt is not None)
    s.disconnect()
    assert _wait(lambda: s._pending_prompt is None)
    assert _wait(lambda: rec.states()[-1] in ('disconnected', 'error'))
    assert s.transport is None


def test_disconnect_closes_shell_and_transport(s):
    """disconnect() closes both channel and transport, even when closing
    one of them raises, and emits 'Disconnected'."""
    class Boom:
        def close(self):
            raise OSError('already closed')

    shell, t = FakeShell(), Boom()
    s.shell, s.transport, s.state = shell, t, 'connected'
    rec = Recorder(s)
    s.add_listener(rec)
    s.disconnect()
    assert shell.closed and s.shell is None and s.transport is None
    assert rec.events[-1]['state'] == 'disconnected' and rec.events[-1]['message'] == 'Disconnected'


def test_send_and_resize_without_shell_are_noops(s):
    """Typing in the terminal before connecting does nothing (no error);
    resize still remembers the size for the next pty."""
    s.send('ls\r')
    s.resize(200, 50)
    assert s._size == (200, 50)


def test_resize_errors_are_swallowed(s):
    """A pty resize failing (channel closing) must not raise into the
    websocket handler."""
    class Chan:
        def resize_pty(self, width, height):
            raise EOFError

    s.shell = Chan()
    s.resize(80, 24)


def test_pump_of_an_old_shell_does_not_disconnect_the_new_one(s):
    """_pump only tears down the session if its channel is still the
    current shell - a stale pump from an earlier login ending must not
    disconnect a newer session."""
    old = FakeShell()
    s.shell = FakeShell()
    s.state = 'connected'
    old.q.put(b'')
    s._pump(old)
    assert s.state == 'connected' and s.shell is not None


# ---------------------------------------------------------------- exec helpers

class FakeExecChan:
    """An exec channel whose command has already ended: its output waits in the buffers."""

    def __init__(self, rc=0, out=b'', err=b'', exc=None):
        self.rc, self.exc = rc, exc
        self.out, self.err = io.BytesIO(out), io.BytesIO(err)
        self.out_left, self.err_left = len(out), len(err)
        self.cmd = self.timeout = None
        self.closed = False
        self.eof_received = True

    def settimeout(self, t):
        self.timeout = t

    def exec_command(self, cmd):
        self.cmd = cmd
        if self.exc:
            raise self.exc

    def recv_ready(self):
        return self.out.tell() < self.out_left

    def recv(self, n):
        return self.out.read(n)

    def recv_stderr_ready(self):
        return self.err.tell() < self.err_left

    def recv_stderr(self, n):
        return self.err.read(n)

    def exit_status_ready(self):
        return True

    def recv_exit_status(self):
        return self.rc

    def close(self):
        self.closed = True


class ExecTransport:
    def __init__(self, chan, authenticated=True):
        self.chan, self.authenticated = chan, authenticated

    def is_authenticated(self):
        return self.authenticated

    def open_session(self):
        return self.chan


def test_require_when_disconnected_or_not_authenticated(s):
    """Everything that talks to the cluster first calls _require: no
    transport, or one that isn't authenticated (mid-login), is an error
    telling the user to connect."""
    with pytest.raises(hpc.HpcError, match='Not connected'):
        s._require()
    s.transport = ExecTransport(None, authenticated=False)
    with pytest.raises(hpc.HpcError, match='Not connected'):
        s._require()
    s.transport = ExecTransport(None)
    assert s._require() is s.transport


def test_run_returns_rc_stdout_stderr_and_closes_channel(s):
    """run() uses a new exec channel on the same login (no second login),
    with the timeout, decodes output as UTF-8 and closes the channel."""
    chan = FakeExecChan(rc=3, out='ok é\n'.encode(), err=b'warn\n')
    s.transport = ExecTransport(chan)
    assert s.run('squeue -u me', timeout=12) == (3, 'ok é\n', 'warn\n')
    assert chan.cmd == 'squeue -u me' and chan.timeout == 12 and chan.closed


def test_run_closes_channel_on_error(s):
    """Even if exec fails, the channel is closed (no leaked channels)."""
    chan = FakeExecChan(exc=paramiko.SSHException('channel closed'))
    s.transport = ExecTransport(chan)
    with pytest.raises(hpc.HpcError, match='dropped'):  # a dropped login is a message, not a 500
        s.run('x')
    assert chan.closed


def test_run_quiet_returns_stdout_only_on_success(s):
    """run_quiet: stdout when rc == 0, '' otherwise (used for optional
    probes like sacctmgr, where failure just means 'nothing')."""
    s.transport = ExecTransport(FakeExecChan(rc=0, out=b'yes\n'))
    assert s.run_quiet('x') == 'yes\n'
    s.transport = ExecTransport(FakeExecChan(rc=1, out=b'partial', err=b'no'))
    assert s.run_quiet('x') == ''


def test_run_when_disconnected_raises(s):
    """run() without a login raises the 'Not connected' HpcError."""
    with pytest.raises(hpc.HpcError, match='Not connected'):
        s.run('ls')


def test_sftp_is_opened_on_the_session_transport(s, monkeypatch):
    """sftp() reuses the logged-in transport (SFTPClient.from_transport),
    and refuses when disconnected."""
    with pytest.raises(hpc.HpcError, match='Not connected'):
        s.sftp()
    s.transport = ExecTransport(None)
    seen = []
    monkeypatch.setattr(paramiko.SFTPClient, 'from_transport', classmethod(lambda cls, t: seen.append(t) or 'SFTP'))
    assert s.sftp() == 'SFTP' and seen == [s.transport]


def test_answer_from_another_thread_unblocks_ask(s):
    """The real flow: _ask blocks the connect thread; answer() arrives
    from the websocket thread."""
    out = {}
    t = threading.Thread(target=lambda: out.update(a=s._ask('Unknown host', '', [('Continue connecting (yes/no)? ', True)])))
    t.start()
    assert _wait(lambda: s._pending_prompt is not None)
    s.answer(['2'])
    t.join(2)
    assert out['a'] == ['2']


def test_a_command_past_its_timeout_is_a_message(s):
    import socket

    chan = FakeExecChan(exc=socket.timeout('timed out'))
    s.transport = ExecTransport(chan)
    with pytest.raises(hpc.HpcError, match='did not answer within'):
        s.run('squeue -u me', timeout=5)
    assert chan.closed


def test_a_second_connect_while_connecting_is_refused(s, monkeypatch):
    monkeypatch.setattr(hpc.threading, 'Thread', lambda *a, **k: type('T', (), {'start': lambda self: None})())
    s.connect('h', 22, 'u')
    assert s.state == 'connecting'
    with pytest.raises(hpc.HpcError, match='Already connected'):
        s.connect('h', 22, 'u')
