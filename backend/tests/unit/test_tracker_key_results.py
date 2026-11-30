"""The key results each fast estimate keeps by name and unit in a "results only" save (services/tracker/key_results.py),
read off the answers of the real models where they are quick."""
from __future__ import annotations

import time

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from backend.api import tracker as tracker_api
from backend.services import tracker
from backend.services.tracker import designs, key_results, keys, store


@pytest.fixture(autouse=True)
def _tracker(tmp_path, monkeypatch):
    monkeypatch.delenv('QUDES_NO_TRACKER', raising=False)
    monkeypatch.setenv('QUDES_TRACKER_DIR', str(tmp_path / 'tracker'))
    monkeypatch.setattr(designs, 'simulate', lambda: None)
    monkeypatch.setattr(store, '_last_prune', time.time())
    store._cache.clear()


def _named(kind, out, inputs=None):
    return {c['key']: c for c in keys.candidates(kind, out, [], inputs) if c.get('defined')}


def test_a_kind_without_a_definition_uses_the_generic_rule():
    out = {'modes': [{'f_ghz': 5.0, 'q': 1e5}, {'f_ghz': 7.0, 'q': 2e4}], 'note': 'ok'}
    gen = {c['key']: c['default'] for c in keys.candidates('x.kind', out, [])}
    assert gen == {'modes[0].f_ghz': True, 'modes[0].q': True, 'modes[1].f_ghz': True, 'modes[1].q': True, 'note': False}


def test_every_definition_takes_an_empty_or_odd_answer():
    odd = {'items': [None, 3], 'tune': [], 'interfaces': 'x', 'rounds': [{}], 'best': 5, 'nets': [{}], 'matrix_fF': 1}
    for kind in key_results.DEFINED:
        assert key_results.defined(kind, {}, None) == [], kind
        keys.candidates(kind, odd, [])  # an answer it does not expect: no error


def test_surface_loss_from_the_real_analytic_model():
    from backend.services.surface_loss import analytic

    out = {**analytic.participation('cpw', 10.0, 6.0, 11.45, freq_ghz=5.0), 'scan': analytic.scan('cpw', 10.0, 6.0, 11.45)}
    named = _named('estimate.surface-loss', out)
    assert named['q_total']['value'] == out['q_total'] and named['t1_us']['unit'] == 'µs'
    assert named['c_pF_per_m']['value'] == pytest.approx(out['c_F_per_m'] * 1e12)
    assert [r['name'] for r in named['interfaces']['value']['rows']] == ['ma', 'ms', 'sa', 'substrate']
    assert len(named['scan']['value']['rows']) == len(out['scan']) and all(c['default'] for c in named.values())
    others = [c for c in keys.candidates('estimate.surface-loss', out, []) if not c.get('defined')]
    assert others and not any(c['default'] for c in others)  # the rest is offered, not ticked
    assert not {c['key'] for c in others} & set(named)  # and never twice


def test_transmon_targets_and_coherence_from_the_real_models():
    from backend.services.transmon import coherence, targets

    out = targets.synthesize({'f01_ghz': 5.0, 'alpha_ghz': -0.2, 'squid': True, 'd': 0.3, 'flux': 0.1,
                              'resonators': [{'f_ghz': 7.0, 'g_mhz': 70.0, 'kappa_mhz': 0.5}],
                              'flux_line': {'i_phi0_ma': 2.0}})
    n = _named('estimate.transmon-targets', out)
    assert n['qubit.f01_ghz']['value'] == pytest.approx(5.0) and n['qubit.alpha_mhz']['value'] == pytest.approx(-200.0)
    assert n['c_shunt_ff']['value'] == out['c_shunt_ff'] and len(n['junctions']['value']['rows']) == 2
    assert n['resonators']['value']['rows'][0]['g_mhz'] == pytest.approx(70.0) and 'squid.f_max_ghz' in n
    circ = {'ec_ghz': 0.2, 'ej1_ghz': 12.0, 'ej2_ghz': 6.0, 'flux': 0.1,
            'resonators': [{'name': 'r', 'f_ghz': 7.0, 'g_mhz': 60.0, 'kappa_mhz': 1.0}], 'q_other': 5e6}
    b = {**coherence.budget(circ), 'sweep': coherence.sweep(circ, points=5)}
    c = _named('estimate.coherence', b)
    assert c['t1_us']['value'] == b['t1_us'] and c['t2_echo_us']['value'] == b['t2_echo_us']
    assert {r['name'] for r in c['t1']['value']['rows']} >= {'Purcell: r', 'Quasiparticles'}
    assert len(c['sweep']['value']['rows']) == 5


def test_saving_keeps_the_named_results_with_their_units():
    from backend.services.surface_loss import analytic

    app = FastAPI()
    app.include_router(tracker_api.router)

    @app.post('/run')
    @tracker.tracked('estimate.surface-loss', 'Surface loss (analytic)', 'estimate')
    def run() -> dict:
        return analytic.participation('cpw', 10.0, 6.0, 11.45, freq_ghz=5.0)

    c = TestClient(app)
    out = c.post('/run').json()
    rid = c.get('/api/tracker/runs').json()[0]['id']
    e = c.post(f'/api/tracker/runs/{rid}/save', json={'mode': 'results', 'design': 'A'}).json()
    got = c.get(f"/api/tracker/saved/{e['id']}").json()
    t1 = next(r for r in got['results'] if r['key'] == 't1_us')
    assert t1 == {'key': 't1_us', 'type': 'number', 'preview': f"{out['t1_us']:.6g}", 'label': 'T1 bound', 'unit': 'µs',
                  'defined': True}
    assert got['result_values']['interfaces']['columns'][-1] == 'q'
    assert all(r['defined'] for r in got['results'])  # ticked by default: only the named results
