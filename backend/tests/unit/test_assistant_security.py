"""What keeps the sidebar assistant inside its bounds, whatever an approved command or tool call tries:

- Claude Code's environment carries none of the app's secrets (the per-start token, its session id, the reports'
  GitHub token), nor do the other agents'; their hooks, status line and MCP clients get narrow tokens (services/local_guard.py scoped_token), each
  accepted on its own HTTP routes only, never on a WebSocket (the chat's terminal) or any other route;
- /api/assistant/status hands out the narrow MCP token, never the app's secret;
- a request marked X-QuDeS-Actor: assistant never reaches the DRC service, the DRC saves, the assistant's own routes
  or the cluster login, on any server; the page's own requests and the assistant's other calls still do;
- app_api refuses encoded or dotted paths (the server decodes before it routes), cluster commands and transfers,
  reports and a custom component's code;
- no tool reads, sends or writes the folders kept from the assistant (its Claude login, the DRC decks), whichever
  agent calls it;
- start_simulation's approval names the project it replaces; the Slurm partition and account are single names;
- the assistant may not change its own instructions, settings or status line script;
- a dropped file lands where Claude Code may read it;
- the DRC edit script never runs the app folder's copy elevated once the service is installed.
"""
from __future__ import annotations

import asyncio
import json
import os
from pathlib import Path

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from starlette.websockets import WebSocketDisconnect

from backend.services import app_paths, hpc, local_guard
from backend.services.assistant import app_api, claude_code, mcp, tools

ROOT = Path(__file__).resolve().parents[3]


@pytest.fixture
def secret(monkeypatch):
    monkeypatch.delenv('QUDES_LAN', raising=False)
    monkeypatch.setenv('QUDES_TOKEN', 'app-secret-1')
    return 'app-secret-1'


def _sessions_app():
    """The assistant's routes (sessions, hooks, status line, terminal socket, MCP) behind the app's guard, plus a
    stand-in for a route any token-holder could misuse (/api/hpc/run)."""
    from backend.api import assistant
    app = FastAPI()
    app.include_router(assistant.sessions_router)
    app.include_router(assistant.mcp_router)
    app.post('/api/hpc/run')(lambda: {'ran': True})
    app.add_middleware(local_guard.LocalGuard)
    return TestClient(app)


# --- no app secret in Claude Code, narrow tokens for its hooks, status line and MCP client -------------------------

def test_claude_codes_environment_has_no_app_secret(tmp_path, monkeypatch, secret):
    exe = tmp_path / 'claude.exe'
    exe.write_bytes(b'')
    monkeypatch.setenv('QUDES_CLAUDE', str(exe))
    monkeypatch.setenv('QUDES_CLAUDE_DIR', str(tmp_path / 'cfg'))
    monkeypatch.setenv('QUDES_TERM', 'cc-from-a-parent')
    monkeypatch.setenv('QUDES_REPORT_TOKEN', 'ghp_x')
    argv, env, _cwd = claude_code.prepare('cc7-ab', 'tabZ', 'main')
    try:
        assert not {'QUDES_TOKEN', 'QUDES_TERM', 'QUDES_REPORT_TOKEN'} & set(env)
        assert secret not in json.dumps(env) and 'ghp_x' not in json.dumps(env)
        assert env['QUDES_HOOK_TOKEN'] == local_guard.scoped_token('hook') and env['QUDES_TAB'] == 'tabZ'
        settings = json.loads(Path(argv[argv.index('--settings') + 1]).read_text(encoding='utf-8'))
        mcp_cfg = json.loads(Path(argv[argv.index('--mcp-config') + 1]).read_text(encoding='utf-8'))
        assert secret not in json.dumps(settings) and secret not in json.dumps(mcp_cfg)
        assert settings['statusLine']['command'].endswith(' cc7-ab')  # the status line's session id: an argument
        assert mcp_cfg['mcpServers']['qudes']['headers']['X-QuDeS-Token'] == local_guard.scoped_token('mcp')
    finally:
        claude_code.cleanup('cc7-ab')


