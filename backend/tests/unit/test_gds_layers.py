"""GDS layers set for particular structures (services/layout/gds_layers.py): checked in the document, stamped on the build's
shapes without touching their design layer, carried in the saved script, read back by the script workers, and honored by a
GDS written for fabrication - not by the simulation's."""
import gdstk
import pytest

from backend.services import gds_export
from backend.services.layout import document as docmod
from backend.services.layout import gds_layers as gl
from backend.services.layout import manager


def _doc(**over):
    return docmod.normalize({
        'tool': 'gdsfactory', 'name': 'g',
        'instances': [{'id': 'LP1', 'component': 'launcher', 'params': {}, 'x': 0, 'y': 0},
                      {'id': 'R1', 'component': 'launcher', 'params': {}, 'x': 1, 'y': 0}],
        'connections': [{'id': 'c1', 'a': {'instance': 'LP1', 'port': 'o1'}, 'b': {'instance': 'R1', 'port': 'o1'}, 'kind': 'route'}],
        **over})


def test_the_document_keeps_good_entries_drops_gone_ones_and_refuses_bad_ones():
    d = _doc(gds_layers=[{'id': 'LP1', 'layer': 7, 'datatype': 2}, {'id': 'c1', 'layer': '20', 'parts': ['pad']}, {'id': 'gone', 'layer': 1}])
    assert d['gds_layers'] == [{'id': 'LP1', 'layer': 7, 'datatype': 2}, {'id': 'c1', 'layer': 20, 'datatype': 0, 'parts': ['pad']}]
    for bad, why in [({'id': 'LP1', 'layer': 'x'}, 'whole numbers'), ({'id': 'LP1', 'layer': 70000}, 'between'),
                     ({'id': 'LP1', 'layer': 1, 'parts': 'pad'}, 'parts')]:
        with pytest.raises(docmod.LayoutDocError, match=why):
            _doc(gds_layers=[bad])
    assert 'gds_layers' not in _doc()


def test_shapes_are_stamped_by_component_route_and_part_and_keep_their_design_layer():
    design = {'shapes': [{'component': 'LP1', 'element': 'pad', 'layer': 1}, {'component': 'LP1', 'element': 'pad_gap', 'layer': 1},
                         {'component': 'LP1', 'element': 'lead', 'layer': 1}, {'component': 'c1_route', 'element': 'trace', 'layer': 1},
                         {'component': 'R1', 'element': 'pad', 'layer': 1}]}
    gl.stamp(design, gl.mapping([{'id': 'LP1', 'layer': 7, 'datatype': 2, 'parts': ['pad']}, {'id': 'c1', 'layer': 20, 'datatype': 0}]))
    assert [s.get('gds') for s in design['shapes']] == [[7, 2], [7, 2], None, [20, 0], None]
    assert all(s['layer'] == 1 for s in design['shapes'])


def test_the_script_carries_them_and_reads_back_as_the_same_stamps():
    entries = [{'id': 'LP1', 'layer': 7, 'datatype': 2}]
    text = gl.script_lines(gl.mapping(entries))
    namespace = {}
    exec(text, namespace)
    assert namespace[gl.SCRIPT_NAME] == {'LP1': [{'layer': 7, 'datatype': 2}], 'LP1_route': [{'layer': 7, 'datatype': 2}]}
    assert gl.script_lines({}) == ''
    design = gl.stamp({'shapes': [{'component': 'LP1', 'element': 'x', 'layer': 1}]}, namespace[gl.SCRIPT_NAME])
    assert design['shapes'][0]['gds'] == [7, 2]
    assert gl.stamp({'shapes': [{'component': 'LP1'}]}, {'LP1': [{'layer': 'bad'}]})['shapes'][0].get('gds') is None


