"""Split body (backend/services/layout/split_body.py, POST /api/layout/split_body): a line drawn across an imported body
makes the pieces of metal it separates into separate components without changing the geometry.

The bodies here are small hand-made shapes in micrometers: a ground bar with a stub standing on it (a resonator shorted to
the ground), cut-out strips beside the stub, and a helper rectangle over it.
"""
from __future__ import annotations

import json

import pytest
from shapely.geometry import Polygon
from shapely.ops import unary_union

from backend.services.layout import document as docmod
from backend.services.layout import split_body as sb

# a T: ground (0..100, 0..40) with a stub (45..55, 40..100) standing on it, one polygon
T = [[0, 0], [100, 0], [100, 40], [55, 40], [55, 100], [45, 100], [45, 40], [0, 40]]
GAPS = [[[[40, 40], [45, 40], [45, 100], [40, 100]]], [[[55, 40], [60, 40], [60, 100], [55, 100]]]]
HELPER = [[[46, 60], [54, 60], [54, 90], [46, 90]]]


def shapes(*items):
    return json.dumps({'shapes': [{'role': r, 'polygons': p} for r, p in items]}, separators=(',', ':'))


def inst(iid='body', text=None, x=0.0, y=0.0, rotation=0.0, mirror=False, component='imported_polygons'):
    return {'id': iid, 'component': component, 'params': {'shapes': text or shapes(('1/0', [[T]]))},
            'x': x, 'y': y, 'rotation': rotation, 'mirror': mirror}


def doc_of(*instances, tool='gdsfactory', **extra):
    return {'tool': tool, 'name': 'd', 'instances': list(instances), 'connections': [], **extra}


def world(points_um, i):
    return [list(sb.to_world(p, i)) for p in points_um]


def geometry(text, kind=None):
    """The union of an instance's polygons (um, its own frame); only metal / cut / helper roles when `kind` is given."""
    polys = []
    for item in json.loads(text)['shapes']:
        if kind and sb._kind(item['role']) != kind:
            continue
        for rings in item['polygons']:
            polys.append(Polygon(rings[0], rings[1:]))
    return unary_union(polys)


def texts_of(out, ids):
    by_id = {i['id']: i for i in out['doc']['instances']}
    return [by_id[i]['params']['shapes'] for i in ids]


def test_a_straight_cut_across_the_stub_makes_two_components_and_keeps_the_geometry():
    i = inst()
    out = sb.split_body(doc_of(i), world([(30, 50), (70, 50)], i))
    assert out['split'] == ['body'] and out['new'] == ['body_2']
    keep, new = texts_of(out, ['body', 'body_2'])
    assert geometry(keep).area == pytest.approx(4000 + 100)  # the ground and the stub's foot stay with the id
    assert geometry(new).equals(Polygon([(45, 50), (55, 50), (55, 100), (45, 100)]))
    assert unary_union([geometry(keep), geometry(new)]).equals(Polygon(T))
    docmod.normalize(out['doc'])


def test_a_cut_along_a_shared_edge_separates_two_polygons_that_touch():
    ground = [[[0, 0], [100, 0], [100, 40], [0, 40]]]
    stub = [[[45, 40], [55, 40], [55, 100], [45, 100]]]
    i = inst(text=shapes(('1/0', [ground, stub])))
    out = sb.split_body(doc_of(i), world([(30, 40), (70, 40)], i))
    keep, new = texts_of(out, ['body', 'body_2'])
    # neither polygon was cut, so each is written back exactly as it was
    assert json.loads(keep)['shapes'][0]['polygons'] == [ground]
    assert json.loads(new)['shapes'][0]['polygons'] == [stub]


def test_a_polyline_cuts_off_a_corner():
    square = [[[0, 0], [100, 0], [100, 100], [0, 100]]]
    i = inst(text=shapes(('1/0', [square])))
    out = sb.split_body(doc_of(i), world([(50, -10), (50, 50), (110, 50)], i))
    keep, new = texts_of(out, ['body', 'body_2'])
    assert geometry(keep).area == pytest.approx(7500)
    assert geometry(new).equals(Polygon([(50, 0), (100, 0), (100, 50), (50, 50)]))


