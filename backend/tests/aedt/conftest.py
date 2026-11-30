"""Opt-in real-AEDT suite: builds tiny models through the app's real build
path (sim_worker.py -> ansys_build.build) and checks them in pyaedt.

These tests launch Ansys Electronics Desktop GRAPHICALLY (a window opens and
closes for each build and each inspection), take minutes each, and need AEDT
2025 R2. They are skipped unless explicitly asked for:

    .venv\\Scripts\\python.exe -m pytest backend/tests/aedt -m aedt
    (or set ANSYS_SIM_AEDT_TESTS=1)

Run them one at a time (no pytest-xdist): one AEDT at a time. Every AEDT the
suite starts is closed (or killed) again; an AEDT that was already running
before the suite started, or that the user opens while it runs, is never touched
(aedt_support._started_by_us).
"""
from __future__ import annotations

import os
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parent))

import aedt_support  # noqa: E402


def _requested(config) -> bool:
    if os.environ.get('ANSYS_SIM_AEDT_TESTS') == '1':
        return True
    expr = (config.getoption('markexpr', default='') or '').replace(' ', '')
    return 'aedt' in expr and 'notaedt' not in expr


def pytest_collection_modifyitems(config, items):
    here = Path(__file__).resolve().parent
    mine = [it for it in items if here in Path(str(it.fspath)).resolve().parents]
    for it in mine:
        it.add_marker(pytest.mark.aedt)
    if not mine:
        return
    if not _requested(config):
        skip = pytest.mark.skip(reason='real-AEDT test: run with -m aedt (or ANSYS_SIM_AEDT_TESTS=1)')
    elif not aedt_support.aedt_installed():
        skip = pytest.mark.skip(reason=f'AEDT 2025 R2 not found at {aedt_support.AEDT_ROOT}')
    else:
        return
    for it in mine:
        it.add_marker(skip)


@pytest.fixture(scope='session', autouse=True)
def _no_leftover_aedt(request):
    """Whatever AEDT this session starts, none is left open at the end."""
    if not _requested(request.config) or not aedt_support.aedt_installed():
        yield
        return
    before = aedt_support.aedt_pids()
    yield
    aedt_support.kill_new_aedt(before, grace_s=30)


@pytest.fixture
def build(tmp_path):
    """build(name, design, settings, messages_for=()) -> aedt_support.BuildRun"""

    def _build(name, design, settings, messages_for=()):
        return aedt_support.run_build(tmp_path / name, name, design, settings, messages_for)

    return _build