def test_the_narrow_tokens_open_their_own_routes_and_nothing_else(secret):
    c = _sessions_app()
    hook = {'X-QuDeS-Token': local_guard.scoped_token('hook')}
    mcp_tok = {'X-QuDeS-Token': local_guard.scoped_token('mcp')}
    app = {'X-QuDeS-Token': secret}
    init = {'jsonrpc': '2.0', 'id': 1, 'method': 'initialize', 'params': {}}
    # the hooks and the status line
    assert c.post('/api/assistant/hook', params={'term': 'x'}, json={}, headers=hook).status_code == 200
    assert c.get('/api/assistant/term/x/line', headers=hook).status_code == 200
    # the MCP client
    assert c.post('/mcp', json=init, headers=mcp_tok).status_code == 200
    assert c.get('/mcp', headers=mcp_tok).status_code == 405  # (its stream probe: not a refusal)
    # and nothing else, whichever narrow token
    for h in (hook, mcp_tok):
        assert c.get('/api/assistant/status', headers=h).status_code == 403
        assert c.post('/api/hpc/run', headers=h).status_code == 403
        assert c.post('/api/assistant/sessions', json={'tab': 't'}, headers=h).status_code == 403
        assert c.post('/api/assistant/upload', params={'name': 'a'}, content=b'x', headers=h).status_code == 403
    assert c.post('/mcp', json=init, headers=hook).status_code == 403
    assert c.post('/api/assistant/hook', params={'term': 'x'}, json={}, headers=mcp_tok).status_code == 403
    assert c.get('/api/assistant/hook', headers=hook).status_code == 403  # its method only
    assert c.post('/api/assistant/term/x/line', headers=hook).status_code == 403
    # the chat's terminal: never with a narrow token (it could type into its own permission prompts)
    for h in (hook, mcp_tok):
        with pytest.raises(WebSocketDisconnect) as exc:
            with c.websocket_connect('/api/assistant/term/x', headers=h):
                pass
        assert exc.value.code == 4403
    # the app's own token still opens everything
    assert c.post('/api/hpc/run', headers=app).status_code == 200
    assert c.post('/api/assistant/hook', params={'term': 'x'}, json={}, headers={'X-QuDeS-Token': 'forged'}).status_code == 403


def test_the_other_agents_environments_have_no_app_secret(tmp_path, monkeypatch, secret):
    """Codex, Gemini, Grok and Copilot get the narrow tokens as QUDES_MCP_TOKEN and QUDES_HOOK_TOKEN, never the secret."""
    from backend.services.assistant import agents
    monkeypatch.setenv('QUDES_REPORT_TOKEN', 'ghp_x')
    env = agents._base_env(agents.get('gemini'), 'cc8', 'tabZ', 'main')
    assert 'QUDES_TOKEN' not in env and 'QUDES_REPORT_TOKEN' not in env
    assert secret not in json.dumps(env) and 'ghp_x' not in json.dumps(env)
    assert env['QUDES_MCP_TOKEN'] == local_guard.scoped_token('mcp') and env['QUDES_HOOK_TOKEN'] == local_guard.scoped_token('hook')


def test_without_the_apps_secret_there_are_no_narrow_tokens(monkeypatch):
    monkeypatch.delenv('QUDES_TOKEN', raising=False)
    assert local_guard.scoped_token('hook') is None and local_guard.scoped_token('mcp') is None
    assert not local_guard.scoped_ok({'type': 'http', 'method': 'POST', 'path': '/mcp'}, 'anything')


def test_status_never_hands_out_the_apps_secret(secret):
    out = _sessions_app().get('/api/assistant/status', headers={'X-QuDeS-Token': secret}).json()
    assert out['mcp_token'] == local_guard.scoped_token('mcp') and secret not in json.dumps(out)


# --- encoded paths, and the servers' own refusal of the assistant's requests ----------------------------------------

