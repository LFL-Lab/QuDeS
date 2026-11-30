"""/api/modules/*: the Modules page routes that open files, pick folders, quantize finished simulations and size a
transmon.

These routes are local-only and do the following:

- Palace availability answers whether Palace can be started on this computer, with the version line or the reason why
  not. It never starts a solve.
- The pickers (a Touchstone file for Junction admittance, a results folder for the quantization modules) show a native
  dialog on the backend's computer. A canceled dialog answers a null path, a dialog that cannot open is a 500 with the
  reason, and a start folder that does not exist is not passed to the dialog.
- Sources: the default folder is the last Simulate build's project folder (null when there was none). A scan lists the
  results of one kind (capacitance, eigenmode or driven) under a folder; an unknown kind or a missing folder is a 400.
- LOM load reads a Q3D export or a Palace electrostatic run. EPR load and analyze read a Palace eigenmode run or an EPR
  file this app wrote. Anything else, a missing path or a malformed file, is a 400.
- EPR from AEDT lists the eigenmode setups of an .aedt file (no AEDT needed), starts the participation read as a
  background AEDT job (one AEDT job at a time: a second one is a 409) and reports the last such job. Its worker is
  replaced here by a small script, so no AEDT is started.
- Transmon synthesize and coherence are fast and answer at once; bad targets or a circuit without EC and EJ are a 400.

Every NaN or infinity in an answer is sent as null, since JSON has neither.
"""
import json
import textwrap
import time

import numpy as np
import pytest
import skrf as rf

from backend.services import file_dialog, platform_caps, sim_jobs
from backend.services.palace import local as palace_local


@pytest.fixture(autouse=True)
def _no_native_dialogs(monkeypatch):
    """A real dialog would wait for a person: every picker here is replaced, and this is the safety net if one is not."""
    monkeypatch.setenv('QUDES_NO_NATIVE_DIALOGS', '1')


def _poll(client, url, done, timeout=10.0):
    t0 = time.time()
    while time.time() - t0 < timeout:
        body = client.get(url).json()
        if done(body):
            return body
        time.sleep(0.02)
    raise AssertionError(f'{url} did not reach the expected state in {timeout} s: {body}')


# ------------------------------------------------------------------ Palace availability

def test_palace_available_reports_the_version_when_palace_can_start(client, monkeypatch):
    monkeypatch.setattr(palace_local, 'available', lambda: (True, 'Palace version: v0.18.1'))
    r = client.get('/api/modules/surface-loss/palace/available')
    assert r.status_code == 200
    assert r.json() == {'ok': True, 'detail': 'Palace version: v0.18.1'}


def test_palace_available_reports_why_not_when_palace_cannot_start(client, monkeypatch):
    monkeypatch.setattr(palace_local, 'available', lambda: (False, 'WSL is not installed'))
    assert client.get('/api/modules/surface-loss/palace/available').json() == {'ok': False,
                                                                              'detail': 'WSL is not installed'}


# ------------------------------------------------------------------ Junction admittance picker

def _touchstone(folder, name='qubit'):
    f = np.linspace(4e9, 6e9, 201)
    y = (1j * 2 * np.pi * f * 80e-15)[:, None, None] * np.ones((1, 1, 1))
    path = folder / name
    rf.Network(frequency=rf.Frequency.from_f(f, unit='hz'), y=y, z0=50).write_touchstone(str(path))
    return str(path) + '.s1p'


def test_admittance_pick_answers_the_picked_files_ports_and_range(client, tmp_path, monkeypatch):
    path = _touchstone(tmp_path)
    seen = {}

    def pick(title, filetypes, start):
        seen.update(title=title, start=start)
        return path
    monkeypatch.setattr(file_dialog, 'pick_file', pick)
    r = client.post('/api/modules/admittance/pick', json={'initial_dir': str(tmp_path)})
    assert r.status_code == 200, r.text
    body = r.json()
    assert body['nports'] == 1 and body['points'] == 201 and body['ports'][0]['name'] == 'Port 1'
    assert body['f_start_ghz'] == pytest.approx(4.0) and body['f_stop_ghz'] == pytest.approx(6.0)
    assert seen == {'title': 'Open a Touchstone file', 'start': str(tmp_path)}


