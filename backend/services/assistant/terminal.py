"""The sidebar's agent sessions.

Each session is an agent's command-line program (``agents.py``: Claude Code, Codex, Gemini CLI, Grok Build, Copilot
CLI) in a pseudo-terminal of its own: pywinpty's ConPTY on Windows, ptyprocess elsewhere. It is owned by one browser
tab and keeps running while the panel is closed or the page reloads. Its output since the start is replayed to whoever
attaches, up to ``REPLAY_CHARS``.

A session's state comes from Claude Code's hooks (``POST /api/assistant/hook``). It is 'working' after a prompt,
'waiting' when Claude Code asks the user something (a permission), 'idle' when it is done, and 'exited' when the
process ends. Changes go to the owning tab over its session socket (``session_events.py``), so the panel's tabs show
them.

A session whose browser tab has been gone for ``IDLE_KILL_S`` is ended. The tab may have been closed, or the app opened
in another tab. A timer checks every ``REAP_EVERY_S``, and so does each session start. A session still working is left
to finish. An open tab keeps its sessions, whether its panel is open or not.

Sessions belong to their workspace. A tab that connects takes over the ones whose own tab is gone (a reload that came
back as a new tab, or the app opened again in another tab). So a chat is never left running out of sight, where it
would also keep its conversation from being resumed anywhere else.

The chats open in each workspace are recorded in the open-chats file (Claude Code's own session id, title, theme), so
that after the app is quit and started again its tab reopens them, each resumed with its history
(``claude --resume <id>``). Offering them (:func:`resumable`) changes nothing. A chat comes off the record only when it
is closed, or when Claude Code ends by itself (``/exit``), not when the app quits. Resuming a conversation that a
session already runs brings that session when its tab is gone, and is refused when another open tab shows it.

``BOOT`` names this process. A tab that reconnects to a different process knows the chats it showed were ended by a
restart and reopens them, resumed. The launcher restarts the assistant host when its code changes and no chat is busy.
``claude_code.py``, which says how a chat is started, is reloaded when it changes, so a new chat uses the new code
without a restart.
"""
from __future__ import annotations

import asyncio
import importlib
import itertools
import json
import logging
import re
import secrets
import sys
import threading
import time
import uuid
from dataclasses import dataclass, field
from pathlib import Path
from typing import Callable

from backend.services.assistant import agents, claude_code, session_events

log = logging.getLogger(__name__)

REPLAY_CHARS = 1_000_000
IDLE_KILL_S = 30 * 60
REAP_EVERY_S = 60
MAX_SESSIONS = 24
_ids = itertools.count(1)
_CLAUDE_ID = re.compile(r'^[0-9a-fA-F-]{8,64}\Z')  # a Claude Code session id (a UUID)
_record_lock = threading.Lock()
_quitting = False
_reaper: threading.Thread | None = None
BOOT = uuid.uuid4().hex[:12]
# A 'working' chat this long without output was interrupted (seconds). Esc runs no Stop hook.
BUSY_QUIET_S = 60
# How long a question to the user, such as a permission, keeps the chat busy (seconds).
WAITING_S = 30 * 60
_code_mtime: int | None = None

# The resume values that are not a Claude Code session id: a new chat, the last one, or the picker.
_RESUME_MODES = (None, 'last', 'pick')
# Smallest terminal the CLI is given (rows, columns).
_MIN_ROWS = 5
_MIN_COLS = 20
# Characters read from the terminal at a time, and the pause when it has nothing (seconds).
_READ_CHARS = 8192
_IDLE_READ_PAUSE_S = 0.01
# A chat named after its first prompt keeps at most this many characters of it, with an ellipsis when cut.
_TITLE_MAX_CHARS = 28


