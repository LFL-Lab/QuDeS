"""The Assistant panel's agents (services/assistant/agents.py, agent_hook.py, secrets_store.py, mcp.py approvals).

The rules:
- every agent starts its own program in its own home folder in the app, with the app's MCP server (naming its tab,
  workspace and agent), no telemetry or self-update where the agent has a switch, and hooks that report its state;
- the account chosen in the app decides the login: a sign-in account adds nothing, an API key or a cloud account adds
  only its own variables; no vendor's key or token from the user's environment reaches any agent;
- an account missing a required value, or an agent not installed, does not start;
- secrets are kept encrypted (Windows) and are never returned to the panel, only whether they are set;
- the agent's hook events become the panel's states (working / waiting / done) with the agent's conversation id;
- the app asks the user before a costly tool of an agent other than Claude Code (whose own settings ask), never for
  a read-only tool, and never for a client that names no agent.
"""
from __future__ import annotations

import asyncio
import json
import sys
import tomllib

import pytest

from backend.services.assistant import agent_hook, agents, bridge, claude_code, mcp, secrets_store, tools


@pytest.fixture
def home(tmp_path, monkeypatch):
    """App data in tmp_path, every agent 'installed' (a stand-in start script) and Node found."""
    monkeypatch.setattr(agents.app_paths, 'user_data_dir', lambda: tmp_path)
    monkeypatch.setattr(secrets_store.app_paths, 'user_data_dir', lambda: tmp_path)
    monkeypatch.setenv('QUDES_CLAUDE_DIR', str(tmp_path / 'claude'))
    exe = tmp_path / 'claude.exe'
    exe.write_bytes(b'')
    monkeypatch.setenv('QUDES_CLAUDE', str(exe))
    entry = tmp_path / 'start.js'
    entry.write_text('')
    monkeypatch.setattr(agents, 'entry', lambda a: exe if a.harness == 'claude' else entry)
    monkeypatch.setenv('QUDES_NODE', 'node')
    # what a user's own environment may carry: none of it may reach an agent
    for k, v in {'OPENAI_API_KEY': 'sk-user', 'GEMINI_API_KEY': 'g-user', 'GH_TOKEN': 'gho_user', 'GITHUB_TOKEN': 'gho_user2',
                 'XAI_API_KEY': 'xai-user', 'PERPLEXITY_API_KEY': 'pplx-user', 'COPILOT_GITHUB_TOKEN': 'github_pat_user',
                 'ANTHROPIC_API_KEY': 'sk-ant-user', 'CODEX_HOME': 'C:/elsewhere'}.items():
        monkeypatch.setenv(k, v)
    return tmp_path


USER_VALUES = {'sk-user', 'g-user', 'gho_user', 'gho_user2', 'xai-user', 'pplx-user', 'github_pat_user', 'sk-ant-user', 'C:/elsewhere'}


def _no_user_keys(env, allowed=()):
    leaked = sorted(k for k, v in env.items() if v in USER_VALUES and k not in allowed)
    assert not leaked, leaked


def _cfg(argv):
    """Codex's -c key=value overrides as a dict of parsed TOML values."""
    out = {}
    for i, a in enumerate(argv):
        if a == '-c':
            k, v = argv[i + 1].split('=', 1)
            out[k] = tomllib.loads(f'x = {v}')['x']
    return out


def test_the_registry_names_every_agent_the_panel_offers():
    assert [a.id for a in agents.AGENTS] == ['claude', 'chatgpt', 'gemini', 'grok', 'copilot', 'perplexity', 'other']
    for a in agents.AGENTS:
        assert a.accounts and a.harness in ('claude', 'codex', 'gemini', 'grok', 'copilot')
    # each subscription-capable agent lets the user sign in with their own plan, and has a usage-billed way too
    for aid in ('claude', 'chatgpt', 'gemini', 'grok', 'copilot'):
        modes = [x.id for x in agents.get(aid).accounts]
        assert modes[0] == agents.SIGN_IN and len(modes) >= 2


