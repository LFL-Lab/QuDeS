"""The Assistant backend's own logic around Claude Code (api/assistant.py, services/assistant/terminal.py, tools.py,
claude_code.py, statusline.py, session_events.py), without a real Claude Code or sign-in: the terminal's process is a
stand-in, the native file dialog and the status line's request to the app are replaced.

The rules:
- /api/assistant: a session that cannot start is a 409 (Claude Code missing, the chat open in another tab) or a 500
  (anything else); an uploaded file keeps a safe name of its own (never a path, never over another upload) and is
  refused over 50 MB; a hook never fails whatever it is sent; the terminal socket replays the output so far, passes
  input and resizes on, says when the session ended, and closes for an unknown session; the session and bridge
  sockets close for another computer;
- MCP over HTTP: a batch answers its requests and not its notifications (202 when nothing is left), a body that is not
  JSON is a parse error, and only POST is served;
- the terminal: the output is pumped to every listener and kept for a replay up to REPLAY_CHARS; a session ends when
  its process does (its record goes, its listeners hear None, the tabs are told); input and resizes go to a live
  process only; a session cap, a bad resume id and a failing reload of claude_code.py are handled;
- hooks: a new Claude Code conversation id replaces the old one in the record; idle, waiting and ended states;
- the tool registry: approval texts only for the tools that ask, the client tools, and the server tools' dispatch;
- Claude Code's settings: the binary from QUDES_CLAUDE or the shipped package, the console Python for the status line,
  and a broken .claude.json left alone;
- the status line: the page from the app (with the narrow hook token, never the app's), the account, and its __main__.
"""
from __future__ import annotations

import asyncio
import io
import json
import runpy
import sys
import time

import pytest
from fastapi.testclient import TestClient
from starlette.websockets import WebSocketDisconnect

from backend.api import assistant as api
from backend.services.assistant import agents, claude_code, session_events, statusline, terminal, tools


@pytest.fixture
def http():
    from backend.main import app
    with TestClient(app) as c:
        yield c


@pytest.fixture
def cfg(tmp_path, monkeypatch):
    monkeypatch.setenv('QUDES_CLAUDE_DIR', str(tmp_path))
    monkeypatch.setattr(terminal, '_quitting', False)
    yield tmp_path
    for sid in [k for k in terminal._sessions if k.startswith('b-')]:
        terminal._sessions.pop(sid, None)


class Proc:
    """A terminal process: reads come from a script of chunks, '' (nothing yet), exceptions, EOFError at the end."""

    def __init__(self, script=(), alive=True):
        self.script = list(script)
        self.alive = alive
        self.written, self.sizes = [], []
        self.terminated = False

    def read(self, n):
        if not self.script:
            self.alive = False
            raise EOFError
        x = self.script.pop(0)
        if isinstance(x, BaseException):
            raise x
        return x

    def isalive(self):
        return self.alive

    def write(self, data):
        self.written.append(data)

    def setwinsize(self, rows, cols):
        if rows == 99:
            raise OSError('no such console')
        self.sizes.append((rows, cols))

    def terminate(self, force=False):
        if force == 'fail':
            raise OSError('access denied')
        self.terminated = True
        self.alive = False


def _session(sid, tab='tabB', workspace='main', proc=None, **kw):
    s = terminal.Session(sid, tab, workspace, 'Chat', proc=proc if proc is not None else Proc(), **kw)
    terminal._sessions[sid] = s
    return s


CID = '4b8f3a1e-1111-2222-3333-444455556666'
CID2 = '9c0d1e2f-aaaa-bbbb-cccc-ddddeeeeffff'


# --- /api/assistant --------------------------------------------------------------------------------------------------

def test_status_lists_a_tabs_sessions(http, cfg, monkeypatch):
    monkeypatch.setattr(claude_code, 'binary', lambda: None)
    monkeypatch.setattr(claude_code, 'account', lambda: 'me@example.org')
    monkeypatch.setenv('QUDES_TOKEN', 'tok')
    _session('b-st', tab='tabS')
    tok = {'X-QuDeS-Token': 'tok'}  # (with QUDES_TOKEN set, the app's guard wants it on every request)
    out = http.get('/api/assistant/status', params={'tab': 'tabS'}, headers=tok).json()
    from backend.services import local_guard  # the narrow MCP token (it opens /mcp only), never the app's secret
    assert out['installed'] is False and out['account'] == 'me@example.org' and out['mcp_token'] == local_guard.scoped_token('mcp')
    assert out['mcp_token'] != 'tok' and 'tok' not in out.values()
    assert out['mcp_url'].endswith('/mcp') and [s['id'] for s in out['sessions']] == ['b-st']
    assert http.get('/api/assistant/status', headers=tok).json()['sessions'] == []