@pytest.fixture
def sent(monkeypatch):
    calls = []
    monkeypatch.setattr(app_api.urllib.request, 'urlopen', lambda req, timeout=None: calls.append(req))
    monkeypatch.setenv('ANSYS_SIM_WEB_PORT', '8767')
    monkeypatch.delenv('ANSYS_SIM_HPC_PORT', raising=False)
    return calls


@pytest.mark.parametrize('path', ['/api/%64rc/status', '/api/hpc/%63onnect', '/api/assistant%2Fstatus', '/api//drc/status',
                                  '/api/x/../drc/status', '/api/./assistant/status', '/api\\drc\\status', '/api/sim/a#b',
                                  '/api//assistant/status'])
def test_encoded_or_dotted_paths_never_leave(sent, path):
    out = tools.run('app_api_get', {'path': path})
    assert out['ok'] is False and sent == []


def test_double_slashes_are_collapsed_before_the_check():
    assert app_api.normalize('//api//tracker///runs') == ('/api/tracker/runs', None)
    assert app_api.refused('/api//drc/rules')


def _actor_app():
    app = FastAPI()
    for path in ('/api/drc/check/design', '/api/drc/save', '/api/drc/service/start', '/api/drc/service/rules/edit',
                 '/api/hpc/connect', '/api/assistant/sessions', '/api/modules/transmon/synthesize', '/api/schematic/skrf/solve', '/mcp',
                 '/api/design/load', '/api/layout/import-script'):
        app.post(path)(lambda: {'ok': True})
    app.add_middleware(local_guard.LocalGuard)
    return TestClient(app)


@pytest.mark.parametrize('path', ['/api/drc/save', '/api/drc/service/start', '/api/drc/service/rules/edit', '/api/hpc/connect',
                                  '/api/assistant/sessions', '/mcp', '/api/drc/save/', '/api/drc//save',
                                  '/api/design/load', '/api/layout/import-script/'])
def test_the_assistants_requests_never_reach_these_routes(monkeypatch, path):
    monkeypatch.delenv('QUDES_TOKEN', raising=False)
    monkeypatch.delenv('QUDES_LAN', raising=False)
    c = _actor_app()
    for actor in ('assistant', 'Assistant', ' assistant '):
        r = c.post(path, headers={'X-QuDeS-Actor': actor})
        assert r.status_code == 403 and 'not open to the assistant' in r.json()['detail']


@pytest.mark.parametrize('path', ['/api/drc/check/design', '/api/modules/transmon/synthesize', '/api/schematic/skrf/solve'])
def test_the_assistants_other_calls_still_reach_theirs(monkeypatch, path):
    monkeypatch.delenv('QUDES_TOKEN', raising=False)
    monkeypatch.delenv('QUDES_LAN', raising=False)
    assert _actor_app().post(path, headers={'X-QuDeS-Actor': 'assistant'}).status_code == 200


@pytest.mark.parametrize('path', ['/api/drc/save', '/api/drc/service/start', '/api/hpc/connect',
                                  '/api/assistant/sessions', '/mcp', '/api/design/load', '/api/layout/import-script'])
def test_the_pages_own_requests_still_reach_them(monkeypatch, path):
    monkeypatch.delenv('QUDES_TOKEN', raising=False)
    monkeypatch.delenv('QUDES_LAN', raising=False)
    c = _actor_app()
    assert c.post(path).status_code == 200
    assert c.post(path, headers={'X-QuDeS-Actor': 'user'}).status_code == 200


# --- what has a dedicated tool, or is the user's alone -----------------------------------------------------------------

@pytest.mark.parametrize('method, path', [('POST', '/api/reports'), ('POST', '/api/reports/sync'), ('POST', '/api/hpc/run'),
                                          ('POST', '/api/hpc/files/put'), ('POST', '/api/hpc/files/get'),
                                          ('PUT', '/api/sketch/MyCap/code'), ('POST', '/api/hpc/jobs'),
                                          ('DELETE', '/api/hpc/jobs/j1'), ('POST', '/api/hpc/mkdir'),
                                          ('POST', '/api/palace/local/start'), ('POST', '/api/design/load'),
                                          ('POST', '/api/layout/import-script')])