def test_admittance_pick_does_not_pass_a_missing_start_folder_to_the_dialog(client, tmp_path, monkeypatch):
    seen = {}
    monkeypatch.setattr(file_dialog, 'pick_file', lambda title, ft, start: seen.setdefault('start', start))
    client.post('/api/modules/admittance/pick', json={'initial_dir': str(tmp_path / 'gone')})
    client.post('/api/modules/admittance/pick', json={})
    assert seen == {'start': None}


def test_admittance_pick_canceled_answers_a_null_path(client, monkeypatch):
    monkeypatch.setattr(file_dialog, 'pick_file', lambda *a: None)
    r = client.post('/api/modules/admittance/pick', json={})
    assert r.status_code == 200 and r.json() == {'path': None}


def test_admittance_pick_of_an_unreadable_file_is_400(client, tmp_path, monkeypatch):
    bad = tmp_path / 'broken.s2p'
    bad.write_text('this is not a Touchstone file', encoding='utf-8')
    monkeypatch.setattr(file_dialog, 'pick_file', lambda *a: str(bad))
    assert client.post('/api/modules/admittance/pick', json={}).status_code == 400


def test_admittance_pick_is_500_with_the_reason_when_no_dialog_can_open(client):
    r = client.post('/api/modules/admittance/pick', json={})  # the dialogs are off (QUDES_NO_NATIVE_DIALOGS)
    assert r.status_code == 500 and r.json()['detail'].startswith('Could not open a file dialog: ')


# ------------------------------------------------------------------ sources: default folder, folder picker, scan

def test_sources_default_is_null_without_a_build(client, monkeypatch):
    monkeypatch.setattr(sim_jobs, '_current_id', None)
    r = client.get('/api/modules/sources/default')
    assert r.status_code == 200 and r.json() == {'folder': None}


def test_sources_default_is_the_last_builds_project_folder(client, tmp_path, monkeypatch):
    job = {'id': 'b1', 'action': 'build', 'status': 'succeeded', 'started_at': 1.0, 'finished_at': 2.0,
           'paths': {'project_dir': str(tmp_path)}, 'log': [], 'result': None}
    monkeypatch.setattr(sim_jobs, '_jobs', {'b1': job})
    monkeypatch.setattr(sim_jobs, '_current_id', 'b1')
    assert client.get('/api/modules/sources/default').json() == {'folder': str(tmp_path)}


def test_sources_pick_folder_answers_the_picked_folder_or_null(client, tmp_path, monkeypatch):
    seen = []
    answers = iter([str(tmp_path), None])
    monkeypatch.setattr(file_dialog, 'pick_folder', lambda title, start: seen.append(start) or next(answers))
    assert client.post('/api/modules/sources/pick-folder', json={'initial_dir': str(tmp_path)}).json() == {
        'folder': str(tmp_path)}
    assert client.post('/api/modules/sources/pick-folder', json={'initial_dir': str(tmp_path / 'gone')}).json() == {
        'folder': None}
    assert seen == [str(tmp_path), None]


def test_sources_pick_folder_is_500_with_the_reason_when_no_dialog_can_open(client):
    r = client.post('/api/modules/sources/pick-folder', json={})
    assert r.status_code == 500 and r.json()['detail'].startswith('Could not open a folder dialog: ')


def _palace_eigen(folder, p=(-0.99, 0.002)):
    folder.mkdir(parents=True, exist_ok=True)
    (folder / 'results.json').write_text(json.dumps({
        'kind': 'eigenmode', 'modes': [{'index': 1, 'f_ghz': 6.0, 'q': 1e6}, {'index': 2, 'f_ghz': 8.0, 'q': 2e4}],
        'junctions': [{'name': 'jj_J', 'key': 'jj/J', 'lj': '12nH'}], 'participation': {'jj_J': list(p)}}))
    (folder / 'mesh_tags.json').write_text(json.dumps(
        {'junction_jj_J': [3, 2, {'kind': 'junction', 'name': 'jj_J', 'lj': '12nH', 'cj': '2fF'}]}))
    (folder.parent / 'manifest.json').write_text(json.dumps({'name': 'chip', 'kind': 'eigenmode'}))


