"""Custom Qiskit Metal components in the Design tab (services/layout/metal_custom.py).

Any ``QComponent`` subclass in a ``*.py`` file of custom_components/metal (or QUDES_METAL_COMPONENTS) shows up in the
Metal library under "Custom" with its default options as parameters, can be placed and snapped like a library
component, is re-read when its file changes, is reported (not silently dropped) when its file does not import, and is
imported by the saved script from the folder it lives in.
"""
import os
from pathlib import Path

import pytest

from backend.services.layout import manager, metal_custom

COMPONENT = '''
from qiskit_metal import draw
from qiskit_metal.toolbox_python.attr_dict import Dict
from qiskit_metal.qlibrary.core import QComponent


class {name}(QComponent):
    """A small test pad with one pin."""
    default_options = Dict(size='{size}')

    def make(self):
        p = self.p
        pad = draw.rectangle(p.size, p.size, 0, 0)
        pad = draw.translate(draw.rotate(pad, p.orientation, origin=(0, 0)), xoff=p.pos_x, yoff=p.pos_y)
        self.add_qgeometry('poly', dict(pad=pad), layer=p.layer)
        pin = draw.rotate(draw.LineString([(p.size / 2, -p.size / 2), (p.size / 2, p.size / 2)]), p.orientation, origin=(0, 0))
        pin = draw.translate(pin, xoff=p.pos_x, yoff=p.pos_y)
        self.add_pin('tie', pin.coords, p.size)
'''


@pytest.fixture
def custom_dir(tmp_path, monkeypatch):
    """A folder of custom components for this test; the Metal host is restarted so it sees the environment."""
    folder = tmp_path / 'my_components'
    folder.mkdir()
    monkeypatch.setenv('QUDES_METAL_COMPONENTS', str(folder))
    manager.shutdown()
    yield folder
    manager.shutdown()


@pytest.fixture(autouse=True)
def _layouts_dir(tmp_path, monkeypatch):
    monkeypatch.setenv('QUDES_LAYOUT_DIR', str(tmp_path / 'layouts'))


def _write(folder: Path, filename: str, name: str, size: str = '100um') -> Path:
    path = folder / filename
    path.write_text(COMPONENT.format(name=name, size=size), encoding='utf-8')
    return path


def _lib(client):
    body = client.get('/api/layout/library/metal').json()
    return {c['name']: c for c in body['components']}, body['warnings']


def _doc(*instances, connections=()):
    return {'tool': 'metal', 'name': 'cust', 'chip': {'size_x': 3, 'size_y': 2},
            'instances': list(instances), 'connections': list(connections)}


# --- the app's own parts (backend/services/layout/metal_internal) ---------------------------------------------------

def test_the_apps_own_parts_are_in_the_library_and_none_ship_in_custom_components(client):
    comps, warnings = _lib(client)
    assert warnings == []
    assert comps['ImportedPolygons']['internal'] is True  # the GDS import's and the flux holes' polygons: not placed by hand
    assert comps['PinPoint']['category'] == 'Terminations' and 'internal' not in comps['PinPoint']
    assert {p['name']: p['default'] for p in comps['PinPoint']['params']} == {'width': '', 'gap': ''}  # the user's to set
    folders = metal_custom.load()[1]
    assert folders['ImportedPolygons'] == folders['PinPoint'] == metal_custom.INTERNAL_DIR


def test_a_pin_point_needs_its_width_and_gap(client):
    def build(params):
        return client.post('/api/layout/build', json={'doc': _doc(
            {'id': 'P1', 'component': 'PinPoint', 'x': 0.5, 'y': 0.25, 'rotation': 90, 'params': params})}).json()

    unset = build({})
    assert 'width and gap' in unset['errors']['P1']
    body = build({'width': '12um', 'gap': '7um'})
    assert body['errors'] == {}
    pin = body['instances']['P1']['ports'][0]
    assert pin['name'] == 'pin' and pin['width'] == pytest.approx(0.012)
    assert (pin['x'], pin['y']) == pytest.approx((0.5, 0.25), abs=1e-9)
    assert not [s for s in body['design']['shapes'] if s['component'] == 'P1']  # a pin, no metal


def test_saved_script_imports_the_apps_own_part_and_loads_in_simulate(client):
    shapes = '{"shapes": [{"role": "1/0", "polygons": [[[[0, 0], [50, 0], [50, 30], [0, 30]]]]}]}'
    doc = _doc({'id': 'B1', 'component': 'ImportedPolygons', 'x': 0.3, 'params': {'shapes': shapes}})
    saved = client.post('/api/layout/save', json={'doc': doc}).json()
    text = Path(saved['script_path']).read_text(encoding='utf-8')
    assert 'sys.path.insert(0,' in text and 'metal_internal' in text
    assert 'from imported_polygons import ImportedPolygons' in text
    loaded = client.post('/api/design/load', json={'path': saved['script_path']}).json()
    assert loaded['ok'] is True, (loaded['error'], loaded['traceback'], loaded['log'])
    comp = next(c for c in loaded['design']['components'] if c['name'] == 'B1')
    assert comp['class_name'] == 'ImportedPolygons'


