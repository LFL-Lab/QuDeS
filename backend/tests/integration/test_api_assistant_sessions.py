"""The sidebar's Claude Code sessions through FastAPI's TestClient: the routes of api/assistant.py's sessions_router that
start and stop a chat, take a dropped file, open the file picker, give the status line its page and carry a chat's
terminal.

The rules these routes follow:
- only this computer is answered: another computer gets 403, and its terminal socket is closed with 4403;
- POST /api/assistant/sessions {tab, workspace, theme, resume, title, rows, cols} starts the shipped Claude Code in a
  terminal of its own and answers the session's info (id, tab, title, state, theme, claude_id). A new chat is named
  'Chat <n>' after the tab's chats, a resumed one by its title or 'Resumed chat'. The theme is light or dark (anything
  else is dark), and the terminal is at least 5 rows by 20 columns. Resuming a conversation a session already runs
  brings that session to the tab instead of starting a second Claude Code. Claude Code not installed, or the chat
  open in another open browser tab, is 409; a resume id that is not a Claude Code session id is 400; a terminal that
  cannot start is 500; a request without a tab is 422;
- DELETE /api/assistant/sessions/{id} ends the chat's Claude Code, removes its files and takes it off the record of
  open chats; it answers 204, also for a chat that has already gone;
- POST /api/assistant/upload?name=... keeps the body in the user data's assistant_uploads folder under a safe version of
  the name (never outside that folder, never over an earlier upload) and answers its path; a body over the limit is
  413 and a missing name is 422;
- POST /api/assistant/pick-file opens this computer's file dialog and answers the chosen path, None when canceled;
  a dialog that cannot open is 500;
- GET /api/assistant/term/{id}/line answers the page the chat's browser tab is on ('' when the chat or its tab is
  unknown);
- the WebSocket /api/assistant/term/{id} first sends the chat's output so far, then its new output as it comes, and
  {type: exit} when Claude Code ends; {type: input} goes to the terminal and {type: resize} resizes it. An unknown
  chat is closed with 4404. A message of another type, or JSON that is not an object, is ignored; a message that is
  not JSON ends the socket quietly, and the chat stops listening to it.

Claude Code itself is never started: the terminal it would run in (terminal._spawn) is a fake whose output the test
writes and whose input the test reads. The file dialog is faked too, so no dialog ever opens.
"""
from __future__ import annotations

import json
import queue
import threading
import time
from pathlib import Path

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from starlette.websockets import WebSocketDisconnect

from backend.api import assistant as assistant_api
from backend.main import mount_assistant_sessions
from backend.services import file_dialog
from backend.services.assistant import claude_code, session_events, terminal

LAN = {'X-Forwarded-For': '192.168.1.50'}
CID = '4b8f3a1e-1111-2222-3333-444455556666'


@pytest.fixture(autouse=True)
def _no_native_dialogs(monkeypatch):
    """Every picker here is replaced; this keeps a real dialog from opening if one is not."""
    monkeypatch.setenv('QUDES_NO_NATIVE_DIALOGS', '1')


class FakePty:
    """The pseudo-terminal Claude Code would run in: emit() is its output, `written` what was typed into it."""

    def __init__(self, argv=None, cwd=None, env=None, rows=30, cols=100):
        self.argv, self.cwd, self.env, self.dims = argv, cwd, env, (rows, cols)
        self.out: queue.Queue = queue.Queue()
        self.alive = True
        self.written: list[str] = []
        self.sizes: list[tuple[int, int]] = []
        self.terminated = False

    def read(self, n):
        if not self.alive and self.out.empty():
            raise EOFError
        try:
            return self.out.get(timeout=0.02)
        except queue.Empty:
            return ''

    def write(self, data):
        self.written.append(data)

    def setwinsize(self, rows, cols):
        self.sizes.append((rows, cols))

    def isalive(self):
        return self.alive

    def terminate(self, force=False):
        self.alive, self.terminated = False, True

    def emit(self, text):
        self.out.put(text)

    def end(self):
        self.alive = False


