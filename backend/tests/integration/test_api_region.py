"""Simulation region: /api/design/region + its effect on geometry and GDS."""
import gdstk
import pytest
from shapely.geometry import Polygon

from backend.services import design_loader
from backend.services.geometry_export import compute_ground
from backend.services.region import cut_pieces


def _sq(x0, y0, w, h=None):
    h = w if h is None else h
    return [[[x0, y0], [x0 + w, y0], [x0 + w, y0 + h], [x0, y0 + h], [x0, y0]]]


def _shape(i, comp, el, polys, subtract=False, lines=None):
    return {'id': i, 'component': comp, 'element': el, 'kind': 'poly', 'layer': 1, 'chip': 'main',
            'subtract': subtract, 'helper': False, 'polygons': polys, 'lines': lines or []}


@pytest.fixture
def chip(tmp_path):
    """4 x 2 mm chip: pad A (left), pad B (right), a feedline crossing x=0,
    each with its cutout."""
    shapes = [
        _shape(0, 'A', 'pad', [_sq(-1.6, -0.1, 0.2)]),
        _shape(1, 'A', 'gap', [_sq(-1.7, -0.2, 0.4)], subtract=True),
        _shape(2, 'B', 'pad', [_sq(1.4, -0.1, 0.2)]),
        _shape(3, 'B', 'gap', [_sq(1.3, -0.2, 0.4)], subtract=True),
        _shape(4, 'feed', 'trace', [_sq(-1.0, 0.5, 2.0, 0.01)]),
        _shape(5, 'feed', 'cut', [_sq(-1.0, 0.494, 2.0, 0.022)], subtract=True),
        _shape(6, 'feed', 'wire', [], lines=[[[-1.0, 0.8], [1.0, 0.8]]]),
    ]
    chips = [{'name': 'main', 'bounds': [-2.0, -1.0, 2.0, 1.0], 'material': 'silicon', 'size_z': -0.75}]
    comps = [{'name': n, 'id': i, 'class_name': 'X', 'module': 'm', 'shape_count': 2, 'options': {},
              'pins': [{'name': 'p', 'middle': m, 'normal': [1, 0], 'width': 0.01, 'gap': 0.006}]}
             for i, (n, m) in enumerate([('A', [-1.5, 0.0]), ('B', [1.5, 0.0]), ('feed', [1.0, 0.505])])]
    design = {'units': 'mm', 'bounds': [-2, -1, 2, 1], 'chips': chips, 'layers': [1], 'shapes': shapes,
              'ground': compute_ground(chips, shapes), 'components': comps, 'variables': {}}
    script = tmp_path / 'chip.py'
    script.write_text('# chip', encoding='utf-8')
    design_loader._current = {'ok': True, 'script_path': str(script), 'log': '', 'design': design}
    return tmp_path


def _ground_area(design):
    return sum(Polygon(p[0], p[1:]).area for g in design['ground'] for p in g['polygons'])


def test_objects_region_keeps_only_those_objects(client, chip):
    body = client.post('/api/design/region', json={'region': {'method': 'objects', 'components': ['A']}}).json()
    d = body['design']
    assert {s['component'] for s in d['shapes']} == {'A'}
    assert [c['name'] for c in d['components']] == ['A']
    # Tight bounding box of A (its gap cutout), no extra ground.
    assert d['chips'][0]['bounds'] == [-1.7, -0.2, -1.3, 0.2]
    assert d['chips'][0]['material'] == 'silicon'  # chip properties carried over
    # The bbox is exactly A's cutout, so without extra ground there is no
    # ground plane at all - why the per-side extension exists.
    assert _ground_area(d) == pytest.approx(0.0, abs=1e-12)
    assert body['full_design']['shapes'] and len(body['full_design']['shapes']) == 7
    assert body['region']['method'] == 'objects'


def test_extra_ground_per_side(client, chip):
    region = {'method': 'objects', 'components': ['A'],
              'extend': {'left': 100, 'right': 0, 'top': 50, 'bottom': 0}}  # um
    d = client.post('/api/design/region', json={'region': region}).json()['design']
    assert d['chips'][0]['bounds'] == [pytest.approx(-1.8), -0.2, -1.3, pytest.approx(0.25)]
    assert d['region']['inner'] == [-1.7, -0.2, -1.3, 0.2]
    # More ground, same cutout.
    assert _ground_area(d) == pytest.approx(0.5 * 0.45 - 0.16)


