"""GDS 4 Fab: a Josephson junction added the way the Design tab draws one (services/jj_circuit.py, Doc.junction_add).

- The geometry is jj_circuit's templates (tested against the Design tab's components in test_jj_circuit.py).
- A click in the gap finds the two metal edges along the junction's direction (either way round, any of the four
  directions); a click on metal, no edge on one side, or a gap too narrow for the junction is refused.
- The cut-outs are etched out of the base metal (only the shapes they touch change), the junction metal goes on
  11/0 (junction) and its device on 12/0 (junction_device, purpose "device", which the page draws dashed), or no device layer.
- Metal inside a placed cell must be flattened first; one Undo takes the whole junction back.
- No size is built in: the templates' settings are the user's (here jj_sizes' illustrative ones); a click with them not
  set is refused, listing them.
"""
import math

import pytest
from shapely.geometry import Polygon, box
from shapely.ops import unary_union

from backend.services import gdsfab
from backend.services import jj_circuit as jc
from backend.services.gdsfab import GdsError
from backend.tests.unit import jj_sizes as sz

GAP = sz.GAP  # um between the two metal edges (30)
SINGLE, SQUID = sz.SINGLE, sz.SQUID


@pytest.fixture
def doc():
    """An island (x < 0) and the ground (x > 30) with a 30 um gap between them, on 1/0."""
    d = gdsfab.new('TOP')
    d.draw('TOP', '1/0', 'box', [[-100, -50], [0, 50]])
    d.draw('TOP', '1/0', 'box', [[GAP, -50], [120, 50]])
    d._undo.clear()
    yield d
    gdsfab.close(d.id)


def _geom(d, key, cell='TOP'):
    return unary_union([Polygon(s['hull'], s['holes']) for s in d.view(cell)['shapes'].get(key, [])])


def _close(a, b, tol=0.01):  # um2: the layout and the Design tab both snap to a 1 nm grid (triangle tips move < 1 nm)
    return a.symmetric_difference(b).area < tol


# ------------------------------------------------------------------------------------------------ into a layout
@pytest.mark.parametrize('click', [(10, 0), (3, 7), (27.5, -4)])
def test_a_click_in_the_gap_finds_both_edges_and_centers_the_junction(doc, click):
    out = doc.junction_add('TOP', '1/0', *click, settings=SINGLE)
    assert out['metal_gap'] == pytest.approx(GAP) and out['origin'] == pytest.approx([15, click[1]])
    want = _placed(at=(15, click[1]))
    assert _close(_geom(doc, '11/0'), unary_union(list(want["metal"].values())))
    assert _close(_geom(doc, '12/0'), unary_union(list(want["device"].values())))
    # the user's cut-outs are etched out of the metal, exactly as given: a 2.5 x 5 um slot + a 1.5 x 1.6 um neck on each side
    metal = _geom(doc, '1/0')
    assert metal.area == pytest.approx(100 * 100 + 90 * 100 - 2 * (12.5 + 2.4), abs=1e-3)
    cy = click[1]
    assert metal.contains(box(-1.4, cy + 0.9, -0.1, cy + 2.4))  # the metal beside the neck stays
    assert not metal.intersects(box(-3.9, cy - 2.4, -1.6, cy + 2.4))  # the slot is gone
    assert _close(metal, unary_union([box(-100, -50, 0, 50), box(GAP, -50, 120, 50)]).difference(unary_union(want['cut'])))
    meta = {l['key']: l for l in doc.layers()}
    assert meta['11/0']['name'] == 'junction' and meta['12/0']['name'] == 'junction_device' and meta['12/0']['purpose'] == 'device'


@pytest.mark.parametrize('angle', [0, 90, 180, 270])
def test_any_of_the_four_directions(angle):
    d = gdsfab.new('TOP')
    try:
        # the same island / ground pair turned so the junction points at `angle`
        a = math.radians(angle)
        def turn(x, y):
            return [round(x * math.cos(a) - y * math.sin(a), 6), round(x * math.sin(a) + y * math.cos(a), 6)]
        for x0, y0, x1, y1 in ((-100, -50, 0, 50), (GAP, -50, 120, 50)):
            pts = [turn(x0, y0), turn(x1, y1)]
            d.draw('TOP', '1/0', 'box', [[min(p[0] for p in pts), min(p[1] for p in pts)], [max(p[0] for p in pts), max(p[1] for p in pts)]])
        out = d.junction_add('TOP', '1/0', *turn(4, 2), angle=angle, settings=SINGLE)
        assert out['metal_gap'] == pytest.approx(GAP) and out['origin'] == pytest.approx(turn(15, 2), abs=1e-6)
        finger = _placed(at=turn(15, 2), angle=angle)['metal']['finger_jj']
        assert _geom(d, '11/0').contains(finger.buffer(-1e-3))
    finally:
        gdsfab.close(d.id)


