"""/api/schematic/skrf/*, /api/schematic/jc/* and /api/schematic/scq/*: three independent engines, each with its own library,
solving or analyzing, saving and reopening.

A problem in the schematic (bad value, missing port...) is a normal 200 result with ok=false, the message and the
component to highlight; only unusable requests (unreadable files, bad paths) are HTTP errors. A document of one engine is
refused by the others.
"""
import math

import numpy as np
import pytest
import skrf as rf


def comp(cid, type_, **params):
    return {'id': cid, 'type': type_, 'x': 0, 'y': 0, 'rotation': 0, 'mirror': False,
            'params': {k: str(v) for k, v in params.items()}}


def wire(a, b):
    a, b = a.split('.'), b.split('.')
    return {'id': f'{a[0]}{a[1]}_{b[0]}{b[1]}',
            'a': {'component': a[0], 'terminal': a[1]}, 'b': {'component': b[0], 'terminal': b[1]}}


def transmon():
    return {
        'engine': 'skrf', 'name': 'q', 'sweep': {'start': '1', 'stop': '10', 'points': '19', 'scale': 'linear'},
        'components': [comp('P1', 'port'), comp('Cc', 'capacitor', c=5), comp('Cs', 'capacitor', c=80),
                       comp('J1', 'jj', ic=30, cj=2), comp('G', 'ground')],
        'wires': [wire('P1.p', 'Cc.1'), wire('Cc.2', 'J1.1'), wire('Cc.2', 'Cs.1'), wire('J1.2', 'G.g'), wire('Cs.2', 'G.g')],
    }


def jpa_doc(**hb):
    ic = 2.067833848461929e-15 / (2 * math.pi * 1000e-12) * 1e9
    return {
        'engine': 'jc', 'name': 'jpa',
        'components': [comp('P1', 'port'), comp('Cc', 'capacitor', c=100), comp('J1', 'jj', ic=ic, cj=1000), comp('G', 'ground')],
        'wires': [wire('P1.p', 'Cc.1'), wire('Cc.2', 'J1.1'), wire('J1.2', 'G.g')],
        # the package's JPA example: its source Ip = 5.65 nA is a two-sided phasor, a peak current of 11.3 nA
        'hb': {'signal': {'start': '4.74', 'stop': '4.76', 'points': '3'}, 'npump': '20', 'nmod': '10',
               'pumps': [{'freq': '4.75001', 'port': '1', 'power': '-120.97963096'}], **hb},
    }


# ------------------------------------------------------------------ scikit-rf

def test_skrf_catalog_lists_its_library_and_there_is_no_shared_route(client):
    cat = client.get('/api/schematic/skrf/catalog').json()
    types = {c['type'] for c in cat['components']}
    assert cat['engine'] == 'skrf'
    assert {'port', 'ground', 'node', 'resistor', 'capacitor', 'inductor', 'jj', 'squid', 'tline', 'cpw', 'touchstone',
            'series_z', 'capacitor_q', 'attenuator', 'hybrid', 'rect_wg', 'coax'} <= types
    assert 'mutual' not in types and 'hb' not in cat
    assert cat['sweep']['scale'] == 'linear' and [p['key'] for p in cat['substrate']] == ['h', 'eps_r', 't', 'tand']
    assert client.get('/api/schematic/catalog').status_code == 404 and client.post('/api/schematic/solve', json={'doc': {}}).status_code == 404


def test_skrf_solve_returns_s_parameters_and_read_outs(client):
    res = client.post('/api/schematic/skrf/solve', json={'doc': transmon()})
    assert res.status_code == 200, res.text
    body = res.json()
    assert body['ok'] and len(body['freq_ghz']) == 19 and body['ports'] == [{'id': 'P1', 'z0': 50.0}]
    s11 = np.array(body['s_re'][0][0]) + 1j * np.array(body['s_im'][0][0])
    assert np.allclose(abs(s11), 1.0, atol=1e-6)  # a lossless one-port: |S11| = 1 at every frequency
    assert body['derived']['J1'][0]['label'] == 'Lj'


