"""QCap in the app (services/qcap, api/qcap.py): the layout hand-off, the estimate, the downloads and the endpoints.

The rules:
- the app's conductors go to QCap as one-face GDS (ground on 1/0, every other net on 1/10, holes kept), and a GDS in
  QCap's convention reads back as the same nets: the ground, then the conductor bodies in file order (touching
  polygons are one body, a body touching the ground joins it); a flip-chip selection is refused (QCap knows one face);
- QCap's bodies are matched to the app's nets by a point inside each; the bodies of one net (a net the window cut in
  two) are joined by adding their rows and columns, which is what shorting them does to a Maxwell matrix;
- the QCap estimate of picked components of a build takes 'qcap' and 'qcap-fast' and returns the matrix of the app's
  nets (ground excluded, the app's net order), with QCap's range notes (more than 7 conductors, another substrate, a
  window that does not close the ground around the selection), the chip's thickness and QCap's assumptions; the
  junctions in the window come with the nets they bridge;
- a dataset design is compared with its Q3D matrix entry by entry (QCap and QCap-Fast; there is no other solver);
- model and table files are written as <file>.part and kept only when the length and the sha256 match; a GDS path
  from the tables must stay inside the dataset's gds/ folder; downloads are background jobs that skip what is there;
- the worker answers ping, refuses an unknown op as an input error and survives a failing request;
- /api/qcap refuses an unknown download or method (400) and answers 409 while the dataset is not downloaded.

torch and the network are not loaded here: the worker is replaced by a stand-in. SQuADDS's own code is not tested.
"""
from __future__ import annotations

import hashlib
import io
import json
import threading

import numpy as np
import pytest
from shapely.geometry import Polygon, box

from backend.services.qcap import estimate, layout, solve, store, worker
from backend.services.qcap.geometry import Conductor, Problem, Stack


@pytest.fixture
def data(tmp_path, monkeypatch):
    monkeypatch.setenv('QUDES_SQUADDS_DIR', str(tmp_path / 'squadds'))
    return tmp_path / 'squadds'


def pocket_problem(split_pad: bool = False) -> Problem:
    """A ground plane with a 300 x 200 um pocket holding two pads (P1, P2); P2 optionally in two pieces."""
    ground = box(-400, -300, 400, 300).difference(box(-150, -100, 150, 100))
    p1 = box(-120, -50, -20, 50)
    p2 = box(20, -50, 120, 50) if not split_pad else box(20, -50, 60, 50).union(box(80, -50, 120, 50))
    return Problem(Stack(11.45), [Conductor('ground', 0, ground), Conductor('P1', 0, p1, ['P1'], True),
                                  Conductor('P2', 0, p2, ['P2'], True)], (-400, -300, 400, 300))


# --- layout -------------------------------------------------------------------------------------------------------

def test_a_problem_round_trips_through_a_qcap_gds(tmp_path):
    prob = pocket_problem()
    nets = layout.problem_to_gds(prob, tmp_path / 'l.gds')
    assert nets == ['P1', 'P2']
    ground, bodies = layout.read_gds(tmp_path / 'l.gds')
    assert ground.area == pytest.approx(prob.conductors[0].geom.area, rel=1e-6)  # the pocket stays a hole
    assert [b.bounds for b in bodies] == [pytest.approx(c.geom.bounds) for c in prob.conductors[1:]]


def test_bodies_follow_file_order_touching_polygons_merge_and_grounded_ones_join_the_ground(tmp_path):
    import gdstk

    cell = gdstk.Cell('T')
    cell.add(gdstk.rectangle((-500, -500), (500, 500), layer=1, datatype=0))
    for lo, hi in [((600, 0), (700, 100)), ((700, 0), (800, 100)), ((-600, 0), (-700, 100)), ((400, 400), (550, 550))]:
        cell.add(gdstk.rectangle(lo, hi, layer=1, datatype=10))
    lib = gdstk.Library(unit=1e-6)
    lib.add(cell)
    lib.write_gds(str(tmp_path / 't.gds'))
    ground, bodies = layout.read_gds(tmp_path / 't.gds')
    assert len(bodies) == 2  # the two touching rectangles are one body; the one overlapping the ground is ground
    assert bodies[0].bounds == pytest.approx((600, 0, 800, 100)) and bodies[1].bounds == pytest.approx((-700, 0, -600, 100))
    assert ground.bounds == pytest.approx((-500, -500, 550, 550))


