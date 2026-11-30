"""Routes of the Assistant panel, in two parts that may run in two processes.

``sessions_router`` serves the agents in the sidebar (``services/assistant/terminal.py`` and ``agents.py``): the
sessions, their terminals, Claude Code's hooks and the tabs' session socket (``/api/assistant/events``). The assistant
host (``backend/assistant_server.py``) serves it when the launcher starts one. That host is never restarted on code
changes, so the chats live on while the main backend restarts. Without a host, the main backend serves it.

``bridge_router`` and ``mcp_router`` serve the app's MCP server, through which Claude Code drives the app (``/mcp``,
``services/assistant/mcp.py``), and the bridge to the open tabs that runs the tools living there
(``services/assistant/bridge.py``). They always run in the main backend, because the tools act on its state: the
Simulate design and the jobs.

Every route answers only this computer, because the sessions run with this computer's Claude login and the tools act on
its files.
"""
from __future__ import annotations

import asyncio
from pathlib import Path
from typing import Any

from fastapi import APIRouter, Depends, HTTPException, Request, WebSocket, WebSocketDisconnect
from fastapi.responses import JSONResponse, Response
from pydantic import BaseModel
from starlette.requests import HTTPConnection

from backend.api.hpc import from_this_computer
from backend.services import local_guard
from backend.services import workspace as workspace_service
from backend.services.assistant import agents, bridge, claude_code, mcp, session_events, terminal

# Close codes of the sockets: refused (not this computer) and no such session.
_CLOSE_FORBIDDEN = 4403
_CLOSE_NOT_FOUND = 4404

# The terminal size a resize falls back to when the page leaves a value out.
_DEFAULT_ROWS = 30
_DEFAULT_COLS = 100


def local_only(conn: HTTPConnection) -> None:
    """Refuse HTTP requests from other computers.

    WebSockets are let through here, because each socket checks for itself and closes with 4403.
    """
    if conn.scope.get('type') == 'websocket':
        return
    if not from_this_computer(conn):
        raise HTTPException(status_code=403, detail='The assistant is only available on this computer.')


sessions_router = APIRouter(prefix='/api/assistant', tags=['assistant'], dependencies=[Depends(local_only)])
bridge_router = APIRouter(prefix='/api/assistant', tags=['assistant'], dependencies=[Depends(local_only)])
mcp_router = APIRouter(tags=['mcp'], dependencies=[Depends(local_only)])
router = sessions_router


@sessions_router.get('/status')
def status(tab: str | None = None) -> dict[str, Any]:
    """Report the Claude Code installation and login, the MCP address, the sessions of ``tab`` and the agents."""
    executable = claude_code.binary()
    return {'installed': executable is not None, 'account': claude_code.account(),
            'config_dir': str(claude_code.config_dir()),
            'mcp_url': f'{claude_code.mcp_base()}/mcp',
            # For an MCP client of the user's own to reach the MCP server: the narrow 'mcp' token, which opens /mcp and
            # nothing else (services/local_guard.py), never the app's per-start secret.
            'mcp_token': local_guard.scoped_token('mcp'),
            'sessions': [session.info() for session in terminal.sessions(tab)] if tab else [],
            'agents': [agents.describe(agent) for agent in agents.AGENTS]}


class AccountRequest(BaseModel):
    mode: str
    fields: dict[str, str | None] = {}


def _agent(agent_id: str) -> agents.Agent:
    """The agent with this id, or a 404."""
    try:
        return agents.get(agent_id)
    except ValueError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc


@sessions_router.put('/agents/{agent_id}/account')
def set_account(agent_id: str, req: AccountRequest) -> dict[str, Any]:
    """Set the account an agent runs on, used by its next chats.

    Its API key and the like are kept encrypted and never sent back.
    """
    agent = _agent(agent_id)
    try:
        agents.set_account(agent, req.mode, req.fields)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    return agents.describe(agent)


@sessions_router.post('/agents/{agent_id}/install')
async def install_agent(agent_id: str) -> dict[str, Any]:
    """Install the agent's command-line program from npm, at its pinned version, into tools/agents."""
    agent = _agent(agent_id)
    try:
        await asyncio.to_thread(agents.install, agent)
    except (RuntimeError, OSError, TimeoutError) as exc:
        raise HTTPException(status_code=500, detail=f'Could not install {agent.cli}: {exc}') from exc
    return agents.describe(agent)


class StartRequest(BaseModel):
    tab: str
    workspace: str = workspace_service.MAIN
    theme: str = 'dark'
    resume: str | None = None  # 'last' | 'pick' | the agent's id of a conversation (a chat open when the app was quit)
    agent: str = 'claude'  # agents.py
    title: str | None = None
    rows: int = 30
    cols: int = 100


