"""The Simulation Tracker (services/tracker, api/tracker.py): every run recorded as unsaved (kept 30 days), saved ones
kept for good under their design - whole (files copied) or their key results only."""
from __future__ import annotations

import json
import time

import pytest
from fastapi import FastAPI, HTTPException
from fastapi.testclient import TestClient
from pydantic import BaseModel

from backend.api import tracker as tracker_api
from backend.services import tracker
from backend.services.tracker import compact, designs, saved, store, track


@pytest.fixture(autouse=True)
def _tracker(tmp_path, monkeypatch):
    monkeypatch.delenv('QUDES_NO_TRACKER', raising=False)
    monkeypatch.setenv('QUDES_TRACKER_DIR', str(tmp_path / 'tracker'))
    monkeypatch.setattr(designs, 'simulate', lambda: None)
    monkeypatch.setattr(store, '_last_prune', time.time())  # no background prune in the tests
    with track._wlock:
        track._watches.clear()
    store._cache.clear()


class Req(BaseModel):
    doc: dict | None = None
    gds: dict | None = None
    opts: dict = {}


def _app(**kw) -> TestClient:
    app = FastAPI()
    app.include_router(tracker_api.router)

    @app.post('/run')
    @tracker.tracked(kw.pop('kind', 'test.run'), 'Test run', kw.pop('category', 'estimate'), **kw)
    def run(req: Req) -> dict:
        if req.opts.get('raise'):
            raise HTTPException(status_code=400, detail='bad input')
        if req.opts.get('fail'):
            return {'ok': False, 'error': 'did not converge'}
        return {'ok': True, 'f01_ghz': 5.123, 'trace': list(range(1000)), 'label': 'Q1',
                'out_dir': req.opts.get('out_dir')}

    return TestClient(app)


def test_a_run_is_recorded_unsaved_with_its_complete_answer_beside_it():
    c = _app()
    assert c.post('/run', json={'opts': {'n': 3}}).json()['ok']
    (row,) = c.get('/api/tracker/runs').json()
    assert row['status'] == 'done' and row['label'] == 'Test run' and row['design']['name'] == tracker.UNASSIGNED
    assert row['headline'][0] == {'key': 'f01_ghz', 'value': 5.123} and row['saved'] == []
    assert row['expires_at'] == pytest.approx(row['started_at'] + 30 * 86400)
    rec = c.get(f"/api/tracker/runs/{row['id']}").json()
    assert rec['outputs']['trace'] == {'_list': 1000, 'head': list(range(8)), 'min': 0, 'max': 999}
    raw = store.read_raw(row['id'])
    assert raw['outputs']['trace'] == list(range(1000)) and raw['inputs']['req']['opts'] == {'n': 3}


def test_failures_are_failed():
    c = _app()
    c.post('/run', json={'opts': {'fail': True}})
    assert c.post('/run', json={'opts': {'raise': True}}).status_code == 400
    rows = c.get('/api/tracker/runs').json()
    assert [(r['status'], r['error']) for r in rows] == [('failed', 'bad input'), ('failed', 'did not converge')]


def test_the_design_comes_from_the_document_or_the_pin():
    c = _app(source='design-doc')
    doc = {'name': 'FlipChip_A', 'tool': 'metal', 'stack': [{'id': 'b', 'name': 'bottom'}, {'id': 't', 'name': 'top'}]}
    c.post('/run', json={'doc': doc})
    (row,) = c.get('/api/tracker/runs').json()
    assert row['design']['name'] == 'FlipChip_A' and row['design']['chips'] == ['bottom', 'top']
    sha = c.get(f"/api/tracker/runs/{row['id']}").json()['snapshots']['doc']
    assert c.get(f'/api/tracker/snapshots/{sha}').json()['value'] == doc
    c2 = _app(source='context')
    c2.post('/run', json={'opts': {'x': 1}})  # no design of its own: the one built last
    c2.post('/api/tracker/pin', json={'name': 'Qubit_A'})
    c2.post('/run', json={'opts': {'x': 2}})  # the pinned one ahead of that
    assert [r['design']['name'] for r in c.get('/api/tracker/runs').json()] == ['Qubit_A', 'FlipChip_A', 'FlipChip_A']
    info = c.get('/api/tracker/designs').json()
    assert info['pinned'] == 'Qubit_A' and info['unsaved'] == 3 and info['run_designs'] == ['FlipChip_A', 'Qubit_A']


