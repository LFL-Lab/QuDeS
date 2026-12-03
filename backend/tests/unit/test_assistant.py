"""The app's tools for Claude Code (services/assistant, api/assistant.py): the MCP server, the bridge to the browser
tabs, and the sidebar's Claude Code sessions.

The rules:
- the docs search finds the reference section and the tutorial for a task in plain words;
- MCP: initialize answers the version asked for (if spoken) with the server's instructions; tools/list gives every tool
  with its schema and read-only / destructive hints; tools/call validates the input first and turns failures into a
  tool error (isError), never an HTTP error; notifications get 202 and no body; only this computer is answered;
- a server tool runs here, in the workspace the request names; a client tool goes to the browser tab named in the
  request (else the tab of that workspace heard from last) and its answer comes back; no tab open is a tool error;
- a server tool that changed what a page shows tells the tabs of its workspace;
- a sidebar session starts the shipped Claude Code with its own configuration folder, the app's MCP server for its
  tab, permissions that ask before the costly tools, the hooks and the status line; the working folder is trusted;
  no API key from the environment reaches it;
- hooks move a session's state (working / waiting / idle) and name it after its first prompt;
- the Simulate tools edit the loaded design through design_loader (ports from a pin, wave ports on the chip edge);
- the results tools read the exports small: convergence, resonances, one trace resampled.
"""
from __future__ import annotations

import json
import pathlib
import threading

import pytest
from fastapi.testclient import TestClient

from backend.services import app_paths
from backend.services.assistant import bridge, claude_code, knowledge, mcp, session_events, terminal, tools


@pytest.fixture
def http():
    from backend.main import app
    with TestClient(app) as c:
        yield c


def rpc(http, method, params=None, rid=1, headers=None):
    body = {'jsonrpc': '2.0', 'method': method}
    if rid is not None:
        body['id'] = rid
    if params is not None:
        body['params'] = params
    return http.post('/mcp', json=body, headers=headers or {})


# --- docs ------------------------------------------------------------------------------------------------------------

def test_search_finds_the_tutorial_and_the_section():
    assert knowledge.find_tutorials('add a wave port')[0]['id'] == 'add-wave-port'
    assert any(h['doc'] == 'palace-running' for h in knowledge.search_docs('run palace on the hpc cluster')[:3])


def test_read_doc_by_section_and_unknown_doc():
    out = knowledge.read_doc('palace-running', 'On the HPC')
    assert 'Palace' in out['text']
    assert 'error' in knowledge.read_doc('no-such-doc')


# --- tools -----------------------------------------------------------------------------------------------------------

def test_the_registry():
    client = {t.name for t in tools.TOOLS if t.side == 'client'}
    assert {'get_app_state', 'edit_design', 'set_sim_settings', 'start_simulation', 'hpc_submit'} <= client
    # what costs time, licenses or cluster hours is asked for first
    assert {t.name for t in tools.TOOLS if t.approval} == {'load_design_in_simulate', 'start_simulation', 'cancel_simulation_job', 'export_results',
                                                         'hpc_submit', 'hpc_cancel', 'hpc_fetch', 'hpc_rerun', 'hpc_run', 'hpc_put',
                                                         'hpc_get', 'palace_submit', 'palace_run_local', 'palace_local_cancel', 'app_api_call'}
    assert not (tools.READ_ONLY & {t.name for t in tools.TOOLS if t.approval or t.changes})
    assert tools.READ_ONLY <= set(tools.BY_NAME)


@pytest.mark.parametrize('name, args', [
    ('navigate', {'page': '/somewhere'}),
    ('search_app_docs', {'query': ''}),
    ('edit_design', {'summary': 'x', 'operations': []}),
    ('edit_design', {'summary': 'x', 'operations': [{'op': 'explode'}]}),
    ('list_components', {'tool': 'cadence'}),
    ('nope', {}),
])
def test_bad_inputs_are_refused(name, args):
    value, error = tools.validate(name, args)
    assert value is None and error


def test_palace_status_and_results_run_here(monkeypatch, tmp_path):
    """palace_local_status / palace_results are server tools: the local run's state, and a results folder's summary (the
    last local run's when no path is given; said so when there is none)."""
    from backend.services.palace import local_run, results_view

    monkeypatch.setattr(local_run, 'status', lambda: {'state': 'done', 'dir': str(tmp_path), 'log': ['ok']})
    seen = []
    monkeypatch.setattr(results_view, 'summary', lambda path: seen.append(str(path)) or {'kind': 'eigenmode'})
    assert tools.run('palace_local_status', {})['state'] == 'done'
    assert tools.run('palace_results', {}) == {'kind': 'eigenmode'} and seen == [str(tmp_path)]
    tools.run('palace_results', {'path': 'D:/x/results'})
    assert seen[-1] == 'D:/x/results'
    monkeypatch.setattr(local_run, 'status', lambda: {'state': 'idle', 'dir': None, 'log': []})
    assert 'error' in tools.run('palace_results', {})


