"""The assistant's reach into the app's own REST API (services/assistant/app_api.py), its view of the open browser tabs, and
the app_tab argument of the browser-side tools (mcp.py).

- app_api_get / app_api_call send the request to the app's own server on this computer with the per-start token, the
  chat's workspace, X-QuDeS-Actor: assistant and, for /api/hpc, the named cluster; /api/hpc and the Palace submit go
  to the HPC server when it runs apart;
- DRC, the assistant's own routes, the cluster login / logout / terminal and native file dialogs are refused before
  anything is sent;
- app_api_routes lists the routes from the servers' OpenAPI documents, without the refused ones;
- list_app_tabs lists the open tabs and marks the chat's own; app_tab sends a browser-side tool to another tab and is
  advertised on every browser-side tool, never on a server tool.
"""
from __future__ import annotations

import asyncio
import io
import json

import pytest

from backend.services.assistant import app_api, bridge, mcp, tools


class _Resp(io.BytesIO):
    def __init__(self, body, status=200, ctype='application/json'):
        super().__init__(body if isinstance(body, bytes) else json.dumps(body).encode())
        self.status, self.headers = status, {'Content-Type': ctype}

    def __enter__(self):
        return self

    def __exit__(self, *a):
        return False


class _Calls(list):
    replies: dict


@pytest.fixture
def sent(monkeypatch):
    calls = _Calls()
    replies = calls.replies = {}

    def urlopen(req, timeout=None):
        calls.append(req)
        for needle, body in replies.items():
            if needle in req.full_url:
                return _Resp(body)
        return _Resp({'ok': True})

    monkeypatch.setattr(app_api.urllib.request, 'urlopen', urlopen)
    monkeypatch.setenv('ANSYS_SIM_WEB_PORT', '8767')
    monkeypatch.setenv('QUDES_TOKEN', 'tok')
    monkeypatch.delenv('ANSYS_SIM_HPC_PORT', raising=False)
    return calls


@pytest.mark.parametrize('path', ['/api/drc/rules', '/api/drc/check/design', '/api/gds4fab/drc-history', '/api/assistant/sessions',
                                  '/mcp', '/api/hpc/connect', '/api/hpc/terminal', '/api/hpc/disconnect', '/api/hpc/pick-aedt',
                                  '/api/design/pick-file'])
def test_refused_paths_never_leave(sent, path):
    out = tools.run('app_api_get', {'path': path})
    assert out['ok'] is False and 'error' in out and sent == []


def test_a_get_carries_token_workspace_actor_and_cluster(sent):
    out = tools.run('app_api_get', {'path': '/api/tracker/runs', 'query': {'limit': 5}}, {'workspace': 'w2', 'tab': 't1'})
    assert out == {'status': 200, 'body': {'ok': True}}
    req = sent[-1]
    assert req.full_url == 'http://127.0.0.1:8767/api/tracker/runs?limit=5' and req.get_method() == 'GET'
    h = {k.lower(): v for k, v in req.header_items()}
    assert h['x-qudes-token'] == 'tok' and h['x-qudes-workspace'] == 'w2' and h['x-qudes-actor'] == 'assistant'
    tools.run('app_api_get', {'path': 'api/hpc/queue', 'hpc_host': 'gpu.cluster.example'})
    assert {k.lower(): v for k, v in sent[-1].header_items()}['x-qudes-hpc-host'] == 'gpu.cluster.example'
    assert 'error' in tools.run('app_api_get', {'path': '/docs'})  # only /api routes


def test_an_error_status_is_a_tool_error(monkeypatch):
    def urlopen(req, timeout=None):
        raise app_api.urllib.error.HTTPError(req.full_url, 400, 'Bad', {'Content-Type': 'application/json'}, io.BytesIO(b'{"detail": "no design"}'))
    monkeypatch.setattr(app_api.urllib.request, 'urlopen', urlopen)
    assert tools.run('app_api_get', {'path': '/api/sim/x'}) == {'ok': False, 'status': 400, 'body': {'detail': 'no design'}}