def test_a_flip_chip_selection_is_refused(tmp_path):
    prob = pocket_problem()
    prob.stack = Stack(11.45, 11.45, 5.0)
    with pytest.raises(layout.QcapLayoutError, match='one chip face'):
        layout.problem_to_gds(prob, tmp_path / 'f.gds')


def test_bodies_are_matched_by_point_and_split_nets_are_joined_exactly():
    prob = pocket_problem(split_pad=True)
    nets = layout.assign_bodies([(-70, 0), (40, 0), (100, 0)], prob)
    assert nets == ['P1', 'P2', 'P2']
    with pytest.raises(layout.QcapLayoutError, match='matches no net'):
        layout.assign_bodies([(0, 250)], prob)
    # a 4-net Maxwell matrix (G, P1, P2a, P2b; rows sum to zero): joining P2a and P2b adds their rows and columns
    full = np.array([[25., -10, -8, -7], [-10, 18, -5, -3], [-8, -5, 17, -4], [-7, -3, -4, 14]])
    names, m = layout.merge_bodies(full, nets)
    assert names == ['ground', 'P1', 'P2']
    assert m.tolist() == [[25, -10, -15], [-10, 18, -8], [-15, -8, 17 + 14 - 8]]
    assert np.allclose(m.sum(axis=1), 0)  # closure is kept


# --- the estimate -------------------------------------------------------------------------------------------

def test_estimate_with_qcap_returns_the_app_nets(monkeypatch):
    seen = {}

    def fake_predict(gds, model, eps_r, thickness_um):
        _, bodies = layout.read_gds(gds)
        seen.update(model=model, eps_r=eps_r, thickness_um=thickness_um, bodies=len(bodies))
        pts = [list(b.representative_point().coords[0]) for b in bodies]
        full = np.array([[25., -10, -8, -7], [-10, 18, -5, -3], [-8, -5, 17, -4], [-7, -3, -4, 14]])
        return {'names': ['G', 'C1', 'C2', 'C3'], 'matrix_fF': full.tolist(), 'points': pts, 'warnings': ['w'],
                'model': 'QCap', 'checks': {}, 'timing_s': {}, 'min_gap_um': 20.0}

    monkeypatch.setattr(solve.host, 'predict', fake_predict)
    res = solve.solve(pocket_problem(split_pad=True), 'qcap', 500.0)
    assert seen == {'model': 'qcap', 'eps_r': 11.45, 'thickness_um': 500.0, 'bodies': 3}
    assert res['nets'] == ['P1', 'P2'] and res['matrix_fF'] == [[18, -8], [-8, 17 + 14 - 8]]
    notes = ' '.join(res['qcap']['notes'])
    assert 'P2' in notes and 'joined' in notes and '500 um' in notes
    assert res['qcap']['ground'] == {'enclosed': True, 'rim_um': 200.0, 'note': None}


def test_range_notes_flag_many_conductors():
    conductors = [Conductor('ground', 0, box(-1000, -1000, 1000, 1000).difference(box(-900, -50, 900, 50)))]
    conductors += [Conductor(f'P{i}', 0, box(-890 + 100 * i, -20, -830 + 100 * i, 20), [f'P{i}'], True) for i in range(9)]
    notes = solve.range_notes(Problem(Stack(11.45), conductors, (-1000, -1000, 1000, 1000)), 11.45, 350.0)
    assert any('9 conductors' in n for n in notes)


def test_qcap_is_warned_when_the_window_opens_the_pocket():
    assert solve.ground_rim(pocket_problem()) == (True, 200.0)  # pocket +-150 x +-100, window +-400 x +-300
    assert solve.range_notes(pocket_problem(), 11.45, 350.0) == []
    thin = pocket_problem()
    thin.window = (-250, -200, 250, 200)
    thin.conductors[0].geom = box(-250, -200, 250, 200).difference(box(-150, -100, 150, 100))
    assert solve.ground_rim(thin) == (True, 100.0) and solve.range_notes(thin, 11.45, 350.0) == []  # reported, not judged
    cut = pocket_problem()
    cut.conductors[0].geom = box(-400, -300, 400, 300).difference(box(-150, -100, 150, 400))  # the pocket opens upward
    assert solve.ground_rim(cut) == (False, 0.0) and 'cuts through the ground pocket' in solve.range_notes(cut, 11.45, 350.0)[0]