@pytest.mark.parametrize('exc, code', [(FileNotFoundError('Claude Code is not installed'), 409),
                                       (terminal.AlreadyOpen('That chat is open in another browser tab'), 409),
                                       (RuntimeError('At most 24 assistant sessions at once: close one first.'), 500),
                                       (OSError('the pty failed'), 500)])
def test_a_session_that_cannot_start_says_why(http, monkeypatch, exc, code):
    def start(*a):
        raise exc

    monkeypatch.setattr(terminal, 'start', start)
    res = http.post('/api/assistant/sessions', json={'tab': 'tabS'})
    assert res.status_code == code and str(exc) in res.json()['detail']


def test_a_session_starts_and_stops_through_the_api(http, cfg, monkeypatch):
    got = {}

    def start(tab, workspace, theme, resume, rows, cols, title, agent):
        got.update(tab=tab, workspace=workspace, theme=theme, resume=resume, rows=rows, cols=cols, title=title, agent=agent)
        return _session('b-api', tab=tab)

    stopped = []
    monkeypatch.setattr(terminal, 'start', start)
    monkeypatch.setattr(terminal, 'stop', stopped.append)
    res = http.post('/api/assistant/sessions', json={'tab': 'tabS', 'theme': 'light', 'resume': '', 'rows': 40})
    assert res.status_code == 200 and res.json()['id'] == 'b-api'
    assert got == {'tab': 'tabS', 'workspace': 'main', 'theme': 'light', 'resume': None, 'rows': 40, 'cols': 100,
                   'title': None, 'agent': 'claude'}
    assert http.delete('/api/assistant/sessions/b-api').status_code == 204 and stopped == ['b-api']


def test_an_upload_keeps_a_safe_name_of_its_own(http, cfg, monkeypatch, tmp_path):
    monkeypatch.setenv('QUDES_DATA_DIR', str(tmp_path / 'data'))
    first = http.post('/api/assistant/upload', params={'name': '..\\..\\my chip?.gds'}, content=b'GDS1').json()['path']
    again = http.post('/api/assistant/upload', params={'name': 'my chip?.gds'}, content=b'GDS2').json()['path']
    third = http.post('/api/assistant/upload', params={'name': 'my chip?.gds'}, content=b'GDS3').json()['path']
    folder = tmp_path / 'data' / 'assistant_uploads'  # readable by Claude Code: not in its configuration folder
    assert [first, again, third] == [str(folder / 'my chip_.gds'), str(folder / 'my chip_-1.gds'),
                                     str(folder / 'my chip_-2.gds')]
    assert (folder / 'my chip_-1.gds').read_bytes() == b'GDS2'
    assert http.post('/api/assistant/upload', params={'name': '???'}, content=b'x').json()['path'] == str(folder / '___')
    monkeypatch.setattr(api, 'UPLOAD_MAX', 3)
    res = http.post('/api/assistant/upload', params={'name': 'big.bin'}, content=b'1234')
    assert res.status_code == 413 and 'over 50 MB' in res.json()['detail']


@pytest.mark.parametrize('name, kept', [('a/b/c.gds', 'c.gds'), ('a\\b\\c.gds', 'c.gds'), ('a/b\\c.gds', 'c.gds'),
                                        ('', 'file'), ('/', 'file'), ('\\', 'file')])
def test_an_upload_name_keeps_what_follows_the_last_separator(name, kept):
    assert api._safe_upload_name(name) == kept


def test_the_file_dialog_gives_a_path_or_says_it_cannot_open(http, monkeypatch):
    from backend.services import file_dialog

    monkeypatch.setattr(file_dialog, 'pick_file', lambda title, kinds: 'D:/chips/a.aedt')
    assert http.post('/api/assistant/pick-file').json() == {'path': 'D:/chips/a.aedt'}

    def no_display(title, kinds):
        raise RuntimeError('no display')

    monkeypatch.setattr(file_dialog, 'pick_file', no_display)
    res = http.post('/api/assistant/pick-file')
    assert res.status_code == 500 and 'Could not open a file dialog: no display' in res.json()['detail']


def test_a_hook_never_fails_and_the_status_line_reads_the_page(http, cfg):
    s = _session('b-hk', tab='tabH')
    assert http.post('/api/assistant/hook', params={'term': 'b-hk'}, content=b'not json').json() == {}
    assert http.post('/api/assistant/hook', params={'term': 'b-hk'}, json=['a list']).json() == {}
    assert http.post('/api/assistant/hook', params={'term': 'b-hk'},
                     json={'hook_event_name': 'SessionStart', 'session_id': CID}).json() == {}
    assert s.state == 'idle' and s.claude_id == CID
    assert http.post('/api/assistant/hook', params={'term': 'nobody'}, json={'hook_event_name': 'Stop'}).json() == {}
    session_events.attach(session_events.Tab('tabH', 'main', None, '/results'))
    try:
        assert http.get('/api/assistant/term/b-hk/line').json() == {'page': '/results'}
    finally:
        session_events._tabs.pop('tabH', None)
    assert http.get('/api/assistant/term/gone/line').json() == {'page': ''}


