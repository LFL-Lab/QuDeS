"""The HPC session against a local fake SSH server that asks for a password
(keyboard-interactive): the host key question reaches the listener, the password
from the login goes back, then exec and the interactive shell work on that one
login. A server that asks for anything more than the password fails the login."""
import logging
import socket
import threading
import time

import paramiko
import pytest

from backend.services import hpc


class FakeServer(paramiko.ServerInterface):
    def __init__(self):
        self.more_than_password = False  # ask one more question after the password
        self.exec_cmd = None
        self.exec_event = threading.Event()
        self.shell_event = threading.Event()
        self.shell_channel = None

    def get_allowed_auths(self, username):
        return 'keyboard-interactive'

    def check_auth_interactive(self, username, submethods):
        return paramiko.InteractiveQuery('', 'Cluster login', ('Password: ', False))

    def check_auth_interactive_response(self, responses):
        if list(responses) != ['hunter2']:
            return paramiko.AUTH_FAILED
        if self.more_than_password:
            return paramiko.InteractiveQuery('Extra question', 'One more question', ('Favorite color: ', True))
        return paramiko.AUTH_SUCCESSFUL

    def check_channel_request(self, kind, chanid):
        return paramiko.OPEN_SUCCEEDED if kind == 'session' else paramiko.OPEN_FAILED_ADMINISTRATIVELY_PROHIBITED

    def check_channel_pty_request(self, *args):
        return True

    def check_channel_shell_request(self, channel):
        self.shell_channel = channel
        self.shell_event.set()
        return True

    def check_channel_exec_request(self, channel, command):
        self.exec_cmd = command.decode()

        def reply():
            # like a real server: the answer to the request goes out first (paramiko sends it once this method has
            # returned) - output and the close only after it, or the client sees the channel close before its exec
            # request is answered ('Channel closed'; Python 3.13's thread timing makes that race win every time)
            time.sleep(0.2)
            channel.sendall(b'12345\n')
            channel.send_exit_status(0)
            channel.close()

        threading.Thread(target=reply, daemon=True).start()
        return True


@pytest.fixture
def fake_ssh(tmp_path, monkeypatch):
    monkeypatch.setattr(hpc, 'KNOWN_HOSTS', tmp_path / 'known_hosts')
    monkeypatch.setattr(hpc.Path, 'home', lambda: tmp_path)  # ignore the real ~/.ssh/known_hosts
    host_key = paramiko.RSAKey.generate(2048)
    listener = socket.socket()
    listener.bind(('127.0.0.1', 0))
    listener.listen(1)
    server = FakeServer()
    transports = []

    def serve():
        conn, _ = listener.accept()
        t = paramiko.Transport(conn)
        t.add_server_key(host_key)
        t.start_server(server=server)
        transports.append(t)
        # the shell's channel (an exec channel may be opened first): the one that asked for a shell
        if server.shell_event.wait(20) and server.shell_channel is not None:
            chan = server.shell_channel
            chan.sendall(b'Welcome to the cluster\r\n$ ')
            data = chan.recv(100)
            chan.sendall(b'you typed: ' + data)

    threading.Thread(target=serve, daemon=True).start()
    yield listener.getsockname()[1], server
    for t in transports:
        t.close()
    listener.close()


def _wait(pred, timeout=15):
    t0 = time.time()
    while time.time() - t0 < timeout:
        if pred():
            return True
        time.sleep(0.02)
    return False


def test_password_login_then_exec_and_shell(fake_ssh):
    port, server = fake_ssh
    s = hpc.Session()
    events = []
    s.add_listener(events.append)
    s.connect('127.0.0.1', port, 'alice', password='hunter2')

    def prompts():
        return [e for e in events if e['type'] == 'prompt']

    # The unknown host key is asked like ssh does; the password is not asked, it comes from the login form.
    assert _wait(lambda: len(prompts()) == 1)
    assert 'authenticity' in prompts()[0]['instructions']
    s.answer(['yes'])
    assert _wait(lambda: s.state == 'connected'), s.message
    assert len(prompts()) == 1

    # Same login: exec channel (sbatch etc.) ...
    rc, out, _ = s.run('sbatch --parsable job.sh')
    assert (rc, out.strip(), server.exec_cmd) == (0, '12345', 'sbatch --parsable job.sh')
    # ... and the interactive shell.
    assert _wait(lambda: 'Welcome to the cluster' in ''.join(e.get('data', '') for e in events))
    s.send('ls\r')
    assert _wait(lambda: 'you typed: ls' in ''.join(e.get('data', '') for e in events))
    assert 'hunter2' not in str(events)
    s.disconnect()
    assert s.state == 'disconnected'


def test_login_uses_the_post_quantum_key_exchange(fake_ssh, caplog):
    """A login to a server that speaks mlkem768x25519-sha256 (here paramiko's own server) agrees on it, so the
    session keys do not rest on X25519 alone. The app's paramiko and cryptography must keep offering it first."""
    caplog.set_level(logging.DEBUG, logger='paramiko.transport')
    assert paramiko.Transport(socket.socket()).get_security_options().kex[0] == 'mlkem768x25519-sha256'
    port, _ = fake_ssh
    s = hpc.Session()
    events = []
    s.add_listener(events.append)
    s.connect('127.0.0.1', port, 'alice', password='hunter2')
    assert _wait(lambda: any(e['type'] == 'prompt' for e in events))
    s.answer(['yes'])
    assert _wait(lambda: s.state == 'connected'), s.message
    agreed = [r.getMessage() for r in caplog.records if r.getMessage().startswith('Kex: ')]
    assert agreed and set(agreed) == {'Kex: mlkem768x25519-sha256'}
    s.disconnect()


def test_server_asking_for_more_than_a_password_fails_cleanly(fake_ssh):
    port, server = fake_ssh
    server.more_than_password = True
    s = hpc.Session()
    events = []
    s.add_listener(events.append)
    s.connect('127.0.0.1', port, 'alice', password='hunter2')
    assert _wait(lambda: any(e['type'] == 'prompt' for e in events))
    s.answer(['yes'])
    assert _wait(lambda: s.state == 'error')
    assert 'asked for more than a password' in s.message
    assert s.transport is None
    assert len([e for e in events if e['type'] == 'prompt']) == 1  # only the host key was asked
