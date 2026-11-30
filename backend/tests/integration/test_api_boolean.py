"""/api/design/boolean, /undo, /redo against a synthetic (no Metal run) design."""
import pytest
from shapely.geometry import Polygon

from backend.services import design_loader
from backend.services.geometry_export import compute_ground


def _square(x0, y0, size):
    return [[[x0, y0], [x0 + size, y0], [x0 + size, y0 + size], [x0, y0 + size], [x0, y0]]]


def _shape(id_, component, element, polygons, *, subtract=False, layer=1, lines=None):
    return {
        'id': id_, 'component': component, 'element': element, 'kind': 'poly', 'layer': layer,
        'chip': 'main', 'subtract': subtract, 'helper': False, 'polygons': polygons, 'lines': lines or [],
    }


@pytest.fixture
def synthetic_design():
    shapes = [
        _shape(0, 'A', 'sq', [_square(0, 0, 1)]),
        _shape(1, 'B', 'sq', [_square(0.5, 0, 1)]),        # overlaps A
        _shape(2, 'C', 'sq', [_square(5, 5, 1)]),          # far away from A/B
        _shape(3, 'D', 'hole', [_square(0.25, 0.25, 0.5)]),  # inside A
        _shape(4, 'E', 'gap', [_square(-3, -3, 1)], subtract=True),
        _shape(5, 'F', 'gap', [_square(-1.5, -3, 1)], subtract=True),
        _shape(6, 'G', 'wire', [], lines=[[[0, 0], [1, 1]]]),
        _shape(7, 'H', 'sq', [_square(0, 0, 1)], layer=2),
    ]
    chips = [{'name': 'main', 'bounds': [-5.0, -5.0, 7.0, 7.0]}]
    design = {
        'units': 'mm', 'bounds': [-5.0, -5.0, 7.0, 7.0], 'chips': chips, 'layers': [1, 2],
        'components': [{'name': n, 'id': i, 'class_name': 'X', 'module': 'm', 'shape_count': 1, 'options': {}}
                       for i, n in enumerate('ABCDEFGH')],
        'shapes': shapes, 'ground': compute_ground(chips, shapes), 'variables': {},
    }
    design_loader._current = {'ok': True, 'script_path': 'C:/x.py', 'log': '', 'design': design}
    return design


def _area(shape):
    return sum(Polygon(p[0], p[1:]).area for p in shape['polygons'])


def _by_id(body, id_):
    return next(s for s in body['design']['shapes'] if s['id'] == id_)


def test_unite_overlapping_merges_into_one_polygon(client, synthetic_design):
    res = client.post('/api/design/boolean', json={'op': 'unite', 'ids': [0, 1]})
    assert res.status_code == 200
    body = res.json()
    new = _by_id(body, body['new_shape_id'])
    assert len(new['polygons']) == 1
    assert _area(new) == pytest.approx(1.5)
    ids = {s['id'] for s in body['design']['shapes']}
    assert 0 not in ids and 1 not in ids
    assert new['component'] == 'A'  # body belongs to the first-selected shape's component
    assert body['can_undo'] is True


def test_unite_disjoint_stays_separate_polygons(client, synthetic_design):
    body = client.post('/api/design/boolean', json={'op': 'unite', 'ids': [0, 2]}).json()
    new = _by_id(body, body['new_shape_id'])
    # Logically one body, physically still two separate squares - no bridging.
    assert len(new['polygons']) == 2
    assert _area(new) == pytest.approx(2.0)


def test_subtract_consumes_tools_by_default(client, synthetic_design):
    body = client.post('/api/design/boolean', json={'op': 'subtract', 'ids': [0, 3]}).json()
    new = _by_id(body, body['new_shape_id'])
    assert _area(new) == pytest.approx(1 - 0.25)
    assert len(new['polygons'][0]) == 2  # exterior + one hole
    assert 3 not in {s['id'] for s in body['design']['shapes']}


def test_subtract_keep_tools(client, synthetic_design):
    body = client.post('/api/design/boolean', json={'op': 'subtract', 'ids': [0, 3], 'keep_tools': True}).json()
    assert 3 in {s['id'] for s in body['design']['shapes']}


def test_subtract_order_matters(client, synthetic_design):
    body = client.post('/api/design/boolean', json={'op': 'subtract', 'ids': [1, 0]}).json()
    new = _by_id(body, body['new_shape_id'])
    assert new['component'] == 'B'
    assert _area(new) == pytest.approx(0.5)