def _term_of(pty) -> str:
    """The session id a terminal was started for: its settings file's name (the environment carries no QUDES_TERM)."""
    return Path(pty.argv[pty.argv.index('--settings') + 1]).name.removesuffix('.settings.json')


def _wait(pred, timeout=5):
    t0 = time.time()
    while time.time() - t0 < timeout:
        if pred():
            return True
        time.sleep(0.01)
    return False


@pytest.fixture
def http():
    """The sessions router as the main backend mounts it (no lifespan: its shutdown would end every chat)."""
    app = FastAPI()
    mount_assistant_sessions(app, separate=False)
    return TestClient(app)


@pytest.fixture
def spawned(tmp_path, monkeypatch):
    """Claude Code 'installed' in tmp, its configuration in tmp, and every terminal it would start recorded as a
    FakePty. The chats a test leaves are stopped after it."""
    monkeypatch.setenv('QUDES_CLAUDE_DIR', str(tmp_path / 'cfg'))
    monkeypatch.setenv('QUDES_DATA_DIR', str(tmp_path / 'data'))
    exe = tmp_path / 'claude.exe'
    exe.write_bytes(b'')
    monkeypatch.setenv('QUDES_CLAUDE', str(exe))
    monkeypatch.setattr(terminal, '_quitting', False)
    monkeypatch.setattr(terminal, '_ensure_reaper', lambda: None)
    ptys: list[FakePty] = []

    def spawn(argv, cwd, env, rows, cols):
        ptys.append(FakePty(argv, cwd, env, rows, cols))
        return ptys[-1]

    monkeypatch.setattr(terminal, '_spawn', spawn)
    yield ptys
    for sid, s in list(terminal._sessions.items()):
        if isinstance(s.proc, FakePty):
            terminal.stop(sid)
    for pty in ptys:  # each output pump ends (EOF) while this test's configuration folder is still the one in use
        pty.end()
    pumps = {f'claude-{_term_of(p)}' for p in ptys}
    _wait(lambda: not any(t.name in pumps and t.is_alive() for t in threading.enumerate()))


def _start(http, **body):
    res = http.post('/api/assistant/sessions', json={'tab': 'tabS', **body})
    assert res.status_code == 200, res.text
    return res.json()


def _add_session(sid, tab='tabX', **kw):
    """A chat already running (as after a start), without its output pump."""
    s = terminal.Session(sid, tab, 'main', 'Chat', proc=FakePty(), **kw)
    terminal._sessions[sid] = s
    return s


# ---------------------------------------------------------------- only this computer

@pytest.mark.parametrize('method, url, kw', [
    ('post', '/api/assistant/sessions', {'json': {'tab': 't'}}),
    ('delete', '/api/assistant/sessions/x', {}),
    ('post', '/api/assistant/upload?name=a.txt', {'content': b'a'}),
    ('post', '/api/assistant/pick-file', {}),
    ('get', '/api/assistant/term/x/line', {}),
])
def test_another_computer_gets_403_and_nothing_runs(http, spawned, monkeypatch, method, url, kw):
    monkeypatch.setattr(file_dialog, 'pick_file', lambda *a, **k: pytest.fail('a dialog was opened'))
    res = getattr(http, method)(url, headers=LAN, **kw)
    assert res.status_code == 403 and res.json()['detail'] == 'The assistant is only available on this computer.'
    assert spawned == []


def test_another_computers_terminal_socket_is_closed_with_4403(http, spawned):
    s = _add_session('t-lan')
    with pytest.raises(WebSocketDisconnect) as e:
        with http.websocket_connect('/api/assistant/term/t-lan', headers=LAN) as ws:
            ws.receive_json()
    assert e.value.code == 4403 and s.listeners == set()


# ---------------------------------------------------------------- start a chat

