"""The app's MCP server.

The sidebar's agents (``agents.py``), or any MCP client (Claude Desktop, a Claude Code) pointed at
``http://127.0.0.1:<port>/mcp``, get the app's tools (``tools.py``) over MCP's Streamable HTTP transport.

Only what a tools server needs is spoken, answered as plain JSON, since the transport allows a JSON reply instead of
an event stream. The methods are initialize, ping, tools/list and tools/call, and notifications are accepted with no
reply. There are no server-initiated messages, so GET (the server-to-client stream) is not offered (405), and there
are no sessions.
"""
from __future__ import annotations

import json
from typing import Any

from starlette.concurrency import run_in_threadpool

from backend.services.assistant import app_api, bridge, claude_code, tools

# Tools that copy a local file or folder (`local`) to or from a cluster.
TRANSFER_TOOLS = frozenset({'hpc_put', 'hpc_get'})
PROTOCOL_VERSIONS = ('2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05')
SERVER = {'name': 'qudes', 'title': 'QuDeS', 'version': '1'}

# Longest tool result passed back to the model (characters).
_MAX_RESULT_CHARS = 200_000
# JSON-RPC error codes.
_INVALID_REQUEST = -32600
_METHOD_NOT_FOUND = -32601

INSTRUCTIONS = """\
Tools of QuDeS, a desktop web app for designing and simulating superconducting quantum chips (pages: Schematic, \
Design /design, GDS 4 Fab, Simulate /simulate, Modules, Results, HPC). They act on what the user has open in the app: \
the Design tab's layout (edit_design), the design loaded on the Simulate page (ports, mesh, region, settings, builds), \
exported Ansys and Palace results, and the clusters through the HPC page's logins (several can be logged in at once: \
hpc_status lists them, the hpc_* tools take host). What has no tool of its own is reached through the app's REST API \
(app_api_routes, app_api_get, app_api_call). Several browser tabs can be open: list_app_tabs lists them, and every \
browser-side tool takes app_tab. Start with get_app_state for the page and the Design tab's design, \
get_simulate_design for Simulate. Look things up with search_app_docs / find_tutorials before \
telling the user what to click; never invent buttons. Costly or hard-to-undo tools (builds, exports, cluster jobs, \
loading a design) need the user's approval first: say what they will do before calling them. Never ask for the \
cluster password: the user logs in on the HPC page. Several assistants may work in the app at once: re-read the \
state right before changing it."""


def _ok(rid: Any, result: dict) -> dict:
    return {'jsonrpc': '2.0', 'id': rid, 'result': result}


def _err(rid: Any, code: int, message: str) -> dict:
    return {'jsonrpc': '2.0', 'id': rid, 'error': {'code': code, 'message': message}}


def _text(value: Any) -> str:
    """A tool result as text: strings as they are, anything else as JSON."""
    if isinstance(value, str):
        return value
    return json.dumps(value, default=str)


def _tool_error(text: str) -> dict:
    """An MCP tool result that reports `text` to the model as an error."""
    return {'content': [{'type': 'text', 'text': text}], 'isError': True}


# How long the user has to answer an approval (seconds). An unanswered one is a no.
APPROVAL_TIMEOUT_S = 300
# Longest set of arguments shown in an approval (characters). A call whose arguments are longer is refused rather
# than shown in part, so nothing the user approves is hidden.
APPROVAL_MAX_CHARS = 6000


def approval_text(tool: tools.Tool, clean: dict) -> str | None:
    """What the user is asked to approve: the tool's own line and its exact arguments, or None when they are too long.

    The tool's line is written from the arguments and may shorten them (a long command, the model's own summary), so
    the arguments follow it in full, as the tool will get them.
    """
    exact = json.dumps(clean, indent=1, sort_keys=True, ensure_ascii=False, default=str)
    if len(exact) > APPROVAL_MAX_CHARS:
        return None
    return f'{tool.approval(clean)}\n\nExactly this call: {tool.name}\n{exact}'


