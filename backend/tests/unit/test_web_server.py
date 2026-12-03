"""backend/web_server.py: the web server of an installed app (the built web app, the gate, the proxy)."""
from __future__ import annotations

import asyncio
import re
import socket
import threading
import time
from pathlib import Path

import httpx
import pytest
import uvicorn
from fastapi import FastAPI, Request, WebSocket
from fastapi.responses import StreamingResponse
from websockets.exceptions import InvalidStatus
from websockets.sync.client import connect as ws_connect

from backend import web_server as ws

ROOT = Path(__file__).resolve().parents[3]
TOKEN = 'k3y-for-this-start'
# launcher.py open_code(120, now=1_800_000_000) with this token and the nonce 'py-nonce-1'
# (backend/tests/unit/test_launcher_processes.py holds the same value).
CODE = '1800000120.py-nonce-1.5993f5c8892b34a517e6963f53f80df7716dc88f797e1d71168fd40128b09f3c'
NOW = 1_800_000_000


# -- the gate -----------------------------------------------------------------------------------------------------------
def test_a_code_from_the_launcher_opens_the_app_once_and_only_in_its_time():
    used = {}
    assert ws.check_code(CODE, TOKEN, used, now=NOW)
    assert not ws.check_code(CODE, TOKEN, used, now=NOW)  # used once already
    assert not ws.check_code(CODE, TOKEN, {}, now=NOW + 121)  # expired
    assert not ws.check_code(CODE, TOKEN, {}, now=NOW + 120 - ws.MAX_CODE_TTL_S - 1)  # expires too far ahead
    assert not ws.check_code(CODE, TOKEN + 'x', {}, now=NOW)  # another start's secret
    assert not ws.check_code(CODE.replace('5993', '5994'), TOKEN, {}, now=NOW)
    assert not ws.check_code('', TOKEN, {}, now=NOW)
    assert not ws.check_code(CODE, '', {}, now=NOW)


def test_the_cookie_holds_a_key_derived_from_the_secret_never_the_secret():
    key = ws.browser_key(TOKEN)
    assert re.fullmatch('[0-9a-f]{64}', key) and TOKEN not in key
    assert ws.browser_key(TOKEN + 'x') != key
    assert ws.read_cookie(f'a=1; {ws.cookie_name(5174)}={key}; b=2', 'qudes_5174') == key
    assert ws.read_cookie(f'qudes_5175={key}', 'qudes_5174') == ''


def test_same_origin_and_page_loads():
    assert ws.same_origin({'host': '127.0.0.1:5174'})
    assert ws.same_origin({'host': '127.0.0.1:5174', 'origin': 'http://127.0.0.1:5174', 'sec-fetch-site': 'same-origin'})
    assert not ws.same_origin({'host': '127.0.0.1:5174', 'origin': 'http://127.0.0.1:5175'})
    assert not ws.same_origin({'host': '127.0.0.1:5174', 'sec-fetch-site': 'same-site'})
    assert ws.is_page_load('GET', {'sec-fetch-dest': 'document'})
    assert ws.is_page_load('GET', {'accept': 'text/html,*/*'})
    assert not ws.is_page_load('GET', {'sec-fetch-dest': 'script', 'accept': 'text/html'})
    assert not ws.is_page_load('POST', {'sec-fetch-dest': 'document'})


def test_paths_go_to_the_servers_vite_sends_them_to():
    assert ws.target_port('/api/hpc/jobs', 1, 2, 3) == 2
    assert ws.target_port('/api/palace/submit-bundle', 1, 2, 3) == 2
    assert ws.target_port('/api/assistant/term/x', 1, 2, 3) == 3
    assert ws.target_port('/api/assistant/bridge', 1, 2, 3) == 1  # the bridge stays with the main backend
    assert ws.target_port('/api/design/load', 1, 2, 3) == 1
    assert ws.target_port('/api/hpc/jobs', 1) == 1  # no HPC server: the main backend serves it
    config = (ROOT / 'frontend' / 'vite.config.js').read_text(encoding='utf-8')
    vite_assistant = re.search(r'const ASSISTANT_PATHS = \[(.*?)\]', config, re.S).group(1)
    assert tuple(re.findall(r"'([^']+)'", vite_assistant)) == ws.ASSISTANT_PATHS
    vite_hpc = re.search(r"\[('/api/hpc'.*?)\]\.map", config, re.S).group(1)
    assert tuple(re.findall(r"'([^']+)'", vite_hpc)) == ws.HPC_PATHS