def test_the_cluster_tools_can_name_a_host():
    """Several clusters can be logged in at once: every tool that talks to a cluster (not a job's own actions, which go
    to the job's host) takes an optional host."""
    listed = {t['name']: t for t in tools.mcp_tools()}
    for name in ('hpc_queue', 'hpc_submit', 'palace_submit', 'hpc_run', 'hpc_put', 'hpc_get', 'hpc_jobs'):
        assert 'host' in listed[name]['inputSchema']['properties'], name
        assert 'host' not in listed[name]['inputSchema'].get('required', []), name
    assert tools.validate('hpc_run', {'command': 'squeue', 'host': 'gpu'})[0] == {
        'command': 'squeue', 'host': 'gpu', 'timeout_s': 120, 'lines': 400}
    assert tools.validate('hpc_run', {'command': 'x', 'timeout_s': 3600})[1]  # at most 10 minutes
    assert tools.validate('hpc_job_log', {'job_id': 'a'})[0] == {'job_id': 'a', 'lines': 200}
    assert 'gpu.cluster.example' in tools.get('hpc_submit').approval({'aedt_path': 'D:/a.aedt', 'host': 'gpu.cluster.example'})


def test_a_null_value_inside_a_sim_settings_change_is_kept_but_a_null_field_of_the_tool_is_dropped():
    given = {'summary': 'clear the folder', 'changes': [{'tab': 'model', 'key': 'project_dir', 'value': None}]}
    assert tools.validate('set_sim_settings', given) == (given, None)
    omitted = tools.validate('set_sim_settings', {'summary': 's', 'changes': [{'tab': 'model', 'key': 'a', 'value': 'x'}]})[0]
    assert 'row' not in omitted['changes'][0]
    value, error = tools.validate('hpc_run', {'command': 'squeue', 'host': None})
    assert error is None and 'host' not in value and value['command'] == 'squeue'

# --- MCP -------------------------------------------------------------------------------------------------------------

def test_initialize_and_list(http):
    res = rpc(http, 'initialize', {'protocolVersion': '2025-06-18', 'capabilities': {}, 'clientInfo': {'name': 'claude-code'}}).json()['result']
    assert res['protocolVersion'] == '2025-06-18' and res['capabilities'] == {'tools': {'listChanged': False}}
    assert 'QuDeS' in res['instructions'] and len(res['instructions']) < 4096
    assert rpc(http, 'initialize', {'protocolVersion': '1999-01-01'}).json()['result']['protocolVersion'] == mcp.PROTOCOL_VERSIONS[0]
    assert rpc(http, 'notifications/initialized', rid=None).status_code == 202
    listed = rpc(http, 'tools/list').json()['result']['tools']
    assert [t['name'] for t in listed] == [t.name for t in tools.TOOLS]
    hpc = next(t for t in listed if t['name'] == 'hpc_submit')
    assert hpc['annotations']['destructiveHint'] and hpc['inputSchema']['required'] == ['aedt_path']
    assert next(t for t in listed if t['name'] == 'results_setup')['annotations']['readOnlyHint']
    assert rpc(http, 'nope/nothing').json()['error']['code'] == -32601
    assert http.get('/mcp').status_code == 405


def test_a_server_tool_runs_in_the_requests_workspace(http, monkeypatch):
    from backend.services import workspace
    seen = []
    monkeypatch.setattr(tools, 'run', lambda name, args, ctx=None: seen.append((name, workspace.current())) or {'jobs': []})
    res = rpc(http, 'tools/call', {'name': 'get_simulation_job', 'arguments': {}}, headers={'X-QuDeS-Workspace': 'w7'}).json()['result']
    assert not res['isError'] and json.loads(res['content'][0]['text']) == {'jobs': []}
    assert seen == [('get_simulation_job', 'w7')]


def test_bad_input_and_failures_are_tool_errors(http, monkeypatch):
    res = rpc(http, 'tools/call', {'name': 'navigate', 'arguments': {'page': '/nowhere'}}).json()['result']
    assert res['isError'] and 'INVALID_INPUT' in res['content'][0]['text']

    def boom(name, args, ctx=None):
        raise ValueError('No design is loaded')
    monkeypatch.setattr(tools, 'run', boom)
    res = rpc(http, 'tools/call', {'name': 'simulate_undo', 'arguments': {}}).json()['result']
    assert res['isError'] and 'No design is loaded' in res['content'][0]['text']


def test_a_client_tool_without_a_tab_says_to_open_the_app(http):
    res = rpc(http, 'tools/call', {'name': 'get_app_state', 'arguments': {}}, headers={'X-QuDeS-Workspace': 'nobody-here'}).json()['result']
    assert res['isError'] and 'No QuDeS browser tab is open' in res['content'][0]['text']


def test_only_this_computer():
    from backend.main import app
    with TestClient(app, client=('192.168.1.20', 5000)) as c:
        assert c.post('/mcp', json={'jsonrpc': '2.0', 'id': 1, 'method': 'ping'}).status_code == 403
        assert c.get('/api/assistant/status').status_code == 403


# --- the bridge to the browser tabs ----------------------------------------------------------------------------------

