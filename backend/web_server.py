"""The web server of an installed QuDeS: the built web app and the one door to the app's servers.

An installed app has no Node.js and no Vite. The launcher starts this server instead, on the web port::

    python backend/web_server.py      # port QUDES_WEB_PORT, default 5174

It does what the Vite dev server does for a source checkout (``frontend/vite.config.js`` and ``frontend/qudesGate.js``):

- It serves the production build in ``frontend/dist``. Any page address that is not a file (``/design``,
  ``/tutorials/<id>``) gets ``index.html``, so deep links and reloads work. The hashed files under ``/assets/`` are
  cached for good; everything else is checked again on every load.
- It forwards ``/api`` requests, event streams and WebSockets to the main backend (``ANSYS_SIM_WEB_PORT``), the HPC
  server (``ANSYS_SIM_HPC_PORT``) and the assistant server (``ANSYS_SIM_ASSISTANT_PORT``), with the same path
  prefixes as Vite's proxy, and adds the app's per-start secret (``QUDES_TOKEN``) to each.
- With that secret set, it lets in only the browser the launcher opened. The browser gets a cookie at ``/__qudes/open``
  for a one-time code (``launcher.py open_code``). A page load without the cookie gets a page that says to use the
  launcher, and an ``/api`` request or WebSocket is forwarded only with the cookie and from a page of this origin.

Like the backends (``backend/services/local_guard.py``), it answers only this computer (or the network with
``QUDES_LAN=1``), refuses host names that are not this computer, and refuses pages of other sites. The one exception is
the origin of ``/__qudes/open``: off Windows the launcher posts the code from a local file, whose origin is ``null``.
"""
from __future__ import annotations

import asyncio
import hashlib
import hmac
import json
import mimetypes
import os
import re
import sys
import time
from pathlib import Path
from urllib.parse import parse_qs, unquote

_ROOT_DIR = Path(__file__).resolve().parents[1]
if str(_ROOT_DIR) not in sys.path:
    sys.path.insert(0, str(_ROOT_DIR))

import httpx  # noqa: E402
import uvicorn  # noqa: E402
from websockets.asyncio.client import connect as ws_connect  # noqa: E402
from websockets.exceptions import ConnectionClosed, InvalidStatus  # noqa: E402

from backend.services import local_guard  # noqa: E402

DIST = _ROOT_DIR / 'frontend' / 'dist'
# The tutorial pack (backend/services/tutorial_pack.py): once installed, its media and search model are served from
# here, in place of the getting-started media the build carries.
PACK = _ROOT_DIR / 'tools' / 'tutorials'
PACK_PATHS = ('tutorials/media/', 'tutorials/search-model/')
DEFAULT_WEB_PORT = 5174
DEFAULT_API_PORT = 8767

OPEN_PATH = '/__qudes/open'
# Longest life of an open code (seconds); the launcher gives 120 s, or 600 s for Copy link.
MAX_CODE_TTL_S = 900
COOKIE_MAX_AGE_S = 30 * 24 * 3600

# The paths of the HPC server and of the assistant server, as in frontend/vite.config.js. A path goes to the first
# server whose prefix it starts with; everything else under /api goes to the main backend.
HPC_PATHS = ('/api/hpc', '/api/palace/submit-bundle')
ASSISTANT_PATHS = ('/api/assistant/sessions', '/api/assistant/term', '/api/assistant/events', '/api/assistant/status',
                   '/api/assistant/upload', '/api/assistant/pick-file', '/api/assistant/hook')
# Loading a design runs a whole Qiskit Metal script in the backend (Vite's proxy waits as long).
PROXY_TIMEOUT_S = 15 * 60
# Headers that belong to one connection and are not forwarded.
HOP_HEADERS = {'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'te', 'trailer',
               'transfer-encoding', 'upgrade', 'host'}
# What a WebSocket handshake carries that the client library makes itself.
WS_OWN_HEADERS = HOP_HEADERS | {'sec-websocket-key', 'sec-websocket-version', 'sec-websocket-extensions',
                                'sec-websocket-protocol', 'origin', 'user-agent'}