@pytest.mark.parametrize('line', [
    [(200, 200), (300, 300)],  # misses the body
    [(30, 50), (50, 50)],  # enters the stub and stops inside it
])
def test_a_line_that_separates_nothing_changes_nothing(line):
    i = inst()
    d = doc_of(i)
    out = sb.split_body(d, world(line, i))
    assert out['split'] == [] and out['new'] == [] and out['doc'] == d
    assert 'Nothing was changed' in out['message']


def test_a_line_through_metal_that_stays_connected_is_a_no_op():
    # a ring: one cut through one side leaves it in one piece
    ring = [[[0, 0], [100, 0], [100, 100], [0, 100]], [[20, 20], [80, 20], [80, 80], [20, 80]]]
    i = inst(text=shapes(('1/0', [ring])))
    out = sb.split_body(doc_of(i), world([(50, -10), (50, 30)], i))
    assert out['split'] == [] and 'does not separate' in out['message']


def test_cut_outs_and_helpers_go_with_the_body_they_border():
    i = inst(text=shapes(('1/0', [[T]]), ('1/1', GAPS), ('helper:100/0', [HELPER])))
    out = sb.split_body(doc_of(i), world([(30, 50), (70, 50)], i))
    keep, new = texts_of(out, ['body', 'body_2'])
    # the gaps are cut too: their feet (40..45 / 55..60, 40..50) stay with the ground, the rest goes with the stub
    assert geometry(keep, 'cut').area == pytest.approx(2 * 5 * 10)
    assert geometry(new, 'cut').area == pytest.approx(2 * 5 * 50)
    assert geometry(new, 'helper').equals(Polygon(HELPER[0]))
    assert geometry(keep, 'helper').is_empty
    # every role together is still exactly what it was
    for kind in ('metal', 'cut', 'helper'):
        assert unary_union([geometry(keep, kind), geometry(new, kind)]).equals(geometry(i['params']['shapes'], kind))


def test_a_cut_out_bordering_both_bodies_equally_goes_to_the_smaller():
    a = [[[0, 0], [100, 0], [100, 10], [0, 10]]]  # 1000 um2
    b = [[[0, 20], [100, 20], [100, 30], [0, 30]]]  # 1000 um2
    k = [[[100, 0], [110, 0], [110, 30], [100, 30]]]  # joins a and b on the right
    c = [[[0, 10], [100, 10], [100, 20], [0, 20]]]  # the cut-out between a and b
    i = inst(text=shapes(('1/0', [a, b, k]), ('1/1', [c])))
    # along x = 100 from y = 5 up: b comes off k; a stays on k (x = 100, y 0..5), and c's side on k is all on the cut
    out = sb.split_body(doc_of(i), world([(100, 5), (100, 35)], i))
    keep, new = texts_of(out, ['body', 'body_2'])
    assert geometry(new, 'metal').equals(Polygon(b[0]))
    assert geometry(new, 'cut').equals(Polygon(c[0]))  # 100 um each side; b (1000) is smaller than a + k (1300)


@pytest.mark.parametrize('pose', [
    {'x': 1.0, 'y': 2.0, 'rotation': 90, 'mirror': True},
    {'x': -0.5, 'y': 0.25, 'rotation': 180, 'mirror': False},
    {'x': 0.3, 'y': -1.2, 'rotation': 30, 'mirror': True, 'tool': 'metal'},
])
def test_a_rotated_or_mirrored_body_is_cut_where_the_line_is_and_its_geometry_is_unchanged(pose):
    tool = pose.pop('tool', 'gdsfactory')
    i = inst(text=shapes(('1/0', [[T]]), ('1/1', GAPS), ('helper:100/0', [HELPER])),
             component='ImportedPolygons' if tool == 'metal' else 'imported_polygons', **pose)
    out = sb.split_body(doc_of(i, tool=tool), world([(30, 50), (70, 50)], i))
    assert out['split'] == ['body']
    keep, new = texts_of(out, ['body', 'body_2'])
    assert geometry(new, 'metal').equals(Polygon([(45, 50), (55, 50), (55, 100), (45, 100)]))
    for kind in ('metal', 'cut', 'helper'):
        assert unary_union([geometry(keep, kind), geometry(new, kind)]).equals(geometry(i['params']['shapes'], kind))
    for n in out['doc']['instances']:  # same component, same pose
        assert {k: n[k] for k in ('component', 'x', 'y', 'rotation', 'mirror')} == {k: i[k] for k in ('component', 'x', 'y', 'rotation', 'mirror')}