def test_a_new_chat_starts_claude_code_in_a_terminal_and_answers_its_info(http, spawned, tmp_path):
    info = _start(http)
    assert info['id'].startswith('cc') and info['tab'] == 'tabS'
    assert {k: info[k] for k in ('title', 'state', 'theme', 'claude_id', 'message')} == {
        'title': 'Chat 1', 'state': 'starting', 'theme': 'dark', 'claude_id': None, 'message': ''}
    (pty,) = spawned
    assert pty.argv[0] == str(tmp_path / 'claude.exe') and '--settings' in pty.argv and '--resume' not in pty.argv
    assert pty.dims == (30, 100) and pty.cwd.endswith('assistant')
    assert _term_of(pty) == info['id'] and pty.env['QUDES_TAB'] == 'tabS'
    assert 'QUDES_TERM' not in pty.env and 'QUDES_TOKEN' not in pty.env  # (services/local_guard.py: narrow tokens only)
    assert terminal.get(info['id']).proc is pty
    assert (tmp_path / 'cfg' / 'qudes' / f"{info['id']}.settings.json").is_file()


def test_the_next_chat_of_a_tab_is_numbered_after_its_chats(http, spawned):
    assert _start(http)['title'] == 'Chat 1'
    assert _start(http)['title'] == 'Chat 2'
    assert _start(http, tab='other')['title'] == 'Chat 1'


def test_the_workspace_reaches_claude_codes_mcp_server(http, spawned):
    _start(http, workspace='w2')
    mcp_file = spawned[0].argv[spawned[0].argv.index('--mcp-config') + 1]
    with open(mcp_file, encoding='utf-8') as f:
        assert json.load(f)['mcpServers']['qudes']['headers']['X-QuDeS-Workspace'] == 'w2'


@pytest.mark.parametrize('theme, want', [('light', 'light'), ('dark', 'dark'), ('purple', 'dark')])
def test_the_theme_is_light_or_dark(http, spawned, theme, want):
    assert _start(http, theme=theme)['theme'] == want


def test_the_terminal_is_at_least_5_rows_by_20_columns(http, spawned):
    _start(http, rows=1, cols=2)
    _start(http, rows=50, cols=200)
    assert [p.dims for p in spawned] == [(5, 20), (50, 200)]


@pytest.mark.parametrize('resume, flags', [('last', ['--continue']), ('pick', ['--resume'])])
def test_resuming_the_last_chat_or_picking_one_passes_it_on(http, spawned, resume, flags):
    info = _start(http, resume=resume)
    assert info['title'] == 'Resumed chat' and info['claude_id'] is None
    assert spawned[0].argv[-len(flags):] == flags


def test_a_chat_is_resumed_by_its_id_under_its_title(http, spawned):
    info = _start(http, resume=CID, title='Tune the readout')
    assert info['title'] == 'Tune the readout' and info['claude_id'] == CID
    assert spawned[0].argv[-2:] == ['--resume', CID]


def test_an_empty_resume_starts_a_new_chat(http, spawned):
    info = _start(http, resume='')
    assert info['title'] == 'Chat 1' and '--resume' not in spawned[0].argv and '--continue' not in spawned[0].argv


def test_resuming_a_chat_that_runs_brings_it_instead_of_a_second_claude_code(http, spawned, monkeypatch):
    s = _add_session('t-run', tab='gone-tab', claude_id=CID)
    monkeypatch.setattr(session_events, 'open_tabs', lambda: set())
    info = _start(http, resume=CID)
    assert info['id'] == 't-run' and info['tab'] == 'tabS' and s.tab == 'tabS'
    assert spawned == []


def test_resuming_a_chat_open_in_another_browser_tab_is_409(http, spawned, monkeypatch):
    _add_session('t-open', tab='open-tab', claude_id=CID)
    monkeypatch.setattr(session_events, 'open_tabs', lambda: {'open-tab'})
    res = http.post('/api/assistant/sessions', json={'tab': 'tabS', 'resume': CID})
    assert res.status_code == 409 and res.json()['detail'] == 'That chat is open in another browser tab of the app.'
    assert terminal.get('t-open').tab == 'open-tab' and spawned == []


@pytest.mark.parametrize('resume', ['; rm -rf /', 'abc', '../../etc/passwd', 'x' * 80])
def test_a_resume_that_is_not_a_chat_id_is_400_and_starts_nothing(http, spawned, resume):
    res = http.post('/api/assistant/sessions', json={'tab': 'tabS', 'resume': resume})
    assert res.status_code == 400 and res.json()['detail'] == 'Not a chat that can be resumed.'
    assert spawned == []