CHUNK = 256 * 1024
# How uvicorn runs this server. It is the first hop, so it must not take a client address from X-Forwarded-For
# (uvicorn trusts that header from 127.0.0.1 by default): the backends check the address this server forwards.
SERVER_OPTIONS = {'proxy_headers': False, 'log_level': 'warning', 'access_log': False, 'server_header': False}
WS_REFUSED_CODE = 4403

_CODE = re.compile(r'^(\d{1,12})\.([A-Za-z0-9_-]{8,64})\.([0-9a-f]{64})$')
_RANGE = re.compile(r'^bytes=(\d*)-(\d*)$')


# -- the gate (the same rules and values as frontend/qudesGate.js) ------------------------------------------------------
def _hmac_hex(token: str, text: str) -> str:
    return hmac.new(token.encode(), text.encode(), hashlib.sha256).hexdigest()


def browser_key(token: str) -> str:
    """What the browser's cookie holds: tied to the secret, but not the secret itself."""
    return _hmac_hex(token, 'qudes-browser')


def cookie_name(web_port: int) -> str:
    return f'qudes_{web_port}'


def same_secret(given: str | None, want: str | None) -> bool:
    return bool(given) and bool(want) and hmac.compare_digest(str(given).encode(), str(want).encode())


def check_code(code: str | None, token: str, used: dict[str, int], now: float | None = None) -> bool:
    """Whether `code` opens the app now: well formed, signed with this secret, not expired, not too far ahead, and not
    used before. A good code's nonce is remembered in `used` (nonce -> expiry) until it expires."""
    m = _CODE.match(str(code or ''))
    if not m or not token:
        return False
    now = time.time() if now is None else now
    expires = int(m.group(1))
    if expires < now or expires > now + MAX_CODE_TTL_S:
        return False
    if not same_secret(m.group(3), _hmac_hex(token, f'qudes-open:{m.group(1)}.{m.group(2)}')):
        return False
    for nonce, until in list(used.items()):
        if until < now:
            del used[nonce]
    if m.group(2) in used:
        return False
    used[m.group(2)] = expires
    return True


def read_cookie(header: str | None, name: str) -> str:
    for part in str(header or '').split(';'):
        key, sep, value = part.partition('=')
        if sep and key.strip() == name:
            return value.strip()
    return ''


def same_origin(headers: dict[str, str]) -> bool:
    """The request comes from a page of this very origin, or is a typed address or bookmark."""
    origin = headers.get('origin')
    if origin and origin != f'http://{headers.get("host", "")}':
        return False
    site = headers.get('sec-fetch-site')
    return not site or site in ('same-origin', 'none')


def is_page_load(method: str, headers: dict[str, str]) -> bool:
    """The browser asks for a document (or for HTML in a GET without Sec-Fetch headers)."""
    if method != 'GET':
        return False
    dest = headers.get('sec-fetch-dest')
    return dest == 'document' or (not dest and 'text/html' in headers.get('accept', ''))


def _page(title: str, body: str) -> bytes:
    return ('<!doctype html><html><head><meta charset="utf-8"><title>' + title + '</title>'
            '<style>body{font:15px/1.5 system-ui,sans-serif;max-width:34rem;margin:15vh auto;padding:0 1rem;color:#222}'
            '@media(prefers-color-scheme:dark){body{background:#16181c;color:#ddd}}</style></head>'
            f'<body><h2>{title}</h2>{body}</body></html>').encode()


REFUSED_PAGE = _page(
    'Open QuDeS from its launcher',
    '<p>This browser has not been let in for this start of the app, or its link was used already or has expired.</p>'
    '<p>Use <b>Open in browser</b> in the QuDeS launcher window. On another device (with QUDES_LAN=1), open the link '
    'that the launcher’s <b>Copy link</b> button gives.</p>')
# After the key was posted from the launcher's local file, a page of this origin moves on to the app, so the
# SameSite=Strict cookie goes with the next request (it is not sent on a redirect that a file page started).
ENTER_PAGE = _page('Opening QuDeS', '<script>location.replace("/")</script><p><a href="/">Open the app</a></p>')
API_REFUSED = json.dumps({'detail': 'this request does not come from the app (it carries no app key): open the app '
                                    'from its launcher'}).encode()


