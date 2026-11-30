"""Boolean edits on the exported design payload (services/geometry_edit.py).

Data model reminder: a design payload is plain JSON - `shapes` is a list of
{id, component, element, kind ('poly' | 'path' | 'junction'), layer, chip,
subtract (a cutout of the ground plane), helper, polygons
([polygon][ring][point][x, y], ring 0 the exterior), lines (zero-width
paths)} and `ground` is derived from them (chip rectangle minus cutouts plus
shapes flagged "ground"). Every edit is a pure function: design in, new
design out, so design_loader's undo/redo is a stack of payloads.
"""
import pytest
from shapely.geometry import Point

from backend.services import geometry_edit as ge
from backend.services.geometry_export import compute_ground, geom_from_polygons


def _sq(x0, y0, x1, y1):
    return [[[x0, y0], [x1, y0], [x1, y1], [x0, y1], [x0, y0]]]


def _shape(i, comp, el, polys, *, subtract=False, layer=1, kind='poly', helper=False, lines=None, chip='main'):
    return {'id': i, 'component': comp, 'element': el, 'kind': kind, 'layer': layer, 'chip': chip,
            'subtract': subtract, 'helper': helper, 'polygons': polys, 'lines': lines or []}


def _design(shapes=None):
    shapes = shapes if shapes is not None else [
        _shape(0, 'A', 'sq', [_sq(0, 0, 1, 1)]),
        _shape(1, 'B', 'sq', [_sq(0.5, 0, 1.5, 1)]),
        _shape(2, 'C', 'gap', [_sq(-3, -3, -2, -2)], subtract=True),
        _shape(3, 'D', 'jj', [_sq(2, 2, 2.1, 2.1)], kind='junction'),
        _shape(4, 'E', 'help', [_sq(3, 3, 3.5, 3.5)], helper=True),
        _shape(5, 'F', 'wire', [], lines=[[[0, 0], [1, 1]]]),
        _shape(6, 'G', 'sq', [_sq(0, 0, 1, 1)], layer=2),
        _shape(7, 'H', 'gap', [_sq(0.2, 0.2, 0.4, 0.4)], subtract=True),
    ]
    chips = [{'name': 'main', 'bounds': [-5.0, -5.0, 5.0, 5.0]}]
    comps = [{'name': n, 'shape_count': 1} for n in 'ABCDEFGH']
    return {'units': 'mm', 'chips': chips, 'components': comps, 'shapes': shapes,
            'ground': compute_ground(chips, shapes), 'layers': [1, 2]}


def test_next_id_and_counter_pick_fresh_ids_and_names():
    """New bodies get max(id)+1 and the first free "<op>N" element name, so
    repeated edits never collide with existing shapes (or an empty design)."""
    assert ge._next_id([]) == 0
    assert ge._next_id([{'id': 4}, {'id': 9}]) == 10
    shapes = [{'element': 'unite1'}, {'element': 'unite2'}, {'element': 'x'}]
    assert ge._counter(shapes, 'unite') == 3
    assert ge._counter(shapes, 'subtract') == 1


@pytest.mark.parametrize('ids, msg', [
    ([0, 0], 'twice'),
    ([0, 99], 'Unknown shape id'),
    ([0, 5], 'Zero-width paths'),
])
def test_pick_rejects_duplicates_unknown_ids_and_lines(ids, msg):
    """_pick guards every boolean op: a shape selected twice, a stale id, or a
    zero-width path (no area) is a user error, reported as EditError."""
    with pytest.raises(ge.EditError, match=msg):
        ge._pick(_design()['shapes'], ids)


def test_unite_validation_errors():
    """unite needs >= 2 shapes on the same chip and layer, all metal or all
    cutouts - mixing them would be a subtract, not a unite."""
    d = _design()
    with pytest.raises(ge.EditError, match='at least two'):
        ge.unite(d, [0])
    with pytest.raises(ge.EditError, match='same chip and layer'):
        ge.unite(d, [0, 6])
    with pytest.raises(ge.EditError, match='cutout'):
        ge.unite(d, [0, 2])
    other_chip = _design([_shape(0, 'A', 'a', [_sq(0, 0, 1, 1)]),
                          _shape(1, 'B', 'b', [_sq(0, 0, 1, 1)], chip='other')])
    with pytest.raises(ge.EditError, match='same chip'):
        ge.unite(other_chip, [0, 1])