def _fresh_claude_code() -> None:
    """Reload ``claude_code.py`` when it changed since it was loaded, so edits to how a chat starts apply to the next.

    A file that does not load (a syntax error) leaves the code that ran before.
    """
    global _code_mtime
    try:
        mtime = Path(claude_code.__file__).stat().st_mtime_ns
    except OSError:
        return
    if _code_mtime is None:
        _code_mtime = mtime
        return
    if mtime == _code_mtime:
        return
    _code_mtime = mtime
    try:
        importlib.reload(claude_code)
        log.info('claude_code.py changed: reloaded')
    except Exception as exc:
        log.warning('claude_code.py changed but does not load, keeping the old code: %s', exc)


def _spawn(argv: list[str], cwd: str, env: dict, rows: int, cols: int):
    """Start `argv` in a new pseudo-terminal of the given size."""
    if sys.platform == 'win32':
        from winpty import PtyProcess
        return PtyProcess.spawn(argv, cwd=cwd, env=env, dimensions=(rows, cols))
    from ptyprocess import PtyProcessUnicode
    return PtyProcessUnicode.spawn(argv, cwd=cwd, env=env, dimensions=(rows, cols))


@dataclass
class Session:
    """One sidebar Claude Code session: its process, state, owning tab and the output kept for replay."""

    id: str
    tab: str
    workspace: str
    title: str
    proc: object = None
    state: str = 'starting'
    message: str = ''
    created: float = field(default_factory=time.time)
    seen: float = field(default_factory=time.time)  # last time a panel was attached
    output: list[str] = field(default_factory=list)
    size: int = 0
    listeners: set = field(default_factory=set)
    lock: threading.Lock = field(default_factory=threading.Lock)
    named: bool = False
    # Claude Code's colors, fixed when it starts. The panel draws its terminal to match.
    theme: str = 'dark'
    # The agent's own id of the conversation, from its hooks. It is what resuming takes.
    claude_id: str | None = None
    last_output: float = field(default_factory=time.time)
    agent: str = 'claude'  # which agent runs here (agents.py)
    files: list = field(default_factory=list)  # written for this session only (agents.Prepared.files)
    prompt_hooks: bool = True  # the agent says when a prompt starts; else Enter in an idle chat counts as one

    def info(self) -> dict:
        """Return what the panel shows of the session."""
        return {'id': self.id, 'tab': self.tab, 'title': self.title, 'state': self.state, 'message': self.message,
                'created': self.created, 'theme': self.theme, 'claude_id': self.claude_id, 'agent': self.agent}

    def busy(self, now: float | None = None) -> bool:
        """Return True when a restart would cut the session off in the middle of something.

        That is while it works (its spinner keeps drawing output) or while it asks the user.
        """
        quiet = (now or time.time()) - self.last_output
        if self.state == 'working':
            return quiet < BUSY_QUIET_S
        if self.state == 'waiting':
            return quiet < WAITING_S
        return False


_sessions: dict[str, Session] = {}
_loop: asyncio.AbstractEventLoop | None = None


def _open_file():
    """The record of the chats open in each workspace."""
    return claude_code.config_dir() / 'qudes' / 'open-chats.json'


def _read_record() -> list[dict]:
    """The recorded open chats that have a valid Claude Code id, or [] when the record is missing or unreadable."""
    try:
        data = json.loads(_open_file().read_text(encoding='utf-8'))
    except (OSError, ValueError):
        return []
    if not isinstance(data, list):
        return []
    return [c for c in data if isinstance(c, dict) and _CLAUDE_ID.match(str(c.get('claude_id', '')))]


def _write_record(chats: list[dict]) -> None:
    record_file = _open_file()
    try:
        record_file.parent.mkdir(parents=True, exist_ok=True)
        record_file.write_text(json.dumps(chats, indent=2), encoding='utf-8')
    except OSError as exc:
        log.warning('could not record the open chats: %s', exc)


