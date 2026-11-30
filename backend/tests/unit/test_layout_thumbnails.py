"""The palette pictures of the Design tab's library components (services/layout/thumbnails.py, GET /api/layout/thumbnail).

- a component built alone is drawn as SVG paths in a 100-unit box, metal and cut-outs apart, y up;
- the picture is kept on disk and not built again while the component's file is unchanged;
- a file edited (by hand, outside the app) gives a new key: the picture is built again and the old one removed;
- a component that does not build gets {ok: false} (the palette's placeholder), kept like a picture; an engine that
  cannot be reached is a 502 and nothing is kept;
- the library tells the page each picture's key, without the component's file path.

The engine is a stand-in here; backend/tests/integration/test_api_layout_thumbnails.py builds real ones.
"""
from __future__ import annotations

import os

import pytest

from backend.services.layout import manager, thumbnails

SQUARE = [[[0.0, 0.0], [0.2, 0.0], [0.2, 0.1], [0.0, 0.1]]]  # mm: 0.2 wide, 0.1 high
POCKET = [[[-0.1, -0.1], [0.3, -0.1], [0.3, 0.2], [-0.1, 0.2]]]


@pytest.fixture
def engine(tmp_path, monkeypatch):
    """A one-component library whose file is `source`, and an engine that counts its thumbnail builds."""
    monkeypatch.setenv('QUDES_DATA_DIR', str(tmp_path / 'data'))
    source = tmp_path / 'pad.py'
    source.write_text('# v1\n', encoding='utf-8')
    state = {'builds': 0, 'answer': {'shapes': [{'subtract': True, 'polygons': [POCKET]}, {'subtract': False, 'polygons': [SQUARE]}],
                                     'error': None}}

    def call(tool, op, args=None, timeout=None):
        assert op == 'thumbnail' and args['doc']['instances'][0]['component'] == 'pad'
        assert args['doc']['instances'][0]['params'] == {}  # its defaults
        state['builds'] += 1
        if isinstance(state['answer'], Exception):
            raise state['answer']
        return state['answer']

    monkeypatch.setattr(manager, '_call', call)
    monkeypatch.setattr(manager, '_cache', {'status': {'gdswell': {'version': 'gdswell 1'}}})
    monkeypatch.setattr(manager, 'library', lambda tool: [{'name': 'pad', 'source': str(source)}])
    state['source'] = source
    return state


def test_a_component_is_drawn_in_a_100_unit_box_metal_and_cutouts_apart():
    pic = thumbnails.draw([{'subtract': True, 'polygons': [POCKET]}, {'subtract': False, 'polygons': [SQUARE]}])
    assert pic['view'] == [0, 0, 100, 75]  # 0.4 x 0.3 mm, the longer side 100
    # 250 units per mm; the square is x 0.1..0.3 mm from the left and (y up, flipped in SVG) 0.1..0.2 mm from the top
    assert pic['metal'] == 'M25 50L75 50L75 25L25 25Z'
    assert pic['gap'] == 'M0 75L100 75L100 0L0 0Z'
    assert thumbnails.draw([]) is None and thumbnails.draw([{'polygons': [[[[0, 0], [1, 0]]]]}]) is None


def test_a_cell_drawn_only_on_other_layers_is_drawn_from_them():
    # a junction, airbridge, bump or TSV cell has shapes only on its own layer (helper): those are the picture
    alone = thumbnails.draw([{'subtract': False, 'helper': True, 'polygons': [SQUARE]}])
    assert alone['view'] == [0, 0, 100, 50] and alone['metal'] == 'M0 50L100 50L100 0L0 0Z'
    # next to metal they are left out: a qubit's junction does not set the picture's frame
    beside = thumbnails.draw([{'subtract': False, 'polygons': [SQUARE]}, {'subtract': False, 'helper': True, 'polygons': [POCKET]}])
    assert beside == alone


