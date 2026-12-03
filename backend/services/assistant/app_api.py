"""The app's own REST API, opened to the assistant through the tools app_api_routes, app_api_get and app_api_call.

These tools reach every feature that has an endpoint (Schematic, GDS 4 Fab, Modules, the Simulation Tracker, settings,
Palace, the HPC server) without a dedicated tool for each, the way an agent working in the repository could reach them
with curl. Every panel agent gets them through the app's MCP server (``mcp.py``), so a change (``app_api_call``) is
asked for first, in the app, whichever agent or client sends it.

Requests go over HTTP to the app's own servers on this computer. That is the main backend, or the HPC server for
``/api/hpc`` and the Palace submit when the HPC server runs in its own process. Each request carries the app's
per-start token, the session's workspace and ``X-QuDeS-Actor: assistant``, which the servers check
(``ASSISTANT_REFUSED`` in ``services/local_guard.py``). The token stays in the backend; the agent never sees it.

These paths are refused whatever the method, except the one marked as PUT only:

- ``/api/drc`` and any other path with a 'drc' segment. The foundries' rule values never reach an agent; the user runs
  DRC with Run DRC on the Design tab.
- The assistant's own routes and ``/mcp``, so there is no recursion into sessions, hooks or the bridge.
- The cluster login, logout and terminal (``/api/hpc/connect``, ``/disconnect``, ``/terminal``). The user logs in on
  the HPC page.
- The native file dialogs. A 'pick' route opens a window on the user's screen, so the assistant passes paths instead.
- Cluster commands and file transfers (``/api/hpc/run``, ``/api/hpc/files``). The tools hpc_run, hpc_put and hpc_get
  say what they do before the user approves them.
- Loading or importing a design script (``/api/design/load``, ``/api/layout/import-script``), which runs it with the
  user's permissions. load_design_in_simulate does that after an approval that says so.
- Bug reports (``/api/reports``), and, for PUT only, a custom component's code (``/api/sketch/<name>/code``), which
  the app loads and runs. Reading it is allowed.
- For every method but GET, the rest of ``/api/hpc`` (jobs, folders, shells), the local Palace run
  (``/api/palace/local``) and the Palace cluster submit (``/api/palace/submit...``). Their own tools (hpc_submit,
  hpc_cancel, palace_submit, palace_run_local, ...) show the user exactly what they will do.
- A path with '%' escapes, backslashes, '#', control characters, or '.' and '..' segments, because the server decodes
  before it routes.

The servers refuse the most sensitive of these again for any request marked ``X-QuDeS-Actor: assistant``
(``ASSISTANT_REFUSED`` in ``services/local_guard.py``).
"""
from __future__ import annotations

import json
import os
import re
import urllib.error
import urllib.parse
import urllib.request
from typing import Any

from backend.services.assistant import claude_code

MAX_CHARS = 150_000
TIMEOUT_S = 600

# Timeout for fetching one server's OpenAPI document (seconds).
_OPENAPI_TIMEOUT_S = 30
# Longest route summary listed by routes() (characters).
_SUMMARY_MAX = 300
_ROUTE_METHODS = ('get', 'post', 'put', 'patch', 'delete')