def test_a_client_tool_runs_in_the_named_tab_and_changes_are_told(http, monkeypatch):
    """A fake browser tab on the bridge socket answers the call; a server edit is told to the tabs."""
    with http.websocket_connect('/api/assistant/bridge?tab=tA&workspace=main&page=/design') as tab:
        out = {}

        def ask():
            out['r'] = rpc(http, 'tools/call', {'name': 'get_app_state', 'arguments': {}}, headers={'X-QuDeS-Tab': 'tA'}).json()['result']
        t = threading.Thread(target=ask)
        t.start()
        call = tab.receive_json()
        assert call['type'] == 'call' and call['name'] == 'get_app_state'
        tab.send_json({'type': 'result', 'id': call['id'], 'content': {'page': '/design'}})
        t.join(10)
        assert json.loads(out['r']['content'][0]['text']) == {'page': '/design'} and not out['r']['isError']

        monkeypatch.setattr(tools, 'run', lambda name, args, ctx=None: {'ok': True})
        rpc(http, 'tools/call', {'name': 'simulate_undo', 'arguments': {}})
        assert tab.receive_json() == {'type': 'changed', 'topics': ['design']}


def test_pick_prefers_the_named_tab_then_the_latest_of_the_workspace():
    async def send(m):
        pass
    a, b = bridge.Tab('a', 'main', send, seen=1), bridge.Tab('b', 'main', send, seen=2)
    bridge.attach(a)
    bridge.attach(b)
    try:
        assert bridge.pick('a', 'main') is a
        assert bridge.pick('gone', 'main') is b
        with pytest.raises(bridge.NoTab):
            bridge.pick(None, 'w2')
    finally:
        bridge.detach(a)
        bridge.detach(b)


# --- the sidebar sessions --------------------------------------------------------------------------------------------

def test_a_session_starts_claude_code_with_the_apps_settings(tmp_path, monkeypatch):
    monkeypatch.setenv('QUDES_CLAUDE_DIR', str(tmp_path / 'cfg'))
    exe = tmp_path / 'claude.exe'
    exe.write_bytes(b'')
    monkeypatch.setenv('QUDES_CLAUDE', str(exe))
    monkeypatch.setenv('ANTHROPIC_API_KEY', 'sk-should-not-pass')
    monkeypatch.setenv('CLAUDE_CODE_USER_EMAIL', 'someone-else@example.org')  # what a Claude Code that started the app passes on
    monkeypatch.setenv('CLAUDE_CODE_OAUTH_TOKEN', 'not-ours')
    argv, env, cwd = claude_code.prepare('cc1', 'tA', 'w2', theme='light', resume='last')
    assert argv[0] == str(exe) and '--continue' in argv
    settings = json.loads(open(argv[argv.index('--settings') + 1], encoding='utf-8').read())
    mcp_cfg = json.loads(open(argv[argv.index('--mcp-config') + 1], encoding='utf-8').read())
    assert settings['theme'] == 'light'
    # the app asks before hpc_submit itself (mcp.py), so Claude Code does not ask a second time
    assert {'mcp__qudes__hpc_submit', 'mcp__qudes__results_setup'} <= set(settings['permissions']['allow'])
    assert not settings['permissions']['ask']
    assert set(settings['hooks']) >= {'UserPromptSubmit', 'Notification', 'Stop'}
    assert settings['hooks']['Stop'][0]['hooks'][0]['url'].endswith('/api/assistant/hook?term=cc1')
    assert 'statusline.py' in settings['statusLine']['command']
    server = mcp_cfg['mcpServers']['qudes']
    assert server['type'] == 'http' and server['url'].endswith('/mcp') and server['headers'] == {'X-QuDeS-Tab': 'tA', 'X-QuDeS-Workspace': 'w2'}
    assert env['CLAUDE_CONFIG_DIR'] == str(tmp_path / 'cfg') and env['DISABLE_AUTOUPDATER'] == '1' and 'ANTHROPIC_API_KEY' not in env
    # a full Claude Code: the app folder is a working folder; the DRC rule decks and its own login are denied
    perms = settings['permissions']
    assert str(app_paths.ROOT.resolve()) in perms['additionalDirectories']
    decks = claude_code._rule_path(app_paths.drc_drop_dir())
    assert decks.startswith('//') and f'Read({decks}/**)' in perms['deny'] and f'Edit({decks}/**)' in perms['deny']
    assert f'Read({claude_code._rule_path(claude_code.config_dir())}/**)' in perms['deny']
    # path rules are Read/Edit only: Edit covers writing, and a Write(path) rule never matches (a start-up warning)
    assert not any(r.startswith('Write(') for r in perms['deny'])
    # big tool results and long tool calls are not cut by Claude Code's defaults (25k tokens, 60 s per HTTP request)
    assert int(settings['env']['MAX_MCP_OUTPUT_TOKENS']) >= 50000 and int(env['MCP_TOOL_TIMEOUT']) >= 900_000
    assert int(env['CLAUDE_CODE_MCP_TOOL_IDLE_TIMEOUT']) >= 900_000
    assert not [k for k in env if k.startswith('ANTHROPIC') or (k.startswith('CLAUDE_CODE') and k not in claude_code.QUIET and k not in claude_code.LIMITS)]
    # nothing sent besides the conversation: metrics, error reports, /feedback and the survey are off
    for k in ('DISABLE_TELEMETRY', 'DISABLE_ERROR_REPORTING', 'DISABLE_FEEDBACK_COMMAND', 'CLAUDE_CODE_DISABLE_FEEDBACK_SURVEY'):
        assert env[k] == '1' and settings['env'][k] == '1'
    assert settings['feedbackSurveyRate'] == 0
    trusted = json.loads((tmp_path / 'cfg' / '.claude.json').read_text())['projects']
    assert any(v['hasTrustDialogAccepted'] for v in trusted.values())
    assert cwd.endswith('assistant')
    claude_code.cleanup('cc1')
    assert not (tmp_path / 'cfg' / 'qudes' / 'cc1.settings.json').exists()


