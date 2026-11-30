"""/api/drc: the open QPDK decks that ship with the app and the decks in the DRC vault, checked on a GDS 4 Fab cell or a
built Design-tab layout. The pages only run them: there is no endpoint to change or read a rule, and a check answers
with rule codes and regions only. In-process here: conftest points the DRC service's address at a port nothing listens
on."""
import json
import os
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from backend.main import app
from backend.api import drc as drc_api


@pytest.fixture(autouse=True)
def _fresh_status():
    drc_api._status_cache.clear()  # (the status is kept a few seconds; each test asks with its own setup)
    yield
    drc_api._status_cache.clear()

client = TestClient(app)

RULES = {'name': 'Lab QPDK variant', 'rules': [{'id': 'MET.W.1', 'kind': 'width', 'layer': '1/0', 'value': 2, 'name': 'Metal width'},
                                        {'kind': 'area', 'layer': '1/0', 'value': 1, 'enabled': False}]}


@pytest.fixture
def rules_file(tmp_path, monkeypatch):
    """An empty vault of the test's own: the path of its lab.json."""
    vault = tmp_path / 'vault'
    vault.mkdir()
    monkeypatch.setenv('QUDES_DRC_VAULT', str(vault))
    return vault / 'lab.json'


@pytest.fixture
def lab(rules_file):
    return rules_file


@pytest.fixture
def doc():
    d = client.post('/api/gdsfab/new', json={'name': 'TOP'}).json()
    client.post(f"/api/gdsfab/{d['id']}/op", json={'op': 'draw', 'args': {'cell_name': 'TOP', 'layer_key': '1/0', 'kind': 'box', 'pts': [[0, 0], [100, 1]]}})
    yield d
    client.delete(f"/api/gdsfab/{d['id']}")


DESIGN = {'units': 'mm', 'shapes': [{'layer': 1, 'subtract': False, 'helper': False,
                                      'polygons': [[[[0, 0], [0.1, 0], [0.1, 0.0005], [0, 0.0005], [0, 0]]]]}], 'ground': []}


def test_there_is_no_way_to_edit_the_rules_over_the_api():
    assert client.put('/api/drc/deck', json={'deck': {'rules': []}}).status_code in (404, 405)
    assert client.get('/api/drc/kinds').status_code == 404


def test_rules_summary_names_the_built_in_default_and_never_where_a_vault_deck_is(lab):
    none = client.get('/api/drc/rules').json()
    assert none['name'] == 'QPDK (gdsfactory quantum-rf-pdk)' and none['count'] > 0 and none['builtin'] is True
    assert none['service'] is False and none['locked'] is False
    lab.write_text(json.dumps(RULES))
    got = client.get('/api/drc/rules').json()
    assert got['name'] == none['name'] and got['builtin'] is True  # the default is qpdk, whatever the vault holds
    sets = {s['id']: s for s in client.get('/api/drc/rulesets').json()}
    assert list(sets) == ['qpdk', 'lab']  # the default first
    assert sets['lab']['count'] == 1 and sets['lab']['builtin'] is False  # the switched-off rule is not counted
    assert sets['qpdk']['builtin'] is True
    assert str(lab.parent) not in json.dumps(got) and str(lab.parent) not in json.dumps(sets)


def test_a_vault_deck_of_a_built_in_id_replaces_it(lab):
    lab.with_name('qpdk.json').write_text(json.dumps(RULES))
    qpdk = next(s for s in client.get('/api/drc/rulesets').json() if s['id'] == 'qpdk')
    assert qpdk['label'] == 'Lab QPDK variant' and qpdk['builtin'] is False and qpdk['count'] == 1
    assert client.get('/api/drc/rules').json()['builtin'] is False


def test_without_a_vault_a_check_runs_the_default_qpdk_rules(lab, doc):
    out = client.post('/api/drc/check/doc', json={'doc_id': doc['id'], 'cell': 'TOP'}).json()
    assert out['ruleset'] == 'qpdk' and out['layers'] == ['1/0'] and out['cell'] == 'TOP'
    # the 100 x 1 um strip on 1/0 is thinner than QPDK's 2 um minimum metal width
    assert out['counts'] == {'error': 1, 'warning': 0} and [m['rule'] for m in out['markers']] == ['MET.W.1']