def test_a_run_on_a_gds_4_fab_layout_is_recorded_under_the_file_and_cell(tmp_path):
    from backend.services import gdsfab

    path = tmp_path / 'chip_A.gds'
    gdsfab.new('TOP').save(path)
    doc = gdsfab.open_file(path)
    c = _app(source=designs.or_gdsfab('design-doc'))
    c.post('/run', json={'gds': {'doc_id': doc.id, 'cell': 'TOP'}, 'opts': {'x': 1}})
    c.post('/run', json={'doc': {'name': 'FlipChip_A'}})  # the same endpoint, another source
    rows = c.get('/api/tracker/runs').json()
    assert rows[1]['design'] == {'name': 'chip_A', 'chip': None, 'cell': 'TOP', 'file': str(path), 'from': 'gdsfab'}
    assert rows[0]['design']['name'] == 'FlipChip_A' and rows[0]['design']['from'] == 'design-doc'
    assert str(path) in c.get(f"/api/tracker/runs/{rows[1]['id']}").json()['files']
    gdsfab.close(doc.id)


def test_a_chip_script_counts_as_its_stack(tmp_path):
    script = tmp_path / 'FlipChip_A_top.py'
    script.write_text('# qudes-stack: ' + json.dumps({'active': 'top', 'chips': [], 'stack_script': 'FlipChip_A.py'})
                      + '\nprint(1)\n', encoding='utf-8')
    assert designs.from_script(str(script)) == {'name': 'FlipChip_A', 'chip': 'top', 'script': str(script)}
    plain = tmp_path / 'qubit.py'
    plain.write_text('print(1)\n', encoding='utf-8')
    assert designs.from_script(str(plain))['name'] == 'qubit'


def test_a_background_job_is_followed_until_it_ends_and_its_files_noted(monkeypatch, tmp_path):
    out_dir = tmp_path / 'sim'
    out_dir.mkdir()
    slot = {'state': 'running', 'started': 100.0, 'result': None, 'error': None, 'dir': str(out_dir)}
    job = track.Job('fake', poll=lambda started: slot if slot['started'] == started else None,
                    key=lambda out: slot['started'], state=lambda st: {'running': 'running', 'done': 'done'}[st['state']],
                    files=lambda st: [st['dir']])
    monkeypatch.setattr(track, '_ensure_thread', lambda: None)
    c = _app(job=job)
    c.post('/run', json={})
    (row,) = c.get('/api/tracker/runs').json()
    assert row['status'] == 'running' and row['job'] == {'name': 'fake', 'key': 100.0}
    (w,) = track._watches.values()
    track.check(w)
    assert store.read(row['id'])['status'] == 'running'
    slot.update(state='done', result={'freq_ghz': 7.1})
    track.check(w)
    rec = store.read(row['id'])
    assert rec['status'] == 'done' and rec['outputs'] == {'freq_ghz': 7.1} and rec['raw_files'] == [str(out_dir)]
    assert not track._watches


def test_a_run_left_by_an_ended_process_is_interrupted(monkeypatch):
    rec = store.write({'id': store.new_id(), 'kind': 'em.aedt', 'status': 'running', 'started_at': 1.0, 'pid': -5,
                       'design': {'name': 'X'}})
    monkeypatch.setattr(track, '_alive', lambda pid: False)
    (out,) = tracker.records()
    assert out['status'] == 'interrupted' and store.read(rec['id'])['status'] == 'interrupted'


def test_unsaved_runs_go_after_30_days_saved_ones_stay():
    c = _app(source='design-doc')
    c.post('/run', json={'doc': {'name': 'A'}})
    c.post('/run', json={'doc': {'name': 'B'}})
    old, new = sorted(store.all_records(), key=lambda r: r['design']['name'])
    entry = saved.save(old['id'], 'results', 'A')
    store.update(old['id'], started_at=time.time() - 31 * 86400)
    assert store.prune() == 1
    assert [r['id'] for r in store.all_records()] == [new['id']] and store.read_raw(old['id']) is None
    assert saved.get(entry['id'])['design'] == 'A'  # the saved copy does not depend on the unsaved run
    assert (saved.saved_dir() / 'A' / entry['id'] / 'document.json').is_file()


def test_latest_is_the_last_run_of_those_kinds_in_this_tab():
    _app(kind='a.one').post('/run', json={})
    c = _app(kind='a.two')
    c.post('/run', json={})
    assert c.get('/api/tracker/runs/latest?kind=a.one').json()['kind'] == 'a.one'
    assert c.get('/api/tracker/runs/latest?kind=a.one&kind=a.two').json()['kind'] == 'a.two'
    assert c.get('/api/tracker/runs/latest?kind=b.none').json() is None
    store.update(c.get('/api/tracker/runs').json()[0]['id'], workspace='wother')  # a run in a tab kept separate
    assert c.get('/api/tracker/runs/latest?kind=a.two').json() is None


