"""services/local_guard.py: only this computer, its own pages and its own host name reach the app's servers."""
from fastapi import FastAPI, WebSocket
from fastapi.testclient import TestClient
from starlette.websockets import WebSocketDisconnect
import pytest

from backend.services import local_guard


def _app():
    app = FastAPI()

    @app.post('/api/x')
    def x():
        return {'ok': True}

    @app.websocket('/api/ws')
    async def ws(sock: WebSocket):
        await sock.accept()
        await sock.send_text('hi')
        await sock.close()

    app.add_middleware(local_guard.LocalGuard)
    return app


@pytest.fixture
def client(monkeypatch):
    monkeypatch.delenv('QUDES_LAN', raising=False)
    monkeypatch.delenv('QUDES_ALLOWED_HOSTS', raising=False)
    return TestClient(_app())


def test_local_requests_pass(client):
    assert client.post('/api/x').status_code == 200  # no Origin: not a browser
    assert client.post('/api/x', headers={'Origin': 'http://localhost:5174'}).status_code == 200
    assert client.post('/api/x', headers={'Origin': 'http://127.0.0.1:5293'}).status_code == 200
    assert client.post('/api/x', headers={'Host': '127.0.0.1:8767'}).status_code == 200


@pytest.mark.parametrize('origin', ['https://evil.example', 'null', 'http://192.168.1.20:5174', 'file://'])
def test_a_page_from_elsewhere_is_refused(client, origin):
    r = client.post('/api/x', headers={'Origin': origin, 'Content-Type': 'text/plain'})
    assert r.status_code == 403
    assert 'cannot use the app' in r.json()['detail']


def test_dns_rebinding_host_is_refused(client):
    assert client.post('/api/x', headers={'Host': 'attacker.example:8767'}).status_code == 403


def test_a_request_forwarded_from_the_network_is_refused(client):
    assert client.post('/api/x', headers={'X-Forwarded-For': '10.0.0.7'}).status_code == 403


def test_websocket_from_another_site_is_closed_before_it_opens(client):
    with client.websocket_connect('/api/ws', headers={'Origin': 'http://localhost:5174'}) as ws:
        assert ws.receive_text() == 'hi'
    with pytest.raises(WebSocketDisconnect) as exc:
        with client.websocket_connect('/api/ws', headers={'Origin': 'https://evil.example'}):
            pass
    assert exc.value.code == 4403


def test_lan_opt_in(monkeypatch):
    monkeypatch.setenv('QUDES_LAN', '1')
    c = TestClient(_app())
    assert c.post('/api/x', headers={'X-Forwarded-For': '10.0.0.7', 'Host': '10.0.0.5:5174',
                                     'Origin': 'http://10.0.0.5:5174'}).status_code == 200
    # a foreign page is still refused on the network
    assert c.post('/api/x', headers={'Host': '10.0.0.5:5174', 'Origin': 'https://evil.example'}).status_code == 403


def test_extra_hosts(monkeypatch):
    monkeypatch.setenv('QUDES_ALLOWED_HOSTS', 'mybox.local')
    c = TestClient(_app())
    assert c.post('/api/x', headers={'Host': 'mybox.local:5174', 'Origin': 'http://mybox.local:5174'}).status_code == 200


def test_the_test_clients_names_are_local_only_in_a_test_run(monkeypatch):
    assert local_guard.local_host_header('testserver') and local_guard.is_loopback('testclient')
    monkeypatch.setattr(local_guard, '_testing', lambda: False)
    assert not local_guard.local_host_header('testserver:80')
    assert not local_guard.is_loopback('testclient')
    assert local_guard.local_host_header('localhost:5174')


def test_with_the_apps_token_set_a_request_must_carry_it(monkeypatch):
    """The launcher sets QUDES_TOKEN at each start; then another account on this computer, or a page from another local
    port, gets nothing without it: HTTP and WebSockets alike."""
    monkeypatch.delenv('QUDES_LAN', raising=False)
    monkeypatch.setenv('QUDES_TOKEN', 'sekret-123')
    c = TestClient(_app())
    assert c.post('/api/x').status_code == 403
    assert 'app token' in c.post('/api/x').json()['detail']
    assert c.post('/api/x', headers={'X-QuDeS-Token': 'wrong'}).status_code == 403
    assert c.post('/api/x', headers={'X-QuDeS-Token': 'sekret-123'}).status_code == 200
    with pytest.raises(WebSocketDisconnect) as exc:
        with c.websocket_connect('/api/ws'):
            pass
    assert exc.value.code == 4403
    with c.websocket_connect('/api/ws', headers={'X-QuDeS-Token': 'sekret-123'}) as ws:
        assert ws.receive_text() == 'hi'


def test_without_a_token_set_none_is_asked_for(monkeypatch):
    monkeypatch.delenv('QUDES_TOKEN', raising=False)
    assert TestClient(_app()).post('/api/x').status_code == 200