def test_skrf_solves_a_new_element_through_the_api(client):
    d = {'engine': 'skrf', 'sweep': {'start': '5', 'stop': '5', 'points': '1', 'scale': 'linear'},
         'components': [comp('P1', 'port'), comp('A1', 'attenuator', s21=-6, length=0, eps_eff=1), comp('P2', 'port')],
         'wires': [wire('P1.p', 'A1.1'), wire('A1.2', 'P2.p')]}
    body = client.post('/api/schematic/skrf/solve', json={'doc': d}).json()
    assert body['ok'] and math.hypot(body['s_re'][1][0][0], body['s_im'][1][0][0]) == pytest.approx(10 ** (-6 / 20))


def test_skrf_a_schematic_problem_is_a_normal_result_that_names_the_component(client):
    d = transmon()
    d['components'][1]['params']['c'] = 'huge'
    body = client.post('/api/schematic/skrf/solve', json={'doc': d}).json()
    assert body['ok'] is False and 'Cc capacitance' in body['error'] and body['component'] == 'Cc'
    body = client.post('/api/schematic/skrf/solve', json={'doc': {'components': [comp('R1', 'resistor')]}}).json()
    assert body['ok'] is False and 'at least one port' in body['error'] and body['component'] is None
    body = client.post('/api/schematic/skrf/solve', json={'doc': {'components': [comp('R1', 'resistor'), comp('R1', 'resistor')]}}).json()
    assert body['ok'] is False and body['component'] == 'R1'


def test_skrf_refuses_a_josephsoncircuits_document(client):
    body = client.post('/api/schematic/skrf/solve', json={'doc': jpa_doc()}).json()
    assert body['ok'] is False and 'JosephsonCircuits schematic' in body['error']


def test_skrf_modes_of_a_junction(client):
    body = client.post('/api/schematic/skrf/modes', json={'doc': transmon(), 'component': 'J1'}).json()
    assert body['ok'] and len(body['modes']) == 1
    assert 4.5 < body['modes'][0]['f_ghz'] < 6 and body['modes'][0]['anharmonicity_mhz'] < -150
    narrow = client.post('/api/schematic/skrf/modes', json={'doc': transmon(), 'component': 'J1', 'f_start_ghz': 7, 'f_stop_ghz': 9}).json()
    assert narrow['ok'] and narrow['modes'] == [] and narrow['range_ghz'] == [7.0, 9.0]
    bad = client.post('/api/schematic/skrf/modes', json={'doc': transmon(), 'component': 'Cc'}).json()
    assert bad['ok'] is False and bad['component'] == 'Cc'


def test_skrf_harmonic_balance_of_a_junction(client):
    freq = {'start': 5.0, 'stop': 5.6, 'points': 7}
    drive = client.post('/api/schematic/skrf/hb', json={
        'doc': transmon(), 'component': 'J1', 'analysis': 'drive', 'port': 'P1', 'freq': freq, 'direction': 'both',
        'sweep': {'var': 'power', 'start': -160, 'stop': -140, 'points': 3}}).json()
    assert drive['ok'] and drive['analysis'] == 'drive' and set(drive['runs']) == {'up', 'down'}
    assert drive['sweep'] == {'var': 'power', 'values': [-160.0, -150.0, -140.0]}
    assert len(drive['runs']['up']['s_re']) == 3 and len(drive['runs']['up']['s_re'][0][0]) == 7
    assert drive['ports'] == [{'id': 'P1', 'z0': 50.0}] and drive['lj_nh'] == pytest.approx(10.97, rel=1e-3)
    pumped = client.post('/api/schematic/skrf/hb', json={
        'doc': transmon(), 'component': 'J1', 'analysis': 'pumped', 'pump_ghz': 5.3, 'power_dbm': -150, 'freq': freq,
        'sweep': {'var': 'dc', 'start': 0, 'stop': 0.02, 'points': 2}}).json()
    assert pumped['ok'] and abs(pumped['junction']['phi_dc'][0]) < 1e-12 and pumped['junction']['phi_dc'][1] > 0.7
    assert [i['m'] for i in pumped['idlers']] == [-3, -2, -1, 1, 2, 3]
    for body, needle in [({'analysis': 'pumped'}, 'pump frequency'), ({'analysis': 'nope'}, 'Unknown analysis'),
                         ({'component': 'Cc'}, 'not a Josephson')]:
        bad = client.post('/api/schematic/skrf/hb', json={'doc': transmon(), 'component': 'J1', 'freq': freq, 'power_dbm': -150, **body}).json()
        assert bad['ok'] is False and needle in bad['error']