def test_pointing_the_other_way_swaps_island_and_ground(doc):
    doc.junction_add('TOP', '1/0', 10, 0, angle=180, params={**SINGLE, 'junction_offset': 3})
    # its origin 3 um from the gap's middle (15, 0) towards the ground, which is at -x now
    finger = _placed(settings={'junction_offset': 3}, at=(12, 0), angle=180)['metal']['finger_jj']
    assert finger.centroid.x < 15 and _geom(doc, '11/0').contains(finger.buffer(-1e-3))


def test_no_device_layer_and_a_squid(doc):
    out = doc.junction_add('TOP', '1/0', 10, 0, device_layer=None, params={'kind': 'squid', **SQUID})
    assert out['shapes'] > 10 and '12/0' not in doc.layer_keys()
    assert _geom(doc, '11/0').bounds[1] < -8  # the loop's bottom arm (its outer edge at y = -8.5 um)


def test_refusals(doc):
    with pytest.raises(GdsError, match=r'Set these first: junction_offset, junction_gap, junction_width, finger_length'):
        doc.junction_add('TOP', '1/0', 10, 0)
    with pytest.raises(GdsError, match=r'Set these first: pad_back\.$'):
        doc.junction_preview('TOP', '1/0', 10, 0, 0, 'single', {**SINGLE, 'pad_back': ''})
    with pytest.raises(GdsError, match='not on the metal'):
        doc.junction_add('TOP', '1/0', -10, 0, settings=SINGLE)
    with pytest.raises(GdsError, match='No metal edge on the island side'):
        doc.junction_add('TOP', '1/0', 10, 0, angle=90, settings=SINGLE)
    with pytest.raises(GdsError, match='There is no layer 7/0'):
        doc.junction_add('TOP', '7/0', 10, 0, settings=SINGLE)
    with pytest.raises(GdsError, match='must not be the base metal'):
        doc.junction_add('TOP', '1/0', 10, 0, jj_layer='1/0', settings=SINGLE)
    with pytest.raises(GdsError, match='Unknown junction setting'):
        doc.junction_add('TOP', '1/0', 10, 0, params={'bogus': 1})
    assert '11/0' not in doc.layer_keys() and not doc._undo  # nothing changed


def test_metal_inside_a_placed_cell_must_be_flattened_first():
    d = gdsfab.new('TOP')
    try:
        d.cell_add('ARM')
        d.draw('ARM', '1/0', 'box', [[-100, -50], [0, 50]])
        d.instance_add('TOP', 'ARM')
        d.draw('TOP', '1/0', 'box', [[GAP, -50], [120, 50]])
        d.dirty = False
        d._redo.append(d._snapshot())
        with pytest.raises(GdsError, match='flatten that instance first'):
            d.junction_add('TOP', '1/0', 10, 0, settings=SINGLE)
        assert d.dirty is False and len(d._redo) == 1  # the refused add left the history as it was
        out = d.junction_add('TOP', '1/0', 10, 0, settings={**SINGLE, 'cutout': 'none'})  # nothing to cut: the junction alone is fine
        assert out['metal_gap'] == pytest.approx(GAP)
    finally:
        gdsfab.close(d.id)


def test_deleting_a_circuit_does_not_fill_a_hole_its_cut_out_took(doc):
    import klayout.db as db

    # a 1 um hole in the island, inside where the junction's slot is cut
    cell, li = doc.cell('TOP'), doc._layer_index('1/0')
    k = round(1 / doc.dbu)
    hole = db.Region(db.Box(-3.5 * k, -0.5 * k, -2.5 * k, 0.5 * k))
    island = (db.Region(cell.shapes(li)) - hole)
    cell.shapes(li).clear()
    cell.shapes(li).insert(island)
    before = _geom(doc, '1/0')
    assert before.area == pytest.approx((100 + 120 - GAP) * 100 - 1, abs=1e-6)
    out = doc.junction_add('TOP', '1/0', 10, 0, settings=SINGLE)
    doc.circuit_delete(out['id'])
    after = _geom(doc, '1/0')
    assert _close(after, before) and not after.intersects(box(-3.4, -0.4, -2.6, 0.4))