def test_cut_region_clips_at_the_lines(client, chip):
    region = {'method': 'cut', 'rect': [0.0, -1.0, 2.0, 1.0], 'cuts': {'x': [0.0], 'y': []}}
    d = client.post('/api/design/region', json={'region': region}).json()['design']
    comps = {s['component'] for s in d['shapes']}
    assert comps == {'B', 'feed'}
    trace = next(s for s in d['shapes'] if s['element'] == 'trace')
    xs = [p[0] for p in trace['polygons'][0][0]]
    assert min(xs) == pytest.approx(0.0) and max(xs) == pytest.approx(1.0)  # clipped at x=0
    wire = next(s for s in d['shapes'] if s['element'] == 'wire')
    assert wire['lines'][0][0][0] == pytest.approx(0.0)
    assert d['chips'][0]['bounds'] == [0.0, -1.0, 2.0, 1.0]
    # Pins outside the kept piece are dropped (A's pin), inside kept.
    assert {c['name'] for c in d['components']} == {'B', 'feed'}
    assert all(c['pins'] for c in d['components'])


def test_region_is_used_for_gds_export(client, chip):
    client.post('/api/design/region', json={'region': {'method': 'objects', 'components': ['B']}})
    settings = {'model': {'project_name': 'part', 'junction_layer': 14, 'ground_as_metal': True}}
    out = client.post('/api/sim/export-gds', json={'settings': settings}).json()
    polys = [p for p in gdstk.read_gds(out['path']).top_level()[0].polygons if p.layer == 1]
    xs = [x for p in polys for x, _ in p.points]
    # Only B's pad (200 um wide), and the exported region is centered on the origin.
    assert min(xs) == pytest.approx(-100) and max(xs) == pytest.approx(100)


def test_region_survives_boolean_edits_and_clears(client, chip):
    client.post('/api/design/region', json={'region': {'method': 'objects', 'components': ['A', 'B']}})
    body = client.post('/api/design/boolean', json={'op': 'unite', 'ids': [0, 2]}).json()
    assert body['region']['method'] == 'objects'
    assert len(body['design']['shapes']) == 3  # united pad + two gaps; feed excluded
    cleared = client.post('/api/design/region', json={'region': None}).json()
    assert cleared['region'] is None and cleared['full_design'] is None
    assert len(cleared['design']['shapes']) == 6


@pytest.mark.parametrize('region, msg', [
    ({'method': 'objects', 'components': []}, 'at least one'),
    ({'method': 'objects', 'components': ['nope']}, 'missing from the design'),
    ({'method': 'cut', 'rect': None}, 'Pick the piece'),
    ({'method': 'cut', 'rect': [1, 0, 0, 1]}, 'no area'),
    ({'method': 'cut', 'rect': [5, 5, 6, 6]}, 'Nothing'),
    ({'method': 'objects', 'components': ['A'], 'extend': {'left': -1}}, 'negative'),
    ({'method': 'blob'}, 'Unknown'),
])
def test_invalid_regions(client, chip, region, msg):
    res = client.post('/api/design/region', json={'region': region})
    assert res.status_code == 400
    assert msg in res.json()['detail']


def test_cut_pieces_grid():
    pieces = cut_pieces([0, 0, 4, 2], {'x': [1, 3, 9], 'y': [1]})  # 9 is outside: ignored
    assert len(pieces) == 6
    assert [0, 0, 1, 1] in pieces and [3, 1, 4, 2] in pieces


def test_region_response_carries_computed_rectangles(client, chip):
    region = {'method': 'objects', 'components': ['A'], 'extend': {'left': 100}}
    body = client.post('/api/design/region', json={'region': region}).json()
    assert body['region']['inner'] == [-1.7, -0.2, -1.3, 0.2]
    assert body['region']['outer'][0] == pytest.approx(-1.8)
    assert client.get('/api/design/current').json()['region']['outer'][0] == pytest.approx(-1.8)