def test_skrf_save_list_and_reopen(client, tmp_path, monkeypatch):
    monkeypatch.setenv('QUDES_SCHEMATIC_DIR', str(tmp_path / 'schem'))
    saved = client.post('/api/schematic/skrf/save', json={'doc': transmon()}).json()
    assert saved['path'].endswith('q.skrf.schematic.json') and saved['doc']['components'][0]['id'] == 'P1' and saved['doc']['engine'] == 'skrf'
    listing = client.get('/api/schematic/skrf/documents').json()
    assert listing['directory'] == str(tmp_path / 'schem')
    assert [d['name'] for d in listing['documents']] == ['q']
    reopened = client.post('/api/schematic/skrf/documents/open', json={'path': saved['path']}).json()
    assert reopened == saved['doc']
    elsewhere = client.post('/api/schematic/skrf/save', json={'doc': transmon(), 'directory': str(tmp_path / 'other')}).json()
    assert (tmp_path / 'other' / 'q.skrf.schematic.json').is_file() and elsewhere['path'] != saved['path']


def test_skrf_save_and_open_refuse_bad_input(client, tmp_path):
    assert client.post('/api/schematic/skrf/save', json={'doc': {'name': 'no good'}}).status_code == 400
    assert client.post('/api/schematic/skrf/save', json={'doc': jpa_doc()}).status_code == 400   # the other engine's document
    assert client.post('/api/schematic/skrf/save', json={'doc': transmon(), 'directory': 'relative/dir'}).status_code == 400
    assert client.post('/api/schematic/skrf/documents/open', json={'path': str(tmp_path / 'nope.skrf.schematic.json')}).status_code == 400
    other = tmp_path / 'x.json'
    other.write_text('{}', encoding='utf-8')
    assert client.post('/api/schematic/skrf/documents/open', json={'path': str(other)}).status_code == 400
    assert client.get('/api/schematic/skrf/documents', params={'directory': 'relative'}).status_code == 400
    assert client.get('/api/schematic/skrf/documents', params={'directory': str(tmp_path / 'empty')}).json()['documents'] == []


def make_touchstone(tmp_path):
    f = rf.Frequency.from_f(np.linspace(1e9, 10e9, 10), unit='hz')
    s = np.zeros((10, 2, 2), dtype=complex)
    s[:, 0, 1] = s[:, 1, 0] = np.exp(-1j * 2 * math.pi * f.f / 3e8 * 0.01)
    rf.Network(frequency=f, s=s, z0=50).write_touchstone(str(tmp_path / 'thru'), write_z0=False)
    return tmp_path / 'thru.s2p'


def test_skrf_touchstone_info_and_block(client, tmp_path):
    path = make_touchstone(tmp_path)
    info = client.post('/api/schematic/skrf/touchstone', json={'path': str(path)}).json()
    assert info['nports'] == 2 and info['name'] == 'thru' and info['f_stop_ghz'] == 10.0
    assert client.post('/api/schematic/skrf/touchstone', json={'path': str(tmp_path / 'nope.s2p')}).status_code == 400
    d = {'engine': 'skrf', 'name': 'blk', 'sweep': {'start': '2', 'stop': '8', 'points': '4', 'scale': 'linear'},
         'components': [comp('P1', 'port'), comp('P2', 'port'), comp('X1', 'touchstone', path=path, nports=2)],
         'wires': [wire('P1.p', 'X1.1'), wire('X1.2', 'P2.p')]}
    body = client.post('/api/schematic/skrf/solve', json={'doc': d}).json()
    assert body['ok'] and abs(body['s_re'][1][0][0] ** 2 + body['s_im'][1][0][0] ** 2 - 1) < 1e-6