def test_claude_code_not_installed_is_409(http, spawned, tmp_path, monkeypatch):
    monkeypatch.setenv('QUDES_CLAUDE', str(tmp_path / 'missing.exe'))
    res = http.post('/api/assistant/sessions', json={'tab': 'tabS'})
    assert res.status_code == 409 and 'Claude Code is not installed' in res.json()['detail']
    assert spawned == [] and terminal.sessions('tabS') == []


def test_a_terminal_that_cannot_start_is_500(http, spawned, monkeypatch):
    def broken(*a):
        raise OSError('CreateProcess failed')
    monkeypatch.setattr(terminal, '_spawn', broken)
    res = http.post('/api/assistant/sessions', json={'tab': 'tabS'})
    assert res.status_code == 500 and res.json()['detail'] == 'Could not start the agent: CreateProcess failed'
    assert terminal.sessions('tabS') == []


def test_too_many_chats_at_once_is_500_and_starts_nothing(http, spawned, monkeypatch):
    monkeypatch.setattr(terminal, 'MAX_SESSIONS', len(terminal._sessions) + 1)
    _start(http)
    res = http.post('/api/assistant/sessions', json={'tab': 'tabS'})
    assert res.status_code == 500 and 'close one first' in res.json()['detail']
    assert len(spawned) == 1


@pytest.mark.parametrize('body', [{}, {'workspace': 'main'}, {'tab': 't', 'rows': 'many'}, {'tab': None}])
def test_a_start_without_a_tab_or_with_bad_sizes_is_422(http, spawned, body):
    assert http.post('/api/assistant/sessions', json=body).status_code == 422
    assert spawned == []


# ---------------------------------------------------------------- stop a chat

def test_stopping_a_chat_ends_its_claude_code_and_removes_its_files(http, spawned, tmp_path):
    info = _start(http)
    res = http.delete(f"/api/assistant/sessions/{info['id']}")
    assert res.status_code == 204 and res.content == b''
    assert spawned[0].terminated and terminal.get(info['id']) is None
    assert not (tmp_path / 'cfg' / 'qudes' / f"{info['id']}.settings.json").exists()


def test_stopping_a_chat_takes_it_off_the_record_of_open_chats(http, spawned):
    info = _start(http, workspace='w5')
    terminal.hook(info['id'], {'hook_event_name': 'SessionStart', 'session_id': CID})
    assert terminal.resumable('w5') == []  # it runs: nothing to reopen
    http.delete(f"/api/assistant/sessions/{info['id']}")
    assert terminal.resumable('w5') == []  # closed: not reopened after a restart either
    assert CID not in (terminal._open_file().read_text(encoding='utf-8'))


def test_stopping_a_chat_that_has_gone_is_204(http, spawned):
    assert http.delete('/api/assistant/sessions/no-such-chat').status_code == 204


def test_stopping_a_chat_whose_process_will_not_end_still_removes_it(http, spawned):
    s = _add_session('t-stuck')

    def refuse(force=False):
        raise OSError('access denied')
    s.proc.terminate = refuse
    assert http.delete('/api/assistant/sessions/t-stuck').status_code == 204
    assert terminal.get('t-stuck') is None


def test_stopping_a_chat_whose_files_are_being_removed_at_that_moment_is_204(http, spawned, monkeypatch):
    """A stop and the chat's own end (its output pump) both remove its files; on Windows the second removal of a file
    being deleted is 'access denied'. The stop still succeeds."""
    info = _start(http)
    real_unlink = Path.unlink

    def busy_unlink(self, missing_ok=False):
        if self.parent.name == 'qudes' and self.name.startswith(info['id']):
            raise PermissionError(13, 'Access is denied', str(self))
        return real_unlink(self, missing_ok=missing_ok)
    monkeypatch.setattr(Path, 'unlink', busy_unlink)
    assert http.delete(f"/api/assistant/sessions/{info['id']}").status_code == 204
    assert terminal.get(info['id']) is None and spawned[0].terminated


# ---------------------------------------------------------------- a dropped file

