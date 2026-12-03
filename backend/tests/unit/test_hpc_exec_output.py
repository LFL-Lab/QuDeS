"""hpc.Session.run against a real SSH server (paramiko's, over a socket pair): how a command's output is read.

Rules:
- standard output and standard error are read together, so a command that writes much to both, more than the SSH
  window holds, finishes and both streams arrive whole;
- the read ends at the timeout however slowly the output arrives, with the usual "did not answer" message;
- standard output longer than RUN_OUTPUT_MAX is an error, never silently cut; standard error keeps its first
  RUN_ERROR_MAX bytes and the command still succeeds.
"""
from __future__ import annotations

import socket
import threading
import time

import paramiko
import pytest

from backend.services import hpc

CHUNK = 50_000


def _commands(chan, cmd: str) -> None:
    """The fake cluster's commands: each writes its output to the channel, then exits."""
    time.sleep(0.2)  # after the server has accepted the exec request, as sshd does before the command runs
    try:
        if cmd == 'both':  # 4 MB to each stream, interleaved: twice the SSH window, both must be read as they come
            for _ in range(80):
                chan.sendall(b'o' * CHUNK)
                chan.sendall_stderr(b'e' * CHUNK)
            chan.send_exit_status(0)
        elif cmd == 'big':
            chan.sendall(b'x' * (hpc.RUN_OUTPUT_MAX + CHUNK))
            chan.send_exit_status(0)
        elif cmd == 'noisy':
            chan.sendall(b'ok\n')
            chan.sendall_stderr(b'w' * (hpc.RUN_ERROR_MAX + CHUNK))
            chan.send_exit_status(3)
        elif cmd == 'trickle':  # never quiet for long, never done in time
            for _ in range(40):
                chan.sendall(b'.')
                time.sleep(0.1)
            chan.send_exit_status(0)
        elif cmd == 'hang':
            time.sleep(3)
            chan.send_exit_status(0)
        chan.shutdown_write()
        chan.close()
    except (OSError, EOFError, paramiko.SSHException):
        pass  # the client stopped reading and closed the channel


class _Server(paramiko.ServerInterface):
    def get_allowed_auths(self, username):
        return 'none'

    def check_auth_none(self, username):
        return paramiko.AUTH_SUCCESSFUL

    def check_channel_request(self, kind, chanid):
        return paramiko.OPEN_SUCCEEDED

    def check_channel_exec_request(self, channel, command):
        threading.Thread(target=_commands, args=(channel, command.decode()), daemon=True).start()
        return True


@pytest.fixture(scope='module')
def host_key():
    return paramiko.RSAKey.generate(2048)


@pytest.fixture
def login(host_key):
    """A Session logged in (auth none) to a paramiko server on the other end of a socket pair."""
    a, b = socket.socketpair()
    server = paramiko.Transport(b)
    server.add_server_key(host_key)
    server.start_server(event=threading.Event(), server=_Server())  # returns at once; the client negotiates below
    client = paramiko.Transport(a)
    client.start_client(timeout=10)
    client.auth_none('alice')
    s = hpc.Session()
    s.host, s.state, s.transport = 'hpc.example', 'connected', client
    yield s
    client.close()
    server.close()


def test_a_command_writing_much_to_both_streams_is_read_whole(login, monkeypatch):
    monkeypatch.setattr(hpc, 'RUN_ERROR_MAX', 8 * 2**20)  # keep all of it here
    rc, out, err = login.run('both', timeout=30)
    assert rc == 0 and out == 'o' * 80 * CHUNK and err == 'e' * 80 * CHUNK


def test_output_that_keeps_trickling_in_still_ends_at_the_timeout(login):
    t0 = time.monotonic()
    with pytest.raises(hpc.HpcError, match='did not answer within 1 s'):
        login.run('trickle', timeout=1)
    assert time.monotonic() - t0 < 2.5


def test_a_command_that_never_ends_ends_at_the_timeout(login):
    with pytest.raises(hpc.HpcError, match='did not answer within 1 s'):
        login.run('hang', timeout=1)


def test_too_much_output_is_an_error_not_a_cut(login, monkeypatch):
    monkeypatch.setattr(hpc, 'RUN_OUTPUT_MAX', 200_000)
    with pytest.raises(hpc.HpcError, match='big printed more than'):
        login.run('big', timeout=30)


def test_long_error_output_is_kept_in_part_and_the_command_still_answers(login, monkeypatch):
    monkeypatch.setattr(hpc, 'RUN_ERROR_MAX', 1000)
    rc, out, err = login.run('noisy', timeout=30)
    assert (rc, out, err) == (3, 'ok\n', 'w' * 1000)