def test_check_a_gds4fab_cell_with_a_vault_deck(lab, doc):
    lab.write_text(json.dumps(RULES))
    out = client.post('/api/drc/check/doc', json={'doc_id': doc['id'], 'cell': 'TOP', 'ruleset': 'lab'}).json()
    assert out['counts']['error'] == 1 and out['markers'][0]['rule'] == 'MET.W.1' and out['cell'] == 'TOP'
    assert out['unit'] == 'um'  # the markers' unit, which the fix list matches by
    assert [(r['id'], r['skipped']) for r in out['rules']] == [('MET.W.1', None), ('r2', 'off')]
    nope = {'doc_id': doc['id'], 'cell': 'NOPE', 'ruleset': 'lab'}
    assert client.post('/api/drc/check/doc', json=nope).status_code == 400
    assert client.post('/api/drc/check/doc', json={**nope, 'doc_id': 'zzz', 'cell': 'TOP'}).status_code == 400


def test_check_a_design(lab):
    lab.write_text(json.dumps(RULES))
    out = client.post('/api/drc/check/design', json={'design': DESIGN, 'ruleset': 'lab'}).json()
    assert out['counts']['error'] == 1 and out['unit'] == 'mm' and out['markers'][0]['bbox'][2] == pytest.approx(0.1)
    assert client.post('/api/drc/check/design', json={'design': {'units': 'parsec'}, 'ruleset': 'lab'}).status_code == 400


def test_a_broken_deck_is_shown_as_the_reason_not_as_a_clean_check(lab, doc):
    lab.write_text('{ nope')
    for call in (lambda: client.post('/api/drc/check/doc', json={'doc_id': doc['id'], 'cell': 'TOP', 'ruleset': 'lab'}),
                 lambda: client.post('/api/drc/check/design', json={'design': DESIGN, 'ruleset': 'lab'})):
        r = call()
        assert r.status_code == 400 and 'cannot be used' in r.json()['detail']
    broken = next(s for s in client.get('/api/drc/rulesets').json() if s['id'] == 'lab')
    assert 'cannot be used' in broken['error']


def _save(tmp_path, ruleset, **extra):
    result = client.post('/api/drc/check/design', json={'design': DESIGN, 'ruleset': ruleset}).json()
    body = {'directory': str(tmp_path), 'name': 'Chip1', 'doc': {'name': 'Chip1', 'instances': []}, 'design': DESIGN,
            'ruleset': ruleset, 'result': result, **extra}
    return result, client.post('/api/drc/save', json=body)


def test_two_saves_in_one_second_get_two_folders_and_an_unsaved_design_is_refused(lab, tmp_path):
    lab.write_text(json.dumps(RULES))
    a = _save(tmp_path, 'lab')[1].json()['folder']
    b = _save(tmp_path, 'lab')[1].json()['folder']
    assert a != b and Path(a).is_dir() and Path(b).is_dir()
    res = client.post('/api/drc/save', json={'directory': None, 'name': 'Chip1', 'doc': {}, 'design': DESIGN, 'result': {}})
    assert res.status_code == 400 and 'Save the design first' in res.json()['detail']


def test_each_check_is_recorded_and_the_fix_list_follows_it_over_the_api(lab, tmp_path):
    lab.write_text(json.dumps(RULES))
    found = client.post('/api/drc/check/design', json={'design': DESIGN, 'ruleset': 'lab'}).json()
    assert found['counts']['error'] == 1
    body = {'directory': str(tmp_path), 'name': 'Chip1', 'ruleset': 'lab'}
    first = client.post('/api/drc/record', json={**body, 'result': found}).json()
    assert first['fix_list']['counts'] == {'total': 1, 'open': 1, 'waived': 0, 'fixed': 0, 'new': 0}
    clean = {**found, 'markers': [], 'counts': {'error': 0, 'warning': 0}}
    again = client.post('/api/drc/record', json={**body, 'result': clean}).json()
    assert again['fix_list']['counts']['fixed'] == 1 and again['id'] != first['id']
    q = {'directory': str(tmp_path), 'name': 'Chip1'}
    assert [r['id'] for r in client.get('/api/drc/history', params=q).json()] == [first['id'], again['id']]
    assert client.get('/api/drc/fixlist', params={**q, 'ruleset': 'lab'}).json()['counts']['fixed'] == 1
    restarted = client.post('/api/drc/fixlist/restart', json=body).json()
    assert restarted['counts']['total'] == 0 and restarted['start']['id'] == again['id']
    saved = client.post('/api/drc/save', json={**body, 'doc': {}, 'design': DESIGN, 'result': clean, 'folder': again['folder']}).json()
    assert saved['folder'] == again['folder'] and len(client.get('/api/drc/history', params=q).json()) == 2
    assert client.post('/api/drc/record', json={**body, 'directory': None, 'result': found}).status_code == 400