def test_the_terminal_socket_replays_passes_input_on_and_says_when_it_ends(http, cfg):
    s = _session('b-ws', proc=Proc(alive=True))
    s.output = ['hello ', 'world']
    with http.websocket_connect('/api/assistant/term/b-ws') as ws:
        assert ws.receive_json() == {'type': 'output', 'data': 'hello world'}
        ws.send_json({'type': 'input', 'data': 'ls\r'})
        ws.send_json({'type': 'resize', 'rows': 40, 'cols': 120})
        ws.send_json({'type': 'something else'})
        for _ in range(100):
            if s.proc.sizes and s.listeners:
                break
            time.sleep(0.02)
        assert s.proc.written == ['ls\r'] and s.proc.sizes == [(40, 120)]
        (listener,) = s.listeners
        listener('more')
        assert ws.receive_json() == {'type': 'output', 'data': 'more'}
        listener(None)
        assert ws.receive_json() == {'type': 'exit'}
    for _ in range(100):
        if not s.listeners:
            break
        time.sleep(0.02)
    assert not s.listeners  # detached when the page went


def test_the_terminal_socket_closes_for_an_unknown_session(http):
    with http.websocket_connect('/api/assistant/term/nope') as ws:
        with pytest.raises(WebSocketDisconnect) as exc:
            ws.receive_json()
    assert exc.value.code == 4404


def test_the_sockets_close_for_another_computer(monkeypatch):
    """With the network opened to other devices (QUDES_LAN), the app's guard lets the socket through and each socket
    refuses another computer itself."""
    from backend.main import app
    monkeypatch.setenv('QUDES_LAN', '1')
    with TestClient(app, client=('192.168.1.20', 5000)) as c:
        for url in ('/api/assistant/term/x', '/api/assistant/events?tab=t', '/api/assistant/bridge?tab=t'):
            with pytest.raises(WebSocketDisconnect) as exc:  # closed before it is accepted
                with c.websocket_connect(url):
                    pass
            assert exc.value.code == 4403


def test_the_bridge_socket_attaches_and_detaches_a_tab(http):
    from backend.services.assistant import bridge
    with http.websocket_connect('/api/assistant/bridge?tab=tBr&workspace=&page=/design') as ws:
        ws.send_json({'type': 'page', 'page': '/simulate'})
        for _ in range(100):
            if 'tBr' in bridge._tabs:
                break
            time.sleep(0.02)
        assert bridge._tabs['tBr'].workspace == 'main'
    for _ in range(100):
        if 'tBr' not in bridge._tabs:
            break
        time.sleep(0.02)
    assert 'tBr' not in bridge._tabs


def test_the_bridge_socket_ignores_json_that_is_not_an_object(http):
    from backend.services.assistant import bridge
    with http.websocket_connect('/api/assistant/bridge?tab=tBr2&workspace=&page=/design') as ws:
        ws.send_json([1, 2])
        ws.send_json(7)
        ws.send_json({'type': 'page', 'page': '/simulate'})
        for _ in range(100):
            if bridge._tabs.get('tBr2') and bridge._tabs['tBr2'].page == '/simulate':
                break
            time.sleep(0.02)
        assert bridge._tabs['tBr2'].page == '/simulate'


def test_mcp_batches_notifications_and_methods(http):
    ping = {'jsonrpc': '2.0', 'id': 7, 'method': 'ping'}
    note = {'jsonrpc': '2.0', 'method': 'notifications/initialized'}
    res = http.post('/mcp', json=[ping, note])
    assert res.status_code == 200 and [r['id'] for r in res.json()] == [7]
    assert http.post('/mcp', json=[note]).status_code == 202
    assert http.post('/mcp', json=note).status_code == 202
    bad = http.post('/mcp', content=b'{oops', headers={'content-type': 'application/json'})
    assert bad.status_code == 400 and bad.json()['error']['code'] == -32700
    for method in (http.get, http.delete):
        r = method('/mcp')
        assert r.status_code == 405 and r.headers['allow'] == 'POST'


# --- the terminal ----------------------------------------------------------------------------------------------------