def test_the_estimate_reads_the_build_and_the_chip_thickness(monkeypatch):
    got = {}

    def fake_solve(prob, method, thickness_um):
        got.update(method=method, thickness_um=thickness_um)
        names = [n for n in prob.nets if n != 'ground']
        return {'nets': names, 'matrix_fF': np.eye(len(names)).tolist(), 'error_fF': None,
                'qcap': {'notes': ['range note']}, 'mesh_settings': {}, 'seconds': 0.1}

    monkeypatch.setattr(estimate.solve, 'solve', fake_solve)
    ring = lambda x0, y0, x1, y1: [[x0, y0], [x1, y0], [x1, y1], [x0, y1], [x0, y0]]  # noqa: E731
    design = {'units': 'mm', 'chips': [{'name': 'main', 'material': 'silicon', 'thickness': 0.5}],
              'ground': [{'chip': 'main', 'layer': 1, 'polygons': [[ring(-1, -1, 1, 1), ring(-0.2, -0.2, 0.2, 0.2)]]}],
              'shapes': [{'component': 'Q', 'chip': 'main', 'layer': 1, 'polygons': [[ring(-0.1, -0.1, 0.1, 0.1)]]}]}
    res = estimate.estimate(design, ['Q'], method='qcap-fast', margin_um=100)
    assert got == {'method': 'qcap-fast', 'thickness_um': 500.0}
    assert [n['name'] for n in res['nets']] == ['Q'] and 'range note' in res['notes']
    assert res['assumptions'] == estimate.ASSUMPTIONS and res['details']['qcap'] == {'notes': ['range note']}
    with pytest.raises(estimate.EstimateError, match='Unknown method'):
        estimate.estimate(design, ['Q'], method='no-such-method')
    with pytest.raises(estimate.EstimateError, match='Select'):
        estimate.estimate(design, [], method='qcap')


def _pad_design(units: str, per_um: float) -> dict:
    """A chip with one pad whose coordinates are written in `units`, ``per_um`` being how many of them make 1 um."""
    ring = lambda x0, y0, x1, y1: [[x0 * per_um, y0 * per_um], [x1 * per_um, y0 * per_um], [x1 * per_um, y1 * per_um],  # noqa: E731
                                   [x0 * per_um, y1 * per_um], [x0 * per_um, y0 * per_um]]
    return {'units': units, 'chips': [{'name': 'main', 'material': 'silicon', 'thickness': 500.0 * per_um}],
            'ground': [{'chip': 'main', 'layer': 1, 'polygons': [[ring(-1000, -1000, 1000, 1000), ring(-200, -200, 200, 200)]]}],
            'shapes': [{'component': 'Q', 'chip': 'main', 'layer': 1, 'polygons': [[ring(-100, -100, 100, 100)]]}]}


def _pad_bounds_um(design: dict) -> tuple:
    from backend.services.qcap import geometry

    prob = geometry.problem(design, ['Q'], margin_um=100)
    pad = next(c for c in prob.conductors if c.name == 'Q')
    return tuple(round(v, 6) for v in pad.geom.bounds)


@pytest.mark.parametrize('units, per_um', [('mm', 1e-3), ('cm', 1e-4), ('nm', 1e3), ('um', 1.0)])
def test_a_design_is_read_in_its_own_units(units, per_um):
    assert _pad_bounds_um(_pad_design(units, per_um)) == (-100.0, -100.0, 100.0, 100.0)


def test_an_unknown_unit_is_read_as_mm():
    assert _pad_bounds_um(_pad_design('furlong', 1e-3)) == (-100.0, -100.0, 100.0, 100.0)


def test_a_flip_chip_build_is_refused_by_the_estimate():
    ring = lambda x0, y0, x1, y1: [[x0, y0], [x1, y0], [x1, y1], [x0, y1], [x0, y0]]  # noqa: E731
    chips = [{'name': 'bottom', 'material': 'silicon', 'z_face': 0.0},
             {'name': 'top', 'material': 'silicon', 'flipped': True, 'z_face': 0.008}]
    design = {'units': 'mm', 'chips': chips,
              'ground': [{'chip': c, 'layer': 1, 'polygons': [[ring(-1, -1, 1, 1), ring(-0.2, -0.2, 0.2, 0.2)]]}
                         for c in ('bottom', 'top')],
              'shapes': [{'component': 'Q', 'chip': 'bottom', 'layer': 1, 'polygons': [[ring(-0.1, -0.1, 0.1, 0.1)]]}]}
    with pytest.raises(estimate.EstimateError, match='one chip face'):
        estimate.estimate(design, ['Q'], method='qcap', margin_um=100)


