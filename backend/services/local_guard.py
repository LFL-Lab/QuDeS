"""One guard for every request and WebSocket of the app's own servers (main backend, HPC server, assistant server).

The app runs on this computer and drives it. It runs design scripts and opens cluster shells and Claude Code sessions.
So a request is served only when all three of these hold:

- It comes from this computer. The client and every proxy hop it was forwarded through (``X-Forwarded-For``, which the
  Vite proxy appends) are loopback addresses.
- Its Host header names this computer (localhost, 127.0.0.1, [::1]). A page on another site that rebinds its own name
  to 127.0.0.1 (DNS rebinding) still sends its own name, and is refused.
- A browser that says where the page is from says this computer. Browsers send the Origin header on every cross-site
  request, WebSocket handshakes included, so a page on any other site cannot drive the API or open its terminals, not
  even with a "simple" request that skips the CORS preflight. Programs that are not browsers (Claude Code's MCP client,
  scripts) send no Origin and are not affected by this check.

``QUDES_LAN=1`` opts in to other devices on the network. The client and Host checks are then skipped, but a foreign
Origin is still refused unless it is the same host the request was made to. ``QUDES_ALLOWED_HOSTS`` adds host names
(comma separated).

Inside a GitHub Codespace (``QUDES_CODESPACES=1``, set by ``.devcontainer/devcontainer.json``) the browser reaches the
servers through the Codespace's port forwarding. Its pages are served from ``https://<codespace name>-<port>.<forwarding
domain>``, and the forwarding service puts its own hops in ``X-Forwarded-For``. So in a Codespace the host names of that
one Codespace (and no others) count as this computer, and the forwarded hops are not checked. The connection itself must
still come from a loopback address, so nothing on a network reaches a server directly, and a Codespace's ports are
private to its owner unless the owner makes them public. This is not a general network opening: outside a Codespace
nothing changes.

When the launcher starts the app it sets ``QUDES_TOKEN``, a secret made at each start, and every request must then
carry it in the ``X-QuDeS-Token`` header. Vite's proxy adds it only for the browser the launcher opened (see
``frontend/qudesGate.js``, its cookie and this origin), and the launcher and Claude Code's MCP and hook settings carry
it. Another account on this computer, or a page served from another local port, therefore cannot use the servers.
Without ``QUDES_TOKEN`` (tests, ``uv run python backend/run.py``) no token is asked for.

The sidebar's agents never get that token, because anything they run (an approved shell command) could use it on
every route. They get narrow tokens derived from it instead (:func:`scoped_token`), each accepted on a few HTTP routes
only. The 'hook' token covers their hooks and status line (``/api/assistant/hook``, ``/api/assistant/term/<id>/line``)
and the 'mcp' token covers the app's MCP server (``/mcp``). No WebSocket accepts them, so neither can open a terminal.

Whatever the token, a request marked ``X-QuDeS-Actor: assistant`` (the assistant's tools) never reaches the routes in
``ASSISTANT_REFUSED``. Those are the DRC service and its rule edits, the saving of DRC results, the assistant's own
routes, the cluster login, and loading or importing a design script (which runs it).
"""
from __future__ import annotations

import hashlib
import hmac
import ipaddress
import json
import os
import re
import sys
from urllib.parse import urlsplit

TOKEN_HEADER = 'x-qudes-token'
# The header the assistant's app_api tools mark their requests with (services/assistant/app_api.py).
ACTOR_HEADER = 'x-qudes-actor'

# WebSocket close code for a refused handshake, and the longest close reason sent with it (characters).
_WS_REFUSED_CODE = 4403
_WS_REASON_MAX = 120


def token() -> str | None:
    """Return the app's per-start secret, when the launcher set one."""
    return os.environ.get('QUDES_TOKEN') or None


NO_TOKEN_WARNING = ('QuDeS is running without QUDES_TOKEN (developer mode): any program or account on this computer '
                    'that can reach its ports can use every route, which can run scripts and open cluster shells. '
                    'Start the app from its launcher for normal use.')
_warned = False


def warn_without_token() -> bool:
    """Say once per process, on stderr, that the servers ask for no token. Returns whether it warned."""
    global _warned
    if token() or _warned:
        return False
    _warned = True
    print(f'WARNING: {NO_TOKEN_WARNING}', file=sys.stderr, flush=True)
    return True


def token_ok(given: str | None) -> bool:
    """Return True when no secret is set, or when `given` equals it."""
    want = token()
    if want is None:
        return True
    if given is None:
        return False
    return hmac.compare_digest(given.encode(), want.encode())


# Purpose -> the (methods, path) pairs its narrow token opens. Paths match exactly, because Starlette routes on the
# decoded path as it is.
SCOPES = {
    'hook': ((frozenset({'POST'}), re.compile(r'/api/assistant/hook')),
             (frozenset({'GET'}), re.compile(r'/api/assistant/term/[^/]+/line'))),
    # GET and DELETE only answer 405. An MCP client tries them and must not see a refusal instead.
    'mcp': ((frozenset({'POST', 'GET', 'DELETE'}), re.compile(r'/mcp')),),
}