def test_the_output_is_pumped_to_the_listeners_and_kept_for_a_replay(cfg, monkeypatch):
    cleaned, told = [], []
    monkeypatch.setattr(terminal.agents, 'cleanup', lambda files: cleaned.append('b-pump'))
    monkeypatch.setattr(terminal, '_announce', lambda s: told.append(s.state))
    monkeypatch.setattr(terminal, 'REPLAY_CHARS', 6)
    monkeypatch.setattr(terminal.time, 'sleep', lambda s: None)
    s = _session('b-pump', proc=Proc(['abc', '', OSError('pty hiccup'), 'defg', 'hi']))
    s.claude_id = CID
    terminal._remember(s)
    heard = []
    assert terminal.attach(s, heard.append) == ''
    terminal._pump(s)
    assert heard == ['abc', 'defg', 'hi', None]
    assert ''.join(s.output) == 'defghi'  # the oldest pieces dropped past REPLAY_CHARS (one piece always kept)
    assert s.state == 'exited' and cleaned == ['b-pump'] and told == ['exited']
    assert terminal.resumable('main') == []  # it ended by itself: off the record


def test_a_dead_pty_ends_the_pump(cfg, monkeypatch):
    monkeypatch.setattr(claude_code, 'cleanup', lambda term_id: None)
    monkeypatch.setattr(terminal, '_announce', lambda s: None)
    for script in ([OSError('gone')], ['']):
        p = Proc(script)
        p.alive = False
        s = _session('b-dead', proc=p)
        terminal._pump(s)
        assert s.state == 'exited'


def test_input_and_resizes_reach_a_live_process_only(cfg):
    s = _session('b-io')
    terminal.write(s, 'x')
    terminal.resize(s, 2, 3)  # at least 5 rows, 20 columns
    terminal.resize(s, 99, 80)  # a console that refuses is left as it is
    assert s.proc.written == ['x'] and s.proc.sizes == [(5, 20)]
    s.state = 'exited'
    terminal.write(s, 'y')
    terminal.resize(s, 30, 100)
    assert s.proc.written == ['x'] and s.proc.sizes == [(5, 20)]
    terminal.detach(s, print)  # not attached: nothing happens


def test_stopping_a_session_whose_process_will_not_end(cfg, monkeypatch, caplog):
    monkeypatch.setattr(claude_code, 'cleanup', lambda term_id: None)
    p = Proc()
    p.terminate = lambda force=False: (_ for _ in ()).throw(OSError('access denied'))
    _session('b-stuck', proc=p)
    terminal.stop('b-stuck')
    assert 'b-stuck' not in terminal._sessions and 'could not stop b-stuck: access denied' in caplog.text
    terminal.stop('b-stuck')  # gone already: nothing


def test_a_new_chat_starts_with_the_prepared_command(cfg, monkeypatch):
    spawned = []
    monkeypatch.setattr(terminal, '_ensure_reaper', lambda: None)
    monkeypatch.setattr(terminal, '_fresh_claude_code', lambda: None)
    # The test machine need not have Claude Code installed: the command it prepares is a stand-in.
    monkeypatch.setattr(agents, 'installed', lambda agent: True)
    monkeypatch.setattr(claude_code, 'prepare', lambda term_id, tab, ws, theme, resume: (['claude', term_id], {'A': '1'},
                                                                                        'D:/assistant'))
    monkeypatch.setattr(claude_code, 'cleanup', lambda term_id: None)
    monkeypatch.setattr(terminal, '_spawn', lambda argv, cwd, env, rows, cols: spawned.append((argv, cwd, env, rows,
                                                                                               cols)) or Proc())
    monkeypatch.setattr(terminal, '_announce', lambda s: None)
    s = terminal.start('tabN', 'main', theme='solarized', rows=2, cols=10)
    try:
        assert (s.title, s.theme, s.named, s.claude_id) == ('Chat 1', 'dark', False, None)
        assert spawned == [(['claude', s.id], 'D:/assistant', {'A': '1'}, 5, 20)]
        r = terminal.start('tabN', 'main', theme='light', resume=CID, title='Old chat')
        assert (r.title, r.claude_id, r.theme, r.named) == ('Old chat', CID, 'light', True)
        monkeypatch.setattr(terminal, 'MAX_SESSIONS', 0)
        with pytest.raises(RuntimeError, match='At most'):
            terminal.start('tabN', 'main')
    finally:
        for x in list(terminal._sessions.values()):
            if x.tab == 'tabN':
                terminal._sessions.pop(x.id, None)


def test_a_changed_claude_code_py_that_does_not_load_keeps_the_old_code(monkeypatch, caplog):
    reloaded = []

    def reload(mod):
        reloaded.append(mod)
        raise SyntaxError('invalid syntax')

    monkeypatch.setattr(terminal.importlib, 'reload', reload)
    monkeypatch.setattr(terminal, '_code_mtime', 1)  # not the file's
    terminal._fresh_claude_code()
    assert reloaded == [claude_code] and 'does not load, keeping the old code' in caplog.text
    reloaded.clear()
    terminal._fresh_claude_code()  # unchanged since: not again
    assert reloaded == []
    monkeypatch.setattr(claude_code, '__file__', '/no/such/claude_code.py')
    terminal._fresh_claude_code()  # a file that is gone: nothing
    assert reloaded == []


