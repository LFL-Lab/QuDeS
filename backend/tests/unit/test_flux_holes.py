"""Flux holes (services/layout/flux_holes.py): openings in a chip's ground plane, on a single chip and on every chip of a stack.

Rules: holes are given in millimeters in their own chip's frame; each chip's holes are built as one hidden component of
ground cut-outs on layer 1 (imported_polygons), so they are in the drawing and in the chip's script, but not in the list of
components; DeviceLayout.jl leaves them out and says so.
"""
import json

import pytest

from backend.services.layout import document as docmod
from backend.services.layout import flux_holes, manager, stack
from backend.services.layout.document import LayoutDocError
from backend.tests.unit.stack_sizes import GAP, HOLE, THICKNESS

HOLES = [{'id': 'F1', 'x': 0.1, 'y': 0.2, 'size': HOLE, 'shape': 'square'}, {'id': 'F2', 'x': -0.3, 'y': 0, 'size': 0.02, 'shape': 'round'}]


def _single(tool='metal', holes=HOLES):
    return {'tool': tool, 'name': 'holes', 'chip': {'size_x': 2, 'size_y': 1}, 'instances': [], 'connections': [], 'flux_holes': holes}


def test_holes_are_checked_and_a_design_without_any_is_unchanged():
    d = docmod.normalize(_single())
    assert d['flux_holes'][1] == {'id': 'F2', 'chip': None, 'x': -0.3, 'y': 0.0, 'size': 0.02, 'shape': 'round'}
    assert 'flux_holes' not in docmod.normalize(_single(holes=[]))
    hole = {'size': HOLE, 'shape': 'square'}
    for bad, text in [([{'id': 'F1', 'size': 0, 'shape': 'square'}], 'positive'), ([{'id': 'F1', 'shape': 'star', 'size': HOLE}], 'shape'),
                      ([{'id': 'F1', **hole}, {'id': 'F1', **hole}], 'unique'), ('x', 'list'),
                      # no built-in size or shape: said what to set
                      ([{'id': 'F1', 'shape': 'square'}], 'Flux hole F1 has no size: set it in the Chip stack panel'),
                      ([{'id': 'F1', 'size': HOLE}], 'Flux hole F1 has no shape: set square or round')]:
        with pytest.raises(LayoutDocError, match=text):
            docmod.normalize(_single(holes=bad))


def test_in_a_stack_each_chip_gets_its_own():
    doc = {**_single(), 'stack': [{'id': 'bottom', 'size_x': 5, 'size_y': 3, 'thickness': THICKNESS},
                                  {'id': 'top', 'size_x': 4, 'size_y': 2, 'thickness': THICKNESS, 'flipped': True, 'gap': GAP}],
           'flux_holes': [{'id': 'F1', 'chip': 'top', 'size': HOLE, 'shape': 'square'}, {'id': 'F2', 'size': HOLE, 'shape': 'round'}]}
    d = docmod.normalize(doc)
    assert [h['chip'] for h in d['flux_holes']] == ['top', 'bottom']  # the bottom chip when it says nothing
    assert [h['id'] for h in stack.sub_doc(d, 'top')['flux_holes']] == ['F1']
    with pytest.raises(LayoutDocError, match='not in the stack'):
        docmod.normalize({**doc, 'flux_holes': [{'id': 'F1', 'chip': 'nope', 'size': HOLE, 'shape': 'square'}]})


def test_they_become_one_hidden_component_of_ground_cut_outs_in_micrometers():
    d = flux_holes.inject(docmod.normalize(_single()))
    assert 'flux_holes' not in d
    inst = d['instances'][-1]
    assert (inst['id'], inst['component'], inst['x'], inst['y']) == ('qudes_flux_holes', 'ImportedPolygons', 0.0, 0.0)
    shapes = json.loads(inst['params']['shapes'])['shapes']
    assert shapes[0]['role'] == '1/1'
    square, circle = shapes[0]['polygons']
    assert square[0] == [[97.0, 197.0], [103.0, 197.0], [103.0, 203.0], [97.0, 203.0]]  # 6 um around (100, 200) um
    assert len(circle[0]) == flux_holes.ROUND_SEGMENTS and max(p[0] for p in circle[0]) == pytest.approx(-290.0)
    assert flux_holes.inject(docmod.normalize(_single(tool='gdswell')))['instances'][-1]['component'] == 'imported_polygons'
    assert flux_holes.inject(docmod.normalize(_single(tool='devicelayout')))['instances'] == []
    assert 'DeviceLayout' in flux_holes.unsupported(docmod.normalize(_single(tool='devicelayout')))


