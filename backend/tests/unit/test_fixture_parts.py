"""The shapes of a stack's bumps and hardstops from their Component Builder files (layout/fixture_parts.py): IndiumBump and
HardStop in custom_components/designs, read by shape name. Nothing is shipped: until the user draws them, every value is
None and the bumps and hardstops take the sizes the design gives (the Chip stack panel's).

The files here are the tests' own, with illustrative sizes (not a process's): a 16 um round bump on 71/0 over a 34 um UBM
square on 72/0, an 80 um square hardstop post on 41/0 with a 120 um clearance and a 110 um keep-out area on 42/0 (made-up sizes)."""
import json

import pytest

from backend.services.layout import document as docmod
from backend.services.layout import fixture_parts, stack
from backend.tests.unit.stack_sizes import GAP, THICKNESS


def _square(pid, name, side, layer, gds=None):
    h = side / 2
    pts = [(-h, -h), (h, -h), (h, h), (-h, h)]
    first = 4 * int(pid[1:])  # point ids p<number>, unique across the component
    return {'id': pid, 'name': name, 'kind': 'polygon', 'layer': layer, 'gds': gds,
            'points': [{'id': f'p{first + i}', 'x': f'{x:g}', 'y': f'{y:g}', 'fillet': '0', 'chamfer': '0'} for i, (x, y) in enumerate(pts)]}


def bump_file() -> dict:
    return {'version': 1, 'name': 'IndiumBump', 'target': 'metal', 'params': [], 'shapes': [
        {'id': 's1', 'name': 'bump', 'kind': 'circle', 'layer': 'metal', 'gds': '71/0', 'cx': '0', 'cy': '0', 'r': '8'},
        _square('s2', 'ubm', 34, 'metal', '72/0'),
        _square('s3', 'ubm_top', 34, 'facing_metal', '72/0'),
    ]}


def hardstop_file() -> dict:
    return {'version': 1, 'name': 'HardStop', 'target': 'metal', 'params': [], 'shapes': [
        _square('s1', 'post', 80, 'helper', '41/0'),
        _square('s2', 'clearance', 120, 'gap'),
        _square('s3', 'keepout', 110, 'helper', '42/0'),
    ]}


@pytest.fixture
def parts_dir(tmp_path, monkeypatch):
    """An empty components folder that fixture_parts reads; `write(name, definition)` puts a file in it."""
    folder = tmp_path / 'designs'
    folder.mkdir()
    monkeypatch.setattr(fixture_parts, '_path', lambda kind: folder / f'{fixture_parts.NAMES[kind]}.sketch.json')
    monkeypatch.setenv('QUDES_SKETCH_DIR', str(tmp_path))  # where the store loads them from
    fixture_parts._cache.update(key=None, spec=None)

    def write(name, definition):
        text = definition if isinstance(definition, str) else json.dumps(definition)
        (folder / f'{name}.sketch.json').write_text(text, encoding='utf-8')
        fixture_parts._cache.update(key=None, spec=None)

    yield folder, write
    fixture_parts._cache.update(key=None, spec=None)


def _doc(**over):
    return {'tool': 'gdsfactory', 'name': 'f', 'instances': [], 'connections': [],
            'stack': [{'id': 'c1', 'size_x': 2, 'size_y': 2, 'thickness': THICKNESS},
                      {'id': 'c2', 'size_x': 2, 'size_y': 2, 'thickness': THICKNESS, 'flipped': True, 'gap': GAP}], **over}


def test_without_files_nothing_is_built_in(parts_dir):
    s = fixture_parts.spec()
    assert s['notes'] == []  # not drawn yet is the usual state: nothing to say
    assert s['bump'] == {'size': None, 'shape': None, 'ubm': None, 'layers': stack.BUMP_LAYERS, 'extras': [], 'defined': False, 'exists': False}
    assert s['hardstop'] == {'size': None, 'shape': None, 'clearance': None, 'extras': [], 'defined': False, 'exists': False}
    # and the design then has to give every size: one that does not is refused, saying what to set
    with pytest.raises(docmod.LayoutDocError, match='Bump B1 has no size'):
        docmod.normalize(_doc(fixtures=[{'id': 'B1', 'shape': 'round'}], bump_pads={'middle': 0.034}))
    with pytest.raises(docmod.LayoutDocError, match='Bump B1 has no shape'):
        docmod.normalize(_doc(fixtures=[{'id': 'B1', 'size': 0.016}], bump_pads={'middle': 0.034}))
    with pytest.raises(docmod.LayoutDocError, match='no UBM square'):
        docmod.normalize(_doc(fixtures=[{'id': 'B1', 'size': 0.016, 'shape': 'round'}]))
    with pytest.raises(docmod.LayoutDocError, match='no clearance'):
        docmod.normalize(_doc(fixtures=[{'id': 'H1', 'kind': 'hardstop', 'size': 0.08, 'shape': 'square'}]))


def test_the_files_give_the_sizes_layers_clearance_and_extras(parts_dir):
    _, write = parts_dir
    write('IndiumBump', bump_file())
    write('HardStop', hardstop_file())
    s = fixture_parts.spec()
    assert s['notes'] == []
    assert s['bump'] == {'size': 0.016, 'shape': 'round', 'ubm': 0.034, 'layers': {'bump': 71, 'underbump': 72}, 'extras': [],
                         'defined': True, 'exists': True, 'file': 'IndiumBump'}
    hs = s['hardstop']
    assert {k: hs[k] for k in ('size', 'shape', 'clearance', 'defined', 'exists', 'file')} == {
        'size': 0.08, 'shape': 'square', 'clearance': 0.12, 'defined': True, 'exists': True, 'file': 'HardStop'}
    # the post (41) and the keep-out area round it (42) are written for fabrication, around every hardstop
    assert [(e['name'], e['layer'], e['face']) for e in hs['extras']] == [('post', 41, 'own'), ('keepout', 42, 'own')]