def target_port(path: str, api: int, hpc: int = 0, assistant: int = 0) -> int:
    """The port of the server an /api path goes to, with the prefixes and the order of Vite's proxy."""
    if hpc and any(path.startswith(p) for p in HPC_PATHS):
        return hpc
    if assistant and any(path.startswith(p) for p in ASSISTANT_PATHS):
        return assistant
    return api


def _headers(scope) -> dict[str, str]:
    return {k.decode('latin-1').lower(): v.decode('latin-1') for k, v in scope.get('headers') or []}


def _forwarded_for(scope, headers: dict[str, str]) -> str:
    client = (scope.get('client') or (None, None))[0] or ''
    before = headers.get('x-forwarded-for')
    return f'{before}, {client}' if before else client


async def _send(send, status: int, body: bytes = b'', headers: list[tuple[str, str]] | None = None,
                content_type: str = 'text/html; charset=utf-8', head: bool = False) -> None:
    raw = [(b'content-type', content_type.encode()), (b'content-length', str(len(body)).encode())]
    raw += [(k.encode('latin-1'), v.encode('latin-1')) for k, v in headers or []]
    await send({'type': 'http.response.start', 'status': status, 'headers': raw})
    await send({'type': 'http.response.body', 'body': b'' if head else body})


async def _read_body(receive, limit: int) -> bytes:
    data = b''
    while True:
        message = await receive()
        if message['type'] != 'http.request':
            return b''
        data += message.get('body', b'')
        if len(data) > limit:
            return b''
        if not message.get('more_body'):
            return data


def _inside(folder: Path, rel: str) -> Path | None:
    """The file `rel` under `folder`, or None when it is missing or lies outside the folder."""
    try:
        found = (folder / rel).resolve()
    except (OSError, ValueError):
        return None
    if not found.is_relative_to(folder) or not found.is_file():
        return None
    return found