def test_the_estimate_reports_the_junctions_between_its_nets(monkeypatch):
    def fake_solve(prob, method, thickness_um):
        names = [n for n in prob.nets if n != 'ground']
        return {'nets': names, 'matrix_fF': np.eye(len(names)).tolist(), 'error_fF': None, 'qcap': {'notes': []},
                'mesh_settings': {}, 'seconds': 0.1}

    monkeypatch.setattr(estimate.solve, 'solve', fake_solve)
    ring = lambda x0, y0, x1, y1: [[x0, y0], [x1, y0], [x1, y1], [x0, y1], [x0, y0]]  # noqa: E731
    design = {'units': 'mm', 'chips': [{'name': 'main'}],
              'components': [{'name': 'Q', 'options': {'hfss_inductance': '12nH'}}],
              'ground': [{'chip': 'main', 'layer': 1, 'polygons': [[ring(-1, -1, 1, 1), ring(-0.3, -0.2, 0.3, 0.2)]]}],
              'shapes': [{'component': 'Q', 'layer': 1, 'polygons': [[ring(-0.2, -0.1, -0.02, 0.1)]]},
                         {'component': 'Q', 'layer': 1, 'polygons': [[ring(0.02, -0.1, 0.2, 0.1)]]},
                         {'component': 'Q', 'layer': 1, 'kind': 'junction', 'element': 'jj',
                          'polygons': [[ring(-0.02, -0.005, 0.02, 0.005)]]}]}
    res = estimate.estimate(design, ['Q'], margin_um=100)
    assert [n['name'] for n in res['nets']] == ['Q', 'Q#2']
    assert res['junctions'] == [{'name': 'Q/jj', 'component': 'Q', 'nets': ['Q', 'Q#2'], 'lj_nh': 12.0}]


# --- store ---------------------------------------------------------------------------------------------------------

def opener_for(blobs: dict):
    def opener(url):
        body = blobs[url]
        return io.BytesIO(body), len(body), 'rev'
    return opener


def test_fetch_keeps_a_file_only_when_its_sha256_matches(data):
    body = b'weights' * 1000
    good = {'rel': 'qcap/a.pt', 'url': 'u', 'dest': data / 'QCap' / 'qcap' / 'a.pt', 'size': len(body),
            'sha256': hashlib.sha256(body).hexdigest()}
    assert store.fetch(good, opener_for({'u': body})).read_bytes() == body
    bad = {**good, 'dest': data / 'QCap' / 'qcap' / 'b.pt', 'sha256': '0' * 64}
    with pytest.raises(store.StoreError, match='sha256'):
        store.fetch(bad, opener_for({'u': body}))
    assert not bad['dest'].exists() and not bad['dest'].with_name('b.pt.part').exists()


def test_a_download_runs_in_the_background_and_skips_what_is_there(data):
    files = {f'f{i}': f'body {i}'.encode() for i in range(3)}
    items = [{'rel': k, 'url': k, 'dest': data / 'x' / k, 'size': len(v), 'sha256': hashlib.sha256(v).hexdigest()}
             for k, v in files.items()]
    (data / 'x').mkdir(parents=True)
    (data / 'x' / 'f0').write_bytes(files['f0'])
    dl = store.Downloader('t', lambda opener: items, opener_for(files))
    dl.start()
    dl.wait(10)
    st = dl.state()
    assert st['state'] == 'done' and st['files_total'] == 2 and st['done_bytes'] == len(files['f1']) + len(files['f2'])


def test_dataset_gds_paths_stay_in_the_gds_folder(data, monkeypatch):
    monkeypatch.setattr(store, 'dataset_revision', lambda: 'abc')
    item = store.gds_item('gds/exp6/q3d_cap_0521.gds')
    assert item['dest'] == data / 'PlanarCapacitance' / 'gds' / 'exp6' / 'q3d_cap_0521.gds' and '/resolve/abc/' in item['url']
    for bad in ('../secrets.gds', 'gds/../../x.gds', 'data/designs/a.parquet'):
        with pytest.raises(store.StoreError):
            store.gds_item(bad)