def test_the_record_of_open_chats_survives_a_bad_file(cfg, caplog):
    (cfg / 'qudes').mkdir()
    (cfg / 'qudes' / 'open-chats.json').write_text('{"not": "a list"}', encoding='utf-8')
    assert terminal._read_record() == []
    (cfg / 'qudes' / 'open-chats.json').write_text('[{"claude_id": "not-a-uuid"}, 3]', encoding='utf-8')
    assert terminal._read_record() == []
    (cfg / 'qudes' / 'open-chats.json').unlink()
    (cfg / 'qudes' / 'open-chats.json').mkdir()  # a folder where the file goes: cannot be written
    terminal._write_record([{'claude_id': CID}])
    assert 'could not record the open chats' in caplog.text


def test_hooks_follow_a_new_conversation_and_the_states(cfg):
    s = _session('b-hook')
    terminal.hook('b-hook', {'hook_event_name': 'SessionStart', 'session_id': CID})
    terminal.hook('b-hook', {'hook_event_name': 'UserPromptSubmit', 'session_id': CID, 'prompt': '/clear'})
    assert s.title == 'Chat' and not s.named  # a slash command does not name the chat
    terminal.hook('b-hook', {'hook_event_name': 'SessionStart', 'session_id': CID2})  # /clear: a new conversation
    assert s.claude_id == CID2 and [c['claude_id'] for c in terminal._read_record()] == [CID2]
    terminal.hook('b-hook', {'hook_event_name': 'Notification', 'notification_type': 'idle_prompt'})
    assert s.state == 'idle'
    terminal.hook('b-hook', {'hook_event_name': 'Notification', 'notification_type': 'elicitation_dialog'})
    assert (s.state, s.message) == ('waiting', 'Claude needs your answer') and s.busy()
    terminal.hook('b-hook', {'hook_event_name': 'SessionEnd'})
    assert s.state == 'exited' and not s.busy()


def test_the_tabs_are_told_about_a_session(cfg, monkeypatch):
    told = []

    async def tell(tab, workspace, msg):
        told.append((tab, workspace, msg['type'], msg['id']))

    monkeypatch.setattr(session_events, 'tell', tell)
    loop = asyncio.new_event_loop()
    try:
        terminal.bind_loop(loop)
        s = _session('b-tell', tab='tabT', workspace='w3')
        terminal._announce(s)
        loop.run_until_complete(asyncio.sleep(0.05))
        assert told == [('tabT', 'w3', 'term', 'b-tell')]
    finally:
        loop.close()
        terminal._announce(s)  # a closed loop: nobody to tell, no error
        terminal.bind_loop(None)


def test_tell_reaches_one_tab_or_a_workspace_and_ignores_a_tab_going_away():
    got = []

    async def ok(msg):
        got.append(msg['n'])

    async def broken(msg):
        raise ConnectionError('socket closed')

    tabs = [session_events.Tab('e1', 'wA', ok, ''), session_events.Tab('e2', 'wA', broken, ''),
            session_events.Tab('e3', 'wB', ok, '')]
    for t in tabs:
        session_events.attach(t)
    try:
        asyncio.run(session_events.tell('e3', None, {'n': 1}))
        asyncio.run(session_events.tell(None, 'wA', {'n': 2}))
        asyncio.run(session_events.tell(None, None, {'n': 3}))
        assert got == [1, 2, 3, 3]
        session_events.detach(session_events.Tab('e1', 'wA', ok, ''))  # another socket of the same tab: kept
        assert 'e1' in session_events.open_tabs()
    finally:
        for t in tabs:
            session_events.detach(t)


# --- the tool registry -----------------------------------------------------------------------------------------------

def test_approvals_are_asked_only_for_the_tools_that_need_them():
    assert tools.get('start_simulation').approval({'solve': True}).startswith('Build the AEDT project and solve it')
    assert tools.get('cancel_simulation_job').approval({}) == 'Stop the running Ansys job.'
    assert 'replaces the design loaded there' in tools.get('load_design_in_simulate').approval({'path': 'a.py'})
    assert tools.get('search_app_docs').approval is None
    assert tools.get('no_such_tool') is None
    assert tools.get('edit_design').side == 'client' and tools.get('search_app_docs').side != 'client'
    assert tools.get('edit_design').schema['required'] == ['summary', 'operations']
    value, error = tools.validate('search_app_docs', 'not a dict')
    assert value is None and 'INVALID_INPUT' in error