@sessions_router.post('/sessions')
async def start_session(req: StartRequest) -> dict[str, Any]:
    """Start an agent session in a new terminal for a tab."""
    terminal.bind_loop(asyncio.get_running_loop())
    try:
        # Starting reads and writes the agent's settings and spawns the terminal, so it runs in a worker thread
        # rather than on the event loop.
        session = await asyncio.to_thread(terminal.start, req.tab, req.workspace, req.theme, req.resume or None,
                                          req.rows, req.cols, req.title, req.agent)
    except (FileNotFoundError, terminal.AlreadyOpen) as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc
    except ValueError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    except terminal.NotResumable as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except (RuntimeError, OSError) as exc:
        raise HTTPException(status_code=500, detail=f'Could not start the agent: {exc}') from exc
    return session.info()


@sessions_router.delete('/sessions/{term_id}', status_code=204)
def stop_session(term_id: str) -> None:
    """End one session."""
    terminal.stop(term_id)


UPLOAD_MAX = 50 * 1024 * 1024


def _safe_upload_name(name: str) -> str:
    """The base name of an uploaded file with every unusual character replaced by '_'; 'file' when nothing is left."""
    base = name.replace('\\', '/').rsplit('/', 1)[-1]
    cleaned = ''.join(char if char.isalnum() or char in '._- ' else '_' for char in base)
    return cleaned.strip() or 'file'


@sessions_router.post('/upload')
async def upload(name: str, request: Request) -> dict[str, str]:
    """Keep a file dropped on the panel so Claude Code can read it, and return its path.

    The body holds the file's bytes, since a browser never tells the file's own path. The file goes into the
    assistant's uploads folder (``claude_code.uploads_dir``), which lies outside the folders kept from it.
    """
    body = await request.body()
    if len(body) > UPLOAD_MAX:
        raise HTTPException(status_code=413, detail='Files over 50 MB are not copied: use Attach file to give Claude its path.')
    safe = _safe_upload_name(name)
    # Writing up to 50 MB would block the event loop, so it runs in a worker thread.
    return {'path': str(await asyncio.to_thread(_keep_upload, safe, body))}


def _keep_upload(safe: str, body: bytes) -> Path:
    """Write an upload into the uploads folder under a name not taken yet (name-1.ext, name-2.ext, ...)."""
    folder = claude_code.uploads_dir()
    folder.mkdir(parents=True, exist_ok=True)
    target = folder / safe
    suffix_number = 1
    while target.exists():
        target = folder / f'{Path(safe).stem}-{suffix_number}{Path(safe).suffix}'
        suffix_number += 1
    target.write_bytes(body)
    return target


@sessions_router.post('/pick-file')
def pick_file() -> dict[str, str | None]:
    """The native "open file" dialog of this computer, for giving Claude a file's real path (an .aedt, a .gds)."""
    from backend.services import file_dialog
    try:
        return {'path': file_dialog.pick_file('Give the assistant a file', [('All files', '*.*')])}
    except Exception as exc:  # no display, or Tk is missing
        raise HTTPException(status_code=500, detail=f'Could not open a file dialog: {exc}') from exc


@sessions_router.get('/term/{term_id}/line')
def status_line(term_id: str) -> dict[str, str]:
    """The page the session's tab shows, for Claude Code's status line."""
    session = terminal.get(term_id)
    return {'page': session_events.page_of(session.tab) if session else ''}


@sessions_router.post('/hook')
async def hook(term: str, request: Request) -> dict:
    """Receive one of Claude Code's hook calls for a session.

    The answer is always empty, so the hook never blocks or changes what Claude Code does.
    """
    try:
        payload = await request.json()
    except ValueError:
        payload = {}
    terminal.bind_loop(asyncio.get_running_loop())
    terminal.hook(term, payload if isinstance(payload, dict) else {})
    return {}


@sessions_router.websocket('/term/{term_id}')
async def term_socket(ws: WebSocket, term_id: str):
    """Connect a browser terminal to one session.

    The client sends {type: input, data} or {type: resize, rows, cols}. The server sends {type: output, data}, with all
    output so far first, and {type: exit} when the session ends.
    """
    if not from_this_computer(ws):
        await ws.close(code=_CLOSE_FORBIDDEN)
        return
    session = terminal.get(term_id)
    await ws.accept()
    if session is None:
        # The session ended, or the backend restarted. This close code makes the page stop asking.
        await ws.close(code=_CLOSE_NOT_FOUND)
        return
    loop = asyncio.get_running_loop()
    terminal.bind_loop(loop)
    queue: asyncio.Queue = asyncio.Queue()

    def listener(data):
        loop.call_soon_threadsafe(queue.put_nowait, data)

    replay = terminal.attach(session, listener)

    async def sender():
        if replay:
            await ws.send_json({'type': 'output', 'data': replay})
        while True:
            data = await queue.get()
            if data is None:
                await ws.send_json({'type': 'exit'})
                return
            await ws.send_json({'type': 'output', 'data': data})

    task = asyncio.create_task(sender())
    try:
        while True:
            message = await ws.receive_json()
            if not isinstance(message, dict):  # JSON, but not a message (a list, a number): ignored like an unknown type
                continue
            if message.get('type') == 'input':
                terminal.write(session, str(message.get('data') or ''))
            elif message.get('type') == 'resize':
                terminal.resize(session, message.get('rows') or _DEFAULT_ROWS, message.get('cols') or _DEFAULT_COLS)
    except (WebSocketDisconnect, RuntimeError, ValueError):
        pass
    finally:
        task.cancel()
        terminal.detach(session, listener)