def test_the_hidden_component_is_taken_out_of_the_build_result():
    result = {'instances': {'Q1': {}, 'qudes_flux_holes': {}}, 'errors': {},
              'design': {'components': [{'name': 'Q1'}, {'name': 'qudes_flux_holes'}],
                         'shapes': [{'component': 'Q1'}, {'component': 'qudes_flux_holes', 'subtract': True}]}}
    out = flux_holes.strip(result)
    assert list(out['instances']) == ['Q1']
    assert [c['name'] for c in out['design']['components']] == ['Q1']
    assert out['design']['shapes'][1]['flux_holes'] is True


@pytest.mark.parametrize('tool', ['metal', 'gdswell', 'gdsfactory'])
def test_a_real_build_cuts_them_from_the_ground_and_the_script_has_them(tool):
    if not manager.status().get(tool, {}).get('available'):
        pytest.skip(f'{tool} is not installed')
    body = manager.build(_single(tool))
    design = body['design']
    assert 'qudes_flux_holes' not in body['instances']
    assert all(c.get('name') != 'qudes_flux_holes' for c in design['components'])
    holes = [s for s in design['shapes'] if s.get('flux_holes')]
    assert holes, 'the holes are drawn'
    pts = [p for s in holes for poly in s['polygons'] for ring in poly for p in ring]
    # the square hole: 6 µm around (0.1, 0.2) mm
    assert any(abs(x - 0.103) < 1e-6 and abs(y - 0.203) < 1e-6 for x, y in pts)
    text = manager.script(_single(tool))
    assert 'qudes_flux_holes' in text


def test_devicelayout_builds_leave_them_out_and_say_so(monkeypatch):
    monkeypatch.setattr(manager, '_require', lambda tool: None)
    monkeypatch.setattr(manager, '_call', lambda tool, op, args=None, **_: {'ok': True, 'errors': {}, 'instances': {}, 'connections': [],
                                                                            'design': {'shapes': [], 'components': []}})
    body = manager.build(_single('devicelayout'))
    assert 'DeviceLayout' in body['notes'][0]


def test_every_chip_of_a_stack_gets_its_ground_plane_even_with_nothing_cut_out_of_it():
    """A lid with nothing on it (or only pads) has no cut-out, and the tools draw a plane only where something is cut out:
    each chip of a stack gets a tiny cut-out just outside its corner, which takes nothing from the chip."""
    doc = docmod.normalize({'tool': 'metal', 'name': 's', 'instances': [], 'connections': [],
                            'stack': [{'id': 'bottom', 'size_x': 5, 'size_y': 3, 'thickness': THICKNESS},
                                      {'id': 'lid', 'size_x': 4, 'size_y': 2, 'thickness': THICKNESS, 'gap': GAP}]})
    sub = stack.sub_doc(doc, 'lid')
    assert sub['ground_plane'] is True
    built = flux_holes.inject(sub)
    assert 'ground_plane' not in built
    (marker,) = json.loads(built['instances'][-1]['params']['shapes'])['shapes'][0]['polygons']
    assert min(p[0] for p in marker[0]) > 2000 and min(p[1] for p in marker[0]) > 1000  # outside the 4 x 2 mm chip
    assert 'ground_plane' not in flux_holes.inject(docmod.normalize(_single(holes=[])))   # a single chip
    assert flux_holes.inject(docmod.normalize(_single(holes=[])))['instances'] == []
    if manager.status().get('gdsfactory', {}).get('available'):
        body = manager.build({**doc, 'tool': 'gdsfactory'})
        lid = [g for g in body['design']['ground'] if g['chip'] == 'lid' and g['layer'] == 1]
        assert lid, 'the lid has its ground plane'
        xs = [p[0] for poly in lid[0]['polygons'] for ring in poly for p in ring]
        assert (min(xs), max(xs)) == (-2, 2)  # the whole chip


def test_a_hidden_component_that_could_not_be_built_is_said_not_lost():
    """Without its component (a deleted imported_polygons.py, say) a chip has no ground plane: the notes say so."""
    result = {'instances': {}, 'errors': {flux_holes.INSTANCE_ID: 'ImportedPolygons is not in the library'}, 'design': {'shapes': []}}
    out = flux_holes.strip(result)
    assert flux_holes.INSTANCE_ID not in out['errors']
    assert out['notes'] == ['The ground plane and flux holes of this chip could not be built: ImportedPolygons is not in the library']