def test_two_views_of_one_dataset_design_fetch_its_gds_once(data, monkeypatch):
    import time

    monkeypatch.setattr(store, 'dataset_revision', lambda: 'abc')
    opened = []

    def slow_opener(url):
        opened.append(url)
        time.sleep(0.2)  # long enough for the second view to arrive while the first writes the .part file
        return io.BytesIO(b'GDS' * 100), 300, 'rev'

    out, errors = [], []

    def view():
        try:
            out.append(store.ensure_gds('gds/exp6/q3d_cap_0521.gds', slow_opener).read_bytes())
        except Exception as exc:  # noqa: BLE001
            errors.append(exc)

    threads = [threading.Thread(target=view) for _ in range(4)]
    for t in threads:
        t.start()
    for t in threads:
        t.join(10)
    assert not errors and len(opened) == 1 and out == [b'GDS' * 100] * 4


def test_model_items_come_from_the_squadds_manifest(data):
    items = store.model_items()
    assert {i['rel'].split('/')[0] for i in items} == {'qcap', 'qcap-fast'}
    assert all(len(i['sha256']) == 64 and i['dest'].is_relative_to(data / 'QCap') for i in items)
    assert store.model_present('qcap') is False


def test_the_dataset_listing_takes_sizes_and_hashes_from_the_hub(data, monkeypatch):
    monkeypatch.setattr(store, 'dataset_revision', lambda: 'abc')
    listing = json.dumps([{'type': 'file', 'path': 'data/labels/labels-val.parquet', 'size': 12, 'lfs': {'oid': 'h' * 64}},
                          {'type': 'directory', 'path': 'data/labels/sub'}]).encode()

    def opener(url):
        assert '/tree/abc/' in url
        return io.BytesIO(listing if url.endswith('data/labels') else b'[]'), None, None

    items = store.dataset_items(opener)
    assert [(i['rel'], i['size'], i['sha256']) for i in items] == [('data/labels/labels-val.parquet', 12, 'h' * 64)]


# --- worker --------------------------------------------------------------------------------------------------------

class FakeModels:
    def predict(self, **args):
        if args.get('gds') == 'boom':
            raise RuntimeError('crash')
        if args.get('model') == 'x':
            raise worker.InputError('Unknown QCap model')
        return {'names': ['G', 'C1'], 'args': args}


def test_the_worker_answers_and_survives_failures():
    lines = [json.dumps({'id': 1, 'op': 'ping'}), json.dumps({'id': 2, 'op': 'predict', 'args': {'gds': 'a', 'model': 'x'}}),
             json.dumps({'id': 3, 'op': 'predict', 'args': {'gds': 'boom'}}), json.dumps({'id': 4, 'op': 'nope'}),
             json.dumps({'id': 5, 'op': 'predict', 'args': {'gds': 'a'}})]
    out = io.StringIO()
    worker.serve(io.StringIO('\n'.join(lines) + '\n'), out, FakeModels())
    resp = [json.loads(x) for x in out.getvalue().splitlines()]
    assert resp[0]['ok'] and resp[1]['input'] and not resp[2]['input'] and 'crash' in resp[2]['error']
    assert resp[3]['input'] and resp[4]['result']['names'] == ['G', 'C1']


# --- API -----------------------------------------------------------------------------------------------------------

def test_api_status_downloads_and_refusals(client, data, monkeypatch):
    st = client.get('/api/qcap/status').json()
    assert [m['key'] for m in st['models']] == ['qcap', 'qcap-fast'] and st['dataset']['present'] is False
    assert st['license'] == {'models': 'MIT', 'dataset': 'CC-BY-4.0'}
    assert client.post('/api/qcap/download', json={'what': 'weights'}).status_code == 400
    assert client.get('/api/qcap/dataset/families').status_code == 409
    for methods in (['fem'], ['qcap', 'bem'], []):
        bad = client.post('/api/qcap/dataset/compare', json={'design_id': 'x', 'methods': methods})
        assert bad.status_code == 400 and 'Methods' in bad.json()['detail']
    bad = client.post('/api/qcap/estimate', json={'design': {'shapes': []}, 'instances': ['Q'], 'method': 'qcap'})
    assert bad.status_code == 400 and 'Build the design first' in bad.json()['detail']
    started = threading.Event()
    monkeypatch.setattr(store.models_download, 'start', lambda force=False: started.set() or {'state': 'running'})
    assert client.post('/api/qcap/download', json={'what': 'models'}).json() == {'state': 'running'} and started.is_set()