_REFUSED = [
    (re.compile(r'(^|/)drc(/|$|-)', re.I), "DRC routes are not open to the assistant: the foundry's rule values must never reach an agent. The user runs DRC with Run DRC on the Design tab."),
    (re.compile(r'^/api/assistant|^/mcp(/|$)|^/api/assistant-server', re.I), "The assistant's own routes are not open to it."),
    (re.compile(r'^/api/hpc/(connect|disconnect|terminal)(/|$)', re.I), 'Logging in to or out of a cluster, and its terminal, are for the user on the HPC page (never ask for a password).'),
    (re.compile(r'(^|/)pick(-[a-z-]+)?(/|$)', re.I), 'This route opens a native file dialog on the user\'s screen: pass a path instead.'),
    # These have a dedicated tool that says exactly what it does before the user approves it, or are for the user alone.
    (re.compile(r'^/api/hpc/(run|files)(/|$)', re.I), 'Commands and file transfers on a cluster go through hpc_run, hpc_put and hpc_get.'),
    (re.compile(r'^/api/reports(/|$)', re.I), 'Bug reports and feature requests (sent to GitHub with their files) are for the user to send from the sidebar.'),
    (re.compile(r'^/api/(design/load|layout/import-script)/?$', re.I), "Loading or importing a design script runs it as the user: use load_design_in_simulate, whose approval says so, or ask the user to open it on the Design tab."),
]
# Refused for one method only: (method, pattern, why).
_REFUSED_METHOD = [
    ('PUT', re.compile(r'^/api/sketch/[^/]+/code$', re.I), "A custom component's code (the app loads and runs it) is changed by the user in the Component builder or by editing its file."),
]
# Refused for every method but GET: changes that have their own tool, whose approval says exactly what it does.
_REFUSED_WRITE = [
    (re.compile(r'^/api/hpc(/|$)', re.I), 'Changes on a cluster (jobs, folders, shells) go through the hpc_* tools and palace_submit.'),
    (re.compile(r'^/api/palace/local(/|$)', re.I), 'A local Palace run is started and stopped with palace_run_local and palace_local_cancel.'),
    (re.compile(r'^/api/palace/submit', re.I), 'A Palace job goes to a cluster with palace_submit.'),
]


def normalize(path: str) -> tuple[str | None, str | None]:
    """Return the path as the server will route it, or why it is refused.

    The server decodes ``%xx`` before it routes, so an encoded name such as ``/api/%64rc`` would slip past the
    refusals. A path is therefore refused when it has any '%', backslash, '#', control character, or a '.' or '..'
    segment. Repeated slashes are collapsed.

    Returns
    -------
    tuple
        ``(path, None)`` when the path is plain, otherwise ``(None, why)``.
    """
    if any(c in path for c in '%\\#') or any(ord(c) < 32 for c in path):
        return None, "The path must be plain: no '%' escapes, backslashes, '#' or control characters (put values in query)."
    path = re.sub(r'/{2,}', '/', '/' + path.lstrip('/'))
    if any(segment in ('.', '..') for segment in path.split('/')):
        return None, "The path must not have '.' or '..' segments."
    return path, None


def refused(path: str, method: str = 'GET') -> str | None:
    """Return why `path` is not open to the assistant for `method`, or None when it is."""
    clean, why = normalize(path)
    if why:
        return why
    for pattern, why in _REFUSED:
        if pattern.search(clean):
            return why
    for refused_method, pattern, why in _REFUSED_METHOD:
        if method.upper() == refused_method and pattern.search(clean):
            return why
    if method.upper() != 'GET':
        for pattern, why in _REFUSED_WRITE:
            if pattern.search(clean):
                return why
    return None


def _hpc_base() -> str | None:
    """The HPC server's base URL when it runs in its own process, else None."""
    port = os.environ.get('ANSYS_SIM_HPC_PORT')
    if port:
        return f'http://127.0.0.1:{port}'
    return None


def base_for(path: str) -> str:
    """Return the base URL of the server that serves `path`.

    That is the HPC server for the cluster routes and the Palace bundle submit when it runs apart, else the main
    backend.
    """
    hpc = _hpc_base()
    if hpc and (path.startswith('/api/hpc/') or path == '/api/palace/submit-bundle'):
        return hpc
    return claude_code.mcp_base()


def _headers(workspace: str | None, hpc_host: str | None) -> dict:
    headers = {'Content-Type': 'application/json', 'X-QuDeS-Actor': 'assistant'}
    app_token = os.environ.get('QUDES_TOKEN')
    if app_token:
        headers['X-QuDeS-Token'] = app_token
    if workspace:
        headers['X-QuDeS-Workspace'] = workspace
    if hpc_host:
        headers['X-QuDeS-Hpc-Host'] = hpc_host
    return headers