@sessions_router.websocket('/events')
async def events_socket(ws: WebSocket, tab: str, workspace: str = workspace_service.MAIN, page: str = ''):
    """An open browser tab's session socket (session_events.py): which sessions it has and how they are."""
    if not from_this_computer(ws):
        await ws.close(code=_CLOSE_FORBIDDEN)
        return
    await ws.accept()
    terminal.bind_loop(asyncio.get_running_loop())
    send_lock = asyncio.Lock()

    async def send(msg: dict) -> None:
        async with send_lock:
            await ws.send_json(msg)

    events_tab = session_events.Tab(tab, workspace or workspace_service.MAIN, send, page)
    session_events.attach(events_tab)
    try:
        # The sessions running for this tab become the page's list of chats, after a reload or a restart. The tab also
        # takes over the sessions of its workspace whose tab is gone. When it runs none, the page is offered the chats
        # that were open in its workspace when the app was quit.
        mine = terminal.adopt(tab, events_tab.workspace, session_events.open_tabs())
        await send({'type': 'sessions', 'host': terminal.BOOT, 'sessions': [session.info() for session in mine],
                    'resumable': [] if mine else terminal.resumable(events_tab.workspace)})
        while True:
            message = await ws.receive_json()
            if isinstance(message, dict):
                session_events.on_message(events_tab, message)
    except (WebSocketDisconnect, RuntimeError, ValueError):
        pass
    finally:
        session_events.detach(events_tab)


@bridge_router.websocket('/bridge')
async def bridge_socket(ws: WebSocket, tab: str, workspace: str = workspace_service.MAIN, page: str = ''):
    """An open browser tab: runs the client tools (bridge.py) and hears what the backend changed."""
    if not from_this_computer(ws):
        await ws.close(code=_CLOSE_FORBIDDEN)
        return
    await ws.accept()
    send_lock = asyncio.Lock()

    async def send(msg: dict) -> None:
        async with send_lock:
            await ws.send_json(msg)

    bridge_tab = bridge.Tab(tab, workspace or workspace_service.MAIN, send, page)
    bridge.attach(bridge_tab)
    try:
        while True:
            message = await ws.receive_json()
            if isinstance(message, dict):
                bridge.on_message(bridge_tab, message)
    except (WebSocketDisconnect, RuntimeError, ValueError):
        pass
    finally:
        bridge.detach(bridge_tab)


# MCP over Streamable HTTP, with JSON replies.

@mcp_router.post('/mcp')
async def mcp_post(request: Request) -> Response:
    """Handle one JSON-RPC message, or a batch, from Claude Code.

    Notifications get no reply, so a request made only of them is answered with 202.
    """
    try:
        body = await request.json()
    except ValueError:
        parse_error = {'jsonrpc': '2.0', 'id': None, 'error': {'code': -32700, 'message': 'Parse error'}}
        return JSONResponse(parse_error, status_code=400)
    tab = request.headers.get('x-qudes-tab')
    # Set by the panel's agents (agents.py), and absent from any other client.
    agent = request.headers.get('x-qudes-agent')
    current_workspace = workspace_service.current()
    if isinstance(body, list):
        replies = []
        for message in body:
            reply = await mcp.handle(message, tab, current_workspace, agent)
            if reply is not None:
                replies.append(reply)
        return JSONResponse(replies) if replies else Response(status_code=202)
    reply = await mcp.handle(body, tab, current_workspace, agent)
    return JSONResponse(reply) if reply is not None else Response(status_code=202)


@mcp_router.get('/mcp')
def mcp_get() -> Response:
    """Refuse GET: this server streams no events, so only POST is allowed."""
    return Response(status_code=405, headers={'Allow': 'POST'})


@mcp_router.delete('/mcp')
def mcp_delete() -> Response:
    """Refuse DELETE: there are no MCP sessions to end, so only POST is allowed."""
    return Response(status_code=405, headers={'Allow': 'POST'})


def shutdown() -> None:
    """End every Claude Code session this process runs."""
    terminal.stop_all()