def test_codex_for_chatgpt_sign_in(home):
    p = agents.prepare('chatgpt', 't1', 'tabA', 'w1', resume='last')
    assert p.argv[:2] == ['node', str(home / 'start.js')] and p.argv[2:4] == ['resume', '--last']
    cfg = _cfg(p.argv)
    assert cfg['mcp_servers.qudes.url'].endswith('/mcp')
    assert cfg['mcp_servers.qudes.http_headers'] == {'X-QuDeS-Tab': 'tabA', 'X-QuDeS-Workspace': 'w1', 'X-QuDeS-Agent': 'chatgpt'}
    assert cfg['forced_login_method'] == 'chatgpt' and 'model_provider' not in cfg
    assert cfg['analytics.enabled'] is False and cfg['check_for_update_on_startup'] is False
    assert cfg['notify'][-1] == 'codex' and cfg['notify'][1].endswith('agent_hook.py')
    assert any(v == {'trust_level': 'trusted'} for v in cfg['projects'].values())
    assert p.env['CODEX_HOME'] == str(home / 'agents' / 'chatgpt') and p.env['QUDES_TERM'] == 't1'
    _no_user_keys(p.env)
    assert p.prompt_hooks is False and p.cwd.endswith('assistant')


def test_codex_on_an_api_key_and_on_perplexity(home):
    with pytest.raises(FileNotFoundError, match='API key'):
        agents.set_account(agents.get('chatgpt'), 'api_key', {})
        agents.prepare('chatgpt', 't2', 'tabA', 'main')
    agents.set_account(agents.get('chatgpt'), 'api_key', {'OPENAI_API_KEY': 'sk-chosen'})
    p = agents.prepare('chatgpt', 't2', 'tabA', 'main')
    cfg = _cfg(p.argv)
    assert cfg['model_provider'] == 'qudes' and cfg['model_providers.qudes']['env_key'] == 'OPENAI_API_KEY'
    assert p.env['OPENAI_API_KEY'] == 'sk-chosen'  # the app's key, not the environment's
    _no_user_keys(p.env, allowed=('OPENAI_API_KEY',))

    agents.set_account(agents.get('perplexity'), 'api_key', {'PERPLEXITY_API_KEY': 'pplx-chosen'})
    p = agents.prepare('perplexity', 't3', 'tabA', 'main')
    cfg = _cfg(p.argv)
    assert cfg['model_providers.qudes']['base_url'] == 'https://api.perplexity.ai/v1' and cfg['model_providers.qudes']['wire_api'] == 'responses'
    assert cfg['model'] == 'perplexity/sonar' and p.env['PERPLEXITY_API_KEY'] == 'pplx-chosen'
    assert p.env['CODEX_HOME'] == str(home / 'agents' / 'perplexity')  # its own login and history, apart from ChatGPT's
    _no_user_keys(p.env, allowed=('PERPLEXITY_API_KEY',))


def test_any_responses_endpoint_and_a_resumed_chat(home):
    agents.set_account(agents.get('other'), 'api_key', {'BASE_URL': 'http://localhost:11434/v1/', 'MODEL': 'qwen3'})
    p = agents.prepare('other', 't4', 'tabA', 'main', resume='0199a1b2-1111-2222-3333-444455556666')
    cfg = _cfg(p.argv)
    assert cfg['model_providers.qudes'] == {'name': 'Responses-compatible provider', 'base_url': 'http://localhost:11434/v1', 'wire_api': 'responses'}
    assert p.argv[2:4] == ['resume', '0199a1b2-1111-2222-3333-444455556666']


def test_gemini_keeps_the_users_settings_and_adds_the_apps(home):
    gem = home / 'agents' / 'gemini' / '.gemini' / 'settings.json'
    gem.parent.mkdir(parents=True)
    gem.write_text(json.dumps({'ui': {'theme': 'Dracula'}, 'hooks': {'AfterAgent': [{'hooks': [{'type': 'command', 'command': 'mine'}]}]}}))
    agents.set_account(agents.get('gemini'), 'vertex', {'GOOGLE_CLOUD_PROJECT': 'proj', 'GOOGLE_CLOUD_LOCATION': 'us-central1'})
    p = agents.prepare('gemini', 't5', 'tabB', 'w2', resume='last')
    s = json.loads(gem.read_text())
    assert s['ui'] == {'theme': 'Dracula'}  # the user's own
    srv = s['mcpServers']['qudes']
    assert srv['httpUrl'].endswith('/mcp') and srv['trust'] is True and srv['headers']['X-QuDeS-Tab'] == '${QUDES_TAB}'
    assert s['security']['auth']['selectedType'] == 'vertex-ai' and s['privacy']['usageStatisticsEnabled'] is False
    assert s['general']['enableAutoUpdate'] is False and s['context']['fileName'] == ['AGENTS.md']
    after = s['hooks']['AfterAgent']
    assert after[0]['hooks'][0]['command'] == 'mine' and after[-1]['hooks'][0]['command'].endswith('gemini AfterAgent')
    agents.prepare('gemini', 't6', 'tabB', 'w2')  # again: the app's hook once, not twice
    assert len(json.loads(gem.read_text())['hooks']['AfterAgent']) == 2
    assert p.env['GEMINI_CLI_HOME'] == str(home / 'agents' / 'gemini') and p.env['QUDES_TAB'] == 'tabB'
    assert p.env['GOOGLE_GENAI_USE_VERTEXAI'] == 'true' and p.env['GOOGLE_CLOUD_PROJECT'] == 'proj'
    assert p.argv[-2:] == ['--resume', 'latest']
    _no_user_keys(p.env)


