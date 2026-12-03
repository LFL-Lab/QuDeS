"""The optional tools set up from the app (backend/services/optional_tools.py and its routes): one setup at a time in a
thread, its output and problems kept for the page, Claude Code from the Assistant panel's Install. The steps
themselves are launcher/layout_setup.py's (test_optional_tools_setup.py); here they are replaced."""
from __future__ import annotations

import threading
import time

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from backend.api import optional_tools as api
from backend.api.hpc import local_only
from backend.services import optional_tools as tools_service
from backend.services.assistant import agents


@pytest.fixture
def setup(monkeypatch, tmp_path):
    """layout_setup with ensure() replaced: it waits for `go` and returns `problems`, and every tool is 'missing'."""
    ls = tools_service.setup_module()
    fake = {'go': threading.Event(), 'problems': [], 'asked': []}

    def ensure(root, tools, uv, log, npm=None):
        fake['asked'].append(tools)
        log(f'setting up {tools[0]}')
        assert fake['go'].wait(5)
        return list(fake['problems'])
    monkeypatch.setattr(ls, 'ensure', ensure)
    monkeypatch.setattr(ls, 'state', lambda root, tool: 'missing')
    monkeypatch.setattr(tools_service.app_paths, 'logs_dir', lambda: tmp_path)
    monkeypatch.setitem(tools_service._job, 'state', 'idle')  # pylint: disable=protected-access
    monkeypatch.setitem(tools_service._job, 'tool', None)  # pylint: disable=protected-access
    return fake


def _wait():
    for _ in range(500):
        if tools_service.status()['job']['state'] != 'running':
            return tools_service.status()
        time.sleep(0.01)
    raise AssertionError('the setup did not finish')


def test_every_tool_is_listed_with_its_state(setup):
    tools = tools_service.status()['tools']
    assert [t['id'] for t in tools] == ['layout-env', 'mesh-env', 'devicelayout', 'josephson', 'claude-code']
    assert all(t['state'] == 'missing' and t['label'] and t['for'] and t['size'] for t in tools)


def test_a_setup_runs_in_the_background_one_at_a_time(setup, tmp_path):
    assert tools_service.start('mesh-env')['job']['state'] == 'running'
    assert tools_service.start('mesh-env')['job']['tool'] == 'mesh-env'  # asking again changes nothing
    with pytest.raises(tools_service.ToolBusy, match='mesh environment .* is being set up'):
        tools_service.start('josephson')
    with pytest.raises(KeyError):
        tools_service.start('nothing')
    setup['go'].set()
    done = _wait()
    assert done['job'] == {'tool': 'mesh-env', 'state': 'done', 'error': None, 'log': ['setting up mesh-env']}
    assert setup['asked'] == [['mesh-env']]
    assert 'mesh-env' in (tmp_path / 'optional_tools.log').read_text(encoding='utf-8')


def test_a_failed_setup_says_what_went_wrong(setup):
    setup['problems'] = ['Julia: no network']
    setup['go'].set()
    tools_service.start('josephson')
    assert _wait()['job']['error'] == 'Julia: no network'
    assert tools_service.status()['job']['state'] == 'error'


def test_the_layout_engines_stop_before_their_environment_is_set_up(setup, monkeypatch):
    from backend.services.layout import manager
    stopped = []
    monkeypatch.setattr(manager, 'shutdown', lambda: stopped.append(True))
    setup['go'].set()
    tools_service.start('mesh-env')
    _wait()
    assert stopped == []
    tools_service.start('devicelayout')
    _wait()
    assert stopped == [True]


def test_claude_code_installs_from_the_assistant_panel(setup):
    setup['go'].set()
    claude = agents.BY_ID['claude']
    assert agents.install(claude) == 'setting up claude-code'
    setup['problems'] = ['Claude Code: needs Node.js 22 or newer']
    with pytest.raises(RuntimeError, match='needs Node.js 22'):
        agents.install(claude)


def test_the_routes(setup):
    app = FastAPI()
    app.include_router(api.router)
    app.dependency_overrides[local_only] = lambda: None
    client = TestClient(app)
    assert len(client.get('/api/optional-tools').json()['tools']) == 5
    assert client.post('/api/optional-tools/nothing/setup').status_code == 404
    assert client.post('/api/optional-tools/mesh-env/setup').json()['job']['state'] == 'running'
    busy = client.post('/api/optional-tools/claude-code/setup')
    assert busy.status_code == 409 and 'being set up' in busy.json()['detail']
    setup['go'].set()
    _wait()


def test_the_routes_answer_this_computer_only(setup):
    app = FastAPI()
    app.include_router(api.router)
    assert TestClient(app, client=('10.0.0.5', 1)).get('/api/optional-tools').status_code == 403