def test_these_routes_are_for_the_dedicated_tools_or_the_user(sent, method, path):
    args = {'path': path} if method == 'GET' else {'path': path, 'method': method, 'summary': 'x', 'body': {}}
    out = tools.run('app_api_get' if method == 'GET' else 'app_api_call', args)
    assert out['ok'] is False and sent == []


def test_a_custom_components_code_may_still_be_read(sent):
    assert app_api.refused('/api/sketch/MyCap/code', 'GET') is None
    assert app_api.refused('/api/sketch/MyCap/code', 'PUT')
    assert app_api.refused('/api/hpc/jobs', 'GET') is None and app_api.refused('/api/palace/local/status') is None


# --- no tool reaches the folders kept from the assistant ----------------------------------------------------------------

@pytest.fixture
def private_cfg(tmp_path, monkeypatch):
    cfg = tmp_path / 'app' / 'cfg'
    (cfg / 'qudes').mkdir(parents=True)
    (cfg / '.credentials.json').write_text('{}')
    monkeypatch.setenv('QUDES_CLAUDE_DIR', str(cfg))
    return cfg


def _call(name, args):
    return asyncio.run(mcp.call_tool(name, args, None, 'main'))


@pytest.mark.parametrize('name, args', [
    ('hpc_put', {'local': '{cfg}/.credentials.json', 'remote': '~/x'}),
    ('hpc_put', {'local': '{app}', 'remote': '~/x'}),  # a folder that holds it
    ('hpc_get', {'remote': '~/x', 'local': '{cfg}/qudes'}),
    ('hpc_get', {'remote': '~/settings.json', 'local': '{app}'}),
    ('palace_results', {'path': '{cfg}'}),
    ('hpc_fetch', {'job_id': 'j1', 'dest_dir': '{cfg}'}),
    ('app_api_call', {'method': 'POST', 'path': '/api/x', 'summary': 'x', 'body': {'file': '{cfg}/.credentials.json'}}),
    ('app_api_get', {'path': '/api/x', 'query': {'path': '{cfg}/.credentials.json'}}),
])
def test_no_tool_reads_sends_or_writes_the_private_folders(private_cfg, sent, name, args):
    fill = json.loads(json.dumps(args).replace('{cfg}', private_cfg.as_posix()).replace('{app}', private_cfg.parent.as_posix()))
    out = _call(name, fill)
    assert out['isError'] and 'kept from the assistant' in out['content'][0]['text'] and sent == []


@pytest.mark.parametrize('suffix', ['?directory={cfg}', '?a=1&file={cfg}/.credentials.json', '?directory={enc}'])
def test_a_query_string_inside_the_path_is_checked_too(private_cfg, sent, suffix):
    import urllib.parse
    suffix = suffix.replace('{enc}', urllib.parse.quote(private_cfg.as_posix(), safe='')).replace('{cfg}', private_cfg.as_posix())
    for name, args in (('app_api_get', {'path': '/api/layout/documents' + suffix}),
                       ('app_api_call', {'method': 'POST', 'path': '/api/x' + suffix, 'summary': 'x'})):
        out = _call(name, args)
        assert out['isError'] and 'kept from the assistant' in out['content'][0]['text']
    assert sent == []
    assert app_api.request('GET', '/api/layout/documents' + suffix)['ok'] is False


def test_a_non_claude_agent_is_refused_before_it_is_asked(private_cfg, sent, monkeypatch):
    """The private-folder check comes before the app's approval of a non-Claude agent's call, and app_tab after it."""
    from backend.services.assistant import bridge
    asked = []

    async def ask(name, args, tab, workspace, timeout=None):
        asked.append((name, tab))
        return {'approved': True}, False
    monkeypatch.setattr(bridge, 'call', ask)
    out = asyncio.run(mcp.call_tool('hpc_put', {'local': private_cfg.as_posix(), 'remote': '~/x'}, 'tab1', 'main', 'gemini'))
    assert out['isError'] and 'kept from the assistant' in out['content'][0]['text'] and asked == []