def test_a_person_waives_a_finding_over_the_api_and_the_assistant_cannot(lab, tmp_path):
    lab.write_text(json.dumps(RULES))
    found = client.post('/api/drc/check/design', json={'design': DESIGN, 'ruleset': 'lab'}).json()
    body = {'directory': str(tmp_path), 'name': 'Chip1', 'ruleset': 'lab'}
    [item] = client.post('/api/drc/record', json={**body, 'result': found}).json()['fix_list']['items']
    waive = {**body, 'rule': item['rule'], 'bbox': item['bbox'], 'reason': 'test structure, kept on purpose'}
    refused = client.post('/api/drc/fixlist/waive', json=waive, headers={'X-QuDeS-Actor': 'assistant'})
    assert refused.status_code == 400 and 'Only a person' in refused.json()['detail']
    fl = client.post('/api/drc/fixlist/waive', json=waive).json()
    assert fl['counts']['waived'] == 1 and fl['items'][0]['waiver']['reason'] == 'test structure, kept on purpose'
    fl = client.post('/api/drc/fixlist/unwaive', json={**body, 'waiver': fl['waivers'][0]['id']}).json()
    assert fl['counts']['open'] == 1


def test_the_app_checks_through_the_drc_service_when_it_runs(lab, doc, tmp_path, monkeypatch):
    """The service holds the vault (its own here); the app's vault is empty, as if locked, and the answer still comes."""
    import socket
    import subprocess
    import sys
    import time
    import urllib.request

    lab.write_text(json.dumps(RULES))
    with socket.socket() as s:
        s.bind(('127.0.0.1', 0))
        port = s.getsockname()[1]
    env = {**os.environ, 'QUDES_DRC_PORT': str(port), 'QUDES_DRC_VAULT': str(lab.parent), 'QUDES_DRC_WORK': str(tmp_path / 'work')}
    proc = subprocess.Popen([sys.executable, '-m', 'backend.drc_service'], env=env, cwd=Path(__file__).resolve().parents[3])
    try:
        for _ in range(100):
            try:
                urllib.request.urlopen(f'http://127.0.0.1:{port}/health', timeout=1)
                break
            except OSError:
                time.sleep(0.2)
        monkeypatch.setenv('QUDES_DRC_SERVICE', f'http://127.0.0.1:{port}')
        monkeypatch.setenv('QUDES_DRC_VAULT', str(tmp_path / 'not_readable_here'))
        assert [s['id'] for s in client.get('/api/drc/rulesets').json()] == ['qpdk', 'lab']  # this checkout's service lists its built-in deck too
        out = client.post('/api/drc/check/design', json={'design': DESIGN, 'ruleset': 'lab'}).json()
        assert out['counts']['error'] == 1 and set(out['markers'][0]) == {'rule', 'severity', 'poly', 'bbox'}
        assert client.get('/api/drc/rules').json()['service'] is True
        cell = client.post('/api/drc/check/doc', json={'doc_id': doc['id'], 'cell': 'TOP', 'ruleset': 'lab'}).json()
        assert cell['counts']['error'] == 1 and cell['cell'] == 'TOP' and cell['layers'] == ['1/0']
        bad = client.post('/api/drc/check/design', json={'design': DESIGN, 'ruleset': 'nope'})
        assert bad.status_code == 400 and 'Unknown rule set' in bad.json()['detail']
    finally:
        proc.terminate()
        proc.wait(10)


def test_with_the_vault_locked_and_no_service_the_check_says_to_start_it(lab, monkeypatch):
    from backend.services import drc_client

    monkeypatch.setattr(drc_client, 'vault_locked', lambda: True)
    r = client.post('/api/drc/check/design', json={'design': DESIGN, 'ruleset': 'lab'})
    assert r.status_code == 400 and 'DRC service, which is not running' in r.json()['detail']
    assert [s['id'] for s in client.get('/api/drc/rulesets').json()] == ['qpdk']  # the vault's decks are hidden
    built_in = client.post('/api/drc/check/design', json={'design': DESIGN, 'ruleset': 'qpdk'})
    assert built_in.status_code == 200 and built_in.json()['ruleset'] == 'qpdk'  # the public decks need no service