def scoped_token(purpose: str) -> str | None:
    """Return the narrow token for `purpose`, or None without the app's secret.

    The token is an HMAC of the purpose under the per-start secret, so every server of this start knows it without
    being told.

    Parameters
    ----------
    purpose : str
        A key of ``SCOPES``. Any other value gives None.
    """
    want = token()
    if want is None or purpose not in SCOPES:
        return None
    return hmac.new(want.encode(), f'qudes-scope:{purpose}'.encode(), hashlib.sha256).hexdigest()


def scoped_ok(scope, given: str | None) -> bool:
    """Return True when `given` is a narrow token and this HTTP request is on one of its routes.

    A WebSocket is never accepted with a narrow token.
    """
    if not given or scope.get('type') != 'http':
        return False
    method = str(scope.get('method') or '').upper()
    path = str(scope.get('path') or '')
    for purpose, routes in SCOPES.items():
        want = scoped_token(purpose)
        if want and hmac.compare_digest(given.encode(), want.encode()):
            return any(method in methods and pattern.fullmatch(path) for methods, pattern in routes)
    return False


# What a request from the assistant's tools (X-QuDeS-Actor: assistant) never reaches, on any of the app's servers.
ASSISTANT_REFUSED = re.compile(
    r'/api/drc/service(/.*)?|/api/drc/save'
    r'|/api/assistant(/.*)?|/api/assistant-server(/.*)?|/mcp(/.*)?'
    r'|/api/hpc/(connect|disconnect|terminal)(/.*)?'
    r'|/api/design/load|/api/layout/import-script', re.I)


def _norm_path(path: str) -> str:
    """Collapse repeated slashes and drop a trailing one, so ``//api/drc/save/`` matches like ``/api/drc/save``."""
    return re.sub(r'/{2,}', '/', path).rstrip('/') or '/'


def assistant_refused(scope, headers: dict) -> bool:
    """Return True when the assistant's tools sent this request to a route in ``ASSISTANT_REFUSED``."""
    if (headers.get(ACTOR_HEADER) or '').strip().lower() != 'assistant':
        return False
    return bool(ASSISTANT_REFUSED.fullmatch(_norm_path(str(scope.get('path') or ''))))


LOCAL_NAMES = {'localhost', '127.0.0.1', '::1', '[::1]'}
# The names Starlette's test client uses. They count as local only inside a test run, because on a network a machine
# could answer to them.
TEST_NAMES = {'testserver', 'testclient'}


def _testing() -> bool:
    return 'pytest' in sys.modules


def _lan() -> bool:
    return os.environ.get('QUDES_LAN', '') == '1'


# The forwarding domain of Codespaces, used when GITHUB_CODESPACES_PORT_FORWARDING_DOMAIN is not set.
CODESPACES_DEFAULT_DOMAIN = 'app.github.dev'


def _codespace_host_pattern() -> re.Pattern | None:
    """Return the pattern of this Codespace's forwarded host names, or None outside a Codespace.

    The names look like ``<codespace name>-<port>.<forwarding domain>``. ``QUDES_CODESPACES=1`` and ``CODESPACE_NAME``
    (set by Codespaces itself) must both be present, so a plain computer never gets this allowance.
    """
    if os.environ.get('QUDES_CODESPACES', '') != '1':
        return None
    name = os.environ.get('CODESPACE_NAME', '').strip().lower()
    if not name:
        return None
    domain = (os.environ.get('GITHUB_CODESPACES_PORT_FORWARDING_DOMAIN') or CODESPACES_DEFAULT_DOMAIN).strip().lower()
    return re.compile(rf'{re.escape(name)}-\d+\.{re.escape(domain)}')


def in_codespace() -> bool:
    """Return True when the Codespaces allowance is active: ``QUDES_CODESPACES=1`` and a Codespace name are both set."""
    return _codespace_host_pattern() is not None


def _is_codespace_host(name: str) -> bool:
    """Return True when `name` (a host name without port) is one of this Codespace's forwarded names."""
    pattern = _codespace_host_pattern()
    return bool(pattern and pattern.fullmatch(name.strip().lower()))


def _extra_hosts() -> set[str]:
    """The host names added with ``QUDES_ALLOWED_HOSTS``, lower case."""
    return {h.strip().lower() for h in os.environ.get('QUDES_ALLOWED_HOSTS', '').split(',') if h.strip()}


def _strip_port(host: str) -> str:
    """Return the lower-case host name of a Host header value, without its port.

    An IPv6 literal keeps its brackets (``[::1]:5174`` gives ``[::1]``). A bare IPv6 address, which has several colons,
    is returned whole.
    """
    host = host.strip().lower()
    if host.startswith('['):
        if ']' in host:
            return host[: host.index(']') + 1]
        return host
    if host.count(':') == 1:
        return host.rsplit(':', 1)[0]
    return host


