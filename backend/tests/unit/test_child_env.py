"""The programs the app starts get the user's environment without its secrets (services/child_env.py).

Each worker that runs code the app did not write is started here with a fake spawn that records the environment it
was given, so nothing real runs. A static check then makes sure no spawn in those modules leaves the environment out,
because a spawn without ``env`` inherits everything.
"""
from __future__ import annotations

import ast
import sys
from pathlib import Path

import pytest

from backend.services import child_env

SECRETS = {
    'QUDES_TOKEN': 'app-secret', 'QUDES_REPORT_TOKEN': 'ghp_x', 'QUDES_TERM': 'cc1',
    'SSH_AUTH_SOCK': '/tmp/agent.sock', 'SSH_AGENT_PID': '42',
    'ANTHROPIC_API_KEY': 'sk-ant', 'OPENAI_API_KEY': 'sk-oa', 'GEMINI_API_KEY': 'g', 'GITHUB_TOKEN': 'ghp_y',
    'AWS_SECRET_ACCESS_KEY': 'aws', 'NPM_TOKEN': 'npm', 'DB_PASSWORD': 'pw',
}
KEPT = {'PATH': '/usr/bin', 'ANSYSLMD_LICENSE_FILE': '1055@lic', 'TOKENIZERS_PARALLELISM': 'false',
        'JULIA_NUM_THREADS': '4', 'KEYBOARD_LAYOUT': 'us'}


class _Spawned(Exception):
    """Raised by the fake spawn once it has the environment."""


@pytest.fixture
def user_env(monkeypatch):
    for name, value in {**SECRETS, **KEPT}.items():
        monkeypatch.setenv(name, value)


def _no_secrets(env: dict) -> None:
    upper = {key.upper() for key in env}
    assert not upper & set(SECRETS), sorted(upper & set(SECRETS))
    for name, value in KEPT.items():
        assert env.get(name) == value, name


@pytest.mark.parametrize('name', sorted(SECRETS) + ['GOOGLE_APPLICATION_CREDENTIALS', 'MY_API_KEY', 'ssh_auth_sock',
                                                   'CLAUDE_CODE_OAUTH_TOKEN', 'HF_TOKEN', 'SOME_PRIVATE_KEY'])
def test_these_are_secret(name):
    assert child_env.is_secret(name)


@pytest.mark.parametrize('name', sorted(KEPT) + ['HOME', 'QUDES_JULIA', 'PYTHONPATH', 'TOKENIZER', 'SECRETARY',
                                                 'MONKEY', 'PASSWORDLESS_LOGIN'])
def test_these_are_not(name):
    assert not child_env.is_secret(name)


def test_clean_env_keeps_what_is_asked_for_and_adds_extras():
    env = child_env.clean_env({**SECRETS, **KEPT}, keep=['github_token'], EXTRA='1')
    assert env['GITHUB_TOKEN'] == 'ghp_y' and env['EXTRA'] == '1'
    assert 'QUDES_TOKEN' not in env and env['PATH'] == '/usr/bin'


def test_clean_env_reads_this_process_by_default(user_env):
    _no_secrets(child_env.clean_env())


def _record(store: dict):
    def spawn(*_args, **kwargs):
        store['env'] = kwargs.get('env')
        raise _Spawned
    return spawn


def test_a_design_script_runs_without_the_secrets(user_env, monkeypatch, tmp_path):
    from backend.services import design_loader, script_kind
    script = tmp_path / 'design.py'
    script.write_text('x = 1\n', encoding='utf-8')
    monkeypatch.setattr(script_kind, 'interpreter_for', lambda _kind: (sys.executable, None))
    seen = {}
    monkeypatch.setattr(design_loader.subprocess, 'run', _record(seen))
    with pytest.raises(_Spawned):
        design_loader.run_script(script)
    _no_secrets(seen['env'])


def test_an_imported_script_runs_without_the_secrets(user_env, monkeypatch, tmp_path):
    from backend.services import script_kind
    from backend.services.layout import script_import
    script = tmp_path / 'cell.py'
    script.write_text('x = 1\n', encoding='utf-8')
    monkeypatch.setattr(script_kind, 'interpreter_for', lambda _kind: (sys.executable, None))
    seen = {}
    monkeypatch.setattr(script_import.subprocess, 'run', _record(seen))
    with pytest.raises(_Spawned):
        script_import._run_worker('metal', script)
    _no_secrets(seen['env'])


def test_the_layout_host_runs_without_the_secrets(user_env, monkeypatch, tmp_path):
    from backend.services import app_paths
    from backend.services.layout import manager
    monkeypatch.setattr(app_paths, 'state_dir', lambda: tmp_path)
    seen = {}
    monkeypatch.setattr(manager.subprocess, 'Popen', _record(seen))
    with pytest.raises(_Spawned):
        manager._Host('metal')._start()
    _no_secrets(seen['env'])
    assert seen['env']['MPLBACKEND'] == 'Agg'


def test_the_julia_worker_runs_without_the_secrets(user_env, monkeypatch, tmp_path):
    from backend.services.schematic.jc import worker
    monkeypatch.setattr(worker, '_missing', lambda: ('julia', tmp_path, None))
    seen = {}
    monkeypatch.setattr(worker.subprocess, 'Popen', _record(seen))
    with pytest.raises(_Spawned):
        worker._Worker()._start()
    _no_secrets(seen['env'])


def test_the_squadds_worker_and_the_palace_runner_get_no_secrets(user_env, monkeypatch, tmp_path):
    from backend.services.palace import local_run
    from backend.services.squadds import store
    monkeypatch.setattr(store, 'data_dir', lambda: tmp_path)
    _no_secrets(store.child_env())
    _no_secrets(local_run.environment(np_=1, threads=1))


def test_the_agents_get_no_secrets_but_their_own_session(user_env, monkeypatch, tmp_path):
    from backend.services.assistant import agents, claude_code
    monkeypatch.setenv('QUDES_CLAUDE_DIR', str(tmp_path / 'cfg'))
    env = agents._base_env(agents.get('gemini'), 'cc8', 'tabZ', 'main')
    assert env['QUDES_TERM'] == 'cc8'  # its own session's id, set after the clean-up
    _no_secrets({key: value for key, value in env.items() if key != 'QUDES_TERM'})
    _no_secrets(claude_code._child_env('tabZ'))


# Modules whose spawns run code the app did not write (scripts, engines, solvers, meshers, agents).
WORKER_MODULES = ['design_loader.py', 'layout/script_import.py', 'layout/manager.py', 'layout/engine_devicelayout.py',
                  'schematic/jc/worker.py', 'sim_jobs.py', 'mesh/local.py', 'palace/local.py', 'palace/local_run.py',
                  'squadds/host.py', 'assistant/agents.py']
SPAWNS = {'run', 'Popen', 'popen_group', 'check_output', 'call'}


@pytest.mark.parametrize('module', WORKER_MODULES)
def test_every_spawn_in_a_worker_module_names_its_environment(module):
    path = Path(__file__).resolve().parents[2] / 'services' / module
    tree = ast.parse(path.read_text(encoding='utf-8'))
    missing = [node.lineno for node in ast.walk(tree)
               if isinstance(node, ast.Call) and isinstance(node.func, ast.Attribute) and node.func.attr in SPAWNS
               and isinstance(node.func.value, ast.Name) and node.func.value.id in {'subprocess', 'proc_util'}
               and not any(keyword.arg == 'env' for keyword in node.keywords)]
    assert not missing, f'{module}: spawn without env= on line(s) {missing}'