def test_skrf_pick_touchstone_dialog(client, monkeypatch, tmp_path):
    from backend.services import file_dialog
    path = make_touchstone(tmp_path)
    monkeypatch.setattr(file_dialog, 'pick_file', lambda *a, **k: str(path))
    assert client.post('/api/schematic/skrf/pick-touchstone', json={}).json()['nports'] == 2
    monkeypatch.setattr(file_dialog, 'pick_file', lambda *a, **k: None)
    assert client.post('/api/schematic/skrf/pick-touchstone', json={}).json() == {'path': None}

    def broken(*a, **k):
        raise RuntimeError('no display')
    monkeypatch.setattr(file_dialog, 'pick_file', broken)
    assert client.post('/api/schematic/skrf/pick-touchstone', json={}).status_code == 500


# ------------------------------------------------------------------ JosephsonCircuits.jl (harmonic balance)

def julia_available():
    from backend.services.schematic.jc import worker
    return worker.status()['available']


def test_jc_catalog_is_its_own_small_library(client):
    cat = client.get('/api/schematic/jc/catalog').json()
    types = {c['type'] for c in cat['components']}
    assert cat['engine'] == 'jc' and cat['hb']['mixing'] == 'four' and 'substrate' not in cat and 'sweep' not in cat
    assert types == {'port', 'ground', 'node', 'resistor', 'capacitor', 'inductor', 'jj', 'squid', 'mutual'}


def test_jc_status_reports_what_is_installed(client):
    body = client.get('/api/schematic/jc/status').json()
    assert set(body) == {'available', 'version', 'note'}
    assert body['available'] == (body['note'] is None) and (body['version'] is None) == (not body['available'])


def test_jc_a_problem_before_julia_is_called_is_a_normal_result_naming_the_part(client):
    d = jpa_doc()
    d['components'].append(comp('K1', 'mutual', l1='Lx', l2='Ly', k=0.1))
    body = client.post('/api/schematic/jc/solve', json={'doc': d}).json()
    if not julia_available():
        assert body['ok'] is False and ('Julia' in body['error'] or 'JosephsonCircuits' in body['error'])
    else:
        assert body['ok'] is False and body['component'] == 'K1' and 'not an inductor' in body['error']


def test_jc_refuses_a_scikit_rf_document_and_a_line(client):
    body = client.post('/api/schematic/jc/solve', json={'doc': transmon()}).json()
    assert body['ok'] is False and 'scikit-rf schematic' in body['error']
    d = jpa_doc()
    d['components'].append(comp('T1', 'tline'))
    body = client.post('/api/schematic/jc/solve', json={'doc': d}).json()
    assert body['ok'] is False and 'unknown type' in body['error']


def test_jc_harmonic_balance_through_the_api(client):
    if not julia_available():
        pytest.skip('JosephsonCircuits.jl is not installed')
    body = client.post('/api/schematic/jc/solve', json={'doc': jpa_doc()}).json()
    assert body['ok'] and body['pumped'] and body['ports'] == [{'id': 'P1', 'z0': 50.0}] and body['engine'] == 'jc'
    gain = [20 * math.log10(math.hypot(a, b)) for a, b in zip(body['s_re'][0][0], body['s_im'][0][0], strict=True)]
    assert max(gain) > 12
    assert body['junction_drive'][0]['id'] == 'J1' and any(c['mode'] == [-2] for c in body['conversion'])


def test_jc_pump_sweep_through_the_api(client):
    if not julia_available():
        pytest.skip('JosephsonCircuits.jl is not installed')
    body = client.post('/api/schematic/jc/pump-sweep',
                       json={'doc': jpa_doc(), 'start_dbm': -135, 'stop_dbm': -115, 'points': 5, 'signal_ghz': 4.75}).json()
    assert body['ok'] and len(body['power_dbm']) == 5 and len(body['s_re'][0][0]) == 5 and len(body['junction_phase']['J1']) == 5
    none = client.post('/api/schematic/jc/pump-sweep',
                       json={'doc': jpa_doc(pumps=[]), 'start_dbm': -135, 'stop_dbm': -115, 'points': 5}).json()
    assert none['ok'] is False and 'Add a pump tone' in none['error']