def test_a_design_without_sizes_takes_the_files_and_its_own_win(parts_dir):
    _, write = parts_dir
    write('IndiumBump', bump_file())
    write('HardStop', hardstop_file())
    d = docmod.normalize(_doc(fixtures=[{'id': 'B1', 'x': 0.5, 'y': 0.5}, {'id': 'H1', 'kind': 'hardstop', 'x': 0.2, 'y': 0.3}]))
    b, h = d['fixtures']
    assert (b['shape'], b['size'], h['shape'], h['size']) == ('round', 0.016, 'square', 0.08)
    assert 'bump_pads' not in d and 'hardstop_clearance' not in d  # the files' at build time
    assert stack.pads_of(d)['middle'] == 0.034
    assert [c['size'] for c in stack.hardstop_clearances(d, 'c1')] == [0.12]
    # what the design gives is what it gets
    own = docmod.normalize(_doc(fixtures=[{'id': 'B1', 'shape': 'square', 'size': 0.022}], bump_pads={'middle': 0.05},
                                hardstop_clearance=0.09))
    assert (own['fixtures'][0]['shape'], own['fixtures'][0]['size'], stack.pads_of(own)['middle'], stack.clearance_of(own)) == (
        'square', 0.022, 0.05, 0.09)


def test_an_edited_file_sets_the_sizes_and_layers(parts_dir):
    _, write = parts_dir
    f = bump_file()
    f['shapes'][0].update(r='11', gds='46/0')
    f['shapes'][1] = _square('s2', 'ubm', 44, 'metal', '33/0')
    write('IndiumBump', f)
    s = fixture_parts.spec()
    assert (s['bump']['size'], s['bump']['ubm'], s['bump']['layers']) == (0.022, 0.044, {'bump': 46, 'underbump': 33})
    doc = {'stack': [{'id': 'c1', 'flipped': False, 'dx': 0, 'dy': 0}, {'id': 'c2', 'flipped': True, 'dx': 0, 'dy': 0}],
           'fixtures': [{'id': 'B1', 'kind': 'bump', 'shape': 'round', 'x': 1, 'y': 1, 'size': 0.022, 'chip': 'c1'}]}
    assert {sh['element']: sh['layer'] for sh in stack.bump_shapes(doc)} == {'bump': 46, 'underbump': 33}


def test_a_square_bump_and_a_broken_or_incomplete_file(parts_dir):
    _, write = parts_dir
    f = bump_file()
    f['shapes'][0] = _square('s1', 'bump', 12, 'metal', '71/0')
    write('IndiumBump', f)
    assert (fixture_parts.spec()['bump']['shape'], fixture_parts.spec()['bump']['size']) == ('square', 0.012)

    h = hardstop_file()
    h['shapes'] = [x for x in h['shapes'] if x['name'] != 'clearance']
    write('HardStop', h)
    s = fixture_parts.spec()
    assert s['hardstop']['clearance'] is None and 'no shape named clearance' in s['notes'][0]
    assert s['hardstop']['size'] == 0.08 and s['hardstop']['defined'] is True

    write('IndiumBump', '{not json')
    s = fixture_parts.spec()
    assert (s['bump']['size'], s['bump']['defined'], s['bump']['exists']) == (None, False, True)  # there to edit, not usable
    assert any(n.startswith('IndiumBump cannot be read') for n in s['notes'])


def test_other_shapes_with_a_gds_layer_are_extra_parts_drawn_around_every_one(parts_dir):
    _, write = parts_dir
    h = hardstop_file()
    h['shapes'].append({'id': 's10', 'name': 'landing', 'kind': 'circle', 'layer': 'facing_metal', 'gds': '7', 'cx': '0', 'cy': '0', 'r': '10'})
    h['shapes'].append({'id': 's11', 'name': 'note', 'kind': 'circle', 'layer': 'helper', 'cx': '0', 'cy': '0', 'r': '5'})  # no layer: not drawn
    write('HardStop', h)
    s = fixture_parts.spec()['hardstop']
    assert [(e['name'], e['layer'], e['face']) for e in s['extras']] == [('post', 41, 'own'), ('keepout', 42, 'own'), ('landing', 7, 'facing')]
    assert s['extras'][1]['ring'] == [[-55, -55], [55, -55], [55, 55], [-55, 55]]

    # around a hardstop at (2, 1) mm on the face-up chip c1, the flip chip c2 above it (mirrored about dx = 0)
    doc = {'stack': [{'id': 'c1', 'flipped': False, 'dx': 0, 'dy': 0}, {'id': 'c2', 'flipped': True, 'dx': 0, 'dy': 0}],
           'fixtures': [{'id': 'H1', 'kind': 'hardstop', 'shape': 'square', 'x': 2, 'y': 1, 'size': 0.08, 'chip': 'c1'}]}
    shapes = {sh['element']: sh for sh in stack.fixture_extra_shapes(doc)}
    assert {k: (v['chip'], v['layer']) for k, v in shapes.items()} == {'post': ('c1', 41), 'keepout': ('c1', 42), 'landing': ('c2', 7)}
    assert shapes['keepout']['polygons'][0][0] == [[1.945, 0.945], [2.055, 0.945], [2.055, 1.055], [1.945, 1.055]]
    assert max(p[0] for p in shapes['landing']['polygons'][0][0]) == pytest.approx(-1.99, abs=1e-6)  # on c2, its own (mirrored) frame


def test_the_api_lists_the_parts(parts_dir, client):
    body = client.get('/api/layout/stack-parts').json()
    assert body['bump']['defined'] is False and body['bump']['size'] is None and body['notes'] == []