def test_a_script_without_custom_components_has_no_path_hack(client):
    doc = _doc({'id': 'L1', 'component': 'LaunchpadWirebond'})
    text = Path(client.post('/api/layout/save', json={'doc': doc}).json()['script_path']).read_text(encoding='utf-8')
    assert 'sys.path' not in text


# --- your own folders --------------------------------------------------------------------------------

def test_a_file_in_your_folder_appears_under_custom(client, custom_dir):
    _write(custom_dir, 'my_pad_one.py', 'MyPadOne')
    comps, warnings = _lib(client)
    assert comps['MyPadOne']['category'] == 'Custom' and warnings == []
    assert comps['MyPadOne']['params'] == [{'name': 'size', 'type': 'string', 'default': '100um'}]
    assert comps['MyPadOne']['doc'] == 'A small test pad with one pin.'
    assert 'PinPoint' in comps  # the app's own parts stay


def test_a_custom_component_can_be_placed_and_its_option_edited(client, custom_dir):
    _write(custom_dir, 'my_pad_two.py', 'MyPadTwo')
    body = client.post('/api/layout/build', json={'doc': _doc(
        {'id': 'P1', 'component': 'MyPadTwo', 'params': {'size': '300um'}})}).json()
    assert body['errors'] == {}
    tie = body['instances']['P1']['ports'][0]
    assert tie['width'] == pytest.approx(0.3)  # the size option reached the component (mm)


def test_an_edited_file_is_read_again(client, custom_dir):
    path = _write(custom_dir, 'my_pad_three.py', 'MyPadThree', size='100um')
    assert _lib(client)[0]['MyPadThree']['params'][0]['default'] == '100um'
    path.write_text(COMPONENT.format(name='MyPadThree', size='250um'), encoding='utf-8')
    stat = path.stat()
    os.utime(path, (stat.st_atime, stat.st_mtime + 5))  # a coarse file-system clock must not hide the edit
    assert _lib(client)[0]['MyPadThree']['params'][0]['default'] == '250um'


def test_a_file_that_does_not_import_is_reported_and_the_rest_still_load(client, custom_dir):
    _write(custom_dir, 'good_pad.py', 'GoodPad')
    (custom_dir / 'broken_pad.py').write_text('import not_a_real_module_xyz\n', encoding='utf-8')
    (custom_dir / 'syntax_pad.py').write_text('def (:\n', encoding='utf-8')
    (custom_dir / 'empty_pad.py').write_text('x = 1\n', encoding='utf-8')
    (custom_dir / '_private.py').write_text('raise RuntimeError("never imported")\n', encoding='utf-8')
    comps, warnings = _lib(client)
    assert 'GoodPad' in comps and 'PinPoint' in comps
    text = ' | '.join(warnings)
    assert 'broken_pad.py: ModuleNotFoundError' in text
    assert 'syntax_pad.py: SyntaxError' in text
    assert 'empty_pad.py: defines no QComponent subclass' in text
    assert '_private' not in text


def test_two_custom_pads_snap_pin_to_pin(client, custom_dir):
    _write(custom_dir, 'my_pad_snap.py', 'MyPadSnap')
    body = client.post('/api/layout/build', json={'doc': _doc(
        {'id': 'A', 'component': 'MyPadSnap'}, {'id': 'B', 'component': 'MyPadSnap', 'x': 1.0},
        connections=[{'id': 'c1', 'a': {'instance': 'A', 'port': 'tie'}, 'b': {'instance': 'B', 'port': 'tie'}, 'kind': 'snap'}])}).json()
    assert all(c['ok'] for c in body['connections']), body['connections']
    a, b = body['instances']['A']['ports'][0], body['instances']['B']['ports'][0]
    assert (a['x'], a['y']) == pytest.approx((b['x'], b['y']), abs=1e-9)
    assert (a['angle'] - b['angle']) % 360 == pytest.approx(180)


def test_a_custom_class_replaces_a_library_class_of_the_same_name(client, custom_dir):
    _write(custom_dir, 'my_launchpad.py', 'LaunchpadWirebond', size='70um')
    comps, _ = _lib(client)
    assert comps['LaunchpadWirebond']['category'] == 'Custom'
    assert comps['LaunchpadWirebond']['params'][0]['default'] == '70um'


def test_a_script_made_with_your_folder_imports_from_it(client, custom_dir):
    _write(custom_dir, 'my_pad_four.py', 'MyPadFour')
    saved = client.post('/api/layout/save', json={'doc': _doc({'id': 'P1', 'component': 'MyPadFour'})}).json()
    text = Path(saved['script_path']).read_text(encoding='utf-8')
    assert repr(str(custom_dir)) in text and 'from my_pad_four import MyPadFour' in text
    loaded = client.post('/api/design/load', json={'path': saved['script_path']}).json()
    assert loaded['ok'] is True, (loaded['error'], loaded['traceback'])
    assert [c['class_name'] for c in loaded['design']['components']] == ['MyPadFour']


def test_no_warnings_when_everything_loads(client):
    assert client.get('/api/layout/library/metal').json()['warnings'] == []