def test_hooks_move_a_sessions_state_and_name_it():
    s = terminal.Session('cc9', 'tA', 'main', 'Chat 1')
    terminal._sessions['cc9'] = s
    try:
        terminal.hook('cc9', {'hook_event_name': 'UserPromptSubmit', 'prompt': 'Check the ports of my readout resonator design please'})
        assert s.state == 'working' and s.title.startswith('Check the ports') and s.title.endswith('…')
        terminal.hook('cc9', {'hook_event_name': 'Notification', 'notification_type': 'permission_prompt',
                              'message': 'Claude needs your permission to use hpc_submit'})
        assert s.state == 'waiting' and 'hpc_submit' in s.message
        terminal.hook('cc9', {'hook_event_name': 'Stop'})
        assert s.state == 'idle'
        terminal.hook('cc9', {'hook_event_name': 'UserPromptSubmit', 'prompt': 'another'})
        assert s.title.startswith('Check the ports')  # named once
    finally:
        terminal._sessions.pop('cc9', None)


def test_the_status_line():
    from backend.services.assistant import statusline
    out = statusline.line({'model': {'display_name': 'Opus'}, 'context_window': {'used_percentage': 12.4},
                           'rate_limits': {'five_hour': {'used_percentage': 40}}}, '/simulate', 'me@example.org')
    assert all(x in out for x in ('/simulate', 'Opus', 'context 12%', '5 h 40%', 'me@example.org'))


def test_the_assistant_folder_ships_its_context():
    ws = claude_code.workspace_dir()
    assert (ws / 'CLAUDE.md').is_file()
    skills = {p.parent.name for p in (ws / '.claude' / 'skills').glob('*/SKILL.md')}
    assert {'qudes-design', 'qudes-simulate', 'qudes-results', 'qudes-hpc', 'qudes-app-help'} <= skills
    for p in (ws / '.claude' / 'skills').glob('*/SKILL.md'):
        head = p.read_text(encoding='utf-8').split('---')[1]
        assert 'name:' in head and 'description:' in head
    assert 'mcp__qudes__results_setup' in (ws / '.claude' / 'agents' / 'results-analyst.md').read_text(encoding='utf-8')


# --- the Simulate tools ----------------------------------------------------------------------------------------------

@pytest.fixture
def loaded():
    from backend.services import design_loader
    from backend.tests.unit import ports_case
    d = ports_case.design(wave=False, lumped=False, junction=False)
    # the pad's left end as a pin, facing the pocket's gap (x = 0.95 mm, 0.1 mm wide)
    d['components'] = [{'name': 'Q', 'pins': [{'name': 'left', 'middle': [0.95, 1.05], 'normal': [-1.0, 0.0], 'width': 0.1, 'gap': 0.05}]}]
    design_loader._S.current = {'ok': True, 'script_path': 'chip.py', 'design': d, 'region': None}
    design_loader._S.undo.clear()
    yield d
    design_loader._S.current = None


def test_a_lumped_port_from_a_pin_reaches_the_ground(loaded):
    from backend.services.assistant import simulate
    out = simulate.add_port('lumped_at_pin', component='Q', pin='left', name='Drive')
    port = out['added'][0]
    assert port['name'] == 'Drive' and port['method'] == 'edge' and port['length_um'] == pytest.approx(50, abs=0.5)
    assert out['can_undo']
    simulate.simulate_undo()
    assert simulate.get_simulate_design()['ports'] == []


def test_a_wave_port_goes_on_the_nearest_chip_edge(loaded):
    from backend.services.assistant import simulate
    edge, at = simulate._wave_edge({'design': loaded}, [0.95, 1.05])
    assert edge == [[0.5, 0.5], [0.5, 1.5]] and at == [0.5, 1.05]


def test_port_changes_and_removal(loaded):
    from backend.services.assistant import simulate
    pid = simulate.add_port('lumped_at_pin', component='Q', pin='left')['added'][0]['id']
    assert simulate.set_port(pid, impedance_ohm=25)['ports'][0]['impedance_ohm'] == 25
    assert simulate.remove_ports([pid])['ports'] == []
    with pytest.raises(ValueError, match='no pin'):
        simulate.add_port('lumped_at_pin', component='Q', pin='nope')