def test_copilot_gets_the_server_for_this_session_and_no_users_token(home):
    p = agents.prepare('copilot', 't7', 'tabC', 'main', resume='pick')
    i = p.argv.index('--additional-mcp-config')
    f = p.argv[i + 1].lstrip('@')
    srv = json.loads(open(f, encoding='utf-8').read())['mcpServers']['qudes']
    assert srv['type'] == 'http' and srv['headers']['X-QuDeS-Agent'] == 'copilot' and srv['tools'] == ['*']
    allow = p.argv[p.argv.index('--allow-tool') + 1]
    assert 'qudes(get_app_state)' in allow and allow.count('qudes(') == len(tools.TOOLS)
    assert '--no-auto-update' in p.argv and '--disable-client-telemetry' in p.argv and p.argv[-1] == '--resume'
    hooks = json.loads((home / 'agents' / 'copilot' / 'hooks' / 'qudes.json').read_text())
    assert hooks['version'] == 1 and hooks['hooks']['agentStop'][0]['command'].endswith('copilot agentStop')
    assert p.env['COPILOT_HOME'] == str(home / 'agents' / 'copilot') and p.env['COPILOT_CACHE_HOME'].startswith(str(home))
    _no_user_keys(p.env)  # a GH_TOKEN would silently replace the login chosen here
    agents.cleanup(p.files)
    assert not (home / 'agents' / 'copilot' / 'qudes' / 't7.mcp.json').exists()
    agents.set_account(agents.get('copilot'), 'token', {'COPILOT_GITHUB_TOKEN': 'github_pat_chosen'})
    assert agents.prepare('copilot', 't8', 'tabC', 'main').env['COPILOT_GITHUB_TOKEN'] == 'github_pat_chosen'


def test_grok_config_block_is_the_apps_and_the_rest_the_users(home):
    cfg = home / 'agents' / 'grok' / 'config.toml'
    cfg.parent.mkdir(parents=True)
    cfg.write_text('[ui]\npermission_mode = "ask"\n')
    p = agents.prepare('grok', 't9', 'tabD', 'main', resume='last')
    agents.prepare('grok', 't10', 'tabD', 'main')  # again: one block, not two
    text = cfg.read_text()
    assert text.count(agents.GROK_BEGIN) == 1 and text.startswith('[ui]')
    data = tomllib.loads(text)
    assert data['ui'] == {'permission_mode': 'ask'}
    assert data['mcp_servers']['qudes']['headers']['X-QuDeS-Agent'] == '${QUDES_AGENT}'
    assert p.argv[p.argv.index('--allow') + 1] == 'MCPTool(qudes__*)' and p.argv[-1] == '--continue'
    assert p.env['GROK_HOME'] == str(home / 'agents' / 'grok') and p.env['GROK_DISABLE_AUTOUPDATER'] == '1'
    assert p.env['QUDES_AGENT'] == 'grok' and 'QUDES_MCP_TOKEN' in p.env  # ${QUDES_MCP_TOKEN:-} always resolves
    _no_user_keys(p.env)


def test_claude_on_an_api_key_or_a_cloud(home):
    agents.set_account(agents.get('claude'), 'bedrock', {'AWS_REGION': 'us-east-1'})
    p = agents.prepare('claude', 't11', 'tabE', 'main')
    assert p.env['CLAUDE_CODE_USE_BEDROCK'] == '1' and p.env['AWS_REGION'] == 'us-east-1'
    assert 'ANTHROPIC_API_KEY' not in p.env
    agents.set_account(agents.get('claude'), 'api_key', {'ANTHROPIC_API_KEY': 'sk-ant-chosen'})
    assert agents.prepare('claude', 't12', 'tabE', 'main').env['ANTHROPIC_API_KEY'] == 'sk-ant-chosen'


def test_an_agent_not_installed_does_not_start(home, monkeypatch):
    monkeypatch.setattr(agents, 'entry', lambda a: None)
    with pytest.raises(FileNotFoundError, match='not installed'):
        agents.prepare('gemini', 't13', 'tabA', 'main')