def test_the_server_tools_are_dispatched(monkeypatch):
    from backend.services.assistant import knowledge
    from backend.services.layout import files, manager

    lib = [{'name': 'TransmonCross', 'category': 'qubits', 'doc': 'A cross'}, {'name': 'Hidden', 'internal': True},
           {'name': 'RouteMeander', 'category': 'routes'}]
    monkeypatch.setattr(manager, 'library', lambda tool: lib)
    assert tools.run('list_components', {'tool': 'metal'}) == [
        {'name': 'TransmonCross', 'category': 'qubits', 'doc': 'A cross'},
        {'name': 'RouteMeander', 'category': 'routes', 'doc': ''}]
    assert tools.run('describe_component', {'tool': 'metal', 'name': 'TransmonCross'}) is lib[0]
    assert 'No component' in tools.run('describe_component', {'tool': 'metal', 'name': 'Nope'})['error']
    monkeypatch.setattr(files, 'layouts_dir', lambda: 'D:/layouts')
    monkeypatch.setattr(files, 'list_documents', lambda d: [{'name': 'chip'}])
    assert tools.run('list_saved_designs', {}) == {'directory': 'D:/layouts', 'documents': [{'name': 'chip'}]}
    monkeypatch.setattr(knowledge, 'search_docs', lambda q: [])
    monkeypatch.setattr(knowledge, 'list_docs', lambda: ['hpc'])
    assert tools.run('search_app_docs', {'query': 'zzz'}) == {'result': 'Nothing found; try other words.',
                                                              'documents': ['hpc']}
    monkeypatch.setattr(knowledge, 'find_tutorials', lambda q: [])
    assert tools.run('find_tutorials', {'query': 'zzz'}) == {'result': 'No tutorial matches; try other words.'}
    with pytest.raises(KeyError):
        tools.run('no_such_tool', {})


# --- Claude Code's settings ------------------------------------------------------------------------------------------

def test_the_binary_from_the_environment_or_the_shipped_package(tmp_path, monkeypatch):
    monkeypatch.setenv('QUDES_CLAUDE', str(tmp_path / 'missing.exe'))
    assert claude_code.binary() is None  # named but not there: not some other Claude
    monkeypatch.delenv('QUDES_CLAUDE')
    monkeypatch.setattr(claude_code, 'package_dir', lambda: tmp_path)
    monkeypatch.setattr(claude_code, '_platform', lambda: 'win32-x64')
    monkeypatch.setattr(claude_code.sys, 'platform', 'win32')
    monkeypatch.setattr(claude_code.shutil, 'which', lambda name: None)
    assert claude_code.binary() is None
    exe = tmp_path / 'node_modules' / '@anthropic-ai' / 'claude-code' / 'bin' / 'claude.exe'
    exe.parent.mkdir(parents=True)
    exe.write_bytes(b'')
    assert claude_code.binary() == exe
    native = tmp_path / 'node_modules' / '@anthropic-ai' / 'claude-code-win32-x64' / 'claude.exe'
    native.parent.mkdir(parents=True)
    native.write_bytes(b'')
    assert claude_code.binary() == native  # the platform's own build first


def test_the_status_line_runs_with_the_console_python(tmp_path, monkeypatch):
    (tmp_path / 'python.exe').write_bytes(b'')
    monkeypatch.setattr(claude_code.sys, 'executable', str(tmp_path / 'pythonw.exe'))
    assert claude_code._python() == (tmp_path / 'python.exe').as_posix()
    monkeypatch.setattr(claude_code.sys, 'executable', str(tmp_path / 'python3'))
    assert claude_code._python() == (tmp_path / 'python3').as_posix()


def test_a_broken_claude_json_is_left_alone(cfg):
    (cfg / '.claude.json').write_text('{broken', encoding='utf-8')
    claude_code.trust_workspace()
    assert (cfg / '.claude.json').read_text(encoding='utf-8') == '{broken'
    (cfg / '.claude.json').unlink()
    claude_code.trust_workspace()
    before = (cfg / '.claude.json').read_text(encoding='utf-8')
    claude_code.trust_workspace()  # trusted already: not written again
    assert (cfg / '.claude.json').read_text(encoding='utf-8') == before


def test_resume_pick_opens_claude_codes_picker(cfg, tmp_path, monkeypatch):
    exe = tmp_path / 'claude.exe'
    exe.write_bytes(b'')
    monkeypatch.setenv('QUDES_CLAUDE', str(exe))
    argv, _env, _cwd = claude_code.prepare('b-pick', 'tabP', 'main', resume='pick')
    assert argv[-1] == '--resume' and '--continue' not in argv
    claude_code.cleanup('b-pick')
    monkeypatch.setenv('QUDES_CLAUDE', str(tmp_path / 'gone.exe'))
    with pytest.raises(FileNotFoundError, match='not installed'):
        claude_code.prepare('b-pick', 'tabP', 'main')


# --- the status line -------------------------------------------------------------------------------------------------