def test_sources_scan_lists_the_results_of_the_kind_asked(client, tmp_path):
    _palace_eigen(tmp_path / 'eig' / 'results')
    (tmp_path / 'es').mkdir()
    (tmp_path / 'es' / 'results.json').write_text(json.dumps({'nets': ['Q'], 'matrix_F': [[1e-13]]}))
    r = client.post('/api/modules/sources', json={'folder': str(tmp_path), 'kind': 'eigenmode'})
    assert r.status_code == 200, r.text
    body = r.json()
    assert body['folder'] == str(tmp_path) and body['kind'] == 'eigenmode'
    assert [(it['engine'], it['label'], it['modes']) for it in body['items']] == [('palace', 'chip (eig)', 2)]
    caps = client.post('/api/modules/sources', json={'folder': str(tmp_path), 'kind': 'capacitance'}).json()
    assert [it['label'] for it in caps['items']] == ['es']
    assert client.post('/api/modules/sources', json={'folder': str(tmp_path), 'kind': 'driven'}).json()['items'] == []


def test_sources_scan_of_an_unknown_kind_or_a_missing_folder_is_400(client, tmp_path):
    r = client.post('/api/modules/sources', json={'folder': str(tmp_path), 'kind': 'charge'})
    assert r.status_code == 400 and 'kind is one of' in r.json()['detail']
    r = client.post('/api/modules/sources', json={'folder': str(tmp_path / 'gone'), 'kind': 'driven'})
    assert r.status_code == 400 and 'Not a folder' in r.json()['detail']


def test_sources_scan_without_a_folder_or_kind_is_422(client, tmp_path):
    assert client.post('/api/modules/sources', json={'kind': 'driven'}).status_code == 422
    assert client.post('/api/modules/sources', json={'folder': str(tmp_path)}).status_code == 422


# ------------------------------------------------------------------ LOM load

EXPORT = '''Setup1:LastAdaptive
Problem Type:  C
C Units:fF, G Units:mSie

Capacitance Matrix
\tpad_a\tpad_b\t
pad_a\t7.0E+01\t-1.0E+01
pad_b\t-1.0E+01\t7.0E+01
'''


def test_lom_load_reads_a_q3d_export_with_its_junction_hints(client, tmp_path):
    f = tmp_path / 'Q3D_capacitance.txt'
    f.write_text(EXPORT, encoding='utf-8')
    (tmp_path / 'Q3D_circuit.json').write_text(json.dumps(
        {'junctions': [{'name': 'Q1_jj', 'a': 'pad_a', 'b': 'pad_b', 'lj': '12nH', 'cj': '0fF'}]}), encoding='utf-8')
    r = client.post('/api/modules/lom/load', json={'path': str(f)})
    assert r.status_code == 200, r.text
    body = r.json()
    assert body['engine'] == 'ansys' and body['label'] == 'Q3D_capacitance.txt (Q3D)'
    assert body['nets'] == ['pad_a', 'pad_b'] and body['matrix'] == [[70.0, -10.0], [-10.0, 70.0]]
    assert body['unit'] == 'fF' and body['junctions'][0]['name'] == 'Q1_jj' and body['warnings'] == []


def test_lom_load_reads_a_palace_electrostatic_run_in_ff(client, tmp_path):
    run = tmp_path / 'es'
    run.mkdir()
    (run / 'results.json').write_text(json.dumps({'nets': ['Q', 'R'], 'matrix_F': [[1e-13, -2e-14], [-2e-14, 9e-14]]}))
    body = client.post('/api/modules/lom/load', json={'path': f'"{run}"'}).json()  # quotes from a pasted path are dropped
    assert body['engine'] == 'palace' and body['nets'] == ['Q', 'R'] and body['unit'] == 'fF'
    assert body['matrix'][0][1] == pytest.approx(-20.0) and body['junctions'] == []


