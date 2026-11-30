"""/api/tracker/saved/{sid}/snapshot/{name}: the design as it was when a saved simulation ran.

Rules:
- a saved simulation keeps the Design tab document (document.json) and, for a script design, the script (script.py) it
  ran on; the route answers {'name', 'text'} with the file's text
- only those two names are snapshots: any other name is a 400, so the route never reads other files of the entry
- an id that is not a saved simulation's form (letters, digits, '-' and '_') is a 400; an unknown id, or a snapshot the
  entry does not have, is a 404
"""
from __future__ import annotations

import json
import time

import pytest

from backend.services.tracker import designs, saved, store, track
from backend.tests.unit.test_tracker import _app


@pytest.fixture(autouse=True)
def _tracker(tmp_path, monkeypatch):
    monkeypatch.delenv('QUDES_NO_TRACKER', raising=False)
    monkeypatch.setenv('QUDES_TRACKER_DIR', str(tmp_path / 'tracker'))
    monkeypatch.setattr(designs, 'simulate', lambda: None)
    monkeypatch.setattr(store, '_last_prune', time.time())  # no background prune in the tests
    with track._wlock:
        track._watches.clear()
    store._cache.clear()


@pytest.fixture
def entry():
    """A run of the Design tab document 'Qubit_A', saved with its results."""
    c = _app(source='design-doc')
    c.post('/run', json={'doc': {'name': 'Qubit_A', 'instances': [{'name': 'Q1'}]}})
    rid = store.all_records()[0]['id']
    return c, saved.save(rid, 'results', 'Qubit_A')


def test_the_document_the_run_used_comes_back_as_text(entry):
    c, e = entry
    r = c.get(f"/api/tracker/saved/{e['id']}/snapshot/document.json")
    assert r.status_code == 200
    body = r.json()
    assert body['name'] == 'document.json'
    assert json.loads(body['text']) == {'name': 'Qubit_A', 'instances': [{'name': 'Q1'}]}


def test_a_snapshot_the_entry_does_not_have_is_404(entry):
    c, e = entry  # a document design: no script was kept
    r = c.get(f"/api/tracker/saved/{e['id']}/snapshot/script.py")
    assert r.status_code == 404


def test_only_the_two_snapshot_names_are_read(entry):
    c, e = entry
    for name in ('entry.json', 'run.raw.json.gz', 'notes.txt'):
        r = c.get(f"/api/tracker/saved/{e['id']}/snapshot/{name}")
        assert r.status_code == 400 and 'No such file' in r.json()['detail']


def test_bad_and_unknown_ids(entry):
    c, _ = entry
    assert c.get('/api/tracker/saved/nope/snapshot/document.json').status_code == 404
    r = c.get('/api/tracker/saved/a.b/snapshot/document.json')
    assert r.status_code == 400 and 'Not a saved simulation id' in r.json()['detail']
