"""The SQuADDS endpoints (backend/api/squadds.py): how the panel talks to the database and the worker.

The rules:
- /status says whether the database is here (which files, where, how many bytes are missing), how a download is
  going, what state the worker is in, and which systems / targets / metrics the panel offers;
- /download starts the download in the background and /download/cancel stops it; nothing downloads on its own;
- /query refuses a bad query (400, with the reason) before starting anything, answers 409 while the database is not
  downloaded, hands a good one to the worker, and maps the worker's failures: a query it cannot answer -> 400, a crash
  or timeout -> 502;
- /warm starts the worker only when the database is there;
- /to-design adds the chosen design to the document (or applies it to one component) and refuses what cannot be done
  (another tool's document, a component SQuADDS cannot size, an unknown mode) with a 400 and the reason.

The worker and the network are replaced by stand-ins; the real ones are exercised by test_squadds_library.py and
integration/test_squadds_real.py.
"""
from __future__ import annotations

import pytest

from backend.services.squadds import host, store

TARGETS = {'qubit_frequency_GHz': 4, 'anharmonicity_MHz': -200, 'cavity_frequency_GHz': 6.2, 'kappa_kHz': 120, 'g_MHz': 70}
DESIGN = {'qubit': {'cross_length': '200um', 'claw': {'claw_length': '150um', 'connector_location': '90', 'claw_cpw_width': '10um'}},
          'coupler': {'component': 'CoupledLineTee', 'options': {'coupling_length': '200um', 'down_length': '50um'}},
          'resonator': {'total_length': '4000um', 'trace_width': '10um', 'trace_gap': '6um'}, 'Lj_nH': 12.0}


@pytest.fixture
def data(tmp_path, monkeypatch):
    monkeypatch.setenv('QUDES_SQUADDS_DIR', str(tmp_path / 'squadds'))
    return tmp_path / 'squadds'


def downloaded(data):
    folder = data / 'SQuADDS_DB'
    folder.mkdir(parents=True)
    for f in store.FILES:
        (folder / f['name']).write_text('[]', encoding='utf-8')


def test_status_before_anything_is_downloaded(client, data):
    body = client.get('/api/squadds/status').json()
    assert body['downloaded'] is False and body['dataset_dir'] == str(data / 'SQuADDS_DB')
    assert body['download_bytes'] == sum(f['size'] for f in store.FILES)
    assert body['worker']['state'] in ('stopped', 'error')
    assert [s['id'] for s in body['systems']] == ['qubit_cavity', 'qubit', 'cavity']
    assert body['targets']['g_MHz']['unit'] == 'MHz' and 'Euclidean' in body['metrics']


def test_download_and_cancel_go_to_the_downloader(client, data, monkeypatch):
    calls = []
    monkeypatch.setattr(store.downloader, 'start', lambda force=False: calls.append(('start', force)) or {'state': 'running'})
    monkeypatch.setattr(store.downloader, 'cancel', lambda: calls.append(('cancel',)) or {'state': 'running'})
    assert client.post('/api/squadds/download', json={}).json() == {'state': 'running'}
    client.post('/api/squadds/download', json={'force': True})
    client.post('/api/squadds/download/cancel')
    assert calls == [('start', False), ('start', True), ('cancel',)]


def test_a_bad_query_is_refused_before_the_worker_starts(client, data, monkeypatch):
    monkeypatch.setattr(host, 'query', lambda **a: pytest.fail('the worker must not be asked'))
    r = client.post('/api/squadds/query', json={'system': 'qubit', 'targets': {'qubit_frequency_GHz': 4}})
    assert r.status_code == 400 and 'Anharmonicity' in r.json()['detail']


def test_a_query_needs_the_database(client, data, monkeypatch):
    monkeypatch.setattr(host, 'query', lambda **a: pytest.fail('the worker must not be asked'))
    r = client.post('/api/squadds/query', json={'targets': TARGETS})
    assert r.status_code == 409 and 'not downloaded' in r.json()['detail']


def test_a_query_goes_to_the_worker(client, data, monkeypatch):
    downloaded(data)
    seen = {}
    monkeypatch.setattr(host, 'query', lambda **a: seen.update(a) or {'rows': [], 'interpolated': None})
    r = client.post('/api/squadds/query', json={'system': 'qubit_cavity', 'targets': TARGETS, 'num_top': 7, 'metric': 'Manhattan'})
    assert r.status_code == 200 and r.json() == {'rows': [], 'interpolated': None}
    assert seen == {'system': 'qubit_cavity', 'targets': TARGETS, 'num_top': 7, 'metric': 'Manhattan', 'interpolate': True}


@pytest.mark.parametrize('exc, code', [(host.SquaddsInputError('no such target'), 400), (host.SquaddsError('worker died'), 502)])
def test_worker_failures_reach_the_page(client, data, monkeypatch, exc, code):
    downloaded(data)

    def boom(**a):
        raise exc

    monkeypatch.setattr(host, 'query', boom)
    r = client.post('/api/squadds/query', json={'targets': TARGETS})
    assert r.status_code == code and str(exc) in r.json()['detail']


def test_warm_starts_the_worker_only_with_the_database(client, data, monkeypatch):
    started = []
    monkeypatch.setattr(host.worker, 'call', lambda op, args=None, timeout=0: started.append(op))
    client.post('/api/squadds/warm')
    assert started == []
    downloaded(data)
    assert client.post('/api/squadds/warm').json()['state'] == 'starting'
    host.worker._state.update(state='stopped')


def test_to_design_adds_and_applies(client):
    doc = {'tool': 'metal', 'name': 'chip', 'instances': [], 'connections': []}
    added = client.post('/api/squadds/to-design', json={'doc': doc, 'design': DESIGN, 'system': 'qubit_cavity'}).json()
    assert added['added'] == ['Q1', 'CLT1'] and added['doc']['connections'][0]['kind'] == 'route'
    applied = client.post('/api/squadds/to-design', json={'doc': added['doc'], 'design': {**DESIGN, 'qubit': {**DESIGN['qubit'], 'cross_length': '250um'}},
                                                          'mode': 'apply', 'target': 'Q1'}).json()
    assert applied['doc']['instances'][0]['params']['cross_length'] == '250um'


@pytest.mark.parametrize('body, match', [
    ({'doc': {'tool': 'gdswell', 'instances': [], 'connections': []}}, 'Qiskit Metal'),
    ({'mode': 'apply'}, 'Pick the component'),
    ({'mode': 'apply', 'target': 'Nope'}, 'no component'),
    ({'mode': 'replace'}, 'Unknown mode'),
])
def test_to_design_refusals(client, body, match):
    req = {'doc': {'tool': 'metal', 'name': 'chip', 'instances': [], 'connections': []}, 'design': DESIGN, **body}
    r = client.post('/api/squadds/to-design', json=req)
    assert r.status_code == 400 and match in r.json()['detail']