def test_lom_load_of_something_that_is_not_a_capacitance_result_is_400(client, tmp_path):
    r = client.post('/api/modules/lom/load', json={'path': str(tmp_path / 'nothing')})
    assert r.status_code == 400 and 'No capacitance result' in r.json()['detail']
    bad = tmp_path / 'x_capacitance.txt'
    bad.write_text('not a matrix', encoding='utf-8')
    r = client.post('/api/modules/lom/load', json={'path': str(bad)})
    assert r.status_code == 400 and 'Capacitance Matrix' in r.json()['detail']
    assert client.post('/api/modules/lom/load', json={}).status_code == 422


# ------------------------------------------------------------------ EPR load and analyze

SAVED_EPR = {'format': 'qudes-epr', 'design': 'HFSS_Eigen', 'setup': 'Setup1', 'project': 'D:/p/chip.aedt',
             'modes': [{'f_ghz': 5.0, 'q': 1e6}, {'f_ghz': 7.0, 'q': 7e3}], 'junctions': [{'name': 'J', 'lj_h': 10e-9}],
             'p': [[0.98], [0.01]], 's': [[1], [-1]],
             'energy': [{'u_e': 1.0, 'u_h': 0.03}, {'u_e': 1.0, 'u_h': 0.99}]}


def _saved_epr(folder, **over):
    path = folder / 'HFSS_Eigen_Setup1_epr.json'
    path.write_text(json.dumps({**SAVED_EPR, **over}), encoding='utf-8')
    return str(path)


def test_epr_load_reads_a_palace_eigenmode_run(client, tmp_path):
    _palace_eigen(tmp_path / 'run' / 'results')
    r = client.post('/api/modules/epr/load', json={'path': str(tmp_path / 'run')})
    assert r.status_code == 200, r.text
    body = r.json()
    assert body['engine'] == 'palace' and body['label'] == 'chip (run) (Palace eigenmode)'
    assert body['p'] == [[0.99], [0.002]] and body['s'] == [[-1.0], [1.0]]
    assert [m['f_ghz'] for m in body['modes']] == [6.0, 8.0]


def test_epr_load_reads_an_epr_file_this_app_wrote_and_sends_nan_as_null(client, tmp_path):
    path = _saved_epr(tmp_path, modes=[{'f_ghz': 5.0, 'q': float('nan')}, {'f_ghz': 7.0, 'q': 7e3}])
    body = client.post('/api/modules/epr/load', json={'path': path}).json()
    assert body['engine'] == 'ansys' and body['label'] == 'HFSS_Eigen / Setup1 (HFSS eigenmode, chip)'
    assert body['design'] == 'HFSS_Eigen' and body['setup'] == 'Setup1' and body['warnings'] == []
    assert body['modes'][0]['q'] is None and body['modes'][1]['q'] == 7e3


@pytest.mark.parametrize('case', ['missing', 'foreign_epr_file', 'driven_run', 'broken_json'])
def test_epr_load_of_anything_but_an_eigenmode_result_is_400(client, tmp_path, case):
    if case == 'missing':
        path, words = tmp_path / 'nothing', 'No eigenmode result'
    elif case == 'foreign_epr_file':
        path, words = tmp_path / 'other_epr.json', 'not an EPR file written by this app'
        path.write_text('{"format": "pyEPR"}', encoding='utf-8')
    elif case == 'driven_run':
        path, words = tmp_path / 'drv', 'not an eigenmode one'
        path.mkdir()
        (path / 'results.json').write_text(json.dumps({'kind': 'driven'}))
    else:
        path, words = tmp_path / 'half', ''
        path.mkdir()
        (path / 'results.json').write_text('{"kind": "eigenm', encoding='utf-8')
    r = client.post('/api/modules/epr/load', json={'path': str(path)})
    assert r.status_code == 400 and words in r.json()['detail']