def test_one_undo_takes_the_junction_back(doc):
    before = _geom(doc, '1/0')
    doc.junction_add('TOP', '1/0', 10, 0, settings=SINGLE)
    assert doc.undo()
    assert _close(_geom(doc, '1/0'), before) and not doc.view('TOP')['shapes'].get('11/0')


def _placed(template='single', settings=None, at=(10, 0), angle=0):
    """The template's fab shapes where junction_add puts them (its origin `at`, pointing `angle`)."""
    base = SINGLE if template == 'single' else SQUID
    return jc.fab(jc.placed(template, {**base, 'metal_gap': GAP, **(settings or {})}, None, at, angle))


# ------------------------------------------------------------------------------------------------ circuits: preview, add, edit
def test_a_preview_changes_nothing(doc):
    before = _geom(doc, '1/0')
    pre = doc.junction_preview('TOP', '1/0', 10, 0, 0, 'squid', SQUID)
    assert pre['settings']['metal_gap'] == pytest.approx(GAP)
    assert len(pre['shapes']['cut']) == 2 and pre['shapes']['metal'] and len(pre['shapes']['device']) == 2
    assert _close(_geom(doc, '1/0'), before) and not doc._undo and '11/0' not in doc.layer_keys()
    shapes = doc.circuit_shapes(pre['spec'])  # an edited spec, shown again
    assert len(shapes['device']) == 2


def test_add_edit_and_delete_a_squid(doc):
    before = _geom(doc, '1/0')
    pre = doc.junction_preview('TOP', '1/0', 10, 0, 0, 'squid', SQUID)
    out = doc.circuit_add('TOP', '1/0', pre['spec'], template='squid', settings=pre['settings'])
    want = jc.fab(pre['spec'])
    assert _close(_geom(doc, '11/0'), unary_union(list(want['metal'].values())))
    assert _close(_geom(doc, '1/0'), before.difference(unary_union(want['cut'])))
    (c,) = doc.describe()['circuits']
    assert c['id'] == out['id'] and c['template'] == 'squid' and c['cell'] == 'TOP'
    # edit: the loop's ground side wider, drawn again in its place (one undo step)
    spec = jc.normalize(c['spec'])
    next(w for w in spec['wires'] if w['id'] == 'loop_ground')['width'] = 3
    doc.circuit_add('TOP', '1/0', spec, template='custom', replace=out['id'])
    assert [x['id'] for x in doc.describe()['circuits']] == [out['id']]
    assert _close(_geom(doc, '11/0'), unary_union(list(jc.fab(spec)['metal'].values())))
    assert doc.undo() and _close(_geom(doc, '11/0'), unary_union(list(want['metal'].values())))
    assert doc.describe()['circuits'][0]['template'] == 'squid'  # the circuits list is undone with the layout
    # delete: its polygons out, the metal its cut-outs took back
    assert doc.circuit_delete(out['id'])['found'] > 0
    assert not doc.view('TOP')['shapes'].get('11/0') and not doc.describe()['circuits']
    assert _close(_geom(doc, '1/0'), before)


def test_a_circuit_can_be_edited_after_save_and_open(doc, tmp_path):
    out = doc.junction_add('TOP', '1/0', 10, 0, template='squid', settings=SQUID)
    path = doc.save(tmp_path / 'chip.gds')
    again = gdsfab.open_file(path)
    try:
        (c,) = again.describe()['circuits']
        assert c['id'] == out['id']
        assert again.circuit_delete(out['id'])['found'] == out['shapes']  # every polygon found again in the GDS
        assert not again.view('TOP')['shapes'].get('11/0')
    finally:
        gdsfab.close(again.id)


def test_the_junction_params_argument_form_works(doc):
    out = doc.junction_add('TOP', '1/0', 10, 0, params={'kind': 'squid', **SQUID})
    assert out['metal_gap'] == pytest.approx(GAP) and doc.describe()['circuits'][0]['template'] == 'squid'


def test_the_templates_endpoint_lists_every_template_with_its_settings_empty():
    from fastapi.testclient import TestClient

    from backend.main import app

    out = TestClient(app).get('/api/gdsfab/junction-templates').json()
    assert set(out) == {'single', 'squid'} == set(jc.TEMPLATES) and out['squid']['settings'] == jc.defaults('squid')
    assert set(out['single']['settings'].values()) == {None}  # nothing filled in
    assert 'two pads' in out['squid']['label']