def is_loopback(host: str | None) -> bool:
    """Return True when `host` is ``localhost`` or a loopback address (IPv4-mapped IPv6 included)."""
    if not host:
        return False
    host = host.strip().strip('[]')
    if host == 'localhost' or (host in TEST_NAMES and _testing()):
        return True
    try:
        ip = ipaddress.ip_address(host)
    except ValueError:
        return False
    ip = getattr(ip, 'ipv4_mapped', None) or ip  # ::ffff:127.0.0.1 counts as 127.0.0.1
    return ip.is_loopback


def local_host_header(host: str | None) -> bool:
    """Return True when the Host header names this computer.

    A missing Host header passes. HTTP/1.0 clients send none, and there is no name to rebind.
    """
    if not host:
        return True
    name = _strip_port(host)
    if name in LOCAL_NAMES or name in _extra_hosts():
        return True
    if _is_codespace_host(name):
        return True
    return name in TEST_NAMES and _testing()


def origin_ok(origin: str | None, host: str | None) -> bool:
    """Return True when the page that sent the request may use the app.

    No Origin (not a browser, or a same-origin GET) passes. Otherwise the page must be on this computer, on any port so
    that the app's pages and its dev servers work. With ``QUDES_LAN`` it may also be on the host the request was made
    to.
    """
    if origin is None:
        return True
    if origin == 'null':  # a sandboxed frame or a file:// page
        return False
    try:
        parts = urlsplit(origin)
    except ValueError:
        return False
    if parts.scheme not in ('http', 'https') or not parts.hostname:
        return False
    name = parts.hostname.lower()
    if is_loopback(name) or name in _extra_hosts():
        return True
    if parts.scheme == 'https' and _is_codespace_host(name):
        return True
    if not _lan() or host is None:
        return False
    return name == _strip_port(host).strip('[]')


def client_ok(client: str | None, forwarded: str | None) -> bool:
    """Return True when the client and every proxy hop in `forwarded` are loopback, or ``QUDES_LAN`` is set.

    In a Codespace the forwarded hops are not checked (the forwarding service adds its own); the client still must be
    loopback.
    """
    if _lan():
        return True
    hops = [client]
    if forwarded and not in_codespace():
        hops += [hop.strip() for hop in forwarded.split(',')]
    return all(is_loopback(hop) for hop in hops)


def refusal(scope, use_token: bool = True) -> str | None:
    """Return why this request or WebSocket is refused, or None to serve it.

    Parameters
    ----------
    scope : dict
        The ASGI scope.
    use_token : bool
        False when no app token is asked for. The DRC service uses this, since it runs under its own account and never
        gets the app's token.
    """
    headers = {k.decode('latin-1').lower(): v.decode('latin-1') for k, v in scope.get('headers') or []}
    client = (scope.get('client') or (None, None))[0]
    if not client_ok(client, headers.get('x-forwarded-for')):
        return 'only this computer can use the app (set QUDES_LAN=1 to allow the network)'
    host = headers.get('host')
    if not _lan() and not local_host_header(host):
        return f'the host name {host!r} is not this computer'
    if not origin_ok(headers.get('origin'), host):
        return f"a page from {headers.get('origin')!r} cannot use the app"
    given = headers.get(TOKEN_HEADER)
    if use_token and not token_ok(given) and not scoped_ok(scope, given):
        return 'this request does not come from the app (it carries no app token): open the app from its launcher'
    if assistant_refused(scope, headers):
        return 'this route is not open to the assistant'
    return None


class LocalGuard:
    """ASGI middleware that refuses what :func:`refusal` refuses.

    A refused HTTP request gets a 403 with a JSON ``detail``. A refused WebSocket is closed before it opens.
    """

    def __init__(self, inner, use_token: bool = True):
        self.inner = inner
        self.use_token = use_token
        if use_token:
            warn_without_token()

    async def __call__(self, scope, receive, send):
        if scope['type'] not in ('http', 'websocket'):
            return await self.inner(scope, receive, send)
        why = refusal(scope, self.use_token)
        if why is None:
            return await self.inner(scope, receive, send)
        if scope['type'] == 'websocket':
            await send({'type': 'websocket.close', 'code': _WS_REFUSED_CODE, 'reason': why[:_WS_REASON_MAX]})
            return None
        body = json.dumps({'detail': why}).encode()
        await send({'type': 'http.response.start', 'status': 403,
                    'headers': [(b'content-type', b'application/json'), (b'content-length', str(len(body)).encode())]})
        await send({'type': 'http.response.body', 'body': body})
        return None


# The CORS origins the browser may call the backends from directly. The Vite proxy makes the app same-origin anyway.
CORS_ORIGIN_REGEX = r'https?://(localhost|127\.0\.0\.1|\[::1\])(:\d+)?'
