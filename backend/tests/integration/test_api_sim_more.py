"""/api/sim/*: the save dialog's fallbacks, the save check's errors, the cross-section and 3D-scene previews, and how the
GDS export summary is made JSON.

These endpoints never start AEDT. Geometry always comes from the backend's current design.

Rules specified here:
- /pick-aedt-save starts in the folder the settings give, named after the project ('simulation' when the name is blank).
  When the settings cannot give a folder (an illegal project name) it starts in the current working folder, still with
  <name>.aedt - or <name>.gds for kind 'gds'. A dialog that cannot open is a 500 with the reason.
- /save-check: a GDS that cannot be written for comparison (the GDS writer rejects the design) is a 400 with its message.
- /cross-section: what a Q2D build draws along the model's cross-section line; a line that is missing or crosses no metal
  is a 400 with the message the Simulate page shows.
- /scene: the 3D model a build makes (substrate, vacuum box, metal, ports) in um; a design the scene cannot be made from is
  a 400.
- The GDS export summary holds shapely geometry for the build; for the browser every geometry becomes its GeoJSON-style
  dict, inside dicts, lists and tuples alike.
"""
from pathlib import Path

import pytest
from shapely.geometry import box

from backend.api import sim as sim_api
from backend.services import design_loader, file_dialog, gds_export, sim_compare, sim_scene
from backend.services.geometry_export import compute_ground


def _sq(x0, y0, s):
    return [[[x0, y0], [x0 + s, y0], [x0 + s, y0 + s], [x0, y0 + s], [x0, y0]]]


SETTINGS = {'model': {'project_name': 'chip', 'project_dir': '', 'gds_file': '', 'top_cell': 'TOP',
                      'ground_as_metal': True, 'junction_layer': 14}}


@pytest.fixture
def loaded(tmp_path):
    shapes = [{'id': 0, 'component': 'Q1', 'element': 'pad', 'kind': 'poly', 'layer': 1, 'chip': 'main',
               'subtract': False, 'helper': False, 'polygons': [_sq(-0.1, -0.1, 0.2)], 'lines': []}]
    chips = [{'name': 'main', 'bounds': [-1.0, -1.0, 1.0, 1.0]}]
    design = {'units': 'mm', 'bounds': [-1, -1, 1, 1], 'chips': chips, 'layers': [1], 'shapes': shapes,
              'ground': compute_ground(chips, shapes), 'components': [], 'variables': {}}
    script = tmp_path / 'chip.py'
    script.write_text('# design', encoding='utf-8')
    design_loader._current = {'ok': True, 'script_path': str(script), 'log': '', 'design': design}
    return tmp_path


@pytest.fixture
def dialog(monkeypatch):
    seen = []

    def fake(title, kinds, initial_dir=None, name='x', confirm_overwrite=True):
        seen.append({'title': title, 'kinds': kinds, 'initial_dir': initial_dir, 'name': name})
        return None

    monkeypatch.setattr(file_dialog, 'pick_save_file', fake)
    return seen


def test_save_dialog_with_an_illegal_project_name_still_offers_the_name(client, loaded, dialog):
    bad = {'model': {**SETTINGS['model'], 'project_name': 'a:b'}}
    assert client.post('/api/sim/pick-aedt-save', json={'settings': bad}).json() == {'path': None}
    assert dialog[0]['name'] == 'a:b.aedt' and dialog[0]['title'] == 'Save the AEDT project as'
    assert dialog[0]['initial_dir'] == str(Path.cwd())
    assert dialog[0]['kinds'] == [('AEDT project', '*.aedt')]
    client.post('/api/sim/pick-aedt-save', json={'settings': bad, 'kind': 'gds'})
    assert dialog[1]['name'] == 'a:b.gds' and dialog[1]['title'] == 'Save the GDS as' and dialog[1]['kinds'] == [('GDS layout', '*.gds')]


def test_save_dialog_for_a_gds_starts_at_the_gds_the_settings_name(client, loaded, dialog):
    client.post('/api/sim/pick-aedt-save', json={'settings': SETTINGS, 'kind': 'gds'})
    assert dialog[0]['name'] == 'chip.gds' and dialog[0]['initial_dir'] == str(loaded)