class WebApp:
    """The ASGI app: the gate, the static files of the build, and the proxy to the app's servers."""

    def __init__(self, dist: Path = DIST, token: str = '', web_port: int = DEFAULT_WEB_PORT,
                 api_port: int = DEFAULT_API_PORT, hpc_port: int = 0, assistant_port: int = 0, pack: Path = PACK):
        self.dist = Path(dist).resolve()
        self.pack = Path(pack).resolve()
        self.token = token
        self.web_port = web_port
        self.ports = {'api': api_port, 'hpc': hpc_port, 'assistant': assistant_port}
        self.cookie = cookie_name(web_port)
        self.key = browser_key(token) if token else ''
        self.used: dict[str, int] = {}  # the nonces of the codes that opened the app, until they expire
        self._client: httpx.AsyncClient | None = None

    def _port(self, path: str) -> int:
        return target_port(path, self.ports['api'], self.ports['hpc'], self.ports['assistant'])

    def _allowed(self, headers: dict[str, str]) -> bool:
        return same_origin(headers) and same_secret(read_cookie(headers.get('cookie'), self.cookie), self.key)

    @property
    def client(self) -> httpx.AsyncClient:
        if self._client is None:
            self._client = httpx.AsyncClient(timeout=httpx.Timeout(PROXY_TIMEOUT_S, connect=10), follow_redirects=False)
        return self._client

    def refusal(self, scope, headers: dict[str, str], path: str) -> str | None:
        """Why the guard of the backends would refuse this request, or None (local_guard.refusal without the token)."""
        if not local_guard.client_ok((scope.get('client') or (None, None))[0], headers.get('x-forwarded-for')):
            return 'only this computer can use the app (set QUDES_LAN=1 to allow the network)'
        host = headers.get('host')
        if os.environ.get('QUDES_LAN', '') != '1' and not local_guard.local_host_header(host):
            return f'the host name {host!r} is not this computer'
        if path != OPEN_PATH and not local_guard.origin_ok(headers.get('origin'), host):
            return f"a page from {headers.get('origin')!r} cannot use the app"
        return None

    async def __call__(self, scope, receive, send):
        if scope['type'] == 'lifespan':
            return await self._lifespan(receive, send)
        path = scope.get('path') or '/'
        headers = _headers(scope)
        why = self.refusal(scope, headers, path) if scope['type'] in ('http', 'websocket') else None
        if why is not None:
            if scope['type'] == 'websocket':
                return await send({'type': 'websocket.close', 'code': WS_REFUSED_CODE, 'reason': why[:120]})
            return await _send(send, 403, json.dumps({'detail': why}).encode(), content_type='application/json')
        api = path == '/api' or path.startswith('/api/')
        if scope['type'] == 'websocket':
            if not api or (self.token and not self._allowed(headers)):
                return await send({'type': 'websocket.close', 'code': WS_REFUSED_CODE})
            return await self._proxy_ws(scope, receive, send, headers)
        if scope['type'] != 'http':
            return None
        method = scope.get('method', 'GET').upper()
        if self.token and path == OPEN_PATH:
            return await self._open(scope, receive, send, method)
        if api:
            if self.token and not self._allowed(headers):
                return await _send(send, 403, API_REFUSED, content_type='application/json')
            return await self._proxy_http(scope, receive, send, headers, method)
        if self.token and is_page_load(method, headers) and not same_secret(read_cookie(headers.get('cookie'), self.cookie), self.key):
            return await _send(send, 403, REFUSED_PAGE, [('cache-control', 'no-store')])
        return await self._static(path, send, headers, method)

    async def _lifespan(self, receive, send):
        while True:
            message = await receive()
            if message['type'] == 'lifespan.startup':
                await send({'type': 'lifespan.startup.complete'})
            elif message['type'] == 'lifespan.shutdown':
                if self._client is not None:
                    await self._client.aclose()
                await send({'type': 'lifespan.shutdown.complete'})
                return

    # -- /__qudes/open ---------------------------------------------------------------------------------------------
    async def _open(self, scope, receive, send, method: str):
        given = (parse_qs(scope.get('query_string', b'').decode('latin-1')).get('c') or [''])[0]
        if method == 'POST':
            given = (parse_qs((await _read_body(receive, 4096)).decode('latin-1')).get('c') or [''])[0]
        if not check_code(given, self.token, self.used):
            return await _send(send, 403, REFUSED_PAGE, [('cache-control', 'no-store')])
        set_cookie = f'{self.cookie}={self.key}; Path=/; HttpOnly; SameSite=Strict; Max-Age={COOKIE_MAX_AGE_S}'
        if method == 'POST':
            return await _send(send, 200, ENTER_PAGE, [('set-cookie', set_cookie), ('cache-control', 'no-store')])
        return await _send(send, 302, b'', [('set-cookie', set_cookie), ('location', '/'), ('cache-control', 'no-store')])

    # -- the built web app -----------------------------------------------------------------------------------------
    def _file(self, path: str) -> Path | None:
        rel = unquote(path).lstrip('/')
        if not rel or '\0' in rel:
            return None
        if rel.startswith(PACK_PATHS) and (self.pack / 'pack.json').is_file():
            found = _inside(self.pack, rel.split('/', 1)[1])
            if found is not None:
                return found
        return _inside(self.dist, rel)

    async def _static(self, path: str, send, headers: dict[str, str], method: str):
        if method not in ('GET', 'HEAD'):
            return await _send(send, 405, b'', [('allow', 'GET, HEAD')], content_type='text/plain')
        head = method == 'HEAD'
        found = self._file(path)
        if found is None:
            # A page address of the app (a route, a deep link): the app itself. A missing file is a 404.
            last = path.rstrip('/').rsplit('/', 1)[-1]
            if '.' in last and 'text/html' not in headers.get('accept', ''):
                return await _send(send, 404, b'Not found', content_type='text/plain', head=head)
            found = self.dist / 'index.html'
            if not found.is_file():
                return await _send(send, 503, _page('The web app is not built', '<p>Run <code>npm run build</code> '
                                                    'in <code>frontend</code>.</p>'), head=head)
        stat = found.stat()
        etag = f'W/"{stat.st_size:x}-{stat.st_mtime_ns:x}"'
        immutable = path.startswith('/assets/')
        cache = 'public, max-age=31536000, immutable' if immutable else 'no-cache'
        ctype = mimetypes.guess_type(found.name)[0] or 'application/octet-stream'
        if ctype.startswith('text/') or ctype in ('application/javascript', 'application/json', 'image/svg+xml'):
            ctype += '; charset=utf-8'
        common = [('etag', etag), ('cache-control', cache), ('accept-ranges', 'bytes')]
        if headers.get('if-none-match') == etag:
            await send({'type': 'http.response.start', 'status': 304,
                        'headers': [(k.encode(), v.encode()) for k, v in common]})
            return await send({'type': 'http.response.body', 'body': b''})
        start, end, status = 0, stat.st_size - 1, 200
        wanted = _RANGE.match(headers.get('range', '').strip())
        if wanted and stat.st_size:
            a, b = wanted.groups()
            if a:
                start, end = int(a), min(int(b), stat.st_size - 1) if b else stat.st_size - 1
            elif b:
                start = max(stat.st_size - int(b), 0)
            if start > end or start >= stat.st_size:
                return await _send(send, 416, b'', [('content-range', f'bytes */{stat.st_size}')],
                                   content_type='text/plain')
            status = 206
            common.append(('content-range', f'bytes {start}-{end}/{stat.st_size}'))
        length = max(end - start + 1, 0)
        await send({'type': 'http.response.start', 'status': status,
                    'headers': [(b'content-type', ctype.encode()), (b'content-length', str(length).encode())]
                    + [(k.encode(), v.encode()) for k, v in common]})
        if head or not length:
            return await send({'type': 'http.response.body', 'body': b''})
        with found.open('rb') as f:
            f.seek(start)
            left = length
            while left > 0:
                chunk = f.read(min(CHUNK, left))
                if not chunk:
                    break
                left -= len(chunk)
                await send({'type': 'http.response.body', 'body': chunk, 'more_body': left > 0})
        if left > 0:  # the file got shorter while it was sent
            await send({'type': 'http.response.body', 'body': b''})
        return None

    # -- the proxy -------------------------------------------------------------------------------------------------
    def _upstream_headers(self, scope, headers: dict[str, str], skip: set[str]) -> list[tuple[str, str]]:
        out = [(k, v) for k, v in headers.items() if k not in skip and k not in ('x-forwarded-for', 'x-qudes-token')]
        out += [('x-forwarded-for', _forwarded_for(scope, headers)), ('x-forwarded-proto', 'http'),
                ('x-forwarded-port', str(self.web_port))]
        if 'host' in headers:
            out.append(('x-forwarded-host', headers['host']))
        if self.token:
            out.append((local_guard.TOKEN_HEADER, self.token))
        return out

    async def _proxy_http(self, scope, receive, send, headers: dict[str, str], method: str):
        port = self._port(scope['path'])
        url = f'http://127.0.0.1:{port}{scope.get("raw_path", scope["path"].encode()).decode("latin-1")}'
        if scope.get('query_string'):
            url += '?' + scope['query_string'].decode('latin-1')
        done = asyncio.Event()

        async def body():
            while True:
                message = await receive()
                if message['type'] != 'http.request':
                    break
                if message.get('body'):
                    yield message['body']
                if not message.get('more_body'):
                    break
            done.set()

        has_body = 'content-length' in headers or 'transfer-encoding' in headers
        request = self.client.build_request(method, url, headers=self._upstream_headers(scope, headers, HOP_HEADERS),
                                            content=body() if has_body else None)
        try:
            response = await self.client.send(request, stream=True)
        except httpx.HTTPError as exc:
            detail = json.dumps({'detail': f'the app server on port {port} does not answer ({type(exc).__name__})'})
            return await _send(send, 502, detail.encode(), content_type='application/json')
        if not has_body:
            done.set()

        async def disconnected():
            await done.wait()
            while (await receive())['type'] != 'http.disconnect':
                pass

        async def relay():
            raw = [(k, v) for k, v in response.headers.raw if k.decode('latin-1').lower() not in HOP_HEADERS]
            await send({'type': 'http.response.start', 'status': response.status_code, 'headers': raw})
            try:
                async for chunk in response.aiter_raw():
                    await send({'type': 'http.response.body', 'body': chunk, 'more_body': True})
            except (httpx.HTTPError, OSError):
                pass  # the server ended the response early: end it here too
            await send({'type': 'http.response.body', 'body': b''})

        # An event stream runs until the browser goes away, so the relay stops as soon as it does.
        tasks = [asyncio.create_task(relay()), asyncio.create_task(disconnected())]
        try:
            await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
        finally:
            for task in tasks:
                task.cancel()
            await asyncio.gather(*tasks, return_exceptions=True)
            await response.aclose()

    async def _proxy_ws(self, scope, receive, send, headers: dict[str, str]):
        first = await receive()
        if first['type'] != 'websocket.connect':
            return None
        port = self._port(scope['path'])
        url = f'ws://127.0.0.1:{port}{scope.get("raw_path", scope["path"].encode()).decode("latin-1")}'
        if scope.get('query_string'):
            url += '?' + scope['query_string'].decode('latin-1')
        protocols = [p.strip() for p in headers.get('sec-websocket-protocol', '').split(',') if p.strip()]
        try:
            upstream = await ws_connect(url, additional_headers=self._upstream_headers(scope, headers, WS_OWN_HEADERS),
                                        origin=headers.get('origin') or None, subprotocols=protocols or None,
                                        user_agent_header=headers.get('user-agent'), max_size=None,
                                        ping_interval=None, compression=None, open_timeout=10, proxy=None)
        except (InvalidStatus, OSError, asyncio.TimeoutError):
            return await send({'type': 'websocket.close', 'code': WS_REFUSED_CODE})
        await send({'type': 'websocket.accept', 'subprotocol': upstream.subprotocol})

        async def from_browser():
            while True:
                message = await receive()
                if message['type'] == 'websocket.disconnect':
                    code = message.get('code') or 1000
                    await upstream.close(code if 1000 <= code < 5000 and code not in (1004, 1005, 1006, 1015) else 1000)
                    return
                if message.get('text') is not None:
                    await upstream.send(message['text'])
                elif message.get('bytes') is not None:
                    await upstream.send(message['bytes'])

        async def from_server():
            try:
                async for message in upstream:
                    if isinstance(message, str):
                        await send({'type': 'websocket.send', 'text': message})
                    else:
                        await send({'type': 'websocket.send', 'bytes': message})
            except ConnectionClosed:
                pass
            code = upstream.close_code or 1000
            await send({'type': 'websocket.close', 'code': 1000 if code in (1005, 1006) else code,
                        'reason': (upstream.close_reason or '')[:120]})

        tasks = [asyncio.create_task(from_browser()), asyncio.create_task(from_server())]
        try:
            await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
        except Exception:  # noqa: BLE001 - one side failed: end both
            pass
        finally:
            for task in tasks:
                task.cancel()
            await upstream.close()
        return None


def main() -> None:
    """Serve the built web app on the web port until the process is stopped."""
    port = int(os.environ.get('QUDES_WEB_PORT') or DEFAULT_WEB_PORT)
    app = WebApp(token=os.environ.get('QUDES_TOKEN', ''), web_port=port,
                   api_port=int(os.environ.get('ANSYS_SIM_WEB_PORT') or DEFAULT_API_PORT),
                   hpc_port=int(os.environ.get('ANSYS_SIM_HPC_PORT') or 0),
                   assistant_port=int(os.environ.get('ANSYS_SIM_ASSISTANT_PORT') or 0))
    if not (DIST / 'index.html').is_file():
        print(f'WARNING: {DIST} has no build of the web app (npm run build in frontend).', file=sys.stderr, flush=True)
    # Only this computer by default; QUDES_LAN=1 listens on every interface, like Vite's server.host.
    host = '0.0.0.0' if os.environ.get('QUDES_LAN') == '1' else '127.0.0.1'
    uvicorn.run(app, **SERVER_OPTIONS, host=host, port=port)


if __name__ == '__main__':
    main()