def test_nothing_loaded():
    from backend.services import design_loader
    from backend.services.assistant import simulate
    design_loader._S.current = None
    with pytest.raises(ValueError, match='No design is loaded'):
        simulate.remove_ports(['p1'])


# --- the results tools -----------------------------------------------------------------------------------------------

@pytest.fixture
def exported(tmp_path):
    native = tmp_path / 'chip_results' / 'native'
    (native / 'HFSS' / 'Setup1').mkdir(parents=True)
    f = [4 + i * 0.01 for i in range(301)]  # 4 - 7 GHz
    mag = [1 - 0.9 / (1 + ((x - 5.5) / 0.005) ** 2) for x in f]  # S21: a 20 dB notch at 5.5 GHz
    summary = {'design': 'HFSS', 'setup': 'Setup1', 'solution_type': 'Modal', 'errors': [],
               'convergence': {'tables': [{'title': '', 'columns': ['Pass', 'Tets', 'dS'], 'rows': [[i, 1000 * i, 0.1 / i] for i in range(1, 20)]}]},
               'sparams': [{'name': 'Sweep1', 'freq_ghz': f, 'traces': [{'name': 'S(2,1)', 're': mag, 'im': [0.0] * len(f)}]}]}
    (native / 'HFSS' / 'Setup1' / 'summary.json').write_text(json.dumps(summary))
    (native / 'index.json').write_text(json.dumps({'designs': [{'name': 'HFSS', 'setups': [{'name': 'Setup1', 'dir': 'Setup1'}]}]}))
    return str(tmp_path / 'chip.aedt')


def test_results_setup_finds_the_resonance(exported):
    from backend.services.assistant import results
    assert results.results_index(exported)['exported']
    out = results.results_setup(exported, 'HFSS', 'Setup1')
    trace = out['sparams'][0]['traces'][0]
    assert trace['f_min_db_ghz'] == pytest.approx(5.5) and trace['min_db'] == pytest.approx(-20, abs=0.1)
    assert trace['resonances'][0]['kind'] == 'dip' and trace['resonances'][0]['f_ghz'] == pytest.approx(5.5)
    assert len(out['convergence'][0]['rows']) == 12 and out['convergence'][0]['passes'] == 19


def test_a_trace_is_resampled_but_keeps_its_dip(exported):
    from backend.services.assistant import results
    t = results.sparam_trace(exported, 'HFSS', 'Setup1', 'Sweep1', 'S(2,1)', 5.0, 6.0, points=20)
    assert t['points'] <= 22 and 5.5 in t['f_ghz'] and min(t['db']) == pytest.approx(-20, abs=0.1)
    with pytest.raises(ValueError, match='No trace'):
        results.sparam_trace(exported, 'HFSS', 'Setup1', 'Sweep1', 'S(9,9)')


def test_a_trace_with_a_non_finite_point_is_still_summarized(exported):
    """A NaN is stored as null in the exported summary; it must not raise a TypeError."""
    from backend.services.assistant import results
    path = pathlib.Path(exported).parent / 'chip_results' / 'native' / 'HFSS' / 'Setup1' / 'summary.json'
    summary = json.loads(path.read_text())
    summary['sparams'][0]['traces'][0]['re'][10] = None
    path.write_text(json.dumps(summary))
    trace = results.results_setup(exported, 'HFSS', 'Setup1')['sparams'][0]['traces'][0]
    assert trace['min_db'] == pytest.approx(-20, abs=0.1)
    assert results.sparam_trace(exported, 'HFSS', 'Setup1', 'Sweep1', 'S(2,1)', 5.0, 6.0, points=20)['points'] > 0


def _fake_results(monkeypatch, results, **fields):
    monkeypatch.setattr(results.api, 'setup_results', lambda *a: {'design': 'HFSS', 'setup': 'Setup1', **fields})


def test_convergence_info_holds_only_criteria_the_export_gave(monkeypatch):
    from backend.services.assistant import results
    tables = [{'title': '', 'columns': ['Pass'], 'rows': [[1]]}]
    _fake_results(monkeypatch, results, convergence={'tables': tables, 'criteria': [], 'raw': ''})
    assert 'convergence_info' not in results.results_setup('a.aedt', 'HFSS', 'Setup1')
    _fake_results(monkeypatch, results, convergence={'tables': tables, 'criteria': ['Delta S < 0.01'], 'raw': ''})
    assert results.results_setup('a.aedt', 'HFSS', 'Setup1')['convergence_info'] == {'criteria': ['Delta S < 0.01']}