def test_a_blank_project_name_is_called_simulation(client, loaded, dialog):
    client.post('/api/sim/pick-aedt-save', json={'settings': {'model': {'project_name': '  '}}})
    assert dialog[0]['name'] == 'simulation.aedt'


def test_a_save_dialog_that_cannot_open_is_a_500(client, loaded, monkeypatch):
    def broken(*a, **k):
        raise RuntimeError('no display')

    monkeypatch.setattr(file_dialog, 'pick_save_file', broken)
    res = client.post('/api/sim/pick-aedt-save', json={'settings': SETTINGS})
    assert res.status_code == 500 and res.json()['detail'] == 'Could not open a file dialog: no display'


def test_save_check_of_a_gds_the_writer_rejects_is_a_400(client, loaded, monkeypatch):
    gds = loaded / 'c.gds'
    gds.write_bytes(b'\x00\x06\x00\x02\x00\x07')

    def reject(design, model, path):
        raise gds_export.GdsExportError('Top cell name is empty')

    monkeypatch.setattr(sim_compare, 'gds_would_change', reject)
    res = client.post('/api/sim/save-check', json={'settings': SETTINGS, 'kind': 'gds', 'path': str(gds)})
    assert res.status_code == 400 and res.json()['detail'] == 'Top cell name is empty'


def test_cross_section_without_a_line_is_a_400_saying_to_draw_one(client, loaded):
    res = client.post('/api/sim/cross-section', json={'settings': SETTINGS})
    assert res.status_code == 400 and res.json()['detail'].startswith('Draw the cross-section line first')


def test_cross_section_returns_what_the_builder_draws(client, loaded, monkeypatch):
    from backend.services import cross_section

    got = []
    monkeypatch.setattr(cross_section, 'build', lambda design, model: got.append((design, model)) or {'conductors': []})
    assert client.post('/api/sim/cross-section', json={'settings': SETTINGS}).json() == {'conductors': []}
    assert got[0][1] == SETTINGS['model'] and got[0][0]['shapes'][0]['component'] == 'Q1'


def test_the_scene_has_the_substrate_box_and_metal_in_um(client, loaded):
    model = {**SETTINGS['model'], 'substrate_thickness': 500, 'margin_x': 100, 'margin_y': 200, 'vacuum_above': 300,
             'vacuum_below': 400, 'layers': [{'layer': 1, 'name': 'metal', 'elevation': 0, 'thickness': 200, 'model': 'solid'}]}
    scene = client.post('/api/sim/scene', json={'settings': {'model': model}}).json()
    assert scene['units'] == 'um'
    assert scene['substrate'] == [-1000.0, -1000.0, -500.0, 1000.0, 1000.0, 0.0]
    assert scene['box'] == [-1100.0, -1200.0, -900.0, 1100.0, 1200.0, 300.0]
    (metal,) = scene['layers']
    assert metal['name'] == 'metal' and metal['z0'] == 0.0 and metal['z1'] == pytest.approx(0.2) and metal['solid'] is True
    assert scene['ports'] == []


def test_a_scene_that_cannot_be_made_is_a_400(client, loaded, monkeypatch):
    def bad(design, model):
        raise sim_scene.SceneError("Unsupported design units: 'ft'")

    monkeypatch.setattr(sim_scene, 'build', bad)
    res = client.post('/api/sim/scene', json={'settings': SETTINGS})
    assert res.status_code == 400 and res.json()['detail'] == "Unsupported design units: 'ft'"


def test_previews_need_a_loaded_design(client):
    design_loader._current = None
    for url in ('/api/sim/scene', '/api/sim/cross-section', '/api/sim/save-check'):
        body = {'settings': SETTINGS, 'path': 'x.aedt'}
        res = client.post(url, json=body)
        assert res.status_code == 409 and res.json()['detail'] == 'No design is loaded.'


def test_geometry_in_the_export_summary_becomes_geojson():
    out = sim_api._jsonable({'bands': [box(0, 0, 1, 1)], 'pair': (box(0, 0, 2, 1), 3), 'n': 1, 'name': 'x'})
    assert out['bands'][0]['type'] == 'Polygon'
    assert out['bands'][0]['coordinates'][0][0] == (1.0, 0.0)
    assert out['pair'][0]['type'] == 'Polygon' and out['pair'][1] == 3
    assert out['n'] == 1 and out['name'] == 'x'