def _uploads(tmp_path):
    return tmp_path / 'data' / 'assistant_uploads'  # (claude_code.uploads_dir: readable by Claude, not in private_dirs)


def test_a_dropped_file_is_kept_in_the_uploads_folder(http, spawned, tmp_path):
    res = http.post('/api/assistant/upload', params={'name': 'chip notes.txt'}, content=b'hello')
    assert res.status_code == 200
    path = res.json()['path']
    assert path == str(_uploads(tmp_path) / 'chip notes.txt')
    with open(path, 'rb') as f:
        assert f.read() == b'hello'


def test_a_second_file_of_the_same_name_does_not_overwrite_the_first(http, spawned, tmp_path):
    paths = [http.post('/api/assistant/upload', params={'name': 'a.gds'}, content=body).json()['path']
             for body in (b'one', b'two', b'three')]
    assert [p.rsplit('\\', 1)[-1].rsplit('/', 1)[-1] for p in paths] == ['a.gds', 'a-1.gds', 'a-2.gds']
    assert (_uploads(tmp_path) / 'a.gds').read_bytes() == b'one'
    assert (_uploads(tmp_path) / 'a-2.gds').read_bytes() == b'three'


@pytest.mark.parametrize('name, kept', [
    ('../../evil.py', 'evil.py'),
    ('run;rm -rf*.sh', 'run_rm -rf_.sh'),
    ('  spaced.txt  ', 'spaced.txt'),
    ('/', 'file'),
    ('', 'file'),
    ('...', '...-1'),  # Windows reads '...' as the folder itself: taken, so a numbered name
])
def test_a_dropped_files_name_is_made_safe_and_stays_in_the_uploads_folder(http, spawned, tmp_path, name, kept):
    res = http.post('/api/assistant/upload', params={'name': name}, content=b'x')
    assert res.status_code == 200
    path = res.json()['path']
    assert Path(path).parent == _uploads(tmp_path)
    if name != '...':
        assert Path(path).name == kept
    assert Path(path).read_bytes() == b'x'


def test_an_empty_dropped_file_is_kept_empty(http, spawned, tmp_path):
    res = http.post('/api/assistant/upload', params={'name': 'empty.txt'}, content=b'')
    assert res.status_code == 200 and (_uploads(tmp_path) / 'empty.txt').read_bytes() == b''


def test_a_file_over_the_limit_is_413_and_not_kept(http, spawned, tmp_path, monkeypatch):
    monkeypatch.setattr(assistant_api, 'UPLOAD_MAX', 4)
    assert http.post('/api/assistant/upload', params={'name': 'ok.bin'}, content=b'1234').status_code == 200
    res = http.post('/api/assistant/upload', params={'name': 'big.bin'}, content=b'12345')
    assert res.status_code == 413 and 'Attach file' in res.json()['detail']
    assert not (_uploads(tmp_path) / 'big.bin').exists()


def test_a_dropped_file_without_a_name_is_422(http, spawned):
    assert http.post('/api/assistant/upload', content=b'x').status_code == 422


# ---------------------------------------------------------------- the file picker

def test_the_picker_answers_the_chosen_path(http, monkeypatch):
    calls = []
    monkeypatch.setattr(file_dialog, 'pick_file', lambda *a, **k: calls.append((a, k)) or 'D:/designs/chip.aedt')
    res = http.post('/api/assistant/pick-file')
    assert res.status_code == 200 and res.json() == {'path': 'D:/designs/chip.aedt'}
    assert calls == [(('Give the assistant a file', [('All files', '*.*')]), {})]


def test_a_canceled_pick_answers_no_path(http, monkeypatch):
    monkeypatch.setattr(file_dialog, 'pick_file', lambda *a, **k: None)
    assert http.post('/api/assistant/pick-file').json() == {'path': None}


def test_a_dialog_that_cannot_open_is_500(http, monkeypatch):
    def no_display(*a, **k):
        raise RuntimeError('no display name and no $DISPLAY environment variable')
    monkeypatch.setattr(file_dialog, 'pick_file', no_display)
    res = http.post('/api/assistant/pick-file')
    assert res.status_code == 500
    assert res.json()['detail'] == 'Could not open a file dialog: no display name and no $DISPLAY environment variable'