def test_the_status_line_asks_the_app_for_the_page(monkeypatch):
    monkeypatch.delenv('QUDES_API', raising=False)
    assert statusline._page('cc1-x') == ''
    monkeypatch.setenv('QUDES_API', 'http://127.0.0.1:8767')
    monkeypatch.setenv('QUDES_TOKEN', 'secret')  # the app's secret: the status line never sends it
    monkeypatch.setenv('QUDES_HOOK_TOKEN', 'hook-only')  # its own narrow token (services/local_guard.py scoped_token)
    asked = []

    class Reply(io.BytesIO):
        def __enter__(self):
            return self

        def __exit__(self, *a):
            return False

    def urlopen(req, timeout):
        asked.append((req.full_url, req.get_header('X-qudes-token'), timeout))
        return Reply(b'{"page": "/simulate"}')

    monkeypatch.setattr(statusline.urllib.request, 'urlopen', urlopen)
    assert statusline._page() == '' and statusline._page('cc1-x') == '/simulate'  # the session id is its argument
    assert asked == [('http://127.0.0.1:8767/api/assistant/term/cc1-x/line', 'hook-only', 0.5)]

    def down(req, timeout):
        raise OSError('connection refused')

    monkeypatch.setattr(statusline.urllib.request, 'urlopen', down)
    assert statusline._page('cc1-x') == ''


def test_the_status_line_shows_the_account(tmp_path, monkeypatch):
    (tmp_path / '.claude.json').write_text(json.dumps({'oauthAccount': {'emailAddress': 'me@example.org'}}))
    monkeypatch.setenv('CLAUDE_CONFIG_DIR', str(tmp_path))
    assert statusline._account() == 'me@example.org'
    monkeypatch.setenv('CLAUDE_CONFIG_DIR', str(tmp_path / 'none'))
    assert statusline._account() == ''
    assert statusline.line({'context_window': {'used_percentage': 'n/a'}}, '', '') == statusline.DIM + statusline.RESET


@pytest.mark.parametrize('stdin, want', [('{"model": {"display_name": "Opus"}}', 'Opus'), ('not json', '')])
def test_the_status_line_script_reads_stdin(monkeypatch, capsys, tmp_path, stdin, want):
    monkeypatch.delenv('QUDES_API', raising=False)
    monkeypatch.setenv('CLAUDE_CONFIG_DIR', str(tmp_path / 'none'))  # nobody signed in
    monkeypatch.setattr(sys, 'stdin', io.StringIO(stdin))
    runpy.run_path(statusline.__file__, run_name='__main__')
    assert capsys.readouterr().out == statusline.DIM + want + statusline.RESET


# --- the Simulate tools ----------------------------------------------------------------------------------------------

@pytest.fixture
def loaded():
    from backend.services import design_loader
    from backend.tests.unit import ports_case
    d = ports_case.design(wave=False, lumped=False, junction=False)
    d['components'] = [{'name': 'Q', 'class_name': 'TransmonPocket', 'options': {'pos_x': '1mm'},
                        'pins': [{'name': 'left', 'middle': [0.95, 1.05], 'normal': [-1.0, 0.0], 'width': 0.1}]}]
    d['shapes'] = [{'id': 1, 'name': 'pad', 'component': 'Q', 'layer': 1, 'polygons': [[[[0, 0], [0.1, 0], [0.1, 0.2]]]]},
                   {'id': 2, 'name': 'empty', 'layer': 1, 'polygons': []}]
    design_loader._S.current = {'ok': True, 'script_path': 'chip.py', 'design': d, 'region': None, 'warning': 'w'}
    design_loader._S.undo.clear()
    yield d
    design_loader._S.current = None


def test_the_simulate_design_in_detail(loaded):
    from backend.services.assistant import simulate
    comps = simulate.get_simulate_design('components')
    assert comps['components'][0]['class_name'] == 'TransmonPocket' and comps['components'][0]['pins'][0]['name'] == 'left'
    shapes = simulate.get_simulate_design('shapes')
    assert shapes['count'] == 2
    assert shapes['shapes'][0] == {'id': 1, 'name': 'pad', 'component': 'Q', 'layer': 1, 'bounds': [0, 0, 0.1, 0.2]}
    assert shapes['shapes'][1]['bounds'] is None
    summary = simulate.get_simulate_design()
    assert summary['loaded'] and summary['warning'] == 'w' and summary['components'] == ['Q']


def test_loading_a_design_says_what_failed(monkeypatch):
    from backend.services import design_loader
    from backend.services.assistant import simulate
    monkeypatch.setattr(design_loader, 'load', lambda path: {'ok': False, 'error': 'SyntaxError', 'log': 'x' * 3000})
    assert simulate.load_design_in_simulate('bad.py') == {'ok': False, 'error': 'SyntaxError', 'log_tail': 'x' * 2000}
    monkeypatch.setattr(design_loader, 'load', lambda path: {'ok': True, 'design': {'units': 'mm'}})
    assert simulate.load_design_in_simulate('good.py')['units'] == 'mm'
    monkeypatch.setattr(design_loader, 'load', lambda path: {'ok': True})  # nothing built: the short answer
    assert simulate.load_design_in_simulate('none.py') == {'ok': True, 'error': None}
    design_loader._S.current = None
    assert simulate.get_simulate_design() == {'loaded': False}