def test_epr_analyze_quantizes_the_modes_with_renormalization_by_default(client, tmp_path):
    path = _saved_epr(tmp_path)
    r = client.post('/api/modules/epr/analyze', json={'path': path, 'fock': {'nonlinear': 8, 'linear': 4}})
    assert r.status_code == 200, r.text
    body = r.json()
    q, res = body['modes']
    assert q['kind'] == 'qubit' and q['junction'] == 'J' and res['kind'] == 'resonator'
    assert q['alpha_mhz'] < 0 and q['renorm'] is not None and body['renormalized'] is True
    assert res['kappa_mhz'] == pytest.approx(1.0)
    assert body['chi_mhz'][0][1] == body['chi_mhz'][1][0] and body['chi_mhz'][0][1] < 0
    assert body['junctions'][0]['lj_nh'] == pytest.approx(10.0)
    plain = client.post('/api/modules/epr/analyze', json={'path': path, 'renorm': False}).json()
    assert plain['renormalized'] is False and plain['modes'][0]['participation'] == [0.98]


def test_epr_analyze_of_picked_modes_numbers_them_from_one(client, tmp_path):
    body = client.post('/api/modules/epr/analyze', json={'path': _saved_epr(tmp_path), 'modes': [1]}).json()
    assert [m['mode'] for m in body['modes']] == [2]


def test_epr_analyze_rejects_modes_out_of_range_and_a_solve_without_junctions(client, tmp_path):
    path = _saved_epr(tmp_path)
    r = client.post('/api/modules/epr/analyze', json={'path': path, 'modes': [2]})
    assert r.status_code == 400 and 'numbered 1..2' in r.json()['detail']
    r = client.post('/api/modules/epr/analyze', json={'path': path, 'modes': [-1]})
    assert r.status_code == 400
    linear = _saved_epr(tmp_path, junctions=[], p=[[], []], s=[[], []])
    r = client.post('/api/modules/epr/analyze', json={'path': linear})
    assert r.status_code == 400 and 'no junctions' in r.json()['detail']


def test_epr_analyze_of_participations_that_do_not_match_the_modes_is_400(client, tmp_path):
    path = _saved_epr(tmp_path, p=[[0.98]])
    assert client.post('/api/modules/epr/analyze', json={'path': path}).status_code == 400


def test_epr_analyze_of_a_missing_result_is_400_and_bad_modes_are_422(client, tmp_path):
    assert client.post('/api/modules/epr/analyze', json={'path': str(tmp_path / 'gone')}).status_code == 400
    r = client.post('/api/modules/epr/analyze', json={'path': _saved_epr(tmp_path), 'modes': ['first']})
    assert r.status_code == 422


# ------------------------------------------------------------------ EPR from an AEDT project

AEDT = """$begin 'AnsoftProject'
\t$begin 'HFSSModel'
\t\tName='HFSS_Eigen'
\t\tSolutionType='Eigenmode'
\t\t$begin 'AnalysisSetup'
\t\t\t$begin 'SolveSetups'
\t\t\t\t$begin 'Setup1'
\t\t\t\t\tSetupType='HfssEigen'
\t\t\t\t$end 'Setup1'
\t\t\t\t$begin 'Fine Setup'
\t\t\t\t\tSetupType='HfssEigen'
\t\t\t\t$end 'Fine Setup'
\t\t\t$end 'SolveSetups'
\t\t$end 'AnalysisSetup'
\t$end 'HFSSModel'
\t$begin 'HFSSModel'
\t\tName='HFSS_Driven'
\t\tSolutionType='HFSS Modal Network'
\t\t$begin 'AnalysisSetup'
\t\t\t$begin 'SolveSetups'
\t\t\t\t$begin 'Setup1'
\t\t\t\t\tSetupType='HfssDriven'
\t\t\t\t$end 'Setup1'
\t\t\t$end 'SolveSetups'
\t\t$end 'AnalysisSetup'
\t$end 'HFSSModel'
$end 'AnsoftProject'
"""


@pytest.fixture
def aedt_project(tmp_path):
    path = tmp_path / 'chip.aedt'
    path.write_text(AEDT, encoding='utf-8')
    return path


def test_epr_aedt_setups_lists_the_eigenmode_setups_and_the_participations_already_read(client, aedt_project):
    results = aedt_project.parent / 'chip_results'
    results.mkdir()
    (results / 'HFSS_Eigen_Setup1_epr.json').write_text('{}', encoding='utf-8')
    r = client.post('/api/modules/epr/aedt/setups', json={'path': str(aedt_project)})
    assert r.status_code == 200, r.text
    body = r.json()
    assert body['path'] == str(aedt_project) and body['locked'] is False
    assert body['setups'] == [
        {'design': 'HFSS_Eigen', 'setup': 'Setup1', 'saved': str(results / 'HFSS_Eigen_Setup1_epr.json')},
        {'design': 'HFSS_Eigen', 'setup': 'Fine Setup', 'saved': None}]