def test_with_native_dialogs_off_the_picker_is_500_and_shows_nothing(http, monkeypatch):
    """Automated runs turn the dialogs off (QUDES_NO_NATIVE_DIALOGS): the real picker refuses before any dialog."""
    monkeypatch.setenv('QUDES_NO_NATIVE_DIALOGS', '1')
    monkeypatch.setattr(file_dialog, '_show', lambda *a, **k: pytest.fail('a dialog was opened'))
    monkeypatch.setattr(file_dialog, '_external', lambda *a, **k: pytest.fail('a dialog was opened'))
    res = http.post('/api/assistant/pick-file')
    assert res.status_code == 500 and 'Native file dialogs are off' in res.json()['detail']


# ---------------------------------------------------------------- the status line's page

def test_the_status_line_gets_the_page_of_the_chats_tab(http, spawned):
    _add_session('t-line', tab='tabL')

    async def send(msg):
        pass
    tab = session_events.Tab('tabL', 'main', send, page='/simulate')
    session_events.attach(tab)
    try:
        assert http.get('/api/assistant/term/t-line/line').json() == {'page': '/simulate'}
        tab.page = '/design'
        assert http.get('/api/assistant/term/t-line/line').json() == {'page': '/design'}
    finally:
        session_events.detach(tab)


def test_the_status_line_of_a_chat_whose_tab_is_not_connected_is_empty(http, spawned):
    _add_session('t-alone', tab='tab-without-socket')
    assert http.get('/api/assistant/term/t-alone/line').json() == {'page': ''}


def test_the_status_line_of_an_unknown_chat_is_empty(http):
    res = http.get('/api/assistant/term/no-such-chat/line')
    assert res.status_code == 200 and res.json() == {'page': ''}


# ---------------------------------------------------------------- the terminal socket

def _started(http, spawned):
    info = _start(http)
    return terminal.get(info['id']), spawned[-1]


def test_the_socket_replays_the_output_so_far_then_sends_what_comes(http, spawned):
    s, pty = _started(http, spawned)
    pty.emit('Welcome to Claude Code\r\n')
    pty.emit('> ')
    assert _wait(lambda: ''.join(s.output) == 'Welcome to Claude Code\r\n> ')
    with http.websocket_connect(f'/api/assistant/term/{s.id}') as ws:
        assert ws.receive_json() == {'type': 'output', 'data': 'Welcome to Claude Code\r\n> '}
        pty.emit('thinking...')
        assert ws.receive_json() == {'type': 'output', 'data': 'thinking...'}


def test_the_socket_of_a_chat_without_output_sends_nothing_first(http, spawned):
    s, pty = _started(http, spawned)
    with http.websocket_connect(f'/api/assistant/term/{s.id}') as ws:
        assert _wait(lambda: len(s.listeners) == 1)
        pty.emit('first')
        assert ws.receive_json() == {'type': 'output', 'data': 'first'}


def test_input_and_resize_reach_the_terminal(http, spawned):
    s, pty = _started(http, spawned)
    with http.websocket_connect(f'/api/assistant/term/{s.id}') as ws:
        ws.send_json({'type': 'input', 'data': 'Check my ports\r'})
        ws.send_json({'type': 'input'})  # no data: nothing typed
        ws.send_json({'type': 'resize', 'rows': 40, 'cols': 160})
        ws.send_json({'type': 'resize', 'rows': 2, 'cols': 3})  # never below 5 x 20
        ws.send_json({'type': 'resize'})  # no size: the default
        ws.send_json({'type': 'something else', 'data': 'ignored'})
        ws.send_json({'type': 'input', 'data': 'y'})
        assert _wait(lambda: pty.written[-1:] == ['y'])
    assert pty.written == ['Check my ports\r', '', 'y']
    assert pty.sizes == [(40, 160), (5, 20), (30, 100)]


