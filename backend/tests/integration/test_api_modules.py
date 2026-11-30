"""/api/modules/*: the Modules page's Surface loss (analytic; the Palace job's start / status / cancel with Palace
stubbed out) and Junction admittance (a Touchstone file's ports, its analysis, bad roles) and the Chen meander
route (/api/modules/meander-chen)."""
import time

import numpy as np
import pytest
import skrf as rf

from backend.services.surface_loss import palace_xsec


def test_surface_loss_analytic(client):
    r = client.post('/api/modules/surface-loss/analytic', json={'opts': {
        'kind': 'cpw', 'width_um': '10', 'gap_um': 6, 'eps_s': 11.45, 'freq_ghz': 5,
        'layers': {'ma': {'thickness_nm': 3, 'eps_r': 10, 'tan_delta': 2e-3}}}})
    assert r.status_code == 200, r.text
    body = r.json()
    assert [i['name'] for i in body['interfaces']] == ['ma', 'ms', 'sa', 'substrate']
    assert body['q_total'] > 0 and body['t1_us'] > 0
    assert len(body['scan']) > 5


def test_surface_loss_analytic_bad_input(client):
    r = client.post('/api/modules/surface-loss/analytic', json={'opts': {'width_um': 10}})
    assert r.status_code == 400
    r = client.post('/api/modules/surface-loss/analytic', json={'opts': {'width_um': 10, 'gap_um': 'x'}})
    assert r.status_code == 400 and 'gap_um' in r.json()['detail']


def test_surface_loss_palace_job(client, monkeypatch):
    def fake_solve(opts, stage):
        stage('Palace')
        return {'interfaces': [], 'q_total': 1e5, 'history': []}
    monkeypatch.setattr(palace_xsec, 'solve', fake_solve)
    r = client.post('/api/modules/surface-loss/palace', json={'opts': {'width_um': 10, 'gap_um': 6, 'metal_um': 0.2}})
    assert r.status_code == 200, r.text
    for _ in range(100):
        s = client.get('/api/modules/surface-loss/palace/status').json()
        if s['state'] != 'running':
            break
        time.sleep(0.02)
    assert s['state'] == 'done' and s['result']['q_total'] == 1e5
    bad = client.post('/api/modules/surface-loss/palace', json={'opts': {'width_um': 10, 'gap_um': 6, 'metal_um': 0}})
    assert bad.status_code == 400
    assert client.post('/api/modules/surface-loss/palace/cancel').json()['state'] == 'done'


def _touchstone(tmp_path):
    f = np.linspace(4e9, 6e9, 801)
    w = 2 * np.pi * f
    y = (1j * w * 80e-15)[:, None, None] * np.ones((1, 1, 1))
    path = tmp_path / 'qubit'
    rf.Network(frequency=rf.Frequency.from_f(f, unit='hz'), y=y, z0=50).write_touchstone(str(path))
    return str(path) + '.s1p'


def test_admittance_info_and_analyze(client, tmp_path):
    path = _touchstone(tmp_path)
    info = client.post('/api/modules/admittance/info', json={'path': path}).json()
    assert info['nports'] == 1 and info['ports'][0]['name'] == 'Port 1'
    r = client.post('/api/modules/admittance/analyze', json={'path': path, 'ports': [{'role': 'junction', 'lj_nh': 12}]})
    assert r.status_code == 200, r.text
    body = r.json()
    (mode,) = body['modes']
    assert abs(mode['f_ghz'] - 1 / (2 * np.pi * np.sqrt(12e-9 * 80e-15)) / 1e9) < 1e-6
    assert mode['kind'] == 'qubit' and mode['alpha_mhz'] < 0
    assert body['curves'][0]['junction'] == 'J1 (port 1)'


def test_admittance_errors(client, tmp_path):
    r = client.post('/api/modules/admittance/info', json={'path': str(tmp_path / 'missing.s2p')})
    assert r.status_code == 400 and 'not found' in r.json()['detail']
    r = client.post('/api/modules/admittance/analyze', json={'path': _touchstone(tmp_path), 'ports': [{'role': 'load'}]})
    assert r.status_code == 400 and 'junction' in r.json()['detail']


def test_meander_chen_gives_the_resonances(client):
    v = 0.404 * 299792458.0
    l1, c1 = 50.0 / v * 1e9, 1 / (50.0 * v) * 1e12  # nH/m, pF/m
    r = client.post('/api/modules/meander-chen', json={'opts': {
        'n': 2, 'd_um': 2500, 's_um': 60, 'r_bend': 0.3, 'end': 'short', 'L1_nh_m': l1, 'C1_pf_m': c1,
        'L_nh_m': [[l1, 0.05 * l1], [0.05 * l1, l1]], 'C_pf_m': [[1.05 * c1, -0.05 * c1], [-0.05 * c1, 1.05 * c1]],
        'f_min_ghz': 1, 'f_max_ghz': 15}})
    assert r.status_code == 200, r.text
    out = r.json()
    assert out['modes_ghz'] and out['length_um'] > 5000
    assert len(out['sweep']['f_ghz']) == len(out['sweep']['abs_z_ohm'])
    bad = client.post('/api/modules/meander-chen', json={'opts': {'n': 2, 'd_um': 2500, 's_um': 60}})
    assert bad.status_code == 400 and 'L1_nh_m' in bad.json()['detail']


@pytest.mark.parametrize('n', ['inf', 'nan', 2.5])
def test_meander_chen_refuses_an_n_that_is_not_a_whole_number(client, n):
    opts = {'n': n, 'd_um': 2500, 's_um': 60, 'L1_nh_m': 400, 'C1_pf_m': 160}
    res = client.post('/api/modules/meander-chen', json={'opts': opts})
    assert res.status_code == 400 and res.json()['detail'] == 'N must be a whole number'