def _clip(text: str) -> str:
    """Cut `text` to ``MAX_CHARS`` and say how much was left out."""
    if len(text) <= MAX_CHARS:
        return text
    return text[:MAX_CHARS] + f'\n... [{len(text) - MAX_CHARS} more characters cut: ask for less]'


def _send(req: urllib.request.Request) -> tuple[int, bytes, str]:
    """Send `req` and return (status, body bytes, content type), an HTTP error status included."""
    try:
        with urllib.request.urlopen(req, timeout=TIMEOUT_S) as response:
            return response.status, response.read(), response.headers.get('Content-Type', '')
    except urllib.error.HTTPError as exc:
        content_type = exc.headers.get('Content-Type', '') if exc.headers else ''
        return exc.code, exc.read(), content_type


def check(method: str, path: str, query: dict | None = None, body: Any = None) -> str | None:
    """Return why a request is not made for the assistant, or None when it would be.

    ``mcp.py`` calls this before it asks the user to approve an app_api_call, so the user is never asked about a
    request that would be refused, and request() calls it again before sending.
    """
    route, _, query_string = path.partition('?')
    route, why = normalize(route)
    if why:
        return why
    if not route.startswith(('/api/', '/openapi.json')):
        return 'Only the app\'s /api/... routes are reachable (app_api_routes lists them).'
    why = refused(route, method)
    if why:
        return why
    # mcp.py checks every tool's arguments for private paths as well.
    # A query string written inside `path` reaches the app like the `query` argument, so its keys and values are
    # checked too (decoded, as the server would read them).
    written = [part for pair in urllib.parse.parse_qsl(query_string, keep_blank_values=True) for part in pair]
    hit = claude_code.private_path(body) or claude_code.private_path(query) or claude_code.private_path(written)
    if hit:
        return f'{hit} is in a folder kept from the assistant.'
    return None


def request(method: str, path: str, query: dict | None = None, body: Any = None, workspace: str | None = None,
            hpc_host: str | None = None) -> dict:
    """Make one request to the app on the assistant's behalf.

    Parameters
    ----------
    method : str
        HTTP method.
    path : str
        The route, optionally with a query string.
    query : dict, optional
        Extra query parameters. None values are dropped.
    body : Any, optional
        JSON body.
    workspace : str, optional
        The session's workspace, sent as ``X-QuDeS-Workspace``.
    hpc_host : str, optional
        The cluster to address, sent as ``X-QuDeS-Hpc-Host``.

    Returns
    -------
    dict
        ``{'status', 'body'}`` with the body parsed when it is JSON and text otherwise, or ``{'ok': False, 'error'}``
        for a refused path or a server that did not answer. An HTTP error status also sets ``'ok': False`` so that
        ``mcp.py`` reports it to the model as a tool error.
    """
    why = check(method, path, query, body)
    if why:
        return {'ok': False, 'error': why}
    route, _, query_string = path.partition('?')
    path, _ = normalize(route)
    if query_string:
        path += f'?{query_string}'

    url = base_for(path) + path
    if query:
        separator = '&' if '?' in url else '?'
        url += separator + urllib.parse.urlencode({k: v for k, v in query.items() if v is not None}, doseq=True)
    data = None if body is None else json.dumps(body).encode('utf-8')
    req = urllib.request.Request(url, data=data, method=method.upper(), headers=_headers(workspace, hpc_host))
    try:
        status, raw, content_type = _send(req)
    except (urllib.error.URLError, TimeoutError) as exc:
        return {'ok': False, 'error': f'The app did not answer {method.upper()} {path}: {exc}'}

    text = raw.decode('utf-8', 'replace')
    failed = {'ok': False} if status >= 400 else {}
    if 'json' in content_type:
        try:
            parsed = json.loads(text)
            dumped = json.dumps(parsed, default=str)
            return {**failed, 'status': status, 'body': parsed if len(dumped) <= MAX_CHARS else _clip(dumped)}
        except ValueError:
            pass
    if content_type and not content_type.startswith(('text/', 'application/json')):
        return {**failed, 'status': status, 'content_type': content_type, 'bytes': len(raw),
                'body': '(binary content not shown)'}
    return {**failed, 'status': status, 'body': _clip(text)}