def test_a_sweep_with_an_unknown_frequency_is_still_cut_to_a_range_and_summarized(monkeypatch):
    from backend.services.assistant import results
    sweep = {'name': 'Sweep1', 'freq_ghz': [None, 4.5, 5.0],
             'traces': [{'name': 'S(2,1)', 're': [0.5, 0.4, 0.3], 'im': [0.0, 0.0, 0.0]}]}
    _fake_results(monkeypatch, results, sparams=[sweep])
    cut = results.sparam_trace('a.aedt', 'HFSS', 'Setup1', 'Sweep1', 'S(2,1)', f_min_ghz=4.0)
    assert cut['points'] == 2 and cut['f_ghz'] == [4.5, 5.0]
    trace = results._trace_summary([None, 4.5], {'name': 'S(2,1)', 're': [0.5, 0.4], 'im': [0.0, 0.0]})
    assert trace['f_min_db_ghz'] == 4.5 and trace['f_max_db_ghz'] == 4.5


# --- chats over a restart, and the clean-up ---------------------------------------------------------------------------

class FakeProc:
    def __init__(self):
        self.alive = True

    def isalive(self):
        return self.alive

    def terminate(self, force=False):
        self.alive = False


@pytest.fixture
def cfg(tmp_path, monkeypatch):
    monkeypatch.setenv('QUDES_CLAUDE_DIR', str(tmp_path))
    monkeypatch.setattr(terminal, '_quitting', False)
    yield tmp_path
    for sid in [k for k in terminal._sessions if k.startswith('t-')]:
        terminal._sessions.pop(sid, None)


def _session(sid, tab='tabX', workspace='main', **kw):
    s = terminal.Session(sid, tab, workspace, 'Chat', proc=FakeProc(), **kw)
    terminal._sessions[sid] = s
    return s


CID = '4b8f3a1e-1111-2222-3333-444455556666'


def test_open_chats_are_recorded_and_reopened_after_the_app_quits(cfg):
    s = _session('t-1', workspace='w1')
    terminal.hook('t-1', {'hook_event_name': 'SessionStart', 'session_id': CID})
    terminal.hook('t-1', {'hook_event_name': 'UserPromptSubmit', 'session_id': CID, 'prompt': 'Tune the readout resonator'})
    assert s.claude_id == CID
    terminal.stop_all()  # the app quits: the chat ends, its record stays
    assert 't-1' not in terminal._sessions
    assert terminal.resumable('main') == []  # another workspace's chats are not ours
    want = [{'claude_id': CID, 'agent': 'claude', 'title': 'Tune the readout resonator', 'theme': 'dark'}]
    assert terminal.resumable('w1') == want
    # offering them uses nothing up: a tab that connects with its panel closed, or reloads, is offered them again
    assert terminal.resumable('w1') == want


def test_closing_a_chat_takes_it_off_the_record(cfg):
    _session('t-2')
    terminal.hook('t-2', {'hook_event_name': 'SessionStart', 'session_id': CID})
    terminal.stop('t-2')
    assert terminal.resumable('main') == []


def test_a_tab_takes_over_the_chats_whose_tab_is_gone(cfg):
    """A reload that comes back as a new tab must not leave the old tab's chats running out of sight."""
    old = _session('t-o', tab='old-tab', workspace='main')
    other = _session('t-x', tab='open-tab', workspace='main')
    elsewhere = _session('t-w', tab='old-tab', workspace='w2')
    got = terminal.adopt('new-tab', 'main', {'new-tab', 'open-tab'})
    assert [s.id for s in got] == ['t-o'] and old.tab == 'new-tab'
    assert other.tab == 'open-tab'  # still shown by an open tab
    assert elsewhere.tab == 'old-tab'  # another workspace


def test_resuming_a_running_chat_never_starts_a_second_claude(cfg, monkeypatch):
    s = _session('t-r', tab='old-tab')
    s.claude_id = CID
    monkeypatch.setattr(session_events, 'open_tabs', lambda: set())
    assert terminal.start('new-tab', 'main', resume=CID) is s and s.tab == 'new-tab'
    monkeypatch.setattr(session_events, 'open_tabs', lambda: {'new-tab'})
    with pytest.raises(terminal.AlreadyOpen):
        terminal.start('third-tab', 'main', resume=CID)


def test_a_chat_is_resumed_by_its_id(cfg, tmp_path, monkeypatch):
    exe = tmp_path / 'claude.exe'
    exe.write_bytes(b'')
    monkeypatch.setenv('QUDES_CLAUDE', str(exe))
    argv, _, _ = claude_code.prepare('t-3', 'tabX', 'main', resume=CID)
    assert argv[argv.index('--resume') + 1] == CID
    with pytest.raises(RuntimeError, match='cannot be resumed|Not a chat'):
        terminal.start('tabX', 'main', resume='; rm -rf /')


def test_the_clean_up_keeps_open_tabs_and_working_chats(cfg, monkeypatch):
    old = terminal.time.time() - terminal.IDLE_KILL_S - 60
    watched, gone, busy, ended = (_session('t-w', tab='open-tab'), _session('t-g', tab='closed-tab'),
                                  _session('t-b', tab='closed-tab', state='working'), _session('t-e', tab='open-tab', state='exited'))
    for s in (watched, gone, busy):
        s.seen = old
    monkeypatch.setattr(session_events, 'open_tabs', lambda: {'open-tab'})
    terminal._reap()
    assert 't-w' in terminal._sessions  # its tab is open (panel open or not)
    assert 't-g' not in terminal._sessions and not gone.proc.alive  # its tab has been gone for 30 min
    assert 't-b' in terminal._sessions  # still working: left to finish
    assert 't-e' not in terminal._sessions  # ended by itself