def test_jc_save_list_and_reopen_its_own_files_only(client, tmp_path, monkeypatch):
    monkeypatch.setenv('QUDES_SCHEMATIC_DIR', str(tmp_path / 'schem'))
    assert client.post('/api/schematic/skrf/save', json={'doc': transmon()}).status_code == 200
    saved = client.post('/api/schematic/jc/save', json={'doc': jpa_doc()}).json()
    assert saved['path'].endswith('jpa.jc.schematic.json') and saved['doc']['engine'] == 'jc' and saved['doc']['hb']['npump'] == '20'
    assert [d['name'] for d in client.get('/api/schematic/jc/documents').json()['documents']] == ['jpa']
    assert [d['name'] for d in client.get('/api/schematic/skrf/documents').json()['documents']] == ['q']
    assert client.post('/api/schematic/jc/documents/open', json={'path': saved['path']}).json() == saved['doc']
    assert client.post('/api/schematic/skrf/documents/open', json={'path': saved['path']}).status_code == 400   # not its file
    assert client.post('/api/schematic/jc/save', json={'doc': transmon()}).status_code == 400                   # not its document
    assert client.post('/api/schematic/jc/save', json={'doc': {'name': 'x'}}).status_code == 400                 # no engine


# ------------------------------------------------------------------ scqubits

def scq_doc(**settings):
    """A transmon and a resonator coupled by g, plus a netlist circuit that is not wired to either."""
    return {
        'engine': 'scq', 'name': 'qr', 'settings': settings or {'diag': 'default'},
        'components': [comp('Q1', 'transmon', EJ=15, EC=0.3, ncut=30, truncated_dim=4), comp('R1', 'oscillator', E_osc=6, truncated_dim=5),
                       comp('g1', 'coupling', g=0.1, op1='n_operator', op2='a_plus_adag')],
        'wires': [wire('g1.1', 'Q1.l'), wire('g1.2', 'R1.l')],
    }


def scq_post(client, name, doc, target=None, **options):
    return client.post(f'/api/schematic/scq/{name}', json={'doc': doc, 'target': target, 'options': options}).json()


def test_scq_catalog_lists_blocks_parts_channels_and_limits(client):
    cat = client.get('/api/schematic/scq/catalog').json()
    types = {c['type'] for c in cat['components']}
    assert cat['engine'] == 'scq' and {'ground', 'node', 'capacitor', 'inductor', 'jj', 'jj2', 'jjn', 'jjs', 'ml', 'transmon', 'tunable_transmon', 'fluxonium', 'flux_qubit',
                                       'zeropi', 'full_zeropi', 'cos2phi', 'generic_qubit', 'oscillator', 'kerr_oscillator', 'coupling', 'circuit'} <= types
    assert 'port' not in types and 'resistor' not in types and cat['subsystems']['fluxonium']['noise'][-1] == 't1_quasiparticle_tunneling'
    assert cat['channels']['t1_capacitive']['kind'] == 't1' and cat['limits']['evals'] == 200
    transmon_params = {p['key']: p['default'] for c in cat['components'] if c['type'] == 'transmon' for p in c['params']}
    assert transmon_params == {'EJ': '15.0', 'EC': '0.3', 'ng': '0.0', 'ncut': '30', 'truncated_dim': '10'}


def test_scq_about_reports_versions_and_settings(client):
    about = client.get('/api/schematic/scq/about').json()
    assert about['scqubits'].startswith('4.') and about['units'] == 'GHz' and about['settings'] == {'PROGRESSBAR_DISABLED': True, 'NUM_CPUS': 1, 'AUTORUN_SWEEP': False}


def test_scq_unit_conversions(client):
    freq = client.post('/api/schematic/scq/convert', json={'kind': 'frequency', 'value': 5, 'unit': 'GHz'}).json()
    assert freq['ok'] and freq['K'] == pytest.approx(5e9 * 6.62607015e-34 / 1.380649e-23) and freq['period_ns'] == pytest.approx(0.2) and freq['MHz'] == pytest.approx(5000)
    assert client.post('/api/schematic/scq/convert', json={'kind': 'frequency', 'value': 240, 'unit': 'mK'}).json()['ok'] is False
    ec = client.post('/api/schematic/scq/convert', json={'kind': 'capacitance', 'value': 80}).json()
    assert ec['EC_GHz'] == pytest.approx(0.2421, abs=1e-3)
    back = client.post('/api/schematic/scq/convert', json={'kind': 'EC', 'value': ec['EC_GHz']}).json()
    assert back['C_fF'] == pytest.approx(80, rel=1e-9)
    assert client.post('/api/schematic/scq/convert', json={'kind': 'EJ', 'value': -1}).json()['ok'] is False
    assert client.post('/api/schematic/scq/convert', json={'kind': 'banana', 'value': 1}).json()['ok'] is False


