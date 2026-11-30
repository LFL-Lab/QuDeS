"""services/proc_util.py: a child in a group of its own, stopped with everything it started, on every OS.

Rules specified here:
- group_kwargs: Windows -> CREATE_NEW_PROCESS_GROUP (plus CREATE_NO_WINDOW when asked); Linux / macOS -> a new session.
- kill_tree on Windows runs `taskkill /PID <pid> /T /F`; elsewhere it kills the process group the child leads
  (SIGKILL), never the caller's own group (a child that does not lead a group is killed alone), and then every
  descendant psutil found before (those that left the group). A finished Popen is left alone; nothing raises.
- For real (the OS the tests run on): a child and its grandchild both end.
"""
from __future__ import annotations

import signal
import subprocess
import sys
import time
from types import SimpleNamespace

import pytest

from backend.services import proc_util


class Proc:
    def __init__(self, pid=4242, done=False):
        self.pid = pid
        self.done = done

    def poll(self):
        return 0 if self.done else None


@pytest.mark.parametrize('windows, no_window, want', [
    (True, False, {'creationflags': 0x200}),
    (True, True, {'creationflags': 0x200 | 0x08000000}),
    (False, False, {'start_new_session': True}),
    (False, True, {'start_new_session': True}),
])
def test_group_kwargs_per_os(monkeypatch, windows, no_window, want):
    monkeypatch.setattr(proc_util, 'WINDOWS', windows)
    monkeypatch.setattr(subprocess, 'CREATE_NEW_PROCESS_GROUP', 0x200, raising=False)
    monkeypatch.setattr(subprocess, 'CREATE_NO_WINDOW', 0x08000000, raising=False)
    assert proc_util.group_kwargs(no_window) == want


def test_kill_tree_on_windows_runs_taskkill(monkeypatch):
    monkeypatch.setattr(proc_util, 'WINDOWS', True)
    calls = []
    monkeypatch.setattr(proc_util.subprocess, 'run', lambda cmd, **kw: calls.append(cmd))
    proc_util.kill_tree(Proc(pid=999))
    proc_util.kill_tree(123)
    assert calls == [['taskkill', '/PID', '999', '/T', '/F'], ['taskkill', '/PID', '123', '/T', '/F']]


def test_a_finished_process_is_left_alone(monkeypatch):
    monkeypatch.setattr(proc_util.subprocess, 'run', lambda *a, **k: pytest.fail('must not kill'))
    monkeypatch.setattr(proc_util.os, 'killpg', lambda *a: pytest.fail('must not kill'), raising=False)
    proc_util.kill_tree(Proc(done=True))


@pytest.fixture
def posix(monkeypatch):
    """Pretend to be Linux / macOS: record killpg / kill calls; `groups` is each pid's process group."""
    state = SimpleNamespace(groups={0: 1, 4242: 4242}, calls=[], kids=[])
    monkeypatch.setattr(proc_util, 'WINDOWS', False)
    monkeypatch.setattr(proc_util.os, 'getpgid', lambda pid: state.groups[pid], raising=False)
    monkeypatch.setattr(proc_util.os, 'killpg', lambda pid, sig: state.calls.append(('killpg', pid, sig)), raising=False)
    monkeypatch.setattr(proc_util.os, 'kill', lambda pid, sig: state.calls.append(('kill', pid, sig)))
    monkeypatch.setattr(proc_util, '_descendants', lambda pid: state.kids)
    monkeypatch.setattr(proc_util.signal, 'SIGKILL', getattr(signal, 'SIGKILL', 9), raising=False)
    monkeypatch.setattr(proc_util.subprocess, 'run', lambda *a, **k: pytest.fail('no taskkill off Windows'))
    return state


def test_posix_kills_the_group_the_child_leads_and_stray_descendants(posix):
    stray = SimpleNamespace(killed=False)
    stray.kill = lambda: setattr(stray, 'killed', True)
    posix.kids = [stray]
    proc_util.kill_tree(Proc(pid=4242))
    assert posix.calls == [('killpg', 4242, proc_util.signal.SIGKILL)] and stray.killed


def test_posix_never_kills_its_own_group(posix):
    posix.groups[77] = 1  # same group as the caller: not started with a session of its own
    proc_util.kill_tree(77)
    assert posix.calls == [('kill', 77, proc_util.signal.SIGKILL)]


def test_posix_a_vanished_process_raises_nothing(posix, monkeypatch):
    def gone(pid):
        raise ProcessLookupError

    monkeypatch.setattr(proc_util.os, 'getpgid', gone, raising=False)
    proc_util.kill_tree(Proc(pid=4242))  # no error
    assert posix.calls == []


def test_popen_group_passes_the_group_flags(monkeypatch):
    seen = {}
    monkeypatch.setattr(proc_util, 'WINDOWS', False)
    monkeypatch.setattr(proc_util.subprocess, 'Popen', lambda cmd, **kw: seen.update(cmd=cmd, **kw))
    proc_util.popen_group(['x'], cwd='/tmp')
    assert seen == {'cmd': ['x'], 'start_new_session': True, 'cwd': '/tmp'}


def test_for_real_the_child_and_its_grandchild_end(tmp_path):
    """A child that starts a grandchild: kill_tree ends both (taskkill /T on Windows, the group elsewhere)."""
    import psutil

    script = tmp_path / 'parent.py'
    script.write_text('import subprocess, sys, time\n'
                      'g = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(60)"])\n'
                      'print(g.pid, flush=True)\n'
                      'time.sleep(60)\n', encoding='utf-8')
    proc = proc_util.popen_group([sys.executable, str(script)], stdout=subprocess.PIPE, text=True)
    grandchild = int(proc.stdout.readline())
    proc_util.kill_tree(proc)
    proc.wait(timeout=15)

    def alive():
        try:
            return psutil.Process(grandchild).status() != psutil.STATUS_ZOMBIE
        except psutil.NoSuchProcess:
            return False

    t0 = time.time()
    while alive() and time.time() - t0 < 15:
        time.sleep(0.1)
    assert not alive()