def _remember(s: Session) -> None:
    """Record the session's chat as open, replacing an older entry of the same conversation."""
    if not s.claude_id:
        return
    with _record_lock:
        chats = [c for c in _read_record() if c['claude_id'] != s.claude_id]
        chats.append({'claude_id': s.claude_id, 'agent': s.agent, 'workspace': s.workspace, 'title': s.title,
                      'theme': s.theme, 'at': time.time()})
        _write_record(chats)


def _forget(s: Session) -> None:
    """Take the session's chat off the record, except while the app quits (then it reopens next start)."""
    if not s.claude_id or _quitting:
        return
    with _record_lock:
        _write_record([c for c in _read_record() if c['claude_id'] != s.claude_id])


def resumable(workspace: str) -> list[dict]:
    """Return the recorded chats of `workspace` that no session runs now, to reopen.

    These are chats the app was quit with. This is only a look. The record changes when they are resumed (their
    sessions record themselves again) or closed.
    """
    with _record_lock:
        running = {x.claude_id for x in _sessions.values() if x.claude_id}
        mine = [c for c in _read_record() if c.get('workspace') == workspace and c['claude_id'] not in running]
    return [{'claude_id': c['claude_id'], 'agent': c.get('agent') if c.get('agent') in agents.BY_ID else 'claude',
             'title': c.get('title') or 'Resumed chat', 'theme': c.get('theme') or 'dark'}
            for c in mine]


def adopt(tab: str, workspace: str, open_tabs: set[str]) -> list[Session]:
    """Give `tab` the sessions of its workspace whose own tab is no longer open, and return the tab's sessions."""
    for s in _sessions.values():
        if s.workspace == workspace and s.tab != tab and s.tab not in open_tabs and s.state != 'exited':
            s.tab = tab
            s.seen = time.time()
    return sessions(tab)


class AlreadyOpen(RuntimeError):
    """The conversation to resume is open in another browser tab of the app."""


class NotResumable(RuntimeError):
    """A resume that is not a conversation id: the request is wrong, not the start."""


def bind_loop(loop: asyncio.AbstractEventLoop) -> None:
    """Set the event loop that session state changes are announced on."""
    global _loop
    _loop = loop


def sessions(tab: str | None = None) -> list[Session]:
    """Return the sessions of `tab`, or all sessions when it is None."""
    return [s for s in _sessions.values() if tab is None or s.tab == tab]


def busy() -> int:
    """Return how many chats are in the middle of something.

    The launcher restarts this process only when none is.
    """
    now = time.time()
    return sum(s.busy(now) for s in _sessions.values())


def get(term_id: str) -> Session | None:
    """Return the session with this id, or None."""
    return _sessions.get(term_id)


def _announce(s: Session) -> None:
    """Send the session's state to its tab, from any thread."""
    if _loop is None or _loop.is_closed():
        return
    try:
        asyncio.run_coroutine_threadsafe(session_events.tell(s.tab, s.workspace, {'type': 'term', **s.info()}), _loop)
    except RuntimeError:  # the loop is shutting down
        pass


def _reap_forever() -> None:
    while not _quitting:
        time.sleep(REAP_EVERY_S)
        try:
            _reap()
        except Exception as exc:  # never let the timer die
            log.warning('assistant clean-up failed: %s', exc)


def _ensure_reaper() -> None:
    """Start the clean-up timer thread unless it runs already."""
    global _reaper
    if _reaper is None or not _reaper.is_alive():
        _reaper = threading.Thread(target=_reap_forever, daemon=True, name='claude-reaper')
        _reaper.start()


