"""/api/qcap/download/cancel, /api/qcap/dataset/designs and /api/qcap/dataset/design: stopping a QCap download and
the Capacitance database subtab's browser.

Rules:
- /download/cancel stops the models' or the dataset's download ({'what': 'models' | 'dataset'}, models by default) at
  its next chunk and answers its state; the download ends 'cancelled' and keeps no partial file; any other kind is a 400
- /dataset/designs is a page of the dataset's designs: filtered by paper family, split, conductor count, labeled
  (only designs with a Q3D matrix unless asked otherwise) and a case-blind search in the design id, with offset and a
  limit kept within 1..500; NaN values come back as null
- /dataset/design is one design: its row, generator options, the Q3D matrix, the reference simulation and its layout
  (ground and conductor polygons, read from its GDS)
- a dataset that is not downloaded yet is a 409, an unknown design or one without a layout a 404, a GDS that cannot be
  fetched a 502
The SQuADDS reader and the Hub are stand-ins: the tests check the app's routes and what it makes of the tables.
"""
from __future__ import annotations

import time

import pandas as pd
import pytest
from fastapi.testclient import TestClient

from backend.main import app
from backend.services.qcap import dataset, layout, store
from backend.tests.unit.test_qcap import pocket_problem

client = TestClient(app)

DESIGNS = pd.DataFrame({
    'design_id': ['ref/paddle/1', 'ref/paddle/2', 'ref/Xmon/1', 'ref/paddle/3'],
    'layout_id': ['L1', 'L2', 'L3', 'L4'],
    'family': ['f', 'f', 'g', 'f'],
    'paper_family': ['paddle', 'paddle', 'Xmon', 'paddle'],
    'split': ['val', 'train', 'test', 'train'],
    'n_conductors': [3, 3, 4, 2],
    'labelled': [True, True, False, True],
    'min_gap_um': [2.0, float('nan'), 8.0, 4.0],
    'chip_w_um': [259.0, 259.0, 1190.0, 300.0],
    'chip_h_um': [259.0, 259.0, 1190.0, 300.0],
})


class FakeDB:
    """What dataset.py asks of SQuADDS's PlanarCapacitanceDB."""

    def __init__(self, layouts=True):
        self.layouts = layouts

    def params(self, ids):
        return {ids[0]: {'pad_w_um': 100.0}}

    def labels(self, ids):
        m = pd.DataFrame([[30.0, -10.0], [-10.0, 25.0]], index=['ground', 'P1'], columns=['ground', 'P1'])
        return {ids[0]: m} if ids[0] == 'ref/paddle/1' else {}

    def simulations(self, ids, role):
        return pd.DataFrame({'simulation_id': ['s1'], 'solver': ['Q3D'], 'eps_r': [11.45],
                             'converged': [True], 'wall_s': [float('nan')]})

    def read(self, table, columns, filters):
        if not self.layouts:
            return pd.DataFrame({'layout_id': [], 'path': []})
        return pd.DataFrame({'layout_id': [filters[0][2]], 'path': [f'gds/{filters[0][2]}.gds']})


@pytest.fixture
def tables(monkeypatch, tmp_path):
    """A downloaded dataset: the design table, the SQuADDS reader and the GDS already fetched."""
    monkeypatch.setattr(dataset, '_designs', lambda: DESIGNS)
    monkeypatch.setattr(dataset, 'db', lambda: FakeDB())
    gds = tmp_path / 'L1.gds'
    layout.problem_to_gds(pocket_problem(), gds)
    fetched = []
    monkeypatch.setattr(store, 'ensure_gds', lambda rel, opener=None: fetched.append(rel) or gds)
    return fetched


@pytest.fixture
def no_dataset(monkeypatch, tmp_path):
    monkeypatch.setenv('QUDES_SQUADDS_DIR', str(tmp_path / 'squadds'))
    monkeypatch.setattr(dataset, '_cache', {})


# ---------------------------------------------------------------- download/cancel

class EndlessStream:
    def read(self, n):
        time.sleep(0.005)
        return b'x' * 16


@pytest.mark.parametrize('what, name', [('models', 'models_download'), ('dataset', 'dataset_download')])
def test_cancel_stops_a_running_download_and_keeps_no_partial_file(monkeypatch, tmp_path, what, name):
    dest = tmp_path / 'part' / 'weights.pt'
    item = {'rel': 'weights.pt', 'url': 'u', 'dest': dest, 'size': 10 ** 9}
    d = store.Downloader(what, lambda opener: [item], opener=lambda url: (EndlessStream(), None, 'rev'))
    monkeypatch.setattr(store, name, d)
    assert d.start()['state'] == 'running'
    for _ in range(200):
        if d.state().get('done_bytes'):
            break
        time.sleep(0.01)
    r = client.post('/api/qcap/download/cancel', json={'what': what})
    assert r.status_code == 200 and r.json()['file'] == 'weights.pt'
    d.wait(5)
    assert d.state()['state'] == 'cancelled' and not dest.exists()
    assert not dest.with_name('weights.pt.part').exists()


