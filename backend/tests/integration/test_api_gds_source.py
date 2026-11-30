"""The GDS 4 Fab source of Modules > QCap capacitance and Modules > Meander resonator, through the API.

A made-up layout is written as a GDS file and opened the way GDS 4 Fab does (``/api/gdsfab/open``); the modules then
read it through ``gds``. The QCap solver and Palace are replaced by stand-ins, so what is tested is the layer roles, the
bodies, and the hand-off to the modules.
"""
import time

import klayout.db as db
import numpy as np
import pytest

from backend.services import gdsfab
from backend.services.meander_design import job
from backend.services.qcap import estimate as qcap_estimate
from backend.tests.unit import test_meander_design as made_up
from backend.tests.unit.test_meander_design import fake_palace  # noqa: F401 - the fixture: a faked Palace solve

DBU = 0.001


def _region(rings_list) -> db.Region:
    """A region from polygons given as [hull, hole, ...] rings in um."""
    region = db.Region()
    for rings in rings_list:
        poly = db.Polygon([db.Point(round(x / DBU), round(y / DBU)) for x, y in rings[0][:-1]])
        for hole in rings[1:]:
            poly.insert_hole([db.Point(round(x / DBU), round(y / DBU)) for x, y in hole[:-1]])
        region.insert(poly)
    return region


def write_gds(path, layers: dict) -> str:
    """A one-cell GDS whose layers hold the polygons ([hull, hole, ...] rings in um) given by 'L/D' key."""
    layout = db.Layout()
    layout.dbu = DBU
    top = layout.create_cell('TOP')
    for key, polygons in layers.items():
        layer, datatype = (int(v) for v in key.split('/'))
        top.shapes(layout.layer(layer, datatype)).insert(_region(polygons))
    layout.write(str(path))
    return str(path)


def ring(x0, y0, x1, y1):
    return [[x0, y0], [x1, y0], [x1, y1], [x0, y1], [x0, y0]]


@pytest.fixture()
def opened():
    """Open a GDS file as GDS 4 Fab does, and close it after the test."""
    ids = []

    def open_path(client, path):
        described = client.post('/api/gdsfab/open', json={'path': str(path)}).json()
        ids.append(described['id'])
        return described['id']

    yield open_path
    for doc_id in ids:
        gdsfab.close(doc_id)


def pads_gds(tmp_path):
    """A 1000 x 600 um ground with the gap around two pads etched (layer 1/1), a junction marker on 20/0."""
    cut = db.Region(db.DBox(300, 200, 700, 400).to_itype(DBU))
    for box in ((320, 220, 480, 380), (520, 250, 680, 350)):
        cut -= db.Region(db.DBox(*box).to_itype(DBU))
    layout = db.Layout()
    layout.dbu = DBU
    top = layout.create_cell('TOP')
    top.shapes(layout.layer(1, 0)).insert(db.DBox(0, 0, 1000, 600))
    top.shapes(layout.layer(1, 1)).insert(cut)
    top.shapes(layout.layer(20, 0)).insert(db.DBox(1020, 100, 1060, 110))
    path = tmp_path / 'pads.gds'
    layout.write(str(path))
    return path


def test_layers_and_bodies_of_an_open_cell(client, tmp_path, opened):
    doc_id = opened(client, pads_gds(tmp_path))
    body = client.post('/api/gds-source/layers', json={'doc_id': doc_id, 'cell': 'TOP'}).json()
    assert body['path'].endswith('pads.gds') and body['cell'] == 'TOP'
    roles = {row['key']: row['role'] for row in body['layers']}
    assert roles == {'1/0': 'metal', '1/1': 'cut', '20/0': 'ignore'}
    bodies = client.post('/api/gds-source/bodies', json={'doc_id': doc_id, 'cell': 'TOP'}).json()
    assert [(b['name'], b['ground']) for b in bodies['bodies']] == [('ground', True), ('body_1', False), ('body_2', False)]
    assert bodies['bodies'][1]['area_um2'] == pytest.approx(160 * 160)
    # A role from the page changes the bodies.
    merged = client.post('/api/gds-source/bodies', json={'doc_id': doc_id, 'cell': 'TOP', 'roles': {'1/1': 'ignore'}})
    assert [b['name'] for b in merged.json()['bodies']] == ['ground']


def test_errors_say_why(client, tmp_path, opened):
    doc_id = opened(client, pads_gds(tmp_path))
    gone = client.post('/api/gds-source/layers', json={'doc_id': 'nope', 'cell': 'TOP'})
    assert gone.status_code == 400 and 'not open' in gone.json()['detail']
    no_cell = client.post('/api/gds-source/bodies', json={'doc_id': doc_id, 'cell': 'NOPE'})
    assert no_cell.status_code == 400 and 'no cell' in no_cell.json()['detail']
    bad = client.post('/api/gds-source/bodies', json={'doc_id': doc_id, 'cell': 'TOP', 'roles': {'1/0': 'ignore'}})
    assert bad.status_code == 400 and 'Metal' in bad.json()['detail']