def test_epr_aedt_setups_says_when_the_project_is_open_in_aedt(client, aedt_project):
    (aedt_project.parent / 'chip.aedt.lock').write_text('', encoding='utf-8')
    assert client.post('/api/modules/epr/aedt/setups', json={'path': str(aedt_project)}).json()['locked'] is True


def test_epr_aedt_setups_of_something_that_is_not_an_aedt_project_is_400(client, tmp_path):
    r = client.post('/api/modules/epr/aedt/setups', json={'path': str(tmp_path / 'gone.aedt')})
    assert r.status_code == 400 and 'Not an .aedt project' in r.json()['detail']
    other = tmp_path / 'chip.txt'
    other.write_text(AEDT, encoding='utf-8')
    assert client.post('/api/modules/epr/aedt/setups', json={'path': str(other)}).status_code == 400


FAKE_EPR_WORKER = '''
import json, sys, time
job = json.load(open(sys.argv[1], encoding='utf-8'))
opts = job['options']
print('reading', opts['design'], opts['setup'], flush=True)
print('second line', flush=True)
if opts['design'] == 'slow':
    time.sleep(30)
json.dump({'ok': opts['design'] != 'fail', 'error': None if opts['design'] != 'fail' else 'no fields saved',
           'path': job['paths']['results_dir']}, open(sys.argv[2], 'w'))
'''


@pytest.fixture
def fake_epr_worker(tmp_path, monkeypatch):
    """The participation read's worker replaced by a small script (no AEDT), with no other AEDT job around."""
    w = tmp_path / 'fake_epr_worker.py'
    w.write_text(textwrap.dedent(FAKE_EPR_WORKER), encoding='utf-8')
    monkeypatch.setattr(sim_jobs, 'WORKER_PATH', w)
    monkeypatch.setattr(sim_jobs, '_jobs', {})
    monkeypatch.setattr(sim_jobs, '_epr_id', None)
    yield
    for job in list(sim_jobs._jobs.values()):
        if job['status'] == 'running':
            sim_jobs.cancel(job['id'])


def _epr_done(client, timeout=20.0):
    return _poll(client, '/api/modules/epr/aedt/job', lambda j: j and j['status'] != 'running', timeout)


def test_epr_aedt_job_is_null_before_any_read(client, fake_epr_worker):
    r = client.get('/api/modules/epr/aedt/job')
    assert r.status_code == 200 and r.json() is None


def test_epr_aedt_run_reads_in_the_background_and_the_job_reports_it(client, aedt_project, fake_epr_worker):
    r = client.post('/api/modules/epr/aedt/run', json={'path': str(aedt_project), 'design': 'HFSS_Eigen',
                                                        'setup': 'Setup1'})
    assert r.status_code == 200, r.text
    started = r.json()
    assert started['status'] == 'running' and started['action'] == 'epr'
    assert started['paths']['results_dir'] == str(aedt_project.parent / 'chip_results')
    done = _epr_done(client)
    assert done['id'] == started['id'] and done['status'] == 'succeeded'
    assert done['log'] == ['reading HFSS_Eigen Setup1', 'second line']
    assert done['result']['path'] == str(aedt_project.parent / 'chip_results')
    assert client.get('/api/modules/epr/aedt/job', params={'since': 1}).json()['log'] == ['second line']


def test_epr_aedt_run_that_fails_reports_the_workers_error(client, aedt_project, fake_epr_worker):
    client.post('/api/modules/epr/aedt/run', json={'path': str(aedt_project), 'design': 'fail', 'setup': 'Setup1'})
    done = _epr_done(client)
    assert done['status'] == 'failed' and done['result']['error'] == 'no fields saved'