def test_uniting_cutouts_updates_ground_plane(client, synthetic_design):
    before = sum(Polygon(p[0], p[1:]).area for g in synthetic_design['ground'] for p in g['polygons'])
    body = client.post('/api/design/boolean', json={'op': 'unite', 'ids': [4, 5]}).json()
    assert _by_id(body, body['new_shape_id'])['subtract'] is True
    after = sum(Polygon(p[0], p[1:]).area for g in body['design']['ground'] for p in g['polygons'])
    assert after == pytest.approx(before)  # same cutouts, now one body

    body = client.post('/api/design/boolean', json={'op': 'subtract', 'ids': [body['new_shape_id'], 0]}).json()
    # Metal A doesn't overlap the cutouts, so nothing changes geometrically.
    after2 = sum(Polygon(p[0], p[1:]).area for g in body['design']['ground'] for p in g['polygons'])
    assert after2 == pytest.approx(before)


@pytest.mark.parametrize('ids, message', [
    ([0], 'at least two'),
    ([0, 7], 'same chip and layer'),
    ([0, 4], 'metal with a cutout'),
    ([0, 6], 'Zero-width'),
    ([0, 99], 'Unknown shape'),
    ([0, 0], 'twice'),
])
def test_unite_rejects_invalid_selections(client, synthetic_design, ids, message):
    res = client.post('/api/design/boolean', json={'op': 'unite', 'ids': ids})
    assert res.status_code == 400
    assert message in res.json()['detail']
    assert client.get('/api/design/current').json()['can_undo'] is False


def test_subtract_everything_is_an_error(client, synthetic_design):
    res = client.post('/api/design/boolean', json={'op': 'subtract', 'ids': [3, 0]})
    assert res.status_code == 400


def test_undo_redo(client, synthetic_design):
    original_ids = [s['id'] for s in synthetic_design['shapes']]
    body = client.post('/api/design/boolean', json={'op': 'unite', 'ids': [0, 1]}).json()
    united_ids = [s['id'] for s in body['design']['shapes']]

    undone = client.post('/api/design/undo').json()
    assert [s['id'] for s in undone['design']['shapes']] == original_ids
    assert undone['can_undo'] is False and undone['can_redo'] is True

    redone = client.post('/api/design/redo').json()
    assert [s['id'] for s in redone['design']['shapes']] == united_ids
    assert redone['can_redo'] is False

    # Current design reflects the edits (survives a page reload).
    assert [s['id'] for s in client.get('/api/design/current').json()['design']['shapes']] == united_ids


def test_boolean_without_design_is_409(client):
    assert client.post('/api/design/boolean', json={'op': 'unite', 'ids': [0, 1]}).status_code == 409


def test_merge_into_ground_and_undo(client, synthetic_design):
    res = client.post('/api/design/boolean', json={'op': 'ground', 'ids': [2]})
    assert res.status_code == 200, res.text
    body = res.json()
    assert next(s for s in body['design']['shapes'] if s['id'] == 2)['ground'] is True
    assert body['can_undo']
    undone = client.post('/api/design/undo').json()
    assert not next(s for s in undone['design']['shapes'] if s['id'] == 2).get('ground')
    assert client.post('/api/design/boolean', json={'op': 'ground', 'ids': [4]}).status_code == 400  # cutout


def test_set_junctions_endpoint(client, synthetic_design):
    spec = {'wires': [{'id': 'w1', 'points': [[0, 0.5], [2, 0.5]], 'width_um': 3}],
            'points': [{'id': 'p1', 'name': 'JJ1', 'wire': 'w1', 'pos': [1, 0.6], 'length_um': 2}]}
    res = client.post('/api/design/junctions', json=spec)
    assert res.status_code == 200, res.text
    d = res.json()['design']
    assert d['jj_wires'][0]['width_um'] == 3
    assert d['jj_points'][0]['pos'] == [1.0, 0.5] and d['jj_points'][0]['length_um'] == 2
    bad = client.post('/api/design/junctions', json={'wires': [], 'points': [{'wire': 'x'}]})
    assert bad.status_code == 400
    assert client.post('/api/design/undo').json()['design'].get('jj_wires') in (None, [])


def test_open_end_propose_and_set(client, synthetic_design):
    # Square A (0..1 mm) sits inside the chip's ground-free area; pick its right edge.
    prop = client.post('/api/design/open-ends/propose', json={'edge': [[1, 0], [1, 1]], 'layer': 1})
    assert prop.status_code == 200, prop.text
    p = prop.json()
    assert p['normal'][0] > 0.99  # outward, away from the metal
    res = client.post('/api/design/open-ends', json={'ends': [{**p, 'name': 'open1'}]})
    assert res.status_code == 200, res.text
    d = res.json()['design']
    assert d['open_ends'][0]['name'] == 'open1' and len(d['open_ends'][0]['polygon'][0]) == 5
    assert client.post('/api/design/undo').json()['design'].get('open_ends') in (None, [])
    assert client.post('/api/design/open-ends', json={'ends': [{'edge': [[0, 0], [0, 0]], 'normal': [1, 0]}]}).status_code == 400