# -- the built web app --------------------------------------------------------------------------------------------------
@pytest.fixture
def dist(tmp_path):
    (tmp_path / 'assets').mkdir()
    (tmp_path / 'index.html').write_text('<!doctype html><div id="root"></div>', encoding='utf-8')
    (tmp_path / 'assets' / 'index-abc123.js').write_text('console.log(1)', encoding='utf-8')
    (tmp_path / 'clip.webm').write_bytes(bytes(range(256)) * 4)
    (tmp_path.parent / 'secret.txt').write_text('no', encoding='utf-8')
    return tmp_path


def client_for(app, **headers):
    return httpx.AsyncClient(transport=httpx.ASGITransport(app=app, client=('127.0.0.1', 50000)),
                             base_url='http://127.0.0.1:5174', headers=headers)


def run(coro):
    return asyncio.run(coro)


def test_files_routes_and_caching(dist):
    async def go():
        async with client_for(ws.WebApp(dist=dist)) as c:
            index = await c.get('/')
            assert index.status_code == 200 and 'id="root"' in index.text
            assert index.headers['cache-control'] == 'no-cache'
            for route in ('/design', '/tutorials/app-tour', '/knowledge/palace-2d.v2'):
                page = await c.get(route, headers={'accept': 'text/html'})
                assert page.status_code == 200 and 'id="root"' in page.text, route
            js = await c.get('/assets/index-abc123.js')
            assert js.headers['cache-control'] == 'public, max-age=31536000, immutable'
            assert js.headers['content-type'].startswith(('text/javascript', 'application/javascript'))
            again = await c.get('/assets/index-abc123.js', headers={'if-none-match': js.headers['etag']})
            assert again.status_code == 304 and again.content == b''
            assert (await c.get('/assets/missing.js')).status_code == 404
            assert (await c.post('/design')).status_code == 405
            head = await c.head('/assets/index-abc123.js')
            assert head.status_code == 200 and head.content == b'' and head.headers['content-length'] == '14'
    run(go())


def test_no_file_outside_the_build_is_served(dist):
    app = ws.WebApp(dist=dist)
    for path in ('/../secret.txt', '/%2e%2e/secret.txt', '/assets/../../secret.txt', '/..%2fsecret.txt', '/%00x'):
        assert app._file(path) is None, path  # pylint: disable=protected-access
    assert app._file('/assets/index-abc123.js') == (dist / 'assets' / 'index-abc123.js').resolve()  # pylint: disable=protected-access


