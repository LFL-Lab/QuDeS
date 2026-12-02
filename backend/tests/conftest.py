"""Shared fixtures for the web app backend test suite.

Design scripts are written into a temp dir per test, so nothing here depends
on (or touches) any real design notebooks or scripts.
"""
from __future__ import annotations

import atexit
import os
import shutil
import sys
import tempfile
import textwrap
import time
from pathlib import Path

import pytest

_ROOT_DIR = Path(__file__).resolve().parents[2]

# All of the app's files in the app folder (app_paths), tests' too: a gitignored folder in the repo. pytest
# keeps its last three tmp_path runs there; this run's state below is removed when it ends.
_TEST_TMP = _ROOT_DIR / '.test_tmp'
_TEST_TMP.mkdir(exist_ok=True)
os.environ.setdefault('PYTEST_DEBUG_TEMPROOT', str(_TEST_TMP))
_RUN_DIR = Path(tempfile.mkdtemp(prefix='run_', dir=_TEST_TMP))
atexit.register(shutil.rmtree, _RUN_DIR, ignore_errors=True)
# a worker still running at exit can keep its run's folder: gone the next time (a day old, so not a run going on now)
for _old in _TEST_TMP.glob('run_*'):
    if _old != _RUN_DIR and time.time() - _old.stat().st_mtime > 86400:
        shutil.rmtree(_old, ignore_errors=True)
# Keep the design cache (design_loader) and HPC jobs out of the app's user_data/state, so tests never overwrite or
# clear the design the running app has loaded.
os.environ['ANSYS_SIM_STATE_DIR'] = str(_RUN_DIR / 'state')
# Nor into the app folder's user_data (settings, saved layouts).
os.environ.setdefault('QUDES_DATA_DIR', str(_RUN_DIR / 'data'))
# The Simulation Tracker records nothing in the tests but its own (test_tracker.py turns it on)
os.environ.setdefault('QUDES_NO_TRACKER', '1')
# DRC: checks run in-process (never on a running DRC service: nothing listens on port 9) against a vault of the tests' own.
os.environ['QUDES_DRC_SERVICE'] = 'http://127.0.0.1:9'
_DRC_VAULT = _RUN_DIR / 'drc_vault'
_DRC_VAULT.mkdir()
os.environ['QUDES_DRC_VAULT'] = str(_DRC_VAULT)
# Foundry profiles: the tests' own folder (empty: no foundry), never the app's user_data/foundries.
os.environ['QUDES_FOUNDRIES'] = str(_RUN_DIR / 'foundries')
# HPC logins never try the developer's own SSH agent (test_hpc_login_security.py fakes one where it is tested).
os.environ['QUDES_HPC_NO_AGENT'] = '1'

if str(_ROOT_DIR) not in sys.path:
    sys.path.insert(0, str(_ROOT_DIR))


# Small but representative: a qubit, a filleted meander (path + fillet +
# subtract), a custom QComponent defined in a *sibling module* (exercises
# cwd/sys.path handling), and a MetalGUI call at the end like real scripts.
SAMPLE_SCRIPT = '''
from qiskit_metal import designs, MetalGUI, Dict
from qiskit_metal.qlibrary.qubits.transmon_pocket import TransmonPocket
from qiskit_metal.qlibrary.tlines.meandered import RouteMeander
from my_square import MySquare

design = designs.DesignPlanar()
design.overwrite_enabled = True
design.chips.main.size.size_x = '3mm'
design.chips.main.size.size_y = '2mm'

q1 = TransmonPocket(design, 'Q1', options=dict(pos_x='-0.8mm', connection_pads=dict(a=dict(loc_W=+1, loc_H=+1))))
q2 = TransmonPocket(design, 'Q2', options=dict(pos_x='+0.8mm', orientation='180',
                                               connection_pads=dict(a=dict(loc_W=+1, loc_H=+1))))
RouteMeander(design, 'bus', Dict(
    total_length='3mm', fillet='50um',
    pin_inputs=Dict(start_pin=Dict(component='Q1', pin='a'), end_pin=Dict(component='Q2', pin='a')),
))
MySquare(design, 'square', options=dict(pos_y='-0.7mm'))

print('script ran to the end')
gui = MetalGUI(design)
gui.rebuild()
gui.autoscale()
gui.main_window.show()
'''

SIBLING_MODULE = '''
from qiskit_metal import draw
from qiskit_metal.qlibrary.core import QComponent
from qiskit_metal.toolbox_python.attr_dict import Dict


class MySquare(QComponent):
    default_options = Dict(size='100um', pos_x='0um', pos_y='0um')

    def make(self):
        p = self.p
        sq = draw.rectangle(p.size, p.size, p.pos_x, p.pos_y)
        self.add_qgeometry('poly', {'square': sq})
'''


@pytest.fixture
def script_dir(tmp_path):
    d = tmp_path / 'designs'
    d.mkdir()
    return d


@pytest.fixture
def sample_script(script_dir):
    (script_dir / 'my_square.py').write_text(textwrap.dedent(SIBLING_MODULE), encoding='utf-8')
    path = script_dir / 'sample_design.py'
    path.write_text(textwrap.dedent(SAMPLE_SCRIPT), encoding='utf-8')
    return path


@pytest.fixture(scope='session')
def loaded_sample(tmp_path_factory):
    """One real worker run of SAMPLE_SCRIPT shared across tests (each run is
    a full Qiskit Metal import in a child process - seconds, not millis)."""
    from backend.services import design_loader

    d = tmp_path_factory.mktemp('designs')
    (d / 'my_square.py').write_text(textwrap.dedent(SIBLING_MODULE), encoding='utf-8')
    path = d / 'sample_design.py'
    path.write_text(textwrap.dedent(SAMPLE_SCRIPT), encoding='utf-8')
    return design_loader.run_script(path.resolve())


@pytest.fixture
def client():
    from fastapi.testclient import TestClient

    from backend.main import app

    return TestClient(app)


@pytest.fixture(autouse=True)
def _reset_current_design():
    from backend.services import design_loader

    design_loader.clear()
    yield
    design_loader.clear()


@pytest.fixture(autouse=True)
def _plain_computer(monkeypatch):
    """Run every test as on a plain computer, also inside a Codespace or with the LAN opened: the local-only guards
    read these variables, and the tests that need one set it themselves."""
    for name in ('QUDES_CODESPACES', 'CODESPACE_NAME', 'GITHUB_CODESPACES_PORT_FORWARDING_DOMAIN', 'QUDES_LAN'):
        monkeypatch.delenv(name, raising=False)


@pytest.fixture(autouse=True)
def _no_stack_part_shapes(monkeypatch, tmp_path_factory):
    """The IndiumBump / HardStop shapes a user may have drawn in the app folder (custom_components/designs) never reach the
    tests: fixture_parts reads an empty folder of the tests' own (test_fixture_parts.py points it at shapes it writes)."""
    from backend.services.layout import fixture_parts

    empty = tmp_path_factory.getbasetemp() / 'no_stack_parts'
    empty.mkdir(exist_ok=True)
    monkeypatch.setattr(fixture_parts, '_path', lambda kind: empty / f'{fixture_parts.NAMES[kind]}.sketch.json')
    fixture_parts._cache.update(key=None, spec=None)
    yield
    fixture_parts._cache.update(key=None, spec=None)
