"""Background AEDT sessions and the project lock (services/sim_jobs.py: aedt_processes, close_background_aedt).

Why this exists: a build or results export runs AEDT non-graphically (ansysedt.exe with -ng on its command line). When such
a session is left behind (a crash, a killed worker) it keeps the project's <name>.aedt.lock, and the next build or export
refuses the project. "Close background AEDT" on the Results page stops only those non-graphical sessions - never an AEDT
the user has open - and removes the stale lock when no AEDT at all is left.

Rules specified here:
- aedt_processes() lists every AEDT process (ansysedt.exe on Windows, ansysedt on Linux) with psutil, the same on every
  OS, and returns [{'pid', 'cmd', 'graphical'}]; graphical means no ' -ng' argument (case-insensitive). A process whose
  command line cannot be read counts as graphical (never killed). Other processes are not listed.
- close_background_aedt keeps the lock when it cannot be deleted (still held): 'lock_removed' False, 'locked' True.
"""
import json
from pathlib import Path
from types import SimpleNamespace

import pytest

from backend.services import sim_jobs


@pytest.fixture
def procs(monkeypatch):
    """psutil.process_iter answers with `rows` (pid, name, cmdline)."""
    import psutil

    state = SimpleNamespace(rows=[], attrs=None)

    def process_iter(attrs=None):
        state.attrs = attrs
        return [SimpleNamespace(info={'pid': pid, 'name': name, 'cmdline': cmd}) for pid, name, cmd in state.rows]

    monkeypatch.setattr(psutil, 'process_iter', process_iter)
    return state


def test_every_aedt_process_is_listed_with_whether_it_is_graphical(procs):
    procs.rows = [
        (10, 'ansysedt.exe', ['C:/AnsysEM/ansysedt.exe', '-ng', '-features=beta']),
        (20, 'ANSYSEDT.EXE', ['C:/AnsysEM/ansysedt.exe']),
        (30, 'ansysedt', ['/opt/AnsysEM/v242/Linux64/ansysedt', '-NG']),  # Linux
        (40, 'ansysedt.exe', None),  # no access to its command line: treated as graphical (never killed)
        (50, 'python.exe', ['python', 'ansysedt -ng']),  # not AEDT
    ]
    assert sim_jobs.aedt_processes() == [
        {'pid': 10, 'cmd': 'C:/AnsysEM/ansysedt.exe -ng -features=beta', 'graphical': False},
        {'pid': 20, 'cmd': 'C:/AnsysEM/ansysedt.exe', 'graphical': True},
        {'pid': 30, 'cmd': '/opt/AnsysEM/v242/Linux64/ansysedt -NG', 'graphical': False},
        {'pid': 40, 'cmd': '', 'graphical': True},
    ]
    assert set(procs.attrs) == {'pid', 'name', 'cmdline'}


def test_no_aedt_running_lists_nothing_and_is_not_running(procs):
    procs.rows = [(1, 'systemd', ['/sbin/init'])]
    assert sim_jobs.aedt_processes() == []
    assert sim_jobs._aedt_running() is False
    procs.rows.append((2, 'ansysedt', ['ansysedt']))
    assert sim_jobs._aedt_running() is True


def test_a_lock_that_cannot_be_deleted_is_reported_as_still_locked(tmp_path, monkeypatch):
    aedt = tmp_path / 'p.aedt'
    lock = Path(f'{aedt}.lock')
    lock.write_text('x')
    monkeypatch.setattr(sim_jobs, '_jobs', {})
    monkeypatch.setattr(sim_jobs, 'aedt_processes', lambda: [])
    monkeypatch.setattr(sim_jobs.time, 'sleep', lambda s: None)
    real_unlink = Path.unlink

    def held(self, *a, **k):
        if self == lock:
            raise PermissionError('in use')
        return real_unlink(self, *a, **k)

    monkeypatch.setattr(Path, 'unlink', held)
    assert sim_jobs.close_background_aedt(str(aedt)) == {'killed': [], 'graphical': 0, 'lock_removed': False, 'locked': True}


def test_without_a_lock_there_is_nothing_to_wait_for(tmp_path, monkeypatch):
    monkeypatch.setattr(sim_jobs, '_jobs', {})
    monkeypatch.setattr(sim_jobs, 'aedt_processes', lambda: [])
    monkeypatch.setattr(sim_jobs.time, 'sleep', lambda s: pytest.fail('no lock: no wait'))
    assert sim_jobs.close_background_aedt(str(tmp_path / 'p.aedt')) == {'killed': [], 'graphical': 0, 'lock_removed': False,
                                                                         'locked': False}