def test_an_installed_tutorial_pack_serves_the_media_and_the_model(dist, tmp_path_factory):
    (dist / 'tutorials' / 'media' / 'app-tour').mkdir(parents=True)
    (dist / 'tutorials' / 'media' / 'app-tour' / 'open.webp').write_bytes(b'build')
    (dist / 'tutorials' / 'media' / 'manifest.json').write_text('{"app-tour/open": {}}')
    pack = tmp_path_factory.mktemp('pack')
    (pack / 'media' / 'place-qubit').mkdir(parents=True)
    (pack / 'media' / 'place-qubit' / 'move.webm').write_bytes(b'pack')
    (pack / 'media' / 'manifest.json').write_text('{"app-tour/open": {}, "place-qubit/move": {}}')
    (pack / 'search-model').mkdir()
    (pack / 'search-model' / 'meta.json').write_text('{}')
    (pack.parent / 'secret.txt').write_text('no')
    app = ws.WebApp(dist=dist, pack=pack)
    # pylint: disable=protected-access
    assert app._file('/tutorials/media/manifest.json') == (dist / 'tutorials/media/manifest.json').resolve()  # none yet
    assert app._file('/tutorials/media/place-qubit/move.webm') is None
    (pack / 'pack.json').write_text('{}')
    assert app._file('/tutorials/media/manifest.json') == (pack / 'media/manifest.json').resolve()
    assert app._file('/tutorials/media/place-qubit/move.webm') == (pack / 'media/place-qubit/move.webm').resolve()
    assert app._file('/tutorials/search-model/meta.json') == (pack / 'search-model/meta.json').resolve()
    # The build's own media stay where the pack has no file; nothing outside either folder is served.
    assert app._file('/tutorials/media/app-tour/open.webp') == (dist / 'tutorials/media/app-tour/open.webp').resolve()
    for path in ('/tutorials/media/../../secret.txt', '/tutorials/media/%2e%2e/%2e%2e/secret.txt', '/tutorials/pack.json'):
        assert app._file(path) is None, path


def test_a_video_can_be_read_in_ranges(dist):
    async def go():
        async with client_for(ws.WebApp(dist=dist)) as c:
            part = await c.get('/clip.webm', headers={'range': 'bytes=10-19'})
            assert part.status_code == 206 and part.content == bytes(range(10, 20))
            assert part.headers['content-range'] == 'bytes 10-19/1024'
            tail = await c.get('/clip.webm', headers={'range': 'bytes=-4'})
            assert tail.content == bytes(range(252, 256))
            assert (await c.get('/clip.webm', headers={'range': 'bytes=2000-'})).status_code == 416
    run(go())


def test_without_a_build_it_says_how_to_make_one(tmp_path):
    async def go():
        async with client_for(ws.WebApp(dist=tmp_path)) as c:
            page = await c.get('/')
            assert page.status_code == 503 and 'npm run build' in page.text
    run(go())


def test_with_the_secret_only_the_opened_browser_gets_in(dist):
    app = ws.WebApp(dist=dist, token=TOKEN)
    cookie = f'{ws.cookie_name(5174)}={ws.browser_key(TOKEN)}'

    async def go():
        async with client_for(app) as c:
            page = await c.get('/', headers={'sec-fetch-dest': 'document'})
            assert page.status_code == 403 and 'Open QuDeS from its launcher' in page.text
            assert (await c.get('/api/health')).status_code == 403
            assert (await c.get('/assets/index-abc123.js')).status_code == 200  # scripts hold no secret
            opened = await c.get(f'{ws.OPEN_PATH}?c={make_code()}')
            assert opened.status_code == 302 and opened.headers['location'] == '/'
            assert ws.browser_key(TOKEN) in opened.headers['set-cookie']
            assert 'HttpOnly' in opened.headers['set-cookie'] and 'SameSite=Strict' in opened.headers['set-cookie']
            assert (await c.get('/', headers={'sec-fetch-dest': 'document', 'cookie': cookie})).status_code == 200
            # a page of another local port carries the cookie but its own origin
            other = await c.get('/api/health', headers={'cookie': cookie, 'origin': 'http://127.0.0.1:5175'})
            assert other.status_code == 403
            # the launcher's local file posts the code with Origin: null
            posted = await c.post(ws.OPEN_PATH, content=f'c={make_code()}', headers={
                'origin': 'null', 'content-type': 'application/x-www-form-urlencoded'})
            assert posted.status_code == 200 and 'location.replace' in posted.text
            assert (await c.get(f'{ws.OPEN_PATH}?c=bad')).status_code == 403
    run(go())


def make_code(ttl: int = 120) -> str:
    import hashlib
    import hmac
    import secrets
    expires = int(time.time() + ttl)
    nonce = secrets.token_urlsafe(12)
    return f'{expires}.{nonce}.' + hmac.new(TOKEN.encode(), f'qudes-open:{expires}.{nonce}'.encode(),
                                            hashlib.sha256).hexdigest()


