"""Integration tests for /api/gds-import/*: recreate a GDS file in a design tool, with real engine host processes.

The GDS files are made by building a known design with the tool and writing what it drew (metal and cut-out of every layer)
as a flat file, so the import has to find the components again from geometry alone. gdswell / gdsfactory run in the
Python 3.13 layout environment (skipped when it is not set up); Qiskit Metal runs in the app's own.
"""
import time

import klayout.db as db
import pytest

from backend.services import script_kind
from backend.services.gds_import import roles as rl
from backend.services.layout import manager

needs_layout_env = pytest.mark.skipif(script_kind.layout_python() is None, reason='layout environment not set up')


@pytest.fixture(scope='module', autouse=True)
def _stop_hosts():
    yield
    manager.shutdown()


@pytest.fixture(autouse=True)
def _layouts_dir(tmp_path, monkeypatch):
    monkeypatch.setenv('QUDES_LAYOUT_DIR', str(tmp_path / 'layouts'))


def write_gds(roles, path, flat_name='TOP'):
    layout = db.Layout()
    layout.dbu = 0.001
    top = layout.create_cell(flat_name)
    for key, region in roles.items():
        if key.startswith('helper:'):
            layer, _, dt = key[7:].partition('/')
            dt = dt or '0'
        else:
            layer, _, dt = key.partition('/')
        top.shapes(layout.layer(int(layer), int(dt))).insert(region)
    layout.write(str(path))


def gds_of(doc, path):
    built = manager.build(doc)
    assert built['errors'] == {}
    write_gds(rl.design_roles(built['design']), path)
    return rl.design_roles(built['design'])


def run(client, body, timeout=300):
    job = client.post('/api/gds-import/convert', json=body)
    assert job.status_code == 200, job.text
    jid = job.json()['job']
    t0 = time.time()
    while time.time() - t0 < timeout:
        st = client.get(f'/api/gds-import/jobs/{jid}').json()
        if st['status'] != 'running':
            return st
        time.sleep(0.5)
    raise AssertionError('the import did not finish')


def library_components(result):
    return sorted(i['component'] for i in result['instances'] if i['kind'] == 'library')


# --- looking at a file ---------------------------------------------------------------------------------------------------

def test_analyze_lists_layers_with_their_roles(client, tmp_path):
    a = db.Region(db.Box(0, 0, 100000, 20000))
    write_gds({'1/0': a, '1/1': db.Region(db.Box(-5000, -5000, 105000, 25000)), 'helper:20/0': db.Region(db.Box(0, 0, 1000, 1000))}, tmp_path / 'a.gds')
    body = client.post('/api/gds-import/analyze', json={'path': str(tmp_path / 'a.gds')}).json()
    assert {l['key']: l['role'] for l in body['layers']} == {'1/0': 'metal', '1/1': 'cut', '20/0': 'helper'}
    assert body['bbox'] == [-5.0, -5.0, 105.0, 25.0]
    again = client.post('/api/gds-import/analyze', json={'path': str(tmp_path / 'a.gds'), 'layers': {'20/0': 'ignore'}}).json()
    assert next(l for l in again['layers'] if l['key'] == '20/0')['role'] == 'ignore'


def test_analyze_a_missing_file_is_a_400(client, tmp_path):
    res = client.post('/api/gds-import/analyze', json={'path': str(tmp_path / 'nope.gds')})
    assert res.status_code == 400 and 'nope.gds' in res.json()['detail']


def test_unknown_tool_and_unknown_job(client, tmp_path):
    assert client.post('/api/gds-import/convert', json={'path': 'x.gds', 'tool': 'devicelayout'}).status_code == 400
    assert client.get('/api/gds-import/jobs/nope').status_code == 404


def test_a_job_on_a_missing_file_ends_in_an_error(client, tmp_path):
    st = run(client, {'path': str(tmp_path / 'nope.gds'), 'tool': 'metal'})
    assert st['status'] == 'error' and 'nope.gds' in st['error']


# --- recreating ----------------------------------------------------------------------------------------------------------

