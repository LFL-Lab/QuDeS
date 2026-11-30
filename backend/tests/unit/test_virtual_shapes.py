"""Open-end gaps and junction wires as selectable shapes (services/virtual_shapes.py).

An open end (a ground cutout at a metal edge) and a drawn junction wire are real
geometry in the Ansys model but live in their own lists (open_ends, jj_wires).
To fine-mesh them like anything else they are PRESENTED as shapes:
  open end      -> GAP shape,   component 'open end', element = its name
  junction wire -> METAL shape, component 'jj',       element = the wire's name
They are computed from the design (never stored), carry ids from BASE_ID up, and
a fine-mesh rule names them by (component, element) like any shape, so the Gap
tool / Metal tool + Fine mesh work on them, cut lines included.
"""
import pytest
import test_ports as tp

from backend.services import junctions, mesh_rules, open_ends, virtual_shapes as vs


def _with_open_end(name='open1'):
    d = tp._design()
    prop = open_ends.propose(d, [[-0.5, -0.005], [-0.5, 0.005]])  # the CPW's end at the chip edge
    return {**d, 'open_ends': open_ends.normalize([{**prop, 'name': name, 'id': 'o1'}], d)}


def _with_wire(d, width=4.0, gap=4.0):
    wires, points = junctions.normalize(
        {'wires': [{'id': 'w1', 'name': 'wire1', 'layer': 1, 'width_um': width, 'points': [[0.0, 0.05], [0.0, 0.2]]}],
         'points': [{'id': 'p1', 'name': 'JJ1', 'wire': 'w1', 'pos': [0.0, 0.1], 'length_um': gap}]}, d)
    return {**d, 'jj_wires': wires, 'jj_points': points}


def test_a_design_without_open_ends_or_wires_has_no_virtual_shapes():
    d = tp._design()
    assert vs.build(d) == []
    assert vs.shapes(d) == d['shapes'] and vs.keys(d) == set()


def test_an_open_end_is_a_gap_shape():
    d = _with_open_end('open1')
    (s,) = vs.build(d)
    assert (s['component'], s['element']) == ('open end', 'open1')
    assert s['subtract'] is True and s['helper'] is False and s['virtual'] == 'open_end'
    assert s['layer'] == 1 and s['kind'] == 'poly'
    assert s['polygons'] == [d['open_ends'][0]['polygon']]  # exactly the cutout the model removes from the ground
    assert s['id'] >= vs.BASE_ID and vs.is_virtual_id(s['id'])


def test_a_junction_wire_is_a_metal_shape_without_its_gap():
    """The wire as simulated: the junction gap is cut out, so a wire with one
    junction is two metal pieces (here 150 um long, 4 um wide, minus the 4 um gap)."""
    from backend.services.geometry_export import geom_from_polygons

    d = _with_wire(tp._design())
    (s,) = vs.build(d)
    assert (s['component'], s['element'], s['subtract'], s['virtual']) == ('jj', 'wire1', False, 'jj_wire')
    assert len(s['polygons']) == 2
    area_um2 = geom_from_polygons(s['polygons']).area * 1e6
    wire_um2 = (0.15 * 1000 + 4) * 4  # the strip has square end caps (grown by half the width at both ends)
    assert area_um2 == pytest.approx(wire_um2 - 4 * 4, rel=1e-3)


def test_ids_are_unique_and_above_the_real_ones_and_in_a_fixed_order():
    d = _with_wire(_with_open_end())
    vshapes = vs.build(d)
    assert [s['element'] for s in vshapes] == ['open1', 'wire1']  # open ends first, then wires
    assert [s['id'] for s in vshapes] == [vs.BASE_ID, vs.BASE_ID + 1]
    assert max(s['id'] for s in d['shapes']) < vs.BASE_ID
    assert not vs.is_virtual_id(3) and not vs.is_virtual_id(None) and not vs.is_virtual_id('x')


def test_shapes_and_keys_add_the_virtual_ones_after_the_real_ones():
    d = _with_wire(_with_open_end())
    allshapes = vs.shapes(d)
    assert allshapes[:len(d['shapes'])] == d['shapes'] and len(allshapes) == len(d['shapes']) + 2
    assert vs.keys(d) == {('open end', 'open1'), ('jj', 'wire1')}


def test_they_follow_the_design_when_it_changes():
    d = _with_wire(tp._design(), width=4.0)
    a = vs.build(d)
    wide = _with_wire(tp._design(), width=10.0)
    b = vs.build(wide)
    assert a is vs.build(d)  # cached by content
    assert a[0]['polygons'] != b[0]['polygons']  # a different wire width is a different shape
    assert vs.build({**d, 'jj_wires': []}) == []


def test_tolerates_minimal_open_end_records():
    d = {**tp._design(), 'open_ends': [{'id': 'oX', 'layer': 1, 'polygon': [[[0, 0], [1, 0], [1, 1], [0, 0]]]},
                                       {'id': 'bad'}]}
    (s,) = vs.build(d)
    assert s['element'] == 'oX'  # no name: the id; a record without geometry is skipped


# ---------------------------------------------------------------- rules on them


def test_a_gap_rule_on_an_open_end_meshes_the_cutout_minus_the_metal_in_it():
    """Gap tool on the open end + Fine mesh: a gap rule naming ('open end', name) whose region is the
    cutout minus the trace that enters it (the ground there is already removed by the open end itself)."""
    d = _with_open_end()
    (s,) = vs.build(d)
    (rule,) = mesh_rules.propose(d, [s['id']])
    assert rule['kind'] == 'gap' and rule['shapes'] == [['open end', 'open1']] and rule['length_um'] > 0
    region = mesh_rules.gap_region(d, rule['shapes'])
    assert set(region) == {1}
    from backend.services.geometry_export import geom_from_polygons

    cutout = geom_from_polygons(s['polygons'])
    assert 0 < region[1].area < cutout.area + 1e-12 and region[1].within(cutout.buffer(1e-9))
    # normalize keeps it and previews its region for the viewer.
    (stored,) = mesh_rules.normalize([{**rule, 'id': 'm1', 'name': 'mesh1'}], d)
    assert stored['kind'] == 'gap' and stored['gap_preview']


def test_a_metal_rule_on_a_junction_wire_takes_cuts_like_any_metal():
    """Metal tool on the wire + Fine mesh: a metal rule naming ('jj', wire name); drawn cuts split its regions."""
    d = _with_wire(tp._design())
    (s,) = vs.build(d)
    (rule,) = mesh_rules.propose(d, [s['id']])
    assert rule['kind'] == 'metal' and [list(k) for k in rule['shapes']] == [['jj', 'wire1']] and rule['length_um'] > 0
    cut = [[-0.02, 0.15], [0.02, 0.15]]  # across the upper wire piece
    (stored,) = mesh_rules.normalize([{**rule, 'id': 'm1', 'name': 'mesh1', 'cuts': [cut]}], d)
    assert stored['cuts'] == [cut] and len(stored['pieces_preview']) >= 2


def test_real_and_virtual_ids_can_be_selected_together():
    """The test wire starts on the pad, so wire and pad are one metal body and share ONE rule (as two
    touching real shapes would); a wire away from the pad gets its own."""
    d = _with_wire(tp._design())
    real_pad = next(s['id'] for s in d['shapes'] if s['element'] == 'pad' and not s['subtract'])
    (wire,) = vs.build(d)
    (rule,) = mesh_rules.propose(d, [real_pad, wire['id']])
    assert {tuple(k) for k in rule['shapes']} == {('lp', 'pad'), ('jj', 'wire1')}