def test_cancel_defaults_to_the_models_and_answers_an_idle_state(monkeypatch):
    d = store.Downloader('models', lambda opener: [])
    monkeypatch.setattr(store, 'models_download', d)
    assert client.post('/api/qcap/download/cancel', json={}).json() == {'state': 'idle'}


def test_cancel_of_an_unknown_download_is_400():
    r = client.post('/api/qcap/download/cancel', json={'what': 'weights'})
    assert r.status_code == 400 and 'models or dataset' in r.json()['detail']


# ---------------------------------------------------------------- dataset/designs

def _ids(params=None):
    r = client.get('/api/qcap/dataset/designs', params=params or {})
    assert r.status_code == 200, r.text
    return r.json()


def test_designs_are_the_labelled_ones_by_default(tables):
    page = _ids()
    assert page['total'] == 3 and page['offset'] == 0
    assert [row['design_id'] for row in page['rows']] == ['ref/paddle/1', 'ref/paddle/2', 'ref/paddle/3']
    assert page['rows'][1]['min_gap_um'] is None  # NaN -> null
    assert set(page['rows'][0]) == {c for c in dataset.LIST_COLUMNS if c in DESIGNS.columns}


def test_designs_filters(tables):
    assert _ids({'labelled': False})['rows'][0]['design_id'] == 'ref/Xmon/1'
    assert [r['design_id'] for r in _ids({'split': 'train'})['rows']] == ['ref/paddle/2', 'ref/paddle/3']
    assert [r['design_id'] for r in _ids({'n_conductors': 2})['rows']] == ['ref/paddle/3']
    assert _ids({'family': 'Xmon'})['total'] == 0  # Xmon has no labeled design
    assert [r['design_id'] for r in _ids({'search': 'PADDLE/2'})['rows']] == ['ref/paddle/2']


def test_designs_pages_and_clamps_the_limit(tables):
    page = _ids({'offset': 1, 'limit': 1})
    assert page['total'] == 3 and page['offset'] == 1 and [r['design_id'] for r in page['rows']] == ['ref/paddle/2']
    assert len(_ids({'limit': 0})['rows']) == 1  # at least one row
    assert len(_ids({'limit': 10_000})['rows']) == 3
    assert _ids({'offset': 50})['rows'] == []


def test_designs_bad_query_values_are_422(tables):
    assert client.get('/api/qcap/dataset/designs', params={'limit': 'all'}).status_code == 422
    assert client.get('/api/qcap/dataset/designs', params={'n_conductors': 'two'}).status_code == 422


def test_designs_without_the_dataset_is_409(no_dataset):
    r = client.get('/api/qcap/dataset/designs')
    assert r.status_code == 409 and 'not downloaded' in r.json()['detail']


# ---------------------------------------------------------------- dataset/design

def test_design_has_its_row_matrix_simulation_and_layout(tables):
    r = client.get('/api/qcap/dataset/design', params={'design_id': 'ref/paddle/1'})
    assert r.status_code == 200, r.text
    d = r.json()
    assert d['design']['design_id'] == 'ref/paddle/1' and d['design']['layout_id'] == 'L1'
    assert d['params'] == {'pad_w_um': 100.0}
    assert d['q3d'] == {'names': ['ground', 'P1'], 'matrix_fF': [[30.0, -10.0], [-10.0, 25.0]]}
    assert d['simulation']['solver'] == 'Q3D' and d['simulation']['wall_s'] is None
    lay = d['layout']
    assert [c['name'] for c in lay['conductors']] == ['C1', 'C2'] and len(lay['ground'][0]['holes']) == 1
    assert lay['bounds'] == [-400.0, -300.0, 400.0, 300.0]
    assert tables == ['gds/L1.gds']


def test_design_without_a_q3d_matrix(tables):
    d = client.get('/api/qcap/dataset/design', params={'design_id': 'ref/paddle/2'}).json()
    assert d['q3d'] is None and d['design']['min_gap_um'] is None


def test_design_errors(tables, monkeypatch):
    r = client.get('/api/qcap/dataset/design', params={'design_id': 'ref/none/9'})
    assert r.status_code == 404 and 'No design' in r.json()['detail']
    assert client.get('/api/qcap/dataset/design').status_code == 422  # design_id is required

    def offline(rel, opener=None):
        raise OSError('the Hub cannot be reached')
    monkeypatch.setattr(store, 'ensure_gds', offline)
    r = client.get('/api/qcap/dataset/design', params={'design_id': 'ref/paddle/1'})
    assert r.status_code == 502 and 'Could not fetch the layout' in r.json()['detail']
    monkeypatch.setattr(dataset, 'db', lambda: FakeDB(layouts=False))
    r = client.get('/api/qcap/dataset/design', params={'design_id': 'ref/paddle/1'})
    assert r.status_code == 404 and 'No layout' in r.json()['detail']


def test_design_without_the_dataset_is_409(no_dataset):
    r = client.get('/api/qcap/dataset/design', params={'design_id': 'ref/paddle/1'})
    assert r.status_code == 409