def test_qcap_estimate_on_the_picked_bodies(client, tmp_path, opened, monkeypatch):
    got = {}

    def fake_solve(prob, method, thickness_um):
        got.update(nets=prob.nets, selected=[c.name for c in prob.conductors if c.selected])
        names = [n for n in prob.nets if n != 'ground']
        return {'nets': names, 'matrix_fF': np.eye(len(names)).tolist(), 'error_fF': None, 'qcap': {'notes': []},
                'mesh_settings': {}, 'seconds': 0.1}

    monkeypatch.setattr(qcap_estimate.solve, 'solve', fake_solve)
    doc_id = opened(client, pads_gds(tmp_path))
    res = client.post('/api/qcap/estimate', json={'gds': {'doc_id': doc_id, 'cell': 'TOP'},
                                                  'instances': ['body_1', 'body_2'], 'margin_um': 50})
    assert res.status_code == 200, res.text
    body = res.json()
    assert [n['name'] for n in body['nets']] == ['body_1', 'body_2'] and body['gds']['cell'] == 'TOP'
    assert got['nets'] == ['ground', 'body_1', 'body_2'] and got['selected'] == ['body_1', 'body_2']
    only_one = client.post('/api/qcap/estimate', json={'gds': {'doc_id': doc_id, 'cell': 'TOP'},
                                                       'instances': ['body_2'], 'margin_um': 50}).json()
    assert [(n['name'], n['selected']) for n in only_one['nets']] == [('body_2', True), ('body_1', False)]
    nothing = client.post('/api/qcap/estimate', json={'gds': {'doc_id': doc_id, 'cell': 'TOP'}, 'instances': []})
    assert nothing.status_code == 400 and 'Select' in nothing.json()['detail']
    closed = client.post('/api/qcap/estimate', json={'gds': {'doc_id': 'nope', 'cell': 'TOP'}, 'instances': ['body_1']})
    assert closed.status_code == 400


def meander_gds(tmp_path, short_end=True):
    """The made-up meander (w 12, g 7, pitch 70) as GDS: the ground with the CPW gaps cut out, and the trace, one layer."""
    design = made_up.make_design(made_up.meander_path(lead_in=300.0, tail=200.0), short_end=short_end)
    polygons = [p for g in design['ground'] for p in g['polygons']] + [p for s in design['shapes'] for p in s['polygons']]
    return write_gds(tmp_path / ('meander_short.gds' if short_end else 'meander_open.gds'), {'1/0': polygons})


def test_meander_routes_and_mapping_of_a_gds_cell(client, tmp_path, opened, fake_palace):  # noqa: F811
    doc_id = opened(client, meander_gds(tmp_path))
    gds = {'doc_id': doc_id, 'cell': 'TOP', 'strip_um': 30.0}
    rows = client.post('/api/meander-design/routes', json={'gds': gds}).json()['routes']
    resonators = [r for r in rows if r['resonator']]
    assert [r['component'] for r in resonators] == ['strip_1'] and resonators[0]['n'] == made_up.N
    prof = client.post('/api/meander-design/preview', json={'gds': gds, 'opts': {'route': 'strip_1'}}).json()
    reference = job.read_route(made_up.make_design(made_up.meander_path(lead_in=300.0, tail=200.0)), 'res1')
    for key in ('n', 'd_um', 's_um', 'w_um', 'g_um'):
        assert prof['profile'][key] == pytest.approx(reference['profile'][key], rel=2e-3)
    assert [e['kind'] for e in prof['ends']] == [e['kind'] for e in reference['ends']] == ['open', 'short']
    # Without the strip split the shorted trace is part of the ground and there is no CPW to find.
    whole = client.post('/api/meander-design/routes', json={'gds': {'doc_id': doc_id, 'cell': 'TOP'}}).json()['routes']
    assert not any(r['resonator'] for r in whole)


def test_meander_open_line_is_its_own_body(client, tmp_path, opened, fake_palace):  # noqa: F811
    doc_id = opened(client, meander_gds(tmp_path, short_end=False))
    rows = client.post('/api/meander-design/routes', json={'gds': {'doc_id': doc_id, 'cell': 'TOP'}}).json()['routes']
    assert [r['component'] for r in rows if r['resonator']] == ['body_1']


def test_meander_estimate_from_a_gds_cell_matches_the_simulate_design(client, tmp_path, opened, fake_palace):  # noqa: F811
    doc_id = opened(client, meander_gds(tmp_path))
    gds = {'doc_id': doc_id, 'cell': 'TOP', 'strip_um': 30.0}
    opts = {'route': 'strip_1', 'f_min_ghz': 2, 'f_max_ghz': 12}
    start = client.post('/api/meander-design/estimate', json={'gds': gds, 'opts': opts})
    assert start.status_code == 200, start.text
    for _ in range(300):
        state = client.get('/api/meander-design/status').json()
        if state['state'] != 'running':
            break
        time.sleep(0.1)
    assert state['state'] == 'done', state
    reference = job.estimate(made_up.make_design(made_up.meander_path(lead_in=300.0, tail=200.0)), 'res1', 2.0, 12.0)
    assert state['result']['modes_ghz'] == pytest.approx(reference['modes_ghz'], rel=2e-3)
    assert state['result']['mesh']['cuts'][0]['traces'] == made_up.N


def test_meander_gds_source_needs_an_open_layout(client):
    res = client.post('/api/meander-design/routes', json={'gds': {'doc_id': 'nope', 'cell': 'TOP'}})
    assert res.status_code == 400 and 'not open' in res.json()['detail']
