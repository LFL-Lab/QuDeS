"""The SQuADDS worker's protocol (services/squadds/worker.py) and its host (host.py).

The rules:
- one JSON request per line in, one JSON answer per line out, with the request's id;
- ``ping``, ``load`` and ``query`` are the operations; anything else is refused without stopping the worker;
- a query the database cannot answer as asked (a QueryError, the database missing) is marked ``input`` so the API
  answers 400; any other failure is reported with its type and traceback and the worker carries on;
- the host starts the real worker in the app's environment (every cache in the data folder), reads the database,
  answers queries, reports ``starting`` / ``ready`` / ``stopped``, and turns failures into SquaddsInputError (the
  query) or SquaddsError (the worker).

The protocol is tested with a stand-in library; the host with the real worker on the tiny test database (it imports
SQuADDS: 10-20 s).
"""
from __future__ import annotations

import io
import json

import pytest

from backend.services.squadds import host, worker
from backend.services.squadds.systems import QueryError

from squadds_fixture import write


class FakeLibrary:
    def load(self):
        return {'qubits': 2}

    def query(self, **args):
        if args.get('system') == 'bad':
            raise QueryError('Unknown system')
        if args.get('system') == 'crash':
            raise RuntimeError('numba exploded')
        return {'echo': args}


def run(*requests):
    out = io.StringIO()
    worker.serve(io.StringIO('\n'.join(json.dumps(r) for r in requests) + '\n\n'), out, FakeLibrary())
    return [json.loads(line) for line in out.getvalue().splitlines()]


def test_requests_get_answers_with_their_ids():
    a = run({'id': 1, 'op': 'ping'}, {'id': 2, 'op': 'load'}, {'id': 3, 'op': 'query', 'args': {'system': 'qubit'}})
    assert [x['id'] for x in a] == [1, 2, 3] and all(x['ok'] for x in a)
    assert a[1]['result'] == {'qubits': 2} and a[2]['result'] == {'echo': {'system': 'qubit'}}


def test_failures_are_answers_and_the_worker_carries_on():
    a = run({'id': 1, 'op': 'drop_tables'}, {'id': 2, 'op': 'query', 'args': {'system': 'bad'}},
            {'id': 3, 'op': 'query', 'args': {'system': 'crash'}}, {'id': 4, 'op': 'ping'})
    assert a[0]['ok'] is False and a[0]['input'] is True and 'Unknown op' in a[0]['error']
    assert a[1]['input'] is True and a[1]['error'] == 'Unknown system'
    assert a[2]['input'] is False and a[2]['error'] == 'RuntimeError: numba exploded' and 'Traceback' in a[2]['traceback']
    assert a[3]['ok'] is True


@pytest.fixture
def live(tmp_path, monkeypatch):
    monkeypatch.setenv('QUDES_SQUADDS_DIR', str(tmp_path / 'squadds'))
    write(tmp_path / 'squadds' / 'SQuADDS_DB')
    w = host._Worker()
    yield w, tmp_path / 'squadds'
    w.stop()


def test_the_host_runs_the_real_worker_on_the_database(live):
    w, data = live
    assert w.state()['state'] == 'stopped'
    assert w.call('load') == {'qubits': 4, 'resonators': 3, 'combinations': 6}
    assert w.state()['state'] == 'ready' and w.state()['loaded']['qubits'] == 4
    r = w.call('query', {'system': 'cavity', 'targets': {'cavity_frequency_GHz': 6.2, 'kappa_kHz': 150}, 'num_top': 1})
    assert r['rows'][0]['params']['cavity_frequency_GHz'] == pytest.approx(6.2)
    with pytest.raises(host.SquaddsInputError, match='Unknown system'):
        w.call('query', {'system': 'fluxonium9', 'targets': {}})
    assert w.state()['state'] == 'ready'  # a bad query does not stop it
    log = (data / 'worker.log').read_text(encoding='utf-8')
    assert 'worker started' in log
    assert (data / 'mpl').is_dir() and (data / 'tmp').is_dir()  # its caches are in the data folder
    w.stop()
    assert w.state()['state'] == 'stopped'