def test_epr_aedt_run_while_an_aedt_job_runs_is_409_and_the_read_can_be_canceled(client, aedt_project,
                                                                                   fake_epr_worker):
    first = client.post('/api/modules/epr/aedt/run', json={'path': str(aedt_project), 'design': 'slow',
                                                            'setup': 'Setup1'}).json()
    again = client.post('/api/modules/epr/aedt/run', json={'path': str(aedt_project), 'design': 'HFSS_Eigen',
                                                            'setup': 'Setup1'})
    assert again.status_code == 409 and 'still running' in again.json()['detail']
    assert client.post(f"/api/sim/jobs/{first['id']}/cancel").json()['status'] == 'cancelled'
    done = _epr_done(client)
    assert done['status'] == 'cancelled' and done['result'] is None


def test_epr_aedt_run_of_something_that_is_not_an_aedt_project_is_400(client, tmp_path, fake_epr_worker):
    r = client.post('/api/modules/epr/aedt/run', json={'path': str(tmp_path / 'gone.aedt'), 'design': 'D',
                                                        'setup': 'S'})
    assert r.status_code == 400 and 'Not an .aedt project' in r.json()['detail']
    assert client.get('/api/modules/epr/aedt/job').json() is None


def test_epr_aedt_run_without_design_or_setup_is_422(client, aedt_project, fake_epr_worker):
    assert client.post('/api/modules/epr/aedt/run', json={'path': str(aedt_project), 'setup': 'S'}).status_code == 422
    assert client.post('/api/modules/epr/aedt/run', json={'path': str(aedt_project), 'design': 'D'}).status_code == 422


def test_epr_aedt_run_on_a_computer_without_aedt_is_400(client, aedt_project, fake_epr_worker, monkeypatch):
    monkeypatch.setattr(platform_caps.sys, 'platform', 'darwin')
    r = client.post('/api/modules/epr/aedt/run', json={'path': str(aedt_project), 'design': 'HFSS_Eigen',
                                                        'setup': 'Setup1'})
    assert r.status_code == 400 and 'macOS' in r.json()['detail']


# ------------------------------------------------------------------ transmon synthesize and coherence

def test_transmon_synthesize_answers_the_circuit_for_the_targets(client):
    r = client.post('/api/modules/transmon/synthesize', json={'spec': {
        'f01_ghz': 5.0, 'alpha_ghz': -0.2, 'squid': True, 'd': 0.3, 'flux': 0.1,
        'resonators': [{'name': 'RO', 'f_ghz': 7.0, 'g_mhz': 70.0, 'kappa_mhz': 0.5}],
        'flux_line': {'i_phi0_ma': 2.0}}})
    assert r.status_code == 200, r.text
    body = r.json()
    assert body['qubit']['f01_ghz'] == pytest.approx(5.0, rel=1e-6)
    assert body['qubit']['alpha_ghz'] == pytest.approx(-0.2, rel=1e-6)
    assert len(body['junctions']) == 2 and body['squid']['f_max_ghz'] > 5.0 > body['squid']['f_min_ghz']
    assert body['resonators'][0]['name'] == 'RO' and body['resonators'][0]['t1_purcell_us'] > 0
    assert body['flux_line']['i_phi0_ma'] == pytest.approx(2.0)


def test_transmon_synthesize_skips_resonators_without_a_frequency_or_coupling(client):
    body = client.post('/api/modules/transmon/synthesize', json={'spec': {
        'f01_ghz': 5.0, 'ec_ghz': 0.22, 'resonators': [{'f_ghz': ''}, {'f_ghz': 7.0}]}}).json()
    assert body['resonators'] == [] and len(body['junctions']) == 1 and 'squid' not in body