def test_save_results_only_keeps_the_ticked_results_and_result_files(tmp_path):
    out_dir = tmp_path / 'exports'
    out_dir.mkdir()
    (out_dir / 'cpw.s2p').write_text('! touchstone\n', encoding='utf-8')
    (out_dir / 'huge.bin').write_bytes(b'0' * 10)
    c = _app()
    c.post('/run', json={'opts': {'out_dir': str(out_dir)}})
    rid = c.get('/api/tracker/runs').json()[0]['id']
    pre = c.get(f'/api/tracker/runs/{rid}/save-preview').json()
    by = {x['key']: x for x in pre['candidates']}
    assert by['f01_ghz']['default'] and not by['trace']['default'] and by['trace']['preview'] == '1000 values'
    size = sum(f.stat().st_size for f in out_dir.iterdir())
    assert by[f"file:{out_dir / 'cpw.s2p'}"]['default'] and pre['files'] == [
        {'path': str(out_dir), 'folder': True, 'bytes': size}]
    e = c.post(f'/api/tracker/runs/{rid}/save', json={
        'mode': 'results', 'design': 'ChipA/Qubit1', 'title': 'first sweep', 'notes': 'first pass',
        'keys': ['f01_ghz', 'trace', f"file:{out_dir / 'cpw.s2p'}"]}).json()
    for _ in range(50):
        if c.get(f"/api/tracker/saved/{e['id']}").json()['state'] == 'done':
            break
        time.sleep(0.05)
    got = c.get(f"/api/tracker/saved/{e['id']}").json()
    assert got['state'] == 'done' and got['design'] == 'ChipA/Qubit1' and got['mode'] == 'results'
    assert got['result_values'] == {'f01_ghz': 5.123, 'trace': list(range(1000))}
    folder = saved.saved_dir() / 'ChipA_Qubit1' / e['id']
    assert (folder / 'files' / 'cpw.s2p').is_file() and not (folder / 'files' / 'huge.bin').exists()
    assert not (folder / 'run.raw.json.gz').exists()
    assert store.read(rid)['saved'] == [{'id': e['id'], 'mode': 'results', 'design': 'ChipA/Qubit1'}]
    assert [d['name'] for d in c.get('/api/tracker/designs').json()['designs']] == ['ChipA/Qubit1']
    assert c.patch(f"/api/tracker/saved/{e['id']}", json={'notes': 'checked'}).json()['notes'] == 'checked'
    assert c.delete(f"/api/tracker/saved/{e['id']}").status_code == 204
    assert c.get('/api/tracker/saved').json() == [] and not folder.exists()


def test_save_full_copies_every_file_the_run_made(tmp_path):
    proj = tmp_path / 'proj'
    (proj / 'q.aedtresults').mkdir(parents=True)
    (proj / 'q.aedtresults' / 'sol.bin').write_bytes(b'x' * 1000)
    (proj / 'q.aedt').write_bytes(b'aedt')
    c = _app()
    c.post('/run', json={'opts': {'out_dir': str(proj)}})
    rid = c.get('/api/tracker/runs').json()[0]['id']
    assert c.get(f'/api/tracker/runs/{rid}/save-preview').json()['full_bytes'] == 1004
    e = c.post(f'/api/tracker/runs/{rid}/save', json={'mode': 'full', 'design': 'Q'}).json()
    assert e['total_bytes'] == 1004
    for _ in range(50):
        got = c.get(f"/api/tracker/saved/{e['id']}").json()
        if got['state'] != 'copying':
            break
        time.sleep(0.05)
    assert got['state'] == 'done' and got['copied_bytes'] == 1004
    folder = saved.saved_dir() / 'Q' / e['id']
    assert (folder / 'files' / 'proj' / 'q.aedtresults' / 'sol.bin').is_file()
    assert (folder / 'run.raw.json.gz').is_file()
    assert got['result_values'] == {'f01_ghz': 5.123}  # the default ticks


def test_saving_needs_a_design_and_a_mode():
    c = _app()
    c.post('/run', json={})
    rid = c.get('/api/tracker/runs').json()[0]['id']
    assert c.post(f'/api/tracker/runs/{rid}/save', json={'mode': 'some', 'design': 'A'}).status_code == 400
    assert c.post(f'/api/tracker/runs/{rid}/save', json={'mode': 'full', 'design': ' '}).status_code == 400
    assert c.post('/api/tracker/runs/nope/save', json={'mode': 'full', 'design': 'A'}).status_code == 400
    assert c.get('/api/tracker/saved/..%2Fx').status_code in (400, 404)