def test_ports_by_line_and_on_the_chip_edge_take_free_names(loaded, monkeypatch):
    from backend.services import design_loader
    from backend.services.assistant import simulate
    sent = []
    monkeypatch.setattr(design_loader, 'set_ports', lambda ports: sent.append(ports) or {'ok': True})
    monkeypatch.setattr(design_loader, 'current', lambda: design_loader._S.current)  # (the ports below, unvalidated)
    loaded['ports'] =[{'name': 'Port1', 'id': 'p1'}, {'name': 'Port3', 'id': 'p3'}]
    simulate.add_port('lumped_line', a=[0, 0], b=[0, 0.1], layer=1, width_um=5, impedance_ohm=25)
    assert sent[-1][-1] == {'kind': 'lumped', 'method': 'line', 'a': [0, 0], 'b': [0, 0.1], 'layer': 1, 'width_um': 5,
                            'name': 'Port4', 'impedance_ohm': 25}  # Port3 is taken
    with pytest.raises(ValueError, match='lumped_line needs a and b'):
        simulate.add_port('lumped_line', a=[0, 0])
    monkeypatch.setattr(design_loader, 'propose_port', lambda kind, edge, at, layer, against: {
        'kind': kind, 'edge': edge, 'at': at, 'against': against})
    simulate.add_port('wave_at_pin', component='Q', pin='left', name='W')
    # on the chip's left edge, the nearest to the pin at (0.95, 1.05)
    assert sent[-1][-1] == {'kind': 'wave', 'edge': [[0.5, 0.5], [0.5, 1.5]], 'at': [0.5, 1.05], 'against': 'chip',
                            'name': 'W'}
    with pytest.raises(ValueError, match="No component 'P'. Components: Q."):
        simulate.add_port('lumped_at_pin', component='P', pin='left')
    with pytest.raises(ValueError, match="No port 'p9'"):
        simulate.set_port('p9', impedance_ohm=1)
    with pytest.raises(ValueError, match='No port p8, p9'):
        simulate.remove_ports(['p9', 'p8', 'p1'])
    with pytest.raises(ValueError, match='no chip outline'):
        simulate._wave_edge({'design': {'chips': []}}, [0, 0])


def test_the_other_edits_go_to_the_design_loader(loaded, monkeypatch):
    from backend.services import design_loader
    from backend.services.assistant import simulate
    calls = []
    for name in ('set_mesh_rules', 'set_open_ends', 'set_region'):
        monkeypatch.setattr(design_loader, name, lambda arg, name=name: calls.append((name, arg)) or {'ok': True})
    for name in ('undo', 'redo'):
        monkeypatch.setattr(design_loader, name, lambda name=name: calls.append((name, None)) or {'ok': True})
    monkeypatch.setattr(design_loader, 'propose_mesh_rule', lambda a, b: [{'kind': 'port', 'of': b}])
    loaded['mesh_rules'] = [{'kind': 'band'}]
    out = simulate.propose_port_mesh(['p1'])
    assert out['proposed'] == [{'kind': 'port', 'of': [['port', 'p1']]}]
    assert calls[0] == ('set_mesh_rules', [{'kind': 'band'}, {'kind': 'port', 'of': [['port', 'p1']]}])
    simulate.set_mesh_rules([{'kind': 'x'}])
    simulate.set_open_ends([{'end': 1}])
    simulate.set_region({'x': 1})
    simulate.simulate_undo()
    simulate.simulate_redo()
    assert [c[0] for c in calls] == ['set_mesh_rules', 'set_mesh_rules', 'set_open_ends', 'set_region', 'undo', 'redo']


def test_the_ansys_job_in_short(monkeypatch):
    from backend.services import sim_jobs
    from backend.services.assistant import simulate
    log = [f'line {i}' for i in range(100)]
    monkeypatch.setattr(sim_jobs, 'current', lambda: {'id': 'j1', 'state': 'running', 'log': log})
    monkeypatch.setattr(sim_jobs, 'current_results', lambda: None)
    out = simulate.get_simulation_job()
    assert out['results_export'] is None and out['build']['log_lines'] == 100
    assert out['build']['log_tail'] == log[-40:] and 'log' not in out['build']
    monkeypatch.setattr(sim_jobs, 'cancel', lambda job_id: {'id': job_id, 'state': 'cancelled'} if job_id == 'j1' else None)
    assert simulate.cancel_simulation_job('j1') == {'id': 'j1', 'state': 'cancelled', 'log_tail': [], 'log_lines': 0}
    with pytest.raises(ValueError, match="No job 'j2'"):
        simulate.cancel_simulation_job('j2')