def test_other_paths_pass_the_check(private_cfg):
    assert claude_code.private_path({'local': str(private_cfg.parent / 'runs')}, containing=True) is None
    assert claude_code.private_path(['D:/chips/a.aedt', 'squeue -u me']) is None
    if os.name == 'nt':  # Windows paths compare without case
        assert claude_code.private_path(str(private_cfg).upper() + '\\X') == str(private_cfg).upper() + '\\X'


# --- the approval names the project start_simulation replaces ---------------------------------------------------------

def test_start_simulations_approval_names_the_project():
    text = tools.get('start_simulation').approval({'solve': True, 'replace_existing': True, 'project': 'D:/chips/q.aedt'})
    assert 'D:/chips/q.aedt' in text and 'replace the existing project D:/chips/q.aedt' in text
    assert 'not named' in tools.get('start_simulation').approval({'replace_existing': True})
    assert tools.validate('start_simulation', {'replace_existing': True, 'project': 'D:/chips/q.aedt'})[1] is None


# --- the Slurm partition and account are single names --------------------------------------------------------------

OK_JOB = {'cpus': 4, 'mem': '8G', 'time': '01:00:00'}  # (what check_resources wants, so only the names are checked)


@pytest.mark.parametrize('opts', [{'partition': 'main\n#SBATCH --wrap=id'}, {'account': 'grp_a\nrm -rf ~'}, {'partition': 'main gpu'},
                                  {'account': 'a;b'}, {'job_name': 'x\ncurl evil'}, {'job_name': 'x\rid'}])
def test_a_job_setting_with_a_line_break_or_odd_name_is_refused(opts):
    with pytest.raises(hpc.HpcError, match='one line|not a Slurm'):
        hpc.script_head({**OK_JOB, **opts}, 'job')


def test_ordinary_partitions_and_accounts_are_written():
    lines = hpc.script_head({**OK_JOB, 'partition': 'main,bigmem', 'account': 'grp_x9'}, 'job')
    assert '#SBATCH --partition=main,bigmem' in lines and '#SBATCH --account=grp_x9' in lines


# --- the assistant's own instructions, settings and status line are not its to change ---------------------------------

def test_the_assistant_may_not_edit_its_own_settings_or_status_line():
    rules = claude_code.deny_rules()
    ws = claude_code._rule_path(claude_code.workspace_dir())
    for want in (f'Edit({ws}/CLAUDE.md)', f'Edit({ws}/AGENTS.md)', f'Edit({ws}/.claude)', f'Edit({ws}/.claude/**)', f'Edit({ws}/.mcp.json)',
                 f'Edit({claude_code._rule_path(Path(claude_code.__file__).with_name("statusline.py"))})'):
        assert want in rules
    assert not any(r.startswith('Write(') for r in rules)  # (Edit rules cover Claude Code's Write; Write rules warn)
    assert not any(r.startswith(f'Read({ws}') for r in rules)  # it still reads them


# --- the dropped files ------------------------------------------------------------------------------------------------------

def test_dropped_files_land_where_claude_code_may_read_them():
    up = claude_code.uploads_dir().resolve()
    assert not any(claude_code._under(up, d.resolve()) for d in claude_code.private_dirs())
    assert claude_code.private_path(str(up / 'notes.txt')) is None
    assert any(claude_code._under(up, Path(d)) for d in claude_code.work_dirs())
    assert claude_code._under(up, app_paths.user_data_dir().resolve())


# --- the DRC edit script never runs the app folder's copy elevated once the service is installed -------------------

def test_the_drc_edit_script_never_falls_back_to_the_app_copy_once_installed():
    text = (ROOT / 'packaging' / 'windows' / 'drc-edit.ps1').read_text(encoding='utf-8')
    fallback = text.index('$script = $PSCommandPath')
    block = text[text.index('if (-not $script) {'):fallback]
    assert "service.json" in block and 'Split-Path -Qualifier' in block and 'exit 1' in block  # the marker or the home
    assert text.count('$PSCommandPath') == 1  # no other way to the app copy