@pytest.mark.parametrize('spec, words', [
    ({'f01_ghz': 5.0}, 'exactly two'),
    ({'f01_ghz': 5.0, 'alpha_ghz': 0.2}, 'negative'),
    ({'f01_ghz': -5.0, 'ec_ghz': 0.2}, 'must be positive'),
    ({'f01_ghz': 5.0, 'alpha_ghz': -0.2, 'squid': True, 'd': 0.0, 'flux': 0.5}, 'half a flux quantum'),
    ({'f01_ghz': 5.0, 'alpha_ghz': -0.2, 'jc_ua_um2': 0}, 'Jc'),
    ({'f01_ghz': 5.0, 'alpha_ghz': -0.2, 'resonators': [{'f_ghz': 'seven', 'g_mhz': 50}]}, 'f_ghz: not a number'),
    ({'f01_ghz': 'five', 'alpha_ghz': -0.2}, 'f01_ghz: not a number'),
])
def test_transmon_synthesize_of_impossible_or_unreadable_targets_is_400(client, spec, words):
    r = client.post('/api/modules/transmon/synthesize', json={'spec': spec})
    assert r.status_code == 400 and words in r.json()['detail']


def test_transmon_synthesize_without_a_spec_is_422(client):
    assert client.post('/api/modules/transmon/synthesize', json={}).status_code == 422


SQUID_CIRCUIT = {'ec_ghz': 0.2, 'ej1_ghz': 12.0, 'ej2_ghz': 6.0, 'flux': 0.1,
                 'resonators': [{'name': 'r', 'f_ghz': 7.0, 'g_mhz': 60.0, 'kappa_mhz': 1.0}],
                 'flux_line': {'m_ph': 1.0},
                 'participation': {'interfaces': [{'name': 'ms', 'p': 1e-3, 'tan_delta': 1e-3}],
                                   'substrate': [{'p': 0.9}]}}


def test_transmon_coherence_answers_the_budget_and_the_flux_sweep_of_a_squid(client):
    r = client.post('/api/modules/transmon/coherence', json={'circuit': SQUID_CIRCUIT, 'opts': {'x_qp': ''}})
    assert r.status_code == 200, r.text
    body = r.json()
    names = {c['name'] for c in body['t1']}
    assert {'Purcell: r', 'Flux line (M)', 'Dielectric: MS', 'Dielectric: substrate', 'Quasiparticles'} <= names
    assert body['t2_ramsey_us'] <= body['t2_echo_us'] <= body['t2_limit_us']
    assert body['opts']['x_qp'] == 1e-8  # a blank option keeps its default
    assert len(body['sweep']) == 41 and body['sweep'][0]['flux'] == 0.0 and body['sweep'][-1]['flux'] == 0.5


def test_transmon_coherence_without_the_sweep_or_for_one_junction_has_an_empty_sweep(client):
    assert client.post('/api/modules/transmon/coherence', json={'circuit': SQUID_CIRCUIT,
                                                                'sweep': False}).json()['sweep'] == []
    body = client.post('/api/modules/transmon/coherence', json={'circuit': {'c_sum_ff': 90, 'lj1_nh': 10}}).json()
    assert body['sweep'] == [] and body['qubit']['f01_ghz'] > 0


def test_transmon_coherence_of_a_lossless_circuit_sends_infinite_times_as_null(client):
    opts = {'x_qp': 0, 'a_charge_e': 0, 'a_ic': 0}
    body = client.post('/api/modules/transmon/coherence', json={'circuit': {'ec_ghz': 0.2, 'ej1_ghz': 12.0},
                                                                'opts': opts, 'sweep': False}).json()
    assert body['t1'] == [] and body['t1_us'] is None and body['t2_ramsey_us'] is None


@pytest.mark.parametrize('circuit, opts, words', [
    ({'ec_ghz': 0.2}, {}, 'Give EC'),
    ({'ec_ghz': 'x', 'ej1_ghz': 12}, {}, 'ec_ghz: not a number'),
    ({'ec_ghz': 0.2, 'ej1_ghz': 12}, {'x_qp': 'many'}, 'x_qp: not a number'),
    ({'ec_ghz': 0.2, 'ej1_ghz': 12}, {'temperature_mk': 'cold'}, 'temperature_mk: not a number'),
])
def test_transmon_coherence_of_a_circuit_it_cannot_read_is_400(client, circuit, opts, words):
    r = client.post('/api/modules/transmon/coherence', json={'circuit': circuit, 'opts': opts})
    assert r.status_code == 400 and words in r.json()['detail']


def test_transmon_coherence_without_a_circuit_is_422(client):
    assert client.post('/api/modules/transmon/coherence', json={'opts': {}}).status_code == 422