def test_other_hosts_sites_and_machines_are_refused(dist, monkeypatch):
    monkeypatch.delenv('QUDES_LAN', raising=False)

    async def go():
        app = ws.WebApp(dist=dist)
        async with client_for(app) as c:
            assert (await c.get('/', headers={'host': 'evil.example:5174'})).status_code == 403
            assert (await c.get('/', headers={'origin': 'https://evil.example'})).status_code == 403
        remote = httpx.AsyncClient(transport=httpx.ASGITransport(app=app, client=('192.168.1.9', 50000)),
                                   base_url='http://127.0.0.1:5174')
        async with remote as c:
            assert (await c.get('/')).status_code == 403
    run(go())


# -- the proxy, against real servers ------------------------------------------------------------------------------------
def free_port() -> int:
    with socket.socket() as s:
        s.bind(('127.0.0.1', 0))
        return s.getsockname()[1]


class Served:
    def __init__(self, app, port):
        options = ws.SERVER_OPTIONS if isinstance(app, ws.WebApp) else {'log_level': 'warning'}
        self.server = uvicorn.Server(uvicorn.Config(app, host='127.0.0.1', port=port, lifespan='off', **options))
        self.thread = threading.Thread(target=self.server.run, daemon=True)

    def __enter__(self):
        self.thread.start()
        t0 = time.time()
        while not self.server.started:
            assert time.time() - t0 < 15, 'the test server did not start'
            time.sleep(0.02)
        return self

    def __exit__(self, *exc):
        self.server.should_exit = True
        self.thread.join(10)


ENDLESS_STOPPED = threading.Event()


def upstream_app(name: str) -> FastAPI:
    app = FastAPI()

    @app.api_route('/api/{rest:path}', methods=['GET', 'POST'])
    async def echo(rest: str, request: Request):
        if rest == 'endless':
            async def endless():
                try:
                    while True:
                        yield b'data: tick\n\n'
                        await asyncio.sleep(0.2)
                finally:
                    ENDLESS_STOPPED.set()
            return StreamingResponse(endless(), media_type='text/event-stream')
        if rest == 'events':
            async def events():
                for i in range(3):
                    yield f'data: {i}\n\n'.encode()
                    await asyncio.sleep(0.3)
            return StreamingResponse(events(), media_type='text/event-stream')
        return {'server': name, 'path': '/api/' + rest, 'query': str(request.query_params),
                'token': request.headers.get('x-qudes-token'), 'xff': request.headers.get('x-forwarded-for'),
                'host': request.headers.get('host'), 'body': (await request.body()).decode()}

    @app.websocket('/api/{rest:path}')
    async def socket_(websocket: WebSocket, rest: str):
        if websocket.headers.get('x-qudes-token') != TOKEN:
            await websocket.close(code=4403)
            return
        await websocket.accept(subprotocol=(websocket.scope.get('subprotocols') or [None])[0])
        await websocket.send_text(f'{name} {rest} {websocket.headers.get("origin")}')
        while True:
            message = await websocket.receive()
            if message['type'] == 'websocket.disconnect':
                return
            if message.get('text') == 'bye':
                await websocket.close(code=4001, reason='asked to')
                return
            if message.get('bytes') is not None:
                await websocket.send_bytes(message['bytes'][::-1])
            else:
                await websocket.send_text(message['text'].upper())
    return app


@pytest.fixture
def servers(dist):
    api, hpc, assistant, web = free_port(), free_port(), free_port(), free_port()
    front = ws.WebApp(dist=dist, token=TOKEN, web_port=web, api_port=api, hpc_port=hpc, assistant_port=assistant)
    with Served(upstream_app('api'), api), Served(upstream_app('hpc'), hpc), \
            Served(upstream_app('assistant'), assistant), Served(front, web):
        yield {'web': web, 'api': api, 'cookie': f'{ws.cookie_name(web)}={ws.browser_key(TOKEN)}'}