def test_compact_keeps_numbers_and_drops_bulk():
    out = compact.compact({'a': float('nan'), 's': 'x' * 5000, 'n': [[1, 2]] * 3, 'c': 1 + 2j})
    assert out['a'] == 'nan' and out['s'].endswith('(5000 characters)') and out['n'] == [[1, 2]] * 3
    assert out['c'] == {'re': 1.0, 'im': 2.0}
    ins, snaps = compact.inputs({'req': {'design': {'polys': list(range(10))}, 'run': 'r1', 'x': 1}})
    assert ins['req']['design']['_omitted'] == 'the build geometry' and 'run' not in ins['req'] and not snaps


def test_tracking_off_records_nothing(monkeypatch):
    monkeypatch.setenv('QUDES_NO_TRACKER', '1')
    c = _app()
    assert c.post('/run', json={}).json()['ok']
    assert store.all_records() == []


def test_a_run_keeps_who_started_it():
    """A request with X-QuDeS-Actor: assistant (the sidebar assistant's tools) is the assistant's run; any other, the user's."""
    from backend.main import _WorkspaceMiddleware

    app = FastAPI()
    app.include_router(tracker_api.router)

    @app.post('/run')
    @tracker.tracked('test.run', 'Test run', 'estimate')
    def run(req: Req) -> dict:
        return {'ok': True}

    app.add_middleware(_WorkspaceMiddleware)
    c = TestClient(app)
    c.post('/run', json={}, headers={'X-QuDeS-Actor': 'assistant'})
    c.post('/run', json={}, headers={'X-QuDeS-Actor': 'someone-else'})
    c.post('/run', json={})
    rows = c.get('/api/tracker/runs').json()
    assert sorted(r['actor'] for r in rows) == ['assistant', 'user', 'user']


def test_drc_checks_are_runs_without_the_layout_kept(monkeypatch):
    """Run DRC, Check ground and Check connectivity are Design check runs: who asked, the rule set, the layout's size and
    what was found (rule codes and places). The layout itself is not stored."""
    from backend.api import drc as drc_api
    from backend.main import _WorkspaceMiddleware

    monkeypatch.setattr(drc_api.drc_client, 'check_design', lambda design, ruleset: {
        'markers': [{'rule': 'MET.W.1', 'severity': 'error', 'bbox': [0, 2.4, 0.2, 2.5]}], 'rules': [], 'deck_hash': 'x'})
    monkeypatch.setattr(drc_api.ground_check, 'check_design', lambda design: {
        'markers': [{'rule': 'G.1', 'severity': 'warning', 'bbox': [0, 0, 1e-6, 1e-6], 'tiny': True}], 'rules': []})
    app = FastAPI()
    app.include_router(tracker_api.router)
    app.include_router(drc_api.router)
    app.add_middleware(_WorkspaceMiddleware)
    c = TestClient(app)
    design = {'shapes': [{'component': 'LP1', 'polygons': [[[[0, 0], [1, 0], [1, 1]]]]}, {'component': 'Q1', 'polygons': []}]}
    out = c.post('/api/drc/check/design', json={'design': design, 'ruleset': 'acme2_1'}, headers={'X-QuDeS-Actor': 'assistant'}).json()
    assert out['clean'] is False and out['by_rule'] == {'MET.W.1': 1} and out['markers']
    # a speck at polygon resolution is no finding: the check is clean
    assert c.post('/api/drc/check/design', json={'design': design, 'ruleset': 'ground'}).json()['clean'] is True
    rows = {r['kind']: r for r in c.get('/api/tracker/runs').json()}
    assert rows['check.drc']['category'] == 'check' and rows['check.drc']['actor'] == 'assistant'
    assert rows['check.ground']['actor'] == 'user'
    raw = store.read_raw(rows['check.drc']['id'])
    assert raw['inputs'] == {'ruleset': 'acme2_1', 'layout': {'components': 2, 'shapes': 2}}  # not the layout
    assert raw['outputs']['by_rule'] == {'MET.W.1': 1}


def test_the_headline_numbers_are_result_quantities_not_timings_or_counts():
    outputs = {'elapsed_s': 3.0, 'model': 2, 'level': 1, 'index': 4, 'qubit': {'f01_ghz': 5.1, 'anharm_mhz': -200.0}}
    rows = tracker_api.headline({'outputs': outputs})
    assert [row['key'] for row in rows] == ['qubit.f01_ghz', 'qubit.anharm_mhz']
    assert [row['key'] for row in tracker_api.headline({'outputs': {'elapsed_s': 3.0, 'n': 2}})] == ['elapsed_s', 'n']