def test_scq_describe_spectrum_matrix_and_hamiltonian_of_a_coupled_pair(client):
    d = scq_doc()
    desc = scq_post(client, 'describe', d)
    assert desc['ok'] and desc['composite'] and desc['dim'] == 20 and {p['id'] for p in desc['parameters']} >= {'Q1.EJ', 'R1.E_osc', 'g1.g'}
    spec = scq_post(client, 'spectrum', d, evals=6)
    assert spec['ok'] and spec['kind'] == 'system' and len(spec['evals']) == 6 and spec['levels'][1]['bare'] in ([1, 0], [0, 1])
    alone = scq_post(client, 'spectrum', d, 'Q1', evals=3)
    assert alone['kind'] == 'subsystem' and alone['e01'] == pytest.approx(alone['relative'][1])
    mat = scq_post(client, 'matrix', d, 'Q1', operator='n_operator', evals=3)
    assert mat['ok'] and mat['abs'][0][1] == pytest.approx(mat['abs'][1][0]) and mat['abs'][0][2] == pytest.approx(0, abs=1e-8)
    ham = scq_post(client, 'hamiltonian', d)
    assert ham['ok'] and ham['kind'] == 'system' and ham['interactions'][0]['between'] == ['Q1', 'R1']


def test_scq_wavefunction_sweep_and_coherence(client):
    d = scq_doc()
    wf = scq_post(client, 'wavefunction', d, 'Q1', which=[0, 1])
    assert wf['ok'] and wf['dim'] == 1 and len(wf['states']) == 2 and len(wf['potential']) == len(wf['x'])
    assert scq_post(client, 'potential', d, 'Q1')['ok']
    sw = scq_post(client, 'sweep', d, None, kind='spectrum', params=[{'id': 'g1.g', 'start': 0, 'stop': 0.2, 'points': 5}], evals=6)
    assert sw['ok'] and len(sw['series']) == 6 and len(sw['x']) == 5 and sw['dispersive']
    two = scq_post(client, 'sweep', d, 'Q1', kind='map', params=[{'id': 'Q1.EJ', 'start': 10, 'stop': 20, 'points': 3}, {'id': 'Q1.EC', 'start': 0.2, 'stop': 0.3, 'points': 2}],
                   quantity={'type': 'transition', 'i': 0, 'j': 1})
    assert two['ok'] and np.shape(two['z']) == (2, 3)
    ch = scq_post(client, 'coherence', d, 'Q1', channels=[{'name': 't1_capacitive'}, {'name': 'tphi_1_over_f_cc'}])
    assert ch['ok'] and ch['unit'] == 'ns' and ch['t1_effective'] > 0 and ch['t2_effective'] > 0
    listed = scq_post(client, 'coherence', d, 'Q1', list=True)
    assert listed['ok'] and 't1_capacitive' in listed['channels']
    curve = scq_post(client, 'coherence', d, 'Q1', channels=[{'name': 't1_capacitive'}], params=[{'id': 'Q1.EJ', 'start': 10, 'stop': 20, 'points': 3}])
    assert curve['ok'] and len(curve['series'][0]['y']) == 3


def test_scq_describes_a_coupling_that_is_not_complete_but_refuses_to_analyze_it(client):
    d = scq_doc()
    d['components'][2]['params']['op1'] = ''
    desc = scq_post(client, 'describe', d)
    assert desc['ok'] and desc['warnings'][0]['component'] == 'g1' and desc['couplings'][0]['id'] == 'g1'
    bad = scq_post(client, 'spectrum', d)
    assert bad['ok'] is False and bad['component'] == 'g1' and 'choose the operator on Q1' in bad['error']
    alone = scq_post(client, 'spectrum', d, 'Q1', evals=3)      # one qubit does not use the coupling: it can be analyzed meanwhile
    assert alone['ok'] and alone['kind'] == 'subsystem'
    assert scq_post(client, 'spectrum', d, '__system__')['ok'] is False
    assert scq_post(client, 'coherence', d, 'Q1', channels=[{'name': 't1_capacitive'}])['ok']