def start(tab: str, workspace: str, theme: str = 'dark', resume: str | None = None, rows: int = 30, cols: int = 100,
          title: str | None = None, agent: str = 'claude') -> Session:
    """Start a sidebar agent session for a browser tab.

    Parameters
    ----------
    tab, workspace : str
        The owning browser tab and its workspace.
    theme : str
        'light' or 'dark'.
    resume : str, optional
        None for a new chat, 'last', 'pick', or the agent's id of a conversation to resume that one (for example
        after a restart). Resuming a conversation a session already runs returns that session.
    rows, cols : int
        Terminal size.
    title : str, optional
        Title of a resumed chat.
    agent : str
        Which agent runs the session (``agents.py``).

    Raises
    ------
    ValueError
        For an unknown agent.
    RuntimeError
        When ``MAX_SESSIONS`` sessions run already, or `resume` is not a mode or a conversation id.
    AlreadyOpen
        When the conversation is open in another open tab.
    """
    agents.get(agent)  # an unknown agent raises ValueError
    _ensure_reaper()
    _reap()
    if len(_sessions) >= MAX_SESSIONS:
        raise RuntimeError(f'At most {MAX_SESSIONS} assistant sessions at once: close one first.')
    # Not guessable, because the id opens the session's terminal.
    term_id = f'cc{next(_ids)}-{secrets.token_urlsafe(12)}'
    number = len(sessions(tab)) + 1
    resumes_conversation = resume not in _RESUME_MODES
    if resumes_conversation and not _CLAUDE_ID.match(str(resume)):
        raise NotResumable('Not a chat that can be resumed.')
    if resumes_conversation:
        running = next((x for x in _sessions.values()
                        if x.claude_id == resume and x.agent == agent and x.state != 'exited'), None)
        # Never a second agent on a conversation that is open already.
        if running is not None:
            if running.tab != tab and running.tab in session_events.open_tabs():
                raise AlreadyOpen('That chat is open in another browser tab of the app.')
            running.tab, running.seen = tab, time.time()
            return running
    if resume:
        session_title = title or 'Resumed chat'
    else:
        session_title = f'Chat {number}'
    s = Session(term_id, tab, workspace, session_title, theme='light' if theme == 'light' else 'dark')
    s.named = bool(title)
    s.agent = agent
    if resumes_conversation:
        s.claude_id = str(resume)
    _fresh_claude_code()
    prep = agents.prepare(agent, term_id, tab, workspace, theme, resume)
    s.files, s.prompt_hooks = prep.files, prep.prompt_hooks
    try:
        s.proc = _spawn(prep.argv, prep.cwd, prep.env, max(rows, _MIN_ROWS), max(cols, _MIN_COLS))
    except Exception:
        agents.cleanup(s.files)
        raise
    _sessions[term_id] = s
    threading.Thread(target=_pump, args=(s,), daemon=True, name=f'claude-{term_id}').start()
    return s


def _pump(s: Session) -> None:
    """Read the session's terminal until the process ends, keeping the output for replay and passing it on.

    At the end the session is marked exited, taken off the record, its files removed, its listeners told (with None)
    and its tab told.
    """
    proc = s.proc
    while True:
        try:
            data = proc.read(_READ_CHARS)
        except EOFError:
            break
        except Exception:  # the pty went away
            if not proc.isalive():
                break
            continue
        if not data:
            if not proc.isalive():
                break
            time.sleep(_IDLE_READ_PAUSE_S)
            continue
        with s.lock:
            s.last_output = time.time()
            # An agent without a SessionStart hook is up at its first output.
            if s.state == 'starting' and not s.prompt_hooks:
                s.state = 'idle'
                _announce(s)
            s.output.append(data)
            s.size += len(data)
            while s.size > REPLAY_CHARS and len(s.output) > 1:
                s.size -= len(s.output.pop(0))
            listeners = list(s.listeners)
        for listener in listeners:
            listener(data)
    s.state, s.message = 'exited', ''
    _forget(s)
    agents.cleanup(s.files)
    for listener in list(s.listeners):
        listener(None)
    _announce(s)


def attach(s: Session, fn: Callable[[str | None], None]) -> str:
    """Add a listener and return the output so far.

    The listener is called with each piece of output, and with None when the session ends.
    """
    with s.lock:
        s.listeners.add(fn)
        s.seen = time.time()
        return ''.join(s.output)


def detach(s: Session, fn) -> None:
    """Remove a listener."""
    with s.lock:
        s.listeners.discard(fn)
        s.seen = time.time()