def test_the_dataset_browser_filters_designs(monkeypatch):
    import pandas as pd

    from backend.services.qcap import dataset

    df = pd.DataFrame({'design_id': ['ref/a/1', 'ref/a/2', 'ref/b/1'], 'family': ['f', 'f', 'g'],
                       'paper_family': ['paddle', 'paddle', 'Xmon'], 'split': ['val', 'train', 'test'],
                       'n_conductors': [3, 3, 4], 'labelled': [True, True, False], 'min_gap_um': [2.0, float('nan'), 8.0],
                       'chip_w_um': [259.0, 259.0, 1190.0], 'chip_h_um': [259.0, 259.0, 1190.0]})
    monkeypatch.setattr(dataset, '_designs', lambda: df)
    fams = dataset.families()
    assert fams['designs'] == 3 and fams['labelled'] == 2
    assert {f['family']: f['splits'] for f in fams['families']} == {'Xmon': {'test': 1}, 'paddle': {'val': 1, 'train': 1}}
    page = dataset.designs(family='paddle', limit=1)
    assert page['total'] == 2 and page['rows'][0]['design_id'] == 'ref/a/1'
    assert dataset.designs(labelled=None, split='train')['rows'][0]['min_gap_um'] is None  # NaN -> null
    assert dataset.designs(labelled=False)['rows'][0]['paper_family'] == 'Xmon'


def test_polygons_with_holes_survive_the_keyhole_export(tmp_path):
    ring_hole = Polygon([(-300, -300), (300, -300), (300, 300), (-300, 300)], [[(-100, -100), (100, -100), (100, 100), (-100, 100)]])
    prob = Problem(Stack(11.45), [Conductor('ground', 0, box(-600, -600, 600, 600).difference(box(-400, -400, 400, 400))),
                                  Conductor('R', 0, ring_hole, ['R'], True)], (-600, -600, 600, 600))
    layout.problem_to_gds(prob, tmp_path / 'r.gds')
    _, bodies = layout.read_gds(tmp_path / 'r.gds')
    assert len(bodies) == 1 and bodies[0].area == pytest.approx(ring_hole.area, rel=1e-6)


def test_a_dataset_design_is_compared_with_its_q3d_matrix(tmp_path, monkeypatch):
    from backend.services.qcap import compare, dataset

    layout.problem_to_gds(pocket_problem(), tmp_path / 'd.gds')
    q3d = [[30., -12, -10], [-12, 20, -4], [-10, -4, 18]]
    monkeypatch.setattr(dataset, 'design', lambda design_id, with_layout=False: {
        'design': {'design_id': design_id, 'net_order': ['G', 'N', 'S'], 'split': 'val'},
        'q3d': {'names': ['G', 'N', 'S'], 'matrix_fF': q3d},
        'simulation': {'eps_r': 11.45, 'substrate_um': 350, 'substrate_material': 'silicon'}})
    monkeypatch.setattr(dataset, 'gds_path', lambda design_id: tmp_path / 'd.gds')
    seen = []

    def fake_predict(gds, model, eps_r, thickness_um):
        seen.append((model, eps_r, thickness_um))
        k = 1.02 if model == 'qcap' else 0.95
        return {'names': ['G', 'C1', 'C2'], 'matrix_fF': (np.asarray(q3d) * k).tolist(), 'warnings': []}

    monkeypatch.setattr(compare.host, 'predict', fake_predict)
    res = compare.compare('ref/x/1', ('qcap', 'qcap-fast'))
    assert seen == [('qcap', 11.45, 350.0), ('qcap-fast', 11.45, 350.0)]
    assert res['nets'] == ['N', 'S'] and res['q3d'] == [[20, -4], [-4, 18]]
    assert res['results']['qcap']['vs_q3d']['diag_max_pct'] == pytest.approx(2.0)
    assert res['results']['qcap-fast']['vs_q3d']['diag_max_pct'] == pytest.approx(5.0)
    assert 'qcap_fast_vs_qcap' in res['vs'] and any('in-sample' in n for n in res['notes'])


def test_a_bare_junction_inductance_is_read_alike_as_a_string_or_a_number():
    from backend.services.qcap.geometry import _lj_nh

    assert _lj_nh({'Lj': '1e-8'}) == _lj_nh({'Lj': 1e-8}) == pytest.approx(10.0)
    assert _lj_nh({'Lj': '12'}) == _lj_nh({'Lj': 12}) == pytest.approx(12.0)
    assert _lj_nh({'Lj': '10 nH'}) == pytest.approx(10.0) and _lj_nh({'Lj': '8pH'}) == pytest.approx(0.008)