def test_the_clean_up_runs_on_a_timer(cfg, monkeypatch):
    runs = []
    monkeypatch.setattr(terminal, 'REAP_EVERY_S', 0.01)
    monkeypatch.setattr(terminal, '_reap', lambda: runs.append(1))
    monkeypatch.setattr(terminal, '_reaper', None)
    terminal._ensure_reaper()
    import time
    deadline = time.monotonic() + 10  # a busy CI machine can hold the timer back: wait for the runs, not a fixed time
    while len(runs) < 3 and time.monotonic() < deadline:
        time.sleep(0.01)
    monkeypatch.setattr(terminal, '_quitting', True)
    assert len(runs) >= 3


# --- the assistant host (sessions outlive restarts of the main backend) ----------------------------------------------

def test_the_session_socket_lists_a_tabs_chats(http):
    with http.websocket_connect('/api/assistant/events?tab=tE&workspace=main&page=/design') as tab:
        assert tab.receive_json() == {'type': 'sessions', 'host': terminal.BOOT, 'sessions': [], 'resumable': []}
        tab.send_json({'type': 'page', 'page': '/simulate'})
        import time
        for _ in range(50):
            if session_events.page_of('tE') == '/simulate':
                break
            time.sleep(0.02)
        assert session_events.page_of('tE') == '/simulate'


def test_the_main_backend_leaves_the_sessions_to_the_host_when_there_is_one():
    from fastapi import FastAPI
    from backend.main import mount_assistant_sessions
    alone, beside = FastAPI(), FastAPI()
    mount_assistant_sessions(alone, separate=False)
    mount_assistant_sessions(beside, separate=True)
    with TestClient(alone) as c:
        assert c.get('/api/assistant/status').status_code == 200
    with TestClient(beside) as c:
        assert c.get('/api/assistant/status').status_code == 404


def test_the_host_serves_the_sessions_and_not_the_tools():
    from backend import assistant_server
    with TestClient(assistant_server.app) as c:
        assert c.get('/api/assistant-server/health').json()['ok']
        assert c.get('/api/assistant/status').status_code == 200
        assert c.post('/mcp', json={'jsonrpc': '2.0', 'id': 1, 'method': 'ping'}).status_code == 404


def test_a_chat_is_busy_while_working_or_asking_the_user(cfg):
    now = terminal.time.time()
    working = _session('t-k', state='working')
    asking = _session('t-a', state='waiting')
    stale = _session('t-s', state='working')  # interrupted with Esc: no Stop hook came, its spinner stopped
    _session('t-i', state='idle')
    working.last_output = now - 5
    asking.last_output = now - 10 * 60  # a permission question waits quietly
    stale.last_output = now - terminal.BUSY_QUIET_S - 1
    assert working.busy(now) and asking.busy(now) and not stale.busy(now)
    assert terminal.busy() == 2
    assert working.info()['claude_id'] is None  # the tab keeps it, to reopen the chat after a restart


def test_claude_code_py_is_reloaded_when_it_changed(cfg, monkeypatch):
    reloaded = []
    monkeypatch.setattr(terminal.importlib, 'reload', lambda m: reloaded.append(m))
    monkeypatch.setattr(terminal, '_code_mtime', None)
    terminal._fresh_claude_code()
    assert reloaded == []  # the first look only notes the file's time
    monkeypatch.setattr(terminal, '_code_mtime', 1)  # saved since
    terminal._fresh_claude_code()
    assert reloaded == [claude_code]
    terminal._fresh_claude_code()
    assert reloaded == [claude_code]  # once per change

    def broken(m):
        raise SyntaxError('half-typed edit')
    monkeypatch.setattr(terminal.importlib, 'reload', broken)
    monkeypatch.setattr(terminal, '_code_mtime', 2)
    terminal._fresh_claude_code()  # keeps the old code, starts the chat anyway


def test_the_host_stops_its_chats_for_a_restart_keeping_their_record(cfg):
    from backend import assistant_server
    _session('t-h', workspace='w9', state='working').last_output = terminal.time.time()
    terminal.hook('t-h', {'hook_event_name': 'SessionStart', 'session_id': CID})
    terminal._sessions['t-h'].state = 'working'
    with TestClient(assistant_server.app) as c:
        assert c.get('/api/assistant-server/health').json()['busy'] == 1
        assert c.post('/api/assistant-server/stop').json() == {'ok': True}
        assert c.get('/api/assistant-server/health').json() == {'ok': True, 'sessions': 0, 'busy': 0}
    assert [x['claude_id'] for x in terminal.resumable('w9')] == [CID]  # the new process's tabs reopen it