def write(s: Session, data: str) -> None:
    """Type `data` into the session's terminal, unless it has exited."""
    if s.proc is not None and s.state != 'exited':
        s.proc.write(data)
        # Without prompt hooks, Enter in an idle chat sends a prompt. Its Stop hook says when it is done.
        if not s.prompt_hooks and s.state == 'idle' and '\r' in data:
            s.state, s.message = 'working', ''
            _announce(s)


def resize(s: Session, rows: int, cols: int) -> None:
    """Resize the session's terminal, ignoring failures."""
    if s.proc is not None and s.state != 'exited':
        try:
            s.proc.setwinsize(max(int(rows), _MIN_ROWS), max(int(cols), _MIN_COLS))
        except Exception:
            pass


def stop(term_id: str) -> None:
    """End a session: take its chat off the record, kill its process and remove its files."""
    s = _sessions.pop(term_id, None)
    if s is None:
        return
    _forget(s)
    try:
        if s.proc is not None and s.proc.isalive():
            s.proc.terminate(force=True)
    except Exception as exc:
        log.warning('could not stop %s: %s', term_id, exc)
    agents.cleanup(s.files)


def _title_from_prompt(prompt: str) -> str:
    """A chat title from its first prompt, cut with an ellipsis when longer than ``_TITLE_MAX_CHARS``."""
    if len(prompt) > _TITLE_MAX_CHARS:
        return prompt[:_TITLE_MAX_CHARS - 1] + '…'
    return prompt


def hook(term_id: str, payload: dict) -> None:
    """Apply a Claude Code hook of the session to its state, and tell the panel.

    A new conversation id (a start, ``/clear``, a resume) replaces the recorded one, since that is what reopens. The
    first prompt that is not a slash command names an unnamed chat.
    """
    s = _sessions.get(term_id)
    if s is None:
        return
    event = payload.get('hook_event_name')
    conversation_id = str(payload.get('session_id') or '')
    known = s.claude_id
    if _CLAUDE_ID.match(conversation_id) and conversation_id != s.claude_id:
        if s.claude_id:
            _forget(s)
        s.claude_id = conversation_id
    title_before = s.title
    if event == 'UserPromptSubmit':
        s.state, s.message = 'working', ''
        prompt = ' '.join(str(payload.get('prompt') or '').split())
        if prompt and not s.named and not prompt.startswith('/'):
            s.title, s.named = _title_from_prompt(prompt), True
    elif event == 'Notification':
        kind = payload.get('notification_type')
        if kind == 'idle_prompt':
            s.state, s.message = 'idle', ''
        else:  # permission_prompt, elicitation_dialog, ...: it needs the user
            s.state, s.message = 'waiting', str(payload.get('message') or 'Claude needs your answer')
    elif event == 'Stop':
        s.state, s.message = 'idle', ''
    elif event == 'SessionStart':
        s.state = 'idle'
    elif event == 'SessionEnd':
        s.state = 'exited'
    if s.claude_id and (s.claude_id != known or s.title != title_before) and event != 'SessionEnd':
        _remember(s)
    _announce(s)


def _reap() -> None:
    """End the sessions that ended by themselves, and the ones whose tab has been gone for ``IDLE_KILL_S``.

    A session still working is left to finish. A tab that is open counts as watching its sessions, panel open or not.
    """
    now = time.time()
    open_tabs = session_events.open_tabs()
    for s in list(_sessions.values()):
        if s.state == 'exited':
            stop(s.id)
        elif s.tab in open_tabs or s.listeners:
            s.seen = now
        elif now - s.seen > IDLE_KILL_S and s.state != 'working':
            stop(s.id)


def stop_all() -> None:
    """End every Claude Code session because the app is quitting.

    The record of the open chats stays, so they reopen at the next start.
    """
    global _quitting
    _quitting = True
    for term_id in list(_sessions):
        stop(term_id)