def test_the_drc_service_never_asks_for_the_apps_token_and_the_app_never_sends_it(monkeypatch):
    """The DRC service runs under its own account and never gets the token; the app's client must not send it either,
    because until the service starts another program could be listening on its port."""
    import io
    import json as _json

    from backend import drc_service
    from backend.services import drc_client

    monkeypatch.delenv('QUDES_LAN', raising=False)
    monkeypatch.setenv('QUDES_TOKEN', 'sekret-123')
    app = FastAPI()
    app.post('/api/x')(lambda: {'ok': True})
    app.add_middleware(local_guard.LocalGuard, use_token=False)
    c = TestClient(app)
    assert c.post('/api/x').status_code == 200
    assert c.post('/api/x', headers={'Origin': 'http://evil.example'}).status_code == 403  # the other checks stay
    assert any(m.kwargs == {'use_token': False} for m in drc_service.app.user_middleware)

    sent = []

    class Res(io.BytesIO):
        def __enter__(self):
            return self

        def __exit__(self, *a):
            return False
    monkeypatch.setattr(drc_client, '_listening', lambda: True)
    monkeypatch.setattr(drc_client.urllib.request, 'urlopen',
                        lambda req, timeout: sent.append(req) or Res(_json.dumps({'ok': 1}).encode()))
    drc_client._call('GET', '/status')
    assert sent and not any(k.lower() == 'x-qudes-token' for k in sent[0].headers)


CODESPACE = 'urban-space-abc123'
FORWARDED_HOST = f'{CODESPACE}-5174.app.github.dev'


@pytest.fixture
def codespace(monkeypatch):
    monkeypatch.delenv('QUDES_LAN', raising=False)
    monkeypatch.delenv('QUDES_ALLOWED_HOSTS', raising=False)
    monkeypatch.delenv('GITHUB_CODESPACES_PORT_FORWARDING_DOMAIN', raising=False)
    monkeypatch.setenv('QUDES_CODESPACES', '1')
    monkeypatch.setenv('CODESPACE_NAME', CODESPACE)
    return TestClient(_app())


def test_codespace_forwarded_page_and_hops_pass(codespace):
    headers = {'Origin': f'https://{FORWARDED_HOST}', 'Host': '127.0.0.1:8767', 'X-Forwarded-For': '203.0.113.9, 127.0.0.1'}
    assert codespace.post('/api/x', headers=headers).status_code == 200
    # a request made straight to the forwarded name, with no proxy in between
    assert codespace.post('/api/x', headers={'Host': FORWARDED_HOST, 'Origin': f'https://{FORWARDED_HOST}'}).status_code == 200


@pytest.mark.parametrize('origin', [
    'https://other-codespace-5174.app.github.dev',
    f'http://{FORWARDED_HOST}',
    f'https://{CODESPACE}-5174.app.github.dev.evil.example',
    'https://evil.example',
])
def test_codespace_allows_only_its_own_https_names(codespace, origin):
    assert codespace.post('/api/x', headers={'Origin': origin}).status_code == 403


def test_codespace_does_not_accept_another_host_name(codespace):
    assert codespace.post('/api/x', headers={'Host': 'other-codespace-5174.app.github.dev'}).status_code == 403


def test_codespace_names_are_refused_outside_a_codespace(client, monkeypatch):
    monkeypatch.setenv('CODESPACE_NAME', CODESPACE)  # the flag QUDES_CODESPACES is not set
    assert client.post('/api/x', headers={'Origin': f'https://{FORWARDED_HOST}'}).status_code == 403
    assert client.post('/api/x', headers={'X-Forwarded-For': '203.0.113.9'}).status_code == 403


def test_codespace_flag_without_a_name_allows_nothing(client, monkeypatch):
    monkeypatch.setenv('QUDES_CODESPACES', '1')
    monkeypatch.delenv('CODESPACE_NAME', raising=False)
    assert client.post('/api/x', headers={'Origin': f'https://{FORWARDED_HOST}'}).status_code == 403
    assert client.post('/api/x', headers={'X-Forwarded-For': '203.0.113.9'}).status_code == 403


def test_codespace_still_refuses_a_non_loopback_connection(monkeypatch):
    monkeypatch.setenv('QUDES_CODESPACES', '1')
    monkeypatch.setenv('CODESPACE_NAME', CODESPACE)
    scope = {'type': 'http', 'client': ('203.0.113.9', 4000), 'headers': [(b'host', b'127.0.0.1:8767')]}
    assert local_guard.refusal(scope) is not None


def test_in_codespace_needs_both_the_flag_and_a_codespace_name(monkeypatch):
    monkeypatch.setenv('QUDES_CODESPACES', '1')
    monkeypatch.setenv('CODESPACE_NAME', CODESPACE)
    assert local_guard.in_codespace()
    monkeypatch.delenv('CODESPACE_NAME')
    assert not local_guard.in_codespace()
    monkeypatch.setenv('CODESPACE_NAME', CODESPACE)
    monkeypatch.delenv('QUDES_CODESPACES')
    assert not local_guard.in_codespace()


def test_without_a_token_the_servers_warn_once(monkeypatch, capsys):
    monkeypatch.setattr(local_guard, '_warned', False)
    monkeypatch.setenv('QUDES_TOKEN', 'secret')
    assert local_guard.warn_without_token() is False
    monkeypatch.delenv('QUDES_TOKEN')
    assert local_guard.warn_without_token() is True
    assert local_guard.warn_without_token() is False  # once per process
    assert 'without QUDES_TOKEN' in capsys.readouterr().err


def test_the_guard_warns_when_it_asks_for_no_token(monkeypatch, capsys):
    monkeypatch.setattr(local_guard, '_warned', False)
    monkeypatch.delenv('QUDES_TOKEN', raising=False)
    local_guard.LocalGuard(None, use_token=False)  # the DRC service never asks for one: no warning
    assert capsys.readouterr().err == ''
    local_guard.LocalGuard(None)
    assert 'developer mode' in capsys.readouterr().err