def test_a_build_and_a_script_get_them(monkeypatch):
    monkeypatch.setattr(manager, '_require', lambda tool: None)
    monkeypatch.setattr(manager, '_build_chip', lambda doc: {'ok': True, 'design': {'shapes': [{'component': 'LP1', 'element': 'pad', 'layer': 1}]}})
    monkeypatch.setattr(manager, '_call', lambda tool, op, args: 'design = 1\n')
    d = _doc(gds_layers=[{'id': 'LP1', 'layer': 7, 'datatype': 2}])
    assert manager.build(d)['design']['shapes'][0]['gds'] == [7, 2]
    script = manager.script(d)
    assert script.startswith('design = 1\n') and "QUDES_GDS_LAYERS = {'LP1': [{'layer': 7, 'datatype': 2}]" in script


def _square(x0, y0, s):
    return [[[x0, y0], [x0 + s, y0], [x0 + s, y0 + s], [x0, y0 + s], [x0, y0]]]


def test_a_gds_for_fab_puts_them_on_their_layer_the_simulations_gds_does_not(tmp_path):
    design = {'units': 'mm', 'bounds': [-1, -1, 1, 1], 'chips': [{'bounds': [-1, -1, 1, 1]}], 'layers': [1], 'ground': [],
              'shapes': [{'component': 'P1', 'element': 'pad', 'kind': 'poly', 'layer': 1, 'subtract': False, 'helper': False,
                          'polygons': [_square(0, 0, 0.1)], 'gds': [7, 2]},
                         {'component': 'P2', 'element': 'pad', 'kind': 'poly', 'layer': 1, 'subtract': False, 'helper': False,
                          'polygons': [_square(0.5, 0, 0.1)]},
                         {'component': 'H1', 'element': 'cut', 'kind': 'poly', 'layer': 1, 'subtract': True, 'helper': False,
                          'polygons': [_square(-0.5, 0, 0.1)], 'gds': [9, 1]}]}
    fab = gds_export.write_gds(dict(design), {}, tmp_path / 'fab.gds', gds_layers=True)
    assert fab['own_layers'] == {'7/2': 1, '9/1': 1}
    got = {(p.layer, p.datatype) for p in gdstk.read_gds(str(tmp_path / 'fab.gds')).top_level()[0].polygons}
    assert got == {(1, 0), (7, 2), (9, 1)}
    sim = gds_export.write_gds(dict(design), {}, tmp_path / 'sim.gds')
    assert 'own_layers' not in sim
    assert {(p.layer, p.datatype) for p in gdstk.read_gds(str(tmp_path / 'sim.gds')).top_level()[0].polygons} == {(1, 0)}


# --- a component's own GDS layers (QUDES_GDS, e.g. from the Component Builder) -----------------------------------

def test_a_components_own_layers_are_read_without_importing(tmp_path, monkeypatch):
    from backend.services.layout import facing
    (tmp_path / 'mark.py').write_text("raise SystemExit('not imported')\nQUDES_GDS = {'Mark': {'cross': [20, 0], 'box': [21, 3]}}\n", encoding='utf-8')
    (tmp_path / 'bad.py').write_text('QUDES_GDS = {oops}\n', encoding='utf-8')
    monkeypatch.setattr(facing, '_folders', lambda tool: [tmp_path])
    assert gl.component_layers('metal') == {'Mark': {'cross': [20, 0], 'box': [21, 3]}}


def test_every_placed_copy_is_stamped_and_the_designs_own_entry_wins(monkeypatch):
    monkeypatch.setattr(gl, 'component_layers', lambda tool: {'Mark': {'cross': [20, 0]}})
    doc = {'tool': 'metal', 'instances': [{'id': 'M1', 'component': 'Mark'}, {'id': 'M2', 'component': 'Mark'}, {'id': 'X', 'component': 'Other'}],
           'gds_layers': [{'id': 'M2', 'layer': 7, 'datatype': 1}]}
    design = {'shapes': [{'component': 'M1', 'element': 'cross'}, {'component': 'M1', 'element': 'cross_1'},
                         {'component': 'M1', 'element': 'ring'}, {'component': 'M2', 'element': 'cross'}, {'component': 'X', 'element': 'cross'}]}
    gl.stamp(design, gl.by_name(doc))
    assert [s.get('gds') for s in design['shapes']] == [[20, 0], [20, 0], None, [7, 1], None]
    assert "QUDES_GDS_LAYERS = {" in gl.script_lines(gl.by_name(doc)) and gl.script_lines({}) == ''