def _openapi_document(base: str) -> dict | None:
    """Fetch the OpenAPI document of the server at `base`, or None when it does not answer."""
    req = urllib.request.Request(base + '/openapi.json', headers=_headers(None, None))
    try:
        with urllib.request.urlopen(req, timeout=_OPENAPI_TIMEOUT_S) as response:
            return json.loads(response.read().decode('utf-8'))
    except (urllib.error.URLError, TimeoutError, ValueError):
        return None


def _operation_summary(operation: dict) -> str:
    """The operation's summary, followed by the first line of its description when it has one."""
    summary = operation.get('summary') or ''
    description = (operation.get('description') or '').strip()
    if description:
        summary += ' - ' + description.splitlines()[0]
    return summary


def _body_fields(document: dict, body_schema: dict) -> dict:
    """Map each property of the request body's referenced schema to its type ('ref' or 'any' when it has none)."""
    ref = body_schema.get('$ref', '').rsplit('/', 1)[-1]
    if not ref:
        return {}
    schema = ((document.get('components') or {}).get('schemas') or {}).get(ref, {})
    fields = {}
    for name, prop in (schema.get('properties') or {}).items():
        if prop.get('type'):
            fields[name] = prop.get('type')
        elif '$ref' in prop:
            fields[name] = 'ref'
        else:
            fields[name] = 'any'
    return fields


def routes(filter: str | None = None) -> dict:  # noqa: A002 - the tool's argument name
    """List the app's routes from its OpenAPI documents, the refused ones left out.

    The main backend is read, and the HPC server too when it runs apart.

    Parameters
    ----------
    filter : str, optional
        Keep only routes whose path or summary contains this text (case-insensitive).

    Returns
    -------
    dict
        ``{'count', 'routes', 'note'}``. Each route has its method, path and summary, plus its parameters (a trailing
        '?' marks an optional one) and the request body's fields when it has them.
    """
    listed, seen = [], set()
    bases = [claude_code.mcp_base()]
    hpc = _hpc_base()
    if hpc:
        bases.append(hpc)
    for base in bases:
        document = _openapi_document(base)
        if document is None:
            continue
        for path, operations in (document.get('paths') or {}).items():
            if refused(path) or not path.startswith('/api/'):
                continue
            for method, operation in operations.items():
                if method not in _ROUTE_METHODS or (method, path) in seen or refused(path, method):
                    continue
                seen.add((method, path))
                summary = _operation_summary(operation)
                if filter and filter.lower() not in f'{path} {summary}'.lower():
                    continue
                params = [p.get('name') + ('' if p.get('required') else '?') for p in operation.get('parameters') or []]
                content = (operation.get('requestBody') or {}).get('content') or {}
                body_schema = content.get('application/json', {}).get('schema', {})
                entry = {'method': method.upper(), 'path': path, 'summary': summary[:_SUMMARY_MAX]}
                if params:
                    entry['params'] = params
                if body_schema:
                    fields = _body_fields(document, body_schema)
                    entry['body'] = fields or body_schema.get('$ref', '').rsplit('/', 1)[-1]
                listed.append(entry)
    listed.sort(key=lambda route: (route['path'], route['method']))
    return {'count': len(listed), 'routes': listed,
            'note': 'GET with app_api_get (no prompt); POST/PUT/PATCH/DELETE with app_api_call (the user is asked). '
                    'Prefer a dedicated tool where one exists (it keeps the open pages in step).'}
