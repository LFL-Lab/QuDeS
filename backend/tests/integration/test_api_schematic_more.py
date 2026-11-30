"""/api/schematic/* - answers test_api_schematic.py does not reach (api/schematic.py, api/schematic_scq.py).

- Saving a document that cannot be written is HTTP 500 "Could not write the file: ..." (a bad document is 400).
- Picking a Touchstone file that cannot be read is HTTP 400 with the reason; no file dialog available is 500.
- scqubits analyses never fail with a 500: a problem in the sheet is ok=false naming the part, running out of memory is
  ok=false with advice, and anything scqubits or SciPy raise is ok=false "scqubits could not do this: <type>: ...".
- POST /scq/sweep runs the sweep kind asked for: spectrum (default), map, matelem, dispersion or transitions; any other
  kind, or no parameter, is ok=false.
"""
import pytest

from backend.api import schematic_scq
from backend.services import file_dialog
from backend.services.schematic import files
from backend.services.schematic.scq import sweep


def comp(cid, type_, **params):
    return {'id': cid, 'type': type_, 'x': 0, 'y': 0, 'rotation': 0, 'mirror': False,
            'params': {k: str(v) for k, v in params.items()}}


def wire(a, b):
    a, b = a.split('.'), b.split('.')
    return {'id': f'{a[0]}{a[1]}_{b[0]}{b[1]}',
            'a': {'component': a[0], 'terminal': a[1]}, 'b': {'component': b[0], 'terminal': b[1]}}


def scq_doc():
    return {'engine': 'scq', 'name': 'qr', 'settings': {'diag': 'default'},
            'components': [comp('Q1', 'tunable_transmon', EJmax=20, EC=0.3, d=0.1, ncut=15, truncated_dim=3),
                           comp('R1', 'oscillator', E_osc=6, truncated_dim=3),
                           comp('g1', 'coupling', g=0.05, op1='n_operator', op2='a_plus_adag')],
            'wires': [wire('g1.1', 'Q1.l'), wire('g1.2', 'R1.l')]}


def ax(pid, start, stop, points):
    return {'id': pid, 'start': start, 'stop': stop, 'points': points}


def post_sweep(client, target=None, **options):
    return client.post('/api/schematic/scq/sweep', json={'doc': scq_doc(), 'target': target, 'options': options}).json()


# --- files ------------------------------------------------------------------------------------------------------------

def test_a_save_that_cannot_write_is_a_server_error(client, monkeypatch):
    def boom(engine, doc, normalize, directory):
        raise PermissionError('read-only folder')

    monkeypatch.setattr(files, 'save', boom)
    res = client.post('/api/schematic/scq/save', json={'doc': scq_doc()})
    assert res.status_code == 500 and res.json()['detail'] == 'Could not write the file: read-only folder'


def test_a_picked_touchstone_file_that_cannot_be_read_is_a_400(client, monkeypatch, tmp_path):
    bad = tmp_path / 'bad.s2p'
    bad.write_text('garbage\n', encoding='utf-8')
    monkeypatch.setattr(file_dialog, 'pick_file', lambda *a, **k: str(bad))
    res = client.post('/api/schematic/skrf/pick-touchstone', json={'initial_dir': str(tmp_path)})
    assert res.status_code == 400 and 'Could not read bad.s2p' in res.json()['detail']


def test_no_file_dialog_is_a_server_error(client, monkeypatch):
    def no_display(*a, **k):
        raise RuntimeError('no display')

    monkeypatch.setattr(file_dialog, 'pick_file', no_display)
    res = client.post('/api/schematic/skrf/pick-touchstone', json={'initial_dir': 'Z:/not/a/folder'})
    assert res.status_code == 500 and res.json()['detail'] == 'Could not open a file dialog: no display'


# --- scqubits failures ------------------------------------------------------------------------------------------------

def test_running_out_of_memory_is_a_result_with_advice(client, monkeypatch):
    def oom(*a, **kw):
        raise MemoryError()

    monkeypatch.setattr(sweep, 'spectrum_sweep', oom)
    res = post_sweep(client, 'Q1', params=[ax('Q1.flux', 0, 0.5, 3)])
    assert res == {'ok': False, 'component': None,
                   'error': 'This needs more memory than is available; lower the cutoffs or truncated dimensions'}


def test_anything_scqubits_raises_is_a_result_naming_the_error(client, monkeypatch):
    def odd(*a, **kw):
        raise ZeroDivisionError('division by zero')

    monkeypatch.setattr(sweep, 'spectrum_sweep', odd)
    res = post_sweep(client, 'Q1', params=[ax('Q1.flux', 0, 0.5, 3)])
    assert res == {'ok': False, 'component': None, 'error': 'scqubits could not do this: ZeroDivisionError: division by zero'}


def test_run_gives_the_work_the_built_model():
    res = schematic_scq.run(schematic_scq.AnalysisRequest(doc=scq_doc()), lambda m:{'subsystems': [s.id for s in m.subs]})
    assert res == {'ok': True, 'subsystems': ['Q1', 'R1']}


# --- sweeps by kind ---------------------------------------------------------------------------------------------------

def test_a_sweep_needs_a_parameter_and_a_known_kind(client):
    assert post_sweep(client, 'Q1') == {'ok': False, 'error': 'Choose the parameter to sweep', 'component': None}
    res = post_sweep(client, 'Q1', kind='waterfall', params=[ax('Q1.flux', 0, 0.5, 3)])
    assert res['ok'] is False and "'spectrum', 'map', 'matelem', 'dispersion' or 'transitions'" in res['error']


def test_a_matrix_element_sweep(client):
    res = post_sweep(client, 'Q1', kind='matelem', params=[ax('Q1.flux', 0, 0.5, 3)], operator='n_operator', evals=3)
    assert res['ok'] and res['operator'] == 'n_operator' and res['levels'] == 3 and len(res['abs']) == 3


def test_a_dispersion_sweep(client):
    res = post_sweep(client, 'Q1', kind='dispersion', params=[ax('Q1.EJmax', 15, 25, 3)], dispersion='flux',
                     transition=[0, 1], point_count=11)
    assert res['ok'] and res['dispersion'] == 'flux' and res['transition'] == [0, 1] and len(res['dispersion_values']) == 3


def test_a_transitions_sweep(client):
    res = post_sweep(client, None, kind='transitions', params=[ax('Q1.flux', 0, 0.2, 3)], evals=6, initial=[0, 0], final=[1, 0])
    assert res['ok'] and [(t['initial'], t['final']) for t in res['transitions']] == [([0, 0], [1, 0])]
    assert res['subsystems'] == ['Q1', 'R1'] and res['photon_number'] == 1