def test_a_call_sends_its_body_and_hpc_goes_to_the_hpc_server(sent, monkeypatch):
    monkeypatch.setenv('ANSYS_SIM_HPC_PORT', '8768')
    tools.run('app_api_get', {'path': '/api/hpc/jobs'})
    assert sent[-1].full_url == 'http://127.0.0.1:8768/api/hpc/jobs'
    assert app_api.base_for('/api/palace/submit-bundle') == 'http://127.0.0.1:8768'
    # changes on a cluster have their own tools (hpc_*, palace_submit): never sent from here
    for path in ('/api/hpc/mkdir', '/api/palace/submit-bundle'):
        out = tools.run('app_api_call', {'method': 'POST', 'path': path, 'body': {}, 'summary': 'x'})
        assert out['ok'] is False and sent[-1].full_url.endswith('/api/hpc/jobs')
    tools.run('app_api_call', {'method': 'POST', 'path': '/api/schematic/run', 'body': {'a': 1}, 'summary': 'x'})
    assert json.loads(sent[-1].data) == {'a': 1}
    tools.run('app_api_call', {'method': 'DELETE', 'path': '/api/tracker/runs/r1', 'summary': 'forget a run'})
    assert sent[-1].full_url.startswith('http://127.0.0.1:8767/') and sent[-1].get_method() == 'DELETE'
    assert 'POST /api/x: do it' == tools.get('app_api_call').approval({'method': 'POST', 'path': '/api/x', 'summary': 'do it'})
    assert 'app_api_get' in tools.READ_ONLY and 'app_api_call' not in tools.READ_ONLY


def test_routes_come_from_openapi_without_the_refused_ones(sent):
    sent.replies['/openapi.json'] = {
        'paths': {
            '/api/tracker/runs': {'get': {'summary': 'Runs', 'parameters': [{'name': 'limit'}]}},
            '/api/schematic/run': {'post': {'summary': 'Run a schematic', 'requestBody': {'content': {'application/json': {'schema': {'$ref': '#/components/schemas/RunReq'}}}}}},
            '/api/drc/rules': {'get': {'summary': 'Rules'}},
            '/api/assistant/sessions': {'get': {'summary': 'x'}},
        },
        'components': {'schemas': {'RunReq': {'properties': {'doc': {'type': 'object'}, 'freqs': {'type': 'array'}}}}},
    }
    out = tools.run('app_api_routes', {})
    assert [r['path'] for r in out['routes']] == ['/api/schematic/run', '/api/tracker/runs']
    assert out['routes'][0]['body'] == {'doc': 'object', 'freqs': 'array'} and out['routes'][1]['params'] == ['limit?']
    assert [r['path'] for r in tools.run('app_api_routes', {'filter': 'schem'})['routes']] == ['/api/schematic/run']


def test_open_tabs_and_app_tab(monkeypatch):
    sent_to = []

    async def send_a(msg):
        sent_to.append(('a', msg))

    async def send_b(msg):
        sent_to.append(('b', msg))

    a, b = bridge.Tab('ta', 'main', send_a, page='/design'), bridge.Tab('tb', 'w2', send_b, page='/hpc')
    monkeypatch.setattr(bridge, '_tabs', {'ta': a, 'tb': b})
    listed = tools.run('list_app_tabs', {}, {'tab': 'ta'})
    assert {t['id']: t.get('this_chat', False) for t in listed} == {'ta': True, 'tb': False}

    async def call(args):
        async def answer():
            while not sent_to:
                await asyncio.sleep(0)
            who, msg = sent_to[-1]
            (a if who == 'a' else b).pending[msg['id']].set_result(({'ran_in': who}, False))
        task = asyncio.ensure_future(answer())
        out = await mcp.call_tool('get_app_state', args, 'ta', 'main')
        await task
        return out

    out = asyncio.run(call({'app_tab': 'tb'}))
    assert json.loads(out['content'][0]['text']) == {'ran_in': 'b'} and 'app_tab' not in sent_to[-1][1]['input']
    sent_to.clear()
    assert json.loads(asyncio.run(call({}))['content'][0]['text']) == {'ran_in': 'a'}
    missing = asyncio.run(mcp.call_tool('get_app_state', {'app_tab': 'zz'}, 'ta', 'main'))
    assert missing['isError'] and 'list_app_tabs' in missing['content'][0]['text']

    listed = {t['name']: t for t in tools.mcp_tools()}
    assert 'app_tab' in listed['edit_design']['inputSchema']['properties'] and 'app_tab' in listed['get_sim_settings']['inputSchema']['properties']
    assert 'app_tab' not in listed['results_setup']['inputSchema'].get('properties', {})
    assert 'app_tab' not in tools._EDIT_SCHEMA['properties']  # the shared schema is not changed in place


def test_an_operation_whose_description_is_only_whitespace_keeps_its_summary():
    assert app_api._operation_summary({'summary': 'List runs', 'description': '  \n\t '}) == 'List runs'
    described = app_api._operation_summary({'summary': 'List runs', 'description': '\n Newest first.\n More.'})
    assert described == 'List runs - Newest first.'