def test_the_picture_is_kept_on_disk_until_the_file_changes(client, engine):
    first = client.get('/api/layout/thumbnail/gdswell/pad').json()
    assert first['ok'] and first['metal'] and first['gap'] and engine['builds'] == 1
    assert client.get('/api/layout/thumbnail/gdswell/pad').json() == first and engine['builds'] == 1  # from the cache
    kept = list((thumbnails.cache_dir() / 'gdswell').glob('pad.*.json'))
    assert len(kept) == 1 and str(kept[0]).startswith(os.environ['QUDES_DATA_DIR'])

    # the file edited outside the app: a new key, built again, the old picture gone
    engine['source'].write_text('# v2, a bigger pad\n', encoding='utf-8')
    second = client.get('/api/layout/thumbnail/gdswell/pad').json()
    assert second['key'] != first['key'] and engine['builds'] == 2
    assert [p.name for p in (thumbnails.cache_dir() / 'gdswell').glob('pad.*.json')] == [f"pad.{second['key']}.json"]


def test_the_library_gives_each_picture_key_and_a_matching_key_is_cached_by_the_browser(client, engine, monkeypatch):
    monkeypatch.setattr(manager, 'route_params', lambda tool: [])
    monkeypatch.setattr(manager, 'library_warnings', lambda tool: [])
    comp = client.get('/api/layout/library/gdswell').json()['components'][0]
    assert 'source' not in comp and comp['thumb']
    r = client.get(f"/api/layout/thumbnail/gdswell/pad?key={comp['thumb']}")
    assert r.json()['key'] == comp['thumb'] and 'immutable' in r.headers['cache-control']
    assert client.get('/api/layout/thumbnail/gdswell/pad?key=stale').headers['cache-control'] == 'no-cache'


def test_a_component_that_does_not_build_gets_the_placeholder(client, engine):
    engine['answer'] = {'shapes': [], 'error': 'ValueError: width must be positive'}
    body = client.get('/api/layout/thumbnail/gdswell/pad').json()
    assert body['ok'] is False and 'width must be positive' in body['error']
    client.get('/api/layout/thumbnail/gdswell/pad')
    assert engine['builds'] == 1  # a failure is kept too: not built again on every palette visit

    engine['source'].write_text('# fixed\n', encoding='utf-8')
    engine['answer'] = {'shapes': [], 'error': None}  # builds, but draws nothing
    assert client.get('/api/layout/thumbnail/gdswell/pad').json()['ok'] is False


def test_an_engine_that_cannot_be_reached_is_502_and_nothing_is_kept(client, engine):
    engine['answer'] = manager.LayoutError('gdswell did not answer within 180 s')
    assert client.get('/api/layout/thumbnail/gdswell/pad').status_code == 502
    assert not list((thumbnails.cache_dir() / 'gdswell').glob('pad.*.json'))
    assert client.get('/api/layout/thumbnail/gdswell/nothing').status_code == 404


def test_a_custom_component_is_drawn_again_when_a_file_next_to_it_changes(tmp_path, monkeypatch):
    monkeypatch.setenv('QUDES_SKETCH_DIR', str(tmp_path / 'custom'))
    folder = tmp_path / 'custom' / 'gdswell'
    folder.mkdir(parents=True)
    (folder / 'cell.py').write_text('from helper import x\n', encoding='utf-8')
    helper = folder / 'helper.py'
    helper.write_text('x = 1\n', encoding='utf-8')
    entry = {'name': 'cell', 'source': str(folder / 'cell.py')}
    before = thumbnails.key_of('gdswell', entry, 'v')
    st = helper.stat()
    os.utime(helper, ns=(st.st_atime_ns, st.st_mtime_ns + 10**9))
    assert thumbnails.key_of('gdswell', entry, 'v') != before
    assert thumbnails.key_of('gdswell', entry, 'v2') != thumbnails.key_of('gdswell', entry, 'v')  # a new tool version