def test_scq_a_problem_is_a_normal_result_that_names_the_part(client):
    d = scq_doc()
    d['components'][2]['params']['op2'] = 'sx_operator'
    bad = scq_post(client, 'spectrum', d)
    assert bad['ok'] is False and bad['component'] == 'g1' and 'not an operator of R1' in bad['error']
    d = scq_doc()
    d['components'][0]['params']['EJ'] = '-4'
    bad = scq_post(client, 'describe', d)
    assert bad['ok'] is False and bad['component'] == 'Q1'
    too_many = scq_post(client, 'spectrum', scq_doc(), None, evals=500)
    assert too_many['ok'] is False and 'At most 200' in too_many['error']
    assert scq_post(client, 'sweep', scq_doc(), None, kind='spectrum', params=[])['ok'] is False
    assert scq_post(client, 'sweep', scq_doc(), None, kind='banana', params=[{'id': 'g1.g', 'start': 0, 'stop': 1, 'points': 3}])['ok'] is False
    unreachable = scq_post(client, 'coherence', scq_doc(), None, channels=[{'name': 't1_capacitive'}])
    assert unreachable['ok'] is False and 'one qubit or circuit' in unreachable['error']
    assert scq_post(client, 'spectrum', {'name': 'no engine', 'components': [], 'wires': []})['ok'] is False


def test_scq_refuses_a_document_that_is_not_its_own_and_so_do_the_other_engines(client):
    assert scq_post(client, 'describe', transmon())['ok'] is False and scq_post(client, 'describe', jpa_doc())['ok'] is False
    assert client.post('/api/schematic/skrf/solve', json={'doc': scq_doc()}).json()['ok'] is False
    assert client.post('/api/schematic/jc/solve', json={'doc': scq_doc()}).json()['ok'] is False
    assert client.post('/api/schematic/skrf/save', json={'doc': scq_doc()}).status_code == 400
    assert client.post('/api/schematic/jc/save', json={'doc': scq_doc()}).status_code == 400
    assert client.post('/api/schematic/scq/save', json={'doc': transmon()}).status_code == 400
    assert client.post('/api/schematic/scq/save', json={'doc': jpa_doc()}).status_code == 400


def test_scq_save_list_and_reopen_its_own_files_only(client, tmp_path, monkeypatch):
    monkeypatch.setenv('QUDES_SCHEMATIC_DIR', str(tmp_path / 'schem'))
    assert client.post('/api/schematic/skrf/save', json={'doc': transmon()}).status_code == 200
    assert client.post('/api/schematic/jc/save', json={'doc': jpa_doc()}).status_code == 200
    saved = client.post('/api/schematic/scq/save', json={'doc': scq_doc()}).json()
    assert saved['path'].endswith('qr.scq.schematic.json') and saved['doc']['engine'] == 'scq' and saved['doc']['components'][0]['params']['EJ'] == '15'
    assert [d['name'] for d in client.get('/api/schematic/scq/documents').json()['documents']] == ['qr']
    assert [d['name'] for d in client.get('/api/schematic/skrf/documents').json()['documents']] == ['q']
    assert [d['name'] for d in client.get('/api/schematic/jc/documents').json()['documents']] == ['jpa']
    assert client.post('/api/schematic/scq/documents/open', json={'path': saved['path']}).json() == saved['doc']
    for other in ('skrf', 'jc'):
        assert client.post(f'/api/schematic/{other}/documents/open', json={'path': saved['path']}).status_code == 400
    skrf_file = next(p for p in (tmp_path / 'schem').iterdir() if p.name.endswith('.skrf.schematic.json'))
    assert client.post('/api/schematic/scq/documents/open', json={'path': str(skrf_file)}).status_code == 400
    assert client.get('/api/schematic/scq/documents', params={'directory': 'relative'}).status_code == 400
    assert client.post('/api/schematic/scq/save', json={'doc': scq_doc(), 'directory': 'relative/dir'}).status_code == 400
    reopened = client.post('/api/schematic/scq/documents/open', json={'path': saved['path']}).json()
    assert scq_post(client, 'spectrum', reopened, None, evals=3)['ok']