def test_metal_import_recognizes_library_components_and_matches_the_file(client, tmp_path):
    doc = {'tool': 'metal', 'name': 'src', 'chip': {'size_x': 4, 'size_y': 3},
           'instances': [{'id': 'Q1', 'component': 'TransmonPocket', 'x': -1.0, 'rotation': 90,
                          'params': {'pad_width': '520um', 'pad_gap': '40um', 'pocket_height': '700um'}},
                         {'id': 'L1', 'component': 'LaunchpadWirebond', 'x': 1.2, 'y': 0.4}],
           'connections': []}
    source = gds_of(doc, tmp_path / 'src.gds')
    st = run(client, {'path': str(tmp_path / 'src.gds'), 'tool': 'metal', 'save': True, 'name': 'recreated'})
    assert st['status'] == 'done', st
    res = st['result']
    assert res['validation']['equivalent'], res['validation']
    assert 'TransmonPocket' in library_components(res) and 'LaunchpadWirebond' in library_components(res)
    pocket = next(i for i in res['instances'] if i['component'] == 'TransmonPocket')
    assert pocket['params'] == {'pad_width': '520um', 'pad_gap': '40um', 'pocket_height': '700um'} and pocket['exact']
    # what Simulate loads is written next to the document
    assert res['files']['script_path'].endswith('recreated.py') and res['files']['document_path'].endswith('.design.json')
    script = open(res['files']['script_path'], encoding='utf-8').read()
    assert 'TransmonPocket' in script
    # and rebuilding the saved document reproduces the file
    rebuilt = rl.design_roles(manager.build(res['doc'])['design'])
    from backend.services.gds_import import compare

    assert compare.report(source, rebuilt, 0.02)['equivalent']


def test_geometry_no_library_component_has_is_kept_as_polygons_and_still_matches(client, tmp_path):
    star = db.Polygon([db.Point(x, y) for x, y in [(0, 0), (300000, 20000), (150000, 160000), (310000, 330000), (20000, 300000)]])
    hole = db.Polygon([db.Point(x, y) for x, y in [(80000, 80000), (140000, 90000), (110000, 150000)]])
    star.insert_hole(list(hole.each_point_hull()))
    write_gds({'1/0': db.Region(star), '1/1': db.Region(db.Box(-30000, -30000, 340000, 360000)),
               'helper:20/0': db.Region(db.Box(10000, 10000, 20000, 20000))}, tmp_path / 'odd.gds')
    st = run(client, {'path': str(tmp_path / 'odd.gds'), 'tool': 'metal', 'mode': 'polygons'})
    assert st['status'] == 'done', st
    res = st['result']
    assert [i['kind'] for i in res['instances']] == ['custom']
    assert res['validation']['equivalent'] and res['validation']['max_dev_um'] == 0.0
    assert {r['role'] for r in res['validation']['roles']} == {'1/0', '1/1', 'helper:20'}  # the hole and the helper survive


def test_a_file_off_center_is_moved_to_the_middle_of_the_chip(client, tmp_path):
    write_gds({'1/0': db.Region(db.Box(5_000_000, 5_000_000, 5_300_000, 5_020_000))}, tmp_path / 'far.gds')
    res = run(client, {'path': str(tmp_path / 'far.gds'), 'tool': 'metal', 'mode': 'polygons'})['result']
    assert res['validation']['equivalent']
    assert res['offset_um'] == [-5150.0, -5010.0]
    assert abs(res['doc']['instances'][0]['x']) < 0.2  # mm


@needs_layout_env
def test_gdswell_import_recognizes_waveguide_parts(client, tmp_path):
    doc = {'tool': 'gdswell', 'name': 'src', 'chip': {'size_x': 4, 'size_y': 3},
           'instances': [{'id': 'L', 'component': 'launcher', 'x': -1.2, 'params': {'pad_length': 250.0, 'taper_length': 140.0}},
                         {'id': 'S', 'component': 'straight', 'x': 0.8, 'y': 0.3, 'params': {'length': 420.0}},
                         # a bend at its default radius: the fit does not recover another radius of gdswell's bend
                         {'id': 'B', 'component': 'bend_circular', 'x': 0.8, 'y': -0.6, 'rotation': 180, 'params': {}}],
           'connections': []}
    gds_of(doc, tmp_path / 'src.gds')
    res = run(client, {'path': str(tmp_path / 'src.gds'), 'tool': 'gdswell'}, timeout=600)['result']
    assert res['validation']['equivalent'], res['validation']
    assert library_components(res) == ['bend_circular', 'launcher', 'straight']
    by = {i['component']: i for i in res['instances']}
    assert by['straight']['params'] == {'length': 420.0}


def test_canceling_a_job_ends_it(client, tmp_path):
    star = db.Polygon([db.Point(x, y) for x, y in [(0, 0), (300000, 20000), (150000, 160000), (310000, 330000), (20000, 300000)]])
    write_gds({'1/0': db.Region(star)}, tmp_path / 'c.gds')
    jid = client.post('/api/gds-import/convert', json={'path': str(tmp_path / 'c.gds'), 'tool': 'metal'}).json()['job']
    client.post(f'/api/gds-import/jobs/{jid}/cancel')
    for _ in range(600):
        st = client.get(f'/api/gds-import/jobs/{jid}').json()
        if st['status'] != 'running':
            break
        time.sleep(0.5)
    assert st['status'] in ('cancelled', 'done')  # done when the job finished before the cancel got there