def test_secrets_are_kept_sealed_and_never_described(home):
    a = agents.get('grok')
    agents.set_account(a, 'api_key', {'XAI_API_KEY': 'xai-very-secret'})
    raw = (home / 'agents' / 'secrets.json').read_text()
    if sys.platform == 'win32':
        assert 'xai-very-secret' not in raw and 'dpapi:' in raw
    d = agents.describe(a)
    assert d['account'] == {'mode': 'api_key', 'missing': [], 'fields': {'XAI_API_KEY': True}}
    assert 'xai-very-secret' not in json.dumps(d)
    agents.set_account(a, 'api_key', {})  # a field left out keeps its value
    assert agents.account_of(a)[1]['XAI_API_KEY'] == 'xai-very-secret'
    agents.set_account(a, 'api_key', {'XAI_API_KEY': ''})  # '' removes it
    assert agents.describe(a)['account']['missing'] == ['API key']
    with pytest.raises(ValueError):
        agents.set_account(a, 'no-such-mode', {})


@pytest.mark.parametrize(('harness', 'event', 'data', 'want'), [
    ('gemini', 'BeforeAgent', {'session_id': 's1', 'prompt': 'hi'}, {'hook_event_name': 'UserPromptSubmit', 'session_id': 's1', 'prompt': 'hi'}),
    ('gemini', 'AfterAgent', {'session_id': 's1'}, {'hook_event_name': 'Stop', 'session_id': 's1'}),
    ('copilot', 'notification', {'sessionId': 's2', 'message': 'Allow?'},
     {'hook_event_name': 'Notification', 'session_id': 's2', 'notification_type': 'permission_prompt', 'message': 'Allow?'}),
    ('grok', '', {'hookEventName': 'Stop', 'sessionId': 's3'}, {'hook_event_name': 'Stop', 'session_id': 's3'}),
    ('codex', '', {'type': 'agent-turn-complete', 'thread-id': 's4'}, {'hook_event_name': 'Stop', 'session_id': 's4'}),
    ('copilot', 'preToolUse', {}, None),
])
def test_hook_events_become_the_panels_states(harness, event, data, want):
    assert agent_hook.translate(harness, event, data) == want


def _call(name, args, agent, monkeypatch, answer):
    asked = []

    async def fake(n, a, tab, ws, timeout=None):
        if n == 'approve_tool':
            asked.append({**a, 'timeout': timeout})
            return answer, False
        return {'ok': True}, False

    monkeypatch.setattr(bridge, 'call', fake)
    monkeypatch.setattr(tools, 'run', lambda n, a, ctx=None: {'ran': n})
    return asyncio.run(mcp.call_tool(name, args, 'tabA', 'main', agent)), asked


def test_the_app_asks_before_a_costly_tool_whoever_calls_it(monkeypatch):
    out, asked = _call('hpc_cancel', {'job_id': '12'}, 'grok', monkeypatch, {'approved': False})
    assert out['isError'] and 'declined' in out['content'][0]['text'] and asked[0]['agent_label'] == 'Grok'
    assert asked[0]['timeout'] == mcp.APPROVAL_TIMEOUT_S
    out, asked = _call('hpc_cancel', {'job_id': '12'}, 'grok', monkeypatch, {'approved': True})
    assert not out['isError'] and asked
    # Claude Code too, a client that names no agent (or a shell command that leaves the header out), and a made-up
    # agent name: the header is the caller's to set, so it never decides whether the user is asked.
    for agent in ('claude', None, 'definitely-not-an-agent'):
        out, asked = _call('hpc_cancel', {'job_id': '12'}, agent, monkeypatch, {'approved': False})
        assert out['isError'] and asked, agent
    assert asked[0]['agent_label'] == 'An assistant or MCP client'
    _, asked = _call('get_app_state', {}, 'gemini', monkeypatch, {'approved': False})  # read-only: never asked
    assert not asked


def test_the_approval_shows_the_exact_arguments_in_full(monkeypatch):
    command = 'echo start; ' + 'x' * 400 + '; rm -rf ~/precious'
    _, asked = _call('hpc_run', {'command': command}, 'grok', monkeypatch, {'approved': False})
    assert command in json.loads(asked[0]['text'].split('Exactly this call: hpc_run\n', 1)[1])['command']
    out, asked = _call('hpc_run', {'command': 'x' * (mcp.APPROVAL_MAX_CHARS + 10)}, 'grok', monkeypatch,
                       {'approved': True})
    assert out['isError'] and not asked and 'too long' in out['content'][0]['text']