def test_a_resize_that_is_not_a_number_is_ignored_and_the_socket_stays_open(http, spawned):
    s, pty = _started(http, spawned)
    with http.websocket_connect(f'/api/assistant/term/{s.id}') as ws:
        ws.send_json({'type': 'resize', 'rows': 'tall', 'cols': 80})
        ws.send_json({'type': 'input', 'data': 'still here'})
        assert _wait(lambda: pty.written == ['still here'])
    assert pty.sizes == []


def test_the_socket_says_when_claude_code_ends_and_typing_then_goes_nowhere(http, spawned):
    s, pty = _started(http, spawned)
    with http.websocket_connect(f'/api/assistant/term/{s.id}') as ws:
        assert _wait(lambda: len(s.listeners) == 1)
        pty.emit('bye')
        assert ws.receive_json() == {'type': 'output', 'data': 'bye'}
        pty.end()
        assert ws.receive_json() == {'type': 'exit'}
        assert s.state == 'exited'
        ws.send_json({'type': 'input', 'data': 'anyone?'})
        ws.send_json({'type': 'resize', 'rows': 40, 'cols': 160})
        time.sleep(0.05)
    assert pty.written == [] and pty.sizes == []


def test_closing_the_socket_stops_listening_but_the_chat_runs_on(http, spawned):
    s, pty = _started(http, spawned)
    with http.websocket_connect(f'/api/assistant/term/{s.id}'):
        assert _wait(lambda: len(s.listeners) == 1)
    assert _wait(lambda: s.listeners == set())
    assert terminal.get(s.id) is s and pty.alive
    pty.emit('while nobody watched')
    with http.websocket_connect(f'/api/assistant/term/{s.id}') as ws:
        assert ws.receive_json() == {'type': 'output', 'data': 'while nobody watched'}


def test_two_sockets_on_one_chat_both_get_its_output(http, spawned):
    s, pty = _started(http, spawned)
    with http.websocket_connect(f'/api/assistant/term/{s.id}') as a, \
            http.websocket_connect(f'/api/assistant/term/{s.id}') as b:
        assert _wait(lambda: len(s.listeners) == 2)
        pty.emit('to both')
        assert a.receive_json() == b.receive_json() == {'type': 'output', 'data': 'to both'}


def test_a_message_that_is_not_json_ends_the_socket_quietly(http, spawned):
    s, pty = _started(http, spawned)
    with http.websocket_connect(f'/api/assistant/term/{s.id}') as ws:
        assert _wait(lambda: len(s.listeners) == 1)
        ws.send_text('not json')
        assert _wait(lambda: s.listeners == set())
    assert pty.written == [] and terminal.get(s.id) is s


@pytest.mark.parametrize('text', ['[1, 2]', '42', '"input"', 'null'])
def test_json_that_is_not_a_message_is_ignored_and_the_socket_stays_open(http, spawned, text):
    s, pty = _started(http, spawned)
    with http.websocket_connect(f'/api/assistant/term/{s.id}') as ws:
        ws.send_text(text)
        ws.send_json({'type': 'input', 'data': 'after'})
        assert _wait(lambda: pty.written == ['after'])
        assert len(s.listeners) == 1


def test_the_socket_of_an_unknown_chat_is_closed_with_4404(http):
    with pytest.raises(WebSocketDisconnect) as e:
        with http.websocket_connect('/api/assistant/term/no-such-chat') as ws:
            ws.receive_json()
    assert e.value.code == 4404


def test_the_socket_of_a_stopped_chat_is_closed_with_4404(http, spawned):
    info = _start(http)
    http.delete(f"/api/assistant/sessions/{info['id']}")
    with pytest.raises(WebSocketDisconnect) as e:
        with http.websocket_connect(f"/api/assistant/term/{info['id']}") as ws:
            ws.receive_json()
    assert e.value.code == 4404


def test_the_chats_files_are_where_claude_code_reads_them(http, spawned, tmp_path):
    """The session's settings and MCP files live in its configuration folder, named after the chat."""
    info = _start(http)
    settings, mcp_cfg = claude_code.session_files(info['id'])
    assert settings.parent == tmp_path / 'cfg' / 'qudes' and settings.is_file() and mcp_cfg.is_file()