def test_the_largest_body_keeps_the_id_and_new_ids_are_valid_and_unique():
    # three stubs on a bar; the cut takes the tops off all three
    bar = [[0, 0], [100, 0], [100, 10], [80, 10], [80, 60], [70, 60], [70, 10], [55, 10], [55, 60], [45, 60], [45, 10],
           [30, 10], [30, 60], [20, 60], [20, 10], [0, 10]]
    i = inst('ground', text=shapes(('1/0', [[bar]])))
    other = {**inst('ground_2'), 'x': 5.0}  # an id the new ones must not take
    d = doc_of(i, other, terminations=[{'id': 't1', 'instance': 'ground', 'hint': [0.0, 0.0]}],
               gds_layers=[{'id': 'ground', 'layer': 7, 'datatype': 0}])
    out = sb.split_body(d, world([(-5, 40), (105, 40)], i))
    assert out['split'] == ['ground'] and len(out['new']) == 3
    ids = [n['id'] for n in out['doc']['instances']]
    assert len(ids) == len(set(ids)) and 'ground_2' not in out['new']
    assert all(docmod._ID.match(n) and n not in docmod.RESERVED for n in ids)
    by_id = {n['id']: n for n in out['doc']['instances']}
    areas = {n: geometry(by_id[n]['params']['shapes']).area for n in ['ground'] + out['new']}
    assert areas['ground'] == max(areas.values()) == pytest.approx(1000 + 3 * 300)
    norm = docmod.normalize(out['doc'])
    assert norm['terminations'][0]['instance'] == 'ground'
    assert {e['id'] for e in norm['gds_layers']} == {'ground', *out['new']}


def test_only_imported_bodies_on_the_chosen_chip_are_cut():
    i = inst()
    q = {'id': 'Q1', 'component': 'pad', 'params': {}, 'x': 0, 'y': 0, 'rotation': 0, 'mirror': False}
    stack = [{'id': 'bottom', 'thickness': 0.5}, {'id': 'top', 'thickness': 0.45, 'gap': 0.012}]
    d = doc_of({**i, 'chip': 'top'}, q, stack=stack)
    assert sb.split_body(d, world([(30, 50), (70, 50)], i), chip='bottom')['split'] == []
    assert sb.split_body(d, world([(30, 50), (70, 50)], i), chip='top')['split'] == ['body']


def test_a_gap_takes_a_strip_out_along_the_line():
    i = inst()
    out = sb.split_body(doc_of(i), world([(30, 50), (70, 50)], i), gap_um=2.0)
    keep, new = texts_of(out, ['body', 'body_2'])
    assert geometry(new).equals(Polygon([(45, 51), (55, 51), (55, 100), (45, 100)]))
    assert geometry(keep).area == pytest.approx(4000 + 90)


@pytest.mark.parametrize('points', [[[0, 0]], [[0, 0], [0, 0]], [[0, 0], [float('nan'), 1]]])
def test_a_line_without_length_is_refused(points):
    with pytest.raises(docmod.LayoutDocError):
        sb.split_body(doc_of(inst()), points)


def test_the_endpoint_splits_and_says_when_nothing_changed(client):
    i = inst()
    r = client.post('/api/layout/split_body', json={'doc': doc_of(i), 'points': world([(30, 50), (70, 50)], i)})
    assert r.status_code == 200
    body = r.json()
    assert body['split'] == ['body'] and [n['id'] for n in body['doc']['instances']] == ['body', 'body_2']
    r = client.post('/api/layout/split_body', json={'doc': doc_of(i), 'points': [[5, 5], [6, 6]]})
    assert r.status_code == 200 and r.json()['split'] == [] and 'Nothing was changed' in r.json()['message']
    r = client.post('/api/layout/split_body', json={'doc': doc_of(i), 'points': [[0, 0]]})
    assert r.status_code == 400 and 'at least two points' in r.json()['detail']
    r = client.post('/api/layout/split_body', json={'doc': {'tool': 'nope'}, 'points': [[0, 0], [1, 1]]})
    assert r.status_code == 400