def test_requests_reach_their_server_with_the_secret_and_the_client_address(servers):
    base = f'http://127.0.0.1:{servers["web"]}'
    with httpx.Client(base_url=base, headers={'cookie': servers['cookie']}) as c:
        main = c.post('/api/design/load?x=1&y=two', content='{"a": 1}',
                      headers={'x-qudes-token': 'forged', 'x-forwarded-for': '127.0.0.5'}).json()
        assert main['server'] == 'api' and main['path'] == '/api/design/load' and main['query'] == 'x=1&y=two'
        assert main['token'] == TOKEN and main['body'] == '{"a": 1}'
        assert main['xff'] == '127.0.0.5, 127.0.0.1' and main['host'] == f'127.0.0.1:{servers["api"]}'
        assert c.get('/api/hpc/jobs').json()['server'] == 'hpc'
        assert c.get('/api/assistant/sessions').json()['server'] == 'assistant'
        assert c.get('/api/health', headers={'cookie': ''}).status_code == 403


def test_an_event_stream_arrives_as_it_is_written(servers):
    base = f'http://127.0.0.1:{servers["web"]}'
    with httpx.Client(base_url=base, headers={'cookie': servers['cookie']}, timeout=10) as c:
        t0 = time.time()
        with c.stream('GET', '/api/events') as r:
            assert r.headers['content-type'].startswith('text/event-stream')
            chunks = r.iter_raw()
            first = next(chunks)
            assert first.startswith(b'data: 0') and time.time() - t0 < 0.5  # before the stream ended (0.9 s)
            rest = b''.join(chunks)
        assert b'data: 2' in first + rest


def test_a_stream_the_browser_closes_ends_at_its_server_too(servers):
    ENDLESS_STOPPED.clear()
    base = f'http://127.0.0.1:{servers["web"]}'
    with httpx.Client(base_url=base, headers={'cookie': servers['cookie']}, timeout=10) as c:
        with c.stream('GET', '/api/endless') as r:
            assert next(r.iter_raw()).startswith(b'data: tick')
    assert ENDLESS_STOPPED.wait(5), 'the server kept streaming to a closed page'


def test_websockets_go_both_ways_and_carry_the_close(servers):
    url = f'ws://127.0.0.1:{servers["web"]}/api/hpc/terminal/s1'
    origin = f'http://127.0.0.1:{servers["web"]}'
    with ws_connect(url, additional_headers={'cookie': servers['cookie']}, origin=origin,
                    subprotocols=['tty'], open_timeout=10) as sock:
        assert sock.subprotocol == 'tty'
        assert sock.recv(5) == f'hpc hpc/terminal/s1 {origin}'
        sock.send('ls')
        assert sock.recv(5) == 'LS'
        sock.send(b'\x01\x02\x03')
        assert sock.recv(5) == b'\x03\x02\x01'
        sock.send('bye')
        with pytest.raises(Exception):
            sock.recv(5)
        assert sock.close_code == 4001 and sock.close_reason == 'asked to'


def test_a_websocket_without_the_cookie_or_from_another_page_is_refused(servers):
    url = f'ws://127.0.0.1:{servers["web"]}/api/hpc/terminal/s1'
    with pytest.raises(InvalidStatus):
        ws_connect(url, open_timeout=10)
    with pytest.raises(InvalidStatus):
        ws_connect(url, additional_headers={'cookie': servers['cookie']}, origin='http://127.0.0.1:1', open_timeout=10)


def test_a_server_that_is_down_gives_a_502(dist):
    web, dead = free_port(), free_port()
    with Served(ws.WebApp(dist=dist, web_port=web, api_port=dead), web):
        r = httpx.get(f'http://127.0.0.1:{web}/api/health')
        assert r.status_code == 502 and str(dead) in r.json()['detail']