def test_unite_body_takes_the_first_shapes_place_and_records_sources():
    """The united body keeps the target's component/layer, sits where the
    target was in draw order, is a plain non-helper poly, and lists its
    sources as component.element; the other inputs disappear."""
    d = _design()
    out, new_id = ge.unite(d, [1, 0])
    assert new_id == 8
    body = next(s for s in out['shapes'] if s['id'] == new_id)
    assert body['component'] == 'B' and body['element'] == 'unite1' and body['kind'] == 'poly'
    assert body['sources'] == ['B.sq', 'A.sq'] and body['lines'] == [] and body['helper'] is False
    # A (index 0) is consumed and the body replaces B, so it comes first.
    assert [s['id'] for s in out['shapes']][:2] == [new_id, 2]
    assert geom_from_polygons(body['polygons']).area == pytest.approx(1.5)
    assert not any(s['id'] in (0, 1) for s in out['shapes'])
    # The input design is not mutated (undo relies on it).
    assert [s['id'] for s in d['shapes']] == list(range(8))


def test_unite_cutouts_updates_the_ground_plane():
    """Uniting two cutouts is still a cutout: the ground plane is recomputed
    from the new shapes by _finalize."""
    d = _design()
    out, new_id = ge.unite(d, [2, 7])
    body = next(s for s in out['shapes'] if s['id'] == new_id)
    assert body['subtract'] is True
    plane = geom_from_polygons(next(g for g in out['ground'] if g['layer'] == 1)['polygons'])
    assert not plane.contains(Point(-2.5, -2.5)) and not plane.contains(Point(0.3, 0.3))


def test_subtract_errors_and_keep_tools():
    """subtract = target (ids[0]) minus tools; fewer than two ids or a
    subtraction that removes all of the target are errors. keep_tools leaves
    the tools in the design; by default they are consumed."""
    d = _design()
    with pytest.raises(ge.EditError, match='target shape first'):
        ge.subtract(d, [0])
    with pytest.raises(ge.EditError, match='Nothing would be left'):
        ge.subtract(d, [0, 6])  # same square on layer 2 removes everything
    out, nid = ge.subtract(d, [0, 7])
    body = next(s for s in out['shapes'] if s['id'] == nid)
    assert body['sources'] == ['A.sq', '-H.gap'] and body['element'] == 'subtract1'
    assert geom_from_polygons(body['polygons']).area == pytest.approx(1 - 0.04)
    assert 7 not in {s['id'] for s in out['shapes']}
    kept, _ = ge.subtract(d, [0, 7], keep_tools=True)
    assert 7 in {s['id'] for s in kept['shapes']}


def test_to_ground_flags_shapes_and_rejects_non_metal():
    """Merge into ground keeps the shapes (flagged ground=True, so undo,
    regions and reloads can see them) and adds them to the plane; cutouts,
    junctions and helpers cannot be merged, and an empty selection is an error."""
    d = _design()
    with pytest.raises(ge.EditError, match='Select the metal'):
        ge.to_ground(d, [])
    for bad in (2, 3, 4):
        with pytest.raises(ge.EditError, match='Only metal shapes'):
            ge.to_ground(d, [bad])
    out, none = ge.to_ground(d, [1])
    assert none is None
    assert next(s for s in out['shapes'] if s['id'] == 1)['ground'] is True
    assert not d['shapes'][1].get('ground')


def test_finalize_recounts_components_and_layers():
    """_finalize derives ground, per-component shape_count and the layer list
    from the new shapes - the viewer's object list stays consistent after edits."""
    d = _design()
    out = ge._finalize(d, [s for s in d['shapes'] if s['component'] in ('A', 'G')])
    counts = {c['name']: c['shape_count'] for c in out['components']}
    assert counts['A'] == 1 and counts['G'] == 1 and counts['B'] == 0
    assert out['layers'] == [1, 2]