def test_the_status_says_how_the_drc_engine_stands(lab, monkeypatch):
    from backend.services import drc_client
    monkeypatch.setattr(drc_api, 'STATUS_TTL_S', 0)  # (this test changes the setup between asks)

    assert client.get('/api/drc/status').json() == {'state': 'builtin', 'service': False, 'rulesets': ['qpdk'],
                                                    'locked_rulesets': [], 'alert': False, 'vault': None, 'setup': None,
                                                    'outdated': False, 'start_failed': None}  # the open deck alone is not "unprotected rules"
    lab.write_text(json.dumps(RULES))
    out = client.get('/api/drc/status').json()
    assert out['state'] == 'local' and out['alert'] and out['vault'] == str(lab.parent)  # a vault deck readable by anyone running as the user
    monkeypatch.setenv('QUDES_DRC_UNPROTECTED_OK', '1')  # the e2e tests' made-up deck: meant to be readable
    assert client.get('/api/drc/status').json()['alert'] is False
    monkeypatch.delenv('QUDES_DRC_UNPROTECTED_OK')
    monkeypatch.setattr(drc_client, 'vault_locked', lambda: True)
    assert client.get('/api/drc/status').json()['state'] == 'stopped'  # locked for a service that does not run
    assert client.get('/api/drc/status').json()['alert'] is False
    monkeypatch.setattr(drc_client, 'status', lambda: {'service': True, 'url': '', 'locked': True})
    monkeypatch.setattr(drc_client, 'rulesets', lambda: [{'id': 'acme', 'locked': True, 'builtin': False}])
    monkeypatch.setattr(drc_api.drc_service_ctl, 'need_setup', lambda: None)
    assert client.get('/api/drc/status').json() == {'state': 'locked', 'service': True, 'rulesets': ['acme'], 'locked_rulesets': ['acme'],
                                                    'alert': False, 'vault': None, 'setup': None, 'outdated': False,
                                                    'start_failed': None}
    monkeypatch.setattr(drc_client, 'rulesets', lambda: [{'id': 'acme', 'locked': False, 'builtin': False}])
    assert client.get('/api/drc/status').json()['state'] == 'running'
    # the service runs an older copy of the DRC code: said while it runs (not a setup to do: it is up)
    monkeypatch.setattr(drc_api.drc_service_ctl, 'need_setup', lambda: 'update')
    out = client.get('/api/drc/status').json()
    assert out['state'] == 'running' and out['outdated'] is True and out['setup'] is None


def test_the_status_is_kept_a_few_seconds_and_forgotten_on_start(monkeypatch):
    calls = []
    monkeypatch.setattr(drc_api, '_status', lambda: calls.append(1) or {'state': 'none', 'n': len(calls)})
    assert client.get('/api/drc/status').json()['n'] == 1
    assert client.get('/api/drc/status').json()['n'] == 1  # every page's poll shares one answer
    monkeypatch.setattr(drc_api.drc_service_ctl, 'start', lambda: {'ok': True})
    client.post('/api/drc/service/start')
    assert client.get('/api/drc/status').json()['n'] == 2


def test_the_connectivity_check_compares_the_drawn_conductors_with_the_nets():
    """Built in, like Check ground: two pads with pins and nothing joining them are fine; a strip across is a short."""
    sq = lambda x0, y0, x1, y1: [[[[x0, y0], [x1, y0], [x1, y1], [x0, y1], [x0, y0]]]]  # noqa: E731
    pins = {'A': {'component': 'Pad', 'ports': [{'name': 'o', 'x': 0.1, 'y': 0.0, 'angle': 0, 'width': 0.01, 'gap': 0.006}]},
            'B': {'component': 'Pad', 'ports': [{'name': 'o', 'x': 0.2, 'y': 0.0, 'angle': 180, 'width': 0.01, 'gap': 0.006}]}}
    shapes = [{'component': 'A', 'kind': 'poly', 'subtract': False, 'layer': 1, 'polygons': sq(0.0, -0.05, 0.1, 0.05)},
              {'component': 'B', 'kind': 'poly', 'subtract': False, 'layer': 1, 'polygons': sq(0.2, -0.05, 0.3, 0.05)}]
    design = {'units': 'mm', 'shapes': shapes, 'ground': [], 'qudes_netlist': {'instances': pins, 'connections': []}}
    res = client.post('/api/drc/check/design', json={'design': design, 'ruleset': 'connectivity'})
    assert res.status_code == 200 and res.json()['counts'] == {'error': 0, 'warning': 0}
    design['shapes'].append({'component': 'S', 'kind': 'poly', 'subtract': False, 'layer': 1, 'polygons': sq(0.09, -0.01, 0.21, 0.01)})
    body = client.post('/api/drc/check/design', json={'design': design, 'ruleset': 'connectivity'}).json()
    assert body['counts']['error'] == 1 and body['markers'][0]['rule'] == 'C1' and 'through S' in body['markers'][0]['message']