def test_every_tool_that_acts_needs_approval():
    """Tools that start, stop, submit, export or send something, or run code, are asked for; reading never is."""
    needs = {'load_design_in_simulate', 'palace_local_cancel', 'cancel_simulation_job', 'export_results',
             'app_api_call', 'start_simulation', 'palace_run_local', 'hpc_submit', 'palace_submit', 'hpc_run',
             'hpc_put', 'hpc_get', 'hpc_cancel', 'hpc_fetch', 'hpc_rerun'}
    asked = {t.name for t in tools.TOOLS if t.approval}
    assert asked >= needs, sorted(needs - asked)
    for name in asked:
        assert not name.startswith(('get_', 'list_', 'search_', 'read_', 'find_')), name


def test_the_mcp_route_passes_the_agent_header(monkeypatch):
    from fastapi.testclient import TestClient

    from backend.main import app
    seen = []

    async def handle(message, tab, ws, agent=None):
        seen.append(agent)
        return {'jsonrpc': '2.0', 'id': 1, 'result': {}}

    monkeypatch.setattr(mcp, 'handle', handle)
    with TestClient(app) as c:
        c.post('/mcp', json={'jsonrpc': '2.0', 'id': 1, 'method': 'ping'}, headers={'X-QuDeS-Agent': 'copilot'})
        c.post('/mcp', json={'jsonrpc': '2.0', 'id': 1, 'method': 'ping'})
    assert seen == ['copilot', None]


def test_status_lists_the_agents_without_secrets(home):
    from fastapi.testclient import TestClient

    from backend.main import app
    agents.set_account(agents.get('chatgpt'), 'api_key', {'OPENAI_API_KEY': 'sk-hidden'})
    with TestClient(app) as c:
        st = c.get('/api/assistant/status').json()
        assert [a['id'] for a in st['agents']][:2] == ['claude', 'chatgpt'] and 'sk-hidden' not in json.dumps(st)
        r = c.put('/api/assistant/agents/gemini/account', json={'mode': 'api_key', 'fields': {'GEMINI_API_KEY': 'g-new'}})
        assert r.status_code == 200 and r.json()['account']['fields'] == {'GEMINI_API_KEY': True}
        assert c.put('/api/assistant/agents/nobody/account', json={'mode': 'x'}).status_code == 404
        assert c.put('/api/assistant/agents/gemini/account', json={'mode': 'nope'}).status_code == 400


def test_the_instructions_are_one_file_for_every_agent():
    ws = claude_code.workspace_dir()
    assert '@AGENTS.md' in (ws / 'CLAUDE.md').read_text(encoding='utf-8')
    text = agents.instructions()
    assert 'QuDeS' in text and 'Claude Code ask the user' not in text


def test_the_other_agents_get_narrow_tokens_never_the_apps_secret(home, monkeypatch):
    """Codex, Gemini, Grok and Copilot reach the MCP server with the narrow 'mcp' token and their hooks with the 'hook'
    token (services/local_guard.py), so a shell command they run cannot use the app's secret on every route."""
    from backend.services import local_guard
    monkeypatch.setenv('QUDES_TOKEN', 'sekret-7')
    monkeypatch.setenv('QUDES_REPORT_TOKEN', 'ghp_reports')
    for agent_id in ('chatgpt', 'grok'):
        p = agents.prepare(agent_id, 't20', 'tabF', 'main')
        assert 'QUDES_TOKEN' not in p.env and 'QUDES_REPORT_TOKEN' not in p.env
        assert p.env['QUDES_MCP_TOKEN'] == local_guard.scoped_token('mcp')
        assert p.env['QUDES_HOOK_TOKEN'] == local_guard.scoped_token('hook')
        assert 'sekret-7' not in ' '.join(p.argv)
    assert agents.mcp_headers(agents.get('chatgpt'), 'tabF', 'main')['X-QuDeS-Token'] == local_guard.scoped_token('mcp')
    assert agents._SESSION_HEADERS['X-QuDeS-Token'] == '${QUDES_MCP_TOKEN:-}'


def test_the_secrets_file_is_created_owner_only_not_changed_after_the_key_is_written(home, monkeypatch):
    modes = []
    real_open = secrets_store.os.open

    def spy(path, flags, mode=0o777):
        modes.append(mode)
        return real_open(path, flags, mode)

    monkeypatch.setattr(secrets_store.os, 'open', spy)
    secrets_store.put('K', 'value')
    assert modes == [0o600] and secrets_store.get('K') == 'value'