def test_hooks_go_to_the_host_and_mcp_to_the_main_backend(monkeypatch):
    monkeypatch.setenv('ANSYS_SIM_WEB_PORT', '8767')
    monkeypatch.setenv('ANSYS_SIM_ASSISTANT_PORT', '8769')
    assert claude_code.sessions_base() == 'http://127.0.0.1:8769'
    assert claude_code.mcp_config_for('t', 'main')['mcpServers']['qudes']['url'] == 'http://127.0.0.1:8767/mcp'
    assert claude_code.settings_for('cc1', 'dark')['hooks']['Stop'][0]['hooks'][0]['url'].startswith('http://127.0.0.1:8769/')
    monkeypatch.delenv('ANSYS_SIM_ASSISTANT_PORT')
    assert claude_code.sessions_base() == 'http://127.0.0.1:8767'  # no host: the main backend runs them


def test_claude_code_carries_narrow_tokens_to_the_mcp_server_and_the_hooks(monkeypatch):
    """With the launcher's per-start secret set, the MCP server and the hooks (services/local_guard.py) are reached
    with narrow tokens derived from it, never the secret itself; without one, nothing is added."""
    from backend.services import local_guard
    monkeypatch.setenv('QUDES_TOKEN', 'sekret-9')
    cfg = claude_code.mcp_config_for('t1', 'main')['mcpServers']['qudes']['headers']
    assert cfg == {'X-QuDeS-Tab': 't1', 'X-QuDeS-Workspace': 'main', 'X-QuDeS-Token': local_guard.scoped_token('mcp')}
    hook = claude_code.settings_for('cc1', 'dark')['hooks']['Stop'][0]['hooks'][0]
    assert hook['headers'] == {'X-QuDeS-Token': local_guard.scoped_token('hook')}
    assert 'sekret-9' not in json.dumps(claude_code.settings_for('cc1', 'dark')) + json.dumps(claude_code.mcp_config_for('t1', 'main'))
    assert local_guard.scoped_token('mcp') != local_guard.scoped_token('hook')
    monkeypatch.delenv('QUDES_TOKEN')
    assert 'X-QuDeS-Token' not in claude_code.mcp_config_for('t1', 'main')['mcpServers']['qudes']['headers']
    assert 'headers' not in claude_code.settings_for('cc1', 'dark')['hooks']['Stop'][0]['hooks'][0]


def test_the_squadds_server_is_left_out_when_its_mcp_package_is_missing(monkeypatch):
    """squadds-mcp is installed with SQuADDS even without the [mcp] extra; without `mcp` it could not start."""
    import importlib.util

    real = importlib.util.find_spec
    monkeypatch.setattr(importlib.util, 'find_spec', lambda name, *a: None if name == 'mcp' else real(name, *a))
    assert claude_code.squadds_server() is None
    assert 'squadds' not in claude_code.mcp_config_for('t1', 'main')['mcpServers']


def test_the_sidebar_session_gets_the_squadds_mcp_server_without_the_environment_s_secrets(monkeypatch):
    monkeypatch.setenv('QUDES_TOKEN', 'secret-token')
    monkeypatch.setenv('SOME_API_KEY', 'sk-123')
    cfg = claude_code.mcp_config_for('t1', 'main')['mcpServers']
    sq = cfg.get('squadds')
    if sq is None:
        pytest.skip('squadds-mcp is not installed in this environment')
    assert sq['type'] == 'stdio' and sq['command'].lower().endswith(('squadds-mcp.exe', 'squadds-mcp'))
    env = sq['env']
    assert env['HF_HUB_OFFLINE'] == '0' and env['HF_HOME'].startswith(str(app_paths.user_data_dir()))
    assert 'secret-token' not in str(env) and 'sk-123' not in str(env) and 'PATH' in env
    perms = claude_code.settings_for('t1', 'dark')['permissions']
    assert not any(r.startswith('mcp__squadds') for r in perms['allow'])  # each tool asks first


def test_tool_schemas_drop_pydantic_titles_but_keep_a_field_named_title():
    from pydantic import BaseModel

    class Inner(BaseModel):
        title: str

    class Args(BaseModel):
        title: str
        inner: Inner

    schema = tools._schema(Args)
    assert set(schema['properties']) == {'title', 'inner'} and schema['required'] == ['title', 'inner']
    assert 'title' not in schema['properties']['title'] and 'title' not in schema
    assert set(schema['$defs']['Inner']['properties']) == {'title'} and 'title' not in schema['$defs']['Inner']


def test_what_the_mcp_server_runs_is_the_assistants(monkeypatch):
    """A server tool runs as the assistant (the Simulation Tracker marks its runs so), for that call only."""
    from backend.services import actor

    seen = []
    monkeypatch.setattr(knowledge, 'search_docs', lambda query: seen.append(actor.current()) or [{'doc': 'x'}])
    assert tools.run('search_app_docs', {'query': 'drc'}) == [{'doc': 'x'}]
    assert seen == [actor.ASSISTANT] and actor.current() == actor.USER


def test_the_assistant_host_starts_without_an_access_log(monkeypatch):
    from backend import assistant_server

    calls = []
    monkeypatch.setattr(assistant_server.uvicorn, 'run', lambda *a, **k: calls.append(k))
    assistant_server.main()
    assert calls[0]['access_log'] is False and calls[0]['reload'] is False