async def call_tool(name: str, args: Any, tab_id: str | None, workspace: str, agent: str | None = None) -> dict:
    """Run one tools/call and return the tool's result as MCP content.

    A browser-side tool runs in the session's own tab, or in the open tab its ``app_tab`` argument names. A tool that
    needs approval runs only after the user approves it in the app, in the session's own tab, whoever calls it: a
    panel agent, a shell command of any agent that reaches ``/mcp``, or an MCP client of the user's own. The agent's
    name only labels the question, because the caller sets it. No tool reads, sends or writes a path in the folders
    kept from the assistant (``claude_code.private_dirs``). Any failure is returned as a tool error (``isError``) for
    the model to read. A server tool that changed something tells the workspace's tabs; a client tool announces its own
    changes in its tab.
    """
    tool = tools.get(name)
    if tool is None:
        return _tool_error(f'Unknown tool {name!r}.')
    run_tab = tab_id
    if isinstance(args, dict) and tools.APP_TAB in args:
        args = dict(args)
        target = args.pop(tools.APP_TAB)
        if tool.side == 'client' and target:  # another open tab, asked for by id
            target = str(target)
            if target not in {t.id for t in bridge.tabs()}:
                return _tool_error(f'No open QuDeS tab {target!r}; list_app_tabs lists them.')
            run_tab = target
    clean, error = tools.validate(name, args)
    if error:
        return _tool_error(error)
    # The folders kept from the assistant (claude_code.private_dirs: the DRC decks, its own Claude login) bind Claude
    # Code's Read and Edit only. No tool of the app reads, sends or writes there either, nor uploads or downloads a
    # folder that holds one, whichever agent calls it.
    hit = claude_code.private_path(clean)
    if not hit and name in TRANSFER_TOOLS:
        hit = claude_code.private_path(clean.get('local'), containing=True)
    if hit:
        return _tool_error(f'{hit} is in or holds a folder kept from the assistant.')
    if name == 'app_api_call':  # a request the app would refuse anyway is refused before the user is asked
        why = app_api.check(clean['method'], clean['path'], clean.get('query'), clean.get('body'))
        if why:
            return _tool_error(why)
    if tool.approval:
        text = approval_text(tool, clean)
        if text is None:
            return _tool_error(f'Not run: the arguments are longer than {APPROVAL_MAX_CHARS} characters, too long to '
                               'show the user for approval. Split the work into smaller calls.')
        if run_tab != tab_id:
            text += f'\n\nIt runs in the other open tab {run_tab}.'
        try:
            # Imported only here, because mcp.py runs in the main backend.
            from backend.services.assistant import agents
            if agent in agents.BY_ID:
                label = agents.BY_ID[agent].label
            else:
                label = 'An assistant or MCP client'
            answer, failed = await bridge.call('approve_tool', {'tool': name, 'text': text, 'agent': agent or '',
                                                                'agent_label': label}, tab_id, workspace,
                                               timeout=APPROVAL_TIMEOUT_S)
        except bridge.NoTab as exc:
            answer, failed = str(exc), True
        if failed or not (isinstance(answer, dict) and answer.get('approved')):
            if failed and isinstance(answer, str):
                why = answer
            else:
                why = 'The user declined this in the app.'
            return _tool_error(f'Not run: {why} Do not call it again unless the user asks.')
    try:
        if tool.side == 'client':
            content, failed = await bridge.call(name, clean, run_tab, workspace)
        else:
            content = await run_in_threadpool(tools.run, name, clean, {'tab': tab_id, 'workspace': workspace})
            failed = False
    except bridge.NoTab as exc:
        content, failed = str(exc), True
    except Exception as exc:  # a tool's failure is the model's to read
        content, failed = f'{type(exc).__name__}: {exc}', True
    if isinstance(content, dict) and content.get('ok') is False:
        failed = True
    if tool.changes and not failed and tool.side == 'server':
        await bridge.tell(None, workspace, {'type': 'changed', 'topics': list(tool.changes)})
    return {'content': [{'type': 'text', 'text': _text(content)[:_MAX_RESULT_CHARS]}], 'isError': failed}


async def handle(message: Any, tab_id: str | None, workspace: str, agent: str | None = None) -> dict | None:
    """Answer one JSON-RPC message.

    Returns
    -------
    dict or None
        The response, or None for a notification (a message without an id).
    """
    if not isinstance(message, dict) or message.get('jsonrpc') != '2.0' or 'method' not in message:
        request_id = message.get('id') if isinstance(message, dict) else None
        return _err(request_id, _INVALID_REQUEST, 'Invalid request')
    method, rid, params = message['method'], message.get('id'), message.get('params') or {}
    if rid is None:  # notifications/initialized, notifications/cancelled, ...
        return None
    if method == 'initialize':
        asked = params.get('protocolVersion')
        version = asked if asked in PROTOCOL_VERSIONS else PROTOCOL_VERSIONS[0]
        return _ok(rid, {'protocolVersion': version, 'capabilities': {'tools': {'listChanged': False}},
                         'serverInfo': SERVER, 'instructions': INSTRUCTIONS})
    if method == 'ping':
        return _ok(rid, {})
    if method == 'tools/list':
        return _ok(rid, {'tools': tools.mcp_tools()})
    if method == 'tools/call':
        arguments = params.get('arguments') or {}
        return _ok(rid, await call_tool(str(params.get('name') or ''), arguments, tab_id, workspace, agent))
    if method == 'resources/templates/list':
        return _ok(rid, {'resourceTemplates': []})
    if method in ('resources/list', 'prompts/list'):
        return _ok(rid, {method.split('/')[0]: []})
    return _err(rid, _METHOD_NOT_FOUND, f'Method not found: {method}')
