"""Turning a gdswell Cell / gdsfactory Component / plain GDS cell into the app's design JSON (services/layout_export.py).

gdswell and gdsfactory builds (and layout scripts run by layout_worker.py) hand the cell they made to ``export_layout``,
which reads the geometry straight from the cell's KLayout layout and produces the same JSON as Qiskit Metal's
geometry_export, so the viewer, ports, mesh and Ansys build never need to know which tool drew the chip.

Rules specified here:

- layer meaning (``classify_layer``): a script's ``QUDES_LAYER_MAP`` wins (keyed by ``(layer, datatype)``, ``"L/D"`` or
  the layer's name; ``None`` / ``False`` / ``'skip'`` / ``'helper'`` make it a helper, an int renumbers it, a dict sets
  layer / subtract / helper); then a PDK name ``M<n>_DRAW`` / ``M<n>_ETCH``; then GDS layers 1..9 with datatype 0 (metal)
  or 1 (cut-out, ``subtract``); everything else is a helper (drawn, not simulated);
- every top-level instance is one component (its pins are the instance's ports, in mm with an outward ``normal``);
  geometry drawn in the top cell itself is one more component named after the cell; repeated names get ``_2``, ``_3``;
  ``names`` maps instance names to component names and instances mapped to one name merge into one component;
- each (component, layer) is one merged ``poly`` shape in mm;
- the chip is ``QUDES_CHIP`` (a dict with size / center / material, or a ``(size_x, size_y)`` pair centered on the
  geometry) or the bounding box of the non-helper geometry plus a margin (10 %, at least 0.2 mm);
- an etch bias (micrometers) shrinks metal and grows cut-outs before the ground plane is computed;
- ``load_gds`` / ``_GdsCell`` read a GDS file (DeviceLayout.jl's output): ``qudes_group<k>`` cells are looked through and
  each ``<name>_node`` cell is one component named ``<name>``, made of its own shapes and its non-node children.

Only klayout and shapely are needed (both are in the main environment too), so fakes stand in for gdswell / gdsfactory.
"""
from __future__ import annotations

import math

import klayout.db as kdb
import pytest

from backend.services import layout_export as le
from backend.services.layout_export import LayoutExportError, classify_layer, export_layout


# --- helpers: KLayout layouts and stand-ins for gdsfactory / gdswell objects ------------------------------------------

def new_layout():
    layout = kdb.Layout()
    layout.dbu = 0.001
    return layout


def add_box(layout, cell, layer, datatype, x0, y0, x1, y1, name=None):
    info = kdb.LayerInfo(layer, datatype, name) if name else kdb.LayerInfo(layer, datatype)
    cell.shapes(layout.layer(info)).insert(kdb.DBox(x0, y0, x1, y1))


class FakePort:
    def __init__(self, name, center, orientation, width_um):
        self.name, self.dcenter, self.orientation, self.dwidth = name, center, orientation, width_um


class FakeCellRef:  # what inst.cell is for gdsfactory
    def __init__(self, kcell, function_name=None):
        self.kdb_cell = kcell
        self.name = kcell.name
        if function_name:
            self.function_name = function_name


class FakeInst:
    def __init__(self, name, kcell, trans, ports=(), function_name=None):
        self.name = name
        self.cell = FakeCellRef(kcell, function_name)
        self.dcplx_trans = trans
        self.ports = list(ports)


class FakeComponent:
    """Looks like a gdsfactory Component to export_layout: kdb_cell + insts."""

    def __init__(self, kcell, insts, name=None):
        self.kdb_cell = kcell
        self.insts = insts
        self.name = name


def straight_chip():
    """A top cell with a pad drawn directly in it and two instances of one 'straight' cell (metal + its etch)."""
    layout = new_layout()
    top = layout.create_cell('TOP')
    add_box(layout, top, 1, 0, -100, -100, 0, 100)  # pad in the top cell itself
    straight = layout.create_cell('straight')
    add_box(layout, straight, 1, 0, 0, -5, 400, 5)  # 10 um center conductor
    add_box(layout, straight, 1, 1, 0, -11, 400, 11)  # 6 um gaps
    t1 = kdb.DCplxTrans(1.0, 0, False, 0, 0)
    t2 = kdb.DCplxTrans(1.0, 90, False, 600, 0)
    insts = [FakeInst('S', straight, t1, [FakePort('o1', (0, 0), 180, 10.0), FakePort('o2', (400, 0), 0, 10.0)],
                      function_name='straight'),
             FakeInst('S', straight, t2, [FakePort('o1', (600, 0), 270, 10.0)], function_name='straight')]
    return FakeComponent(top, insts, name='chip'), layout


# --- layer semantics ----------------------------------------------------------------------------------------------------

@pytest.mark.parametrize('layer, datatype, name, expect', [
    (1, 0, None, {'layer': 1, 'subtract': False, 'helper': False, 'name': '1/0'}),
    (3, 1, None, {'layer': 3, 'subtract': True, 'helper': False, 'name': '3/1'}),
    (9, 0, None, {'layer': 9, 'subtract': False, 'helper': False, 'name': '9/0'}),
    (10, 0, None, {'layer': 10, 'subtract': False, 'helper': True, 'name': '10/0'}),  # outside 1..9: a helper
    (1, 2, None, {'layer': 1, 'subtract': False, 'helper': True, 'name': '1/2'}),  # datatype 2 (junction, text...): a helper
    (50, 0, 'M2_ETCH', {'layer': 2, 'subtract': True, 'helper': False, 'name': 'M2_ETCH'}),  # the PDK name wins over the number
    (51, 3, 'm4_draw', {'layer': 4, 'subtract': False, 'helper': False, 'name': 'm4_draw'}),  # case does not matter
    (2, 0, 'JJ', {'layer': 2, 'subtract': False, 'helper': False, 'name': 'JJ'}),  # another name: the number decides
])
def test_a_gds_layer_is_metal_a_cut_out_or_a_helper_by_name_then_number(layer, datatype, name, expect):
    assert classify_layer(layer, datatype, name, None) == expect


def test_the_scripts_layer_map_wins_and_can_be_keyed_three_ways():
    by_tuple = {(21, 0): {'layer': 2, 'subtract': True}}
    assert classify_layer(21, 0, None, by_tuple) == {'layer': 2, 'subtract': True, 'helper': False, 'name': '21/0'}
    by_text = {'21/0': 5}  # an int just renumbers the layer
    assert classify_layer(21, 0, None, by_text) == {'layer': 5, 'subtract': False, 'helper': False, 'name': '21/0'}
    by_name = {'GROUND': {'helper': True}}
    assert classify_layer(1, 0, 'GROUND', by_name)['helper'] is True
    keeps_number = {(1, 1): {'subtract': False}}  # a dict without 'layer' keeps the GDS layer
    assert classify_layer(1, 1, None, keeps_number) == {'layer': 1, 'subtract': False, 'helper': False, 'name': '1/1'}


@pytest.mark.parametrize('spec', [None, False, 'skip', 'helper'])
def test_a_layer_map_entry_of_none_false_skip_or_helper_makes_the_layer_a_helper(spec):
    assert classify_layer(1, 0, None, {(1, 0): spec}) == {'layer': 1, 'subtract': False, 'helper': True, 'name': '1/0'}


def test_a_layer_map_entry_of_the_integer_zero_names_design_layer_0_not_a_helper():
    assert classify_layer(1, 0, None, {(1, 0): 0})['helper'] is False
    assert classify_layer(1, 0, None, {(1, 0): 0})['layer'] == 0


def test_a_layer_map_without_the_layer_falls_back_to_the_rules():
    assert classify_layer(1, 1, None, {(7, 0): 3}) == {'layer': 1, 'subtract': True, 'helper': False, 'name': '1/1'}


# --- small conversions -----------------------------------------------------------------------------------------------------

def test_a_pin_is_in_mm_with_a_unit_normal_pointing_along_its_angle():
    pin = le._pin('o1', (1500.0, -250.0), 90, 10.0, 6.0)
    assert pin == {'name': 'o1', 'middle': [1.5, -0.25], 'normal': [0.0, 1.0], 'width': 0.01, 'gap': 0.006}
    diag = le._pin(7, (0, 0), 45, 0, 0)
    assert diag['name'] == '7' and diag['normal'] == [round(math.sqrt(0.5), 6)] * 2


def test_gdswell_instance_names_are_shortened_to_function_and_counter():
    class Cell:
        function_name = 'straight'

    assert le._readable('straight_9f3a_77bc_3', Cell()) == 'straight_3'
    assert le._readable('straight_9f3a_77bc_x', Cell()) == 'straight_9f3a_77bc_x'  # no counter at the end: as it is
    assert le._readable('anything_2', object()) == 'anything_2'  # no function name: as it is


@pytest.mark.parametrize('trans, expect', [
    (kdb.DCplxTrans(2.0, 45, False, 1.5, 2.5), (2.0, 45.0, False, 1.5, 2.5)),
    (kdb.DTrans(kdb.DTrans.R90, kdb.DVector(3, 4)), (1.0, 90.0, False, 3.0, 4.0)),
    (kdb.ICplxTrans(2.0, 90, True, 1000, 2000), (2.0, 90.0, True, 1.0, 2.0)),  # integer units (dbu 0.001) become um
    (kdb.Trans(1, True, 5000, 6000), (1.0, 90.0, True, 5.0, 6.0)),  # Trans counts quarter turns
])
def test_any_klayout_transformation_becomes_a_dcplxtrans_in_um(trans, expect):
    out = le._dcplx(trans, 0.001)
    assert isinstance(out, kdb.DCplxTrans)
    assert out.mag == pytest.approx(expect[0]) and out.angle == pytest.approx(expect[1])
    assert out.is_mirror() == expect[2]
    assert (out.disp.x, out.disp.y) == pytest.approx(expect[3:])


def test_an_unknown_transformation_is_refused():
    with pytest.raises(LayoutExportError, match='Unsupported instance transformation: tuple'):
        le._dcplx((0, 0), 0.001)


class Section:
    def __init__(self, layer, datatype, width, offset=0.0):
        self.width, self.offset = width, offset
        self.layer = type('L', (), {'as_tuple': lambda _self: (layer, datatype)})()


class CrossSection:
    def __init__(self, *sections):
        self.layer_sections = list(sections)


def test_the_port_width_is_the_center_conductor_and_the_gap_comes_from_the_etch():
    xs = CrossSection(Section(1, 0, 10.0), Section(1, 1, 22.0), Section(1, 0, 4.0, offset=20.0))  # an off-center rail is ignored
    assert le._xs_width(xs) == 10.0
    assert le._xs_gap(xs) == 6.0


def test_a_cross_section_without_etch_has_no_gap_and_one_without_drawn_layer_uses_any_centered_section():
    assert le._xs_gap(CrossSection(Section(1, 0, 10.0))) == 0.0
    assert le._xs_width(CrossSection(Section(5, 2, 8.0), Section(5, 2, 3.0))) == 3.0  # the narrowest centered one


def test_a_cross_section_is_evaluated_first_when_it_is_a_function_of_position_and_garbage_gives_zero():
    class Evaluated:
        def evaluate(self, s):
            assert s == 0.0
            return CrossSection(Section(1, 0, 15.0))

    assert le._xs_width(Evaluated()) == 15.0
    assert le._xs_width(object()) == 0.0 and le._xs_gap(None) == 0.0


# --- the chip ---------------------------------------------------------------------------------------------------------------

def test_without_qudes_chip_the_chip_is_the_geometry_plus_a_margin_of_ten_percent_at_least_0_2_mm():
    small = le._chip_from(None, [0.0, 0.0, 1.0, 0.5])
    assert small['bounds'] == pytest.approx([-0.2, -0.2, 1.2, 0.7])  # 10 % would be under 0.2 mm
    big = le._chip_from(None, [0.0, 0.0, 10.0, 4.0])
    assert big['bounds'] == pytest.approx([-1.0, -0.4, 11.0, 4.4])
    assert big['name'] == 'main' and big['material'] == 'silicon' and big['size_z'] == -0.75


def test_an_empty_design_gets_a_2_mm_chip_round_the_origin():
    assert le._chip_from(None, None)['bounds'] == [-1.0, -1.0, 1.0, 1.0]


def test_qudes_chip_as_a_dict_sets_size_center_and_material():
    chip = le._chip_from({'size_x': 4, 'size_y': 2, 'center_x': 1, 'material': 'sapphire', 'colour': 'red'}, [0, 0, 1, 1])
    assert chip['bounds'] == [-1.0, -1.0, 3.0, 1.0]
    assert chip['material'] == 'sapphire' and 'colour' not in chip  # only the chip's own keys are taken


def test_qudes_chip_as_a_pair_is_centered_on_the_geometry():
    assert le._chip_from((4, 2), [0.0, 0.0, 2.0, 1.0])['bounds'] == [-1.0, -0.5, 3.0, 1.5]
    assert le._chip_from([4, 2], None)['bounds'] == [-2.0, -1.0, 2.0, 1.0]
    assert le._chip_from({'size': (2, 2), 'material': 'sapphire'}, None) == {
        'name': 'main', 'bounds': [-1.0, -1.0, 1.0, 1.0], **{**le.DEFAULT_CHIP, 'material': 'sapphire'}}


# --- export_layout -------------------------------------------------------------------------------------------------------

def test_only_gdswell_cells_and_gdsfactory_components_are_exported():
    assert le.is_layout_object(FakeComponent(None, [])) and not le.is_layout_object(object())
    with pytest.raises(LayoutExportError, match='Not a gdswell Cell or gdsfactory Component: dict'):
        export_layout({})


def test_each_instance_is_a_component_and_the_top_cells_own_drawing_is_one_more():
    comp, _layout = straight_chip()
    out = export_layout(comp)
    assert out['design_class'] == 'GdsfactoryDesign' and out['design_name'] == 'chip' and out['units'] == 'mm'
    names = [c['name'] for c in out['components']]
    assert names == ['chip', 'S', 'S_2']  # sorted by name, ignoring case; the second 'S' is made unique
    by_name = {c['name']: c for c in out['components']}
    assert by_name['chip']['class_name'] == 'FakeComponent' and by_name['chip']['pins'] == []
    assert by_name['S']['class_name'] == 'straight' and by_name['S']['shape_count'] == 2  # metal + etch
    assert [p['name'] for p in by_name['S']['pins']] == ['o1', 'o2']
    assert by_name['S']['pins'][1] == {'name': 'o2', 'middle': [0.4, 0.0], 'normal': [1.0, 0.0], 'width': 0.01, 'gap': 0.0}
    assert out['variables'] == {} and out['layers'] == [1]


def test_the_foundry_is_written_only_when_the_script_names_one():
    comp, _layout = straight_chip()
    assert 'foundry' not in export_layout(comp)               # none named: no foundry
    assert export_layout(comp, foundry='none')['foundry'] == 'none'


def test_each_component_layer_is_one_merged_shape_in_mm_and_the_instance_transformation_is_applied():
    comp, _layout = straight_chip()
    out = export_layout(comp)
    s2 = [s for s in out['shapes'] if s['component'] == 'S_2']
    metal = next(s for s in s2 if not s['subtract'])
    etch = next(s for s in s2 if s['subtract'])
    assert metal['kind'] == 'poly' and metal['element'] == '1/0' and metal['chip'] == 'main' and metal['lines'] == []
    assert etch['element'] == '1/1' and etch['layer'] == 1 and not etch['helper']
    xs = [p[0] for p in metal['polygons'][0][0]]
    ys = [p[1] for p in metal['polygons'][0][0]]
    # rotated 90 degrees about the origin, then moved to (600, 0) um
    assert (min(xs), max(xs), min(ys), max(ys)) == pytest.approx((0.595, 0.605, 0.0, 0.4))
    assert [s['id'] for s in out['shapes']] == list(range(len(out['shapes'])))


def test_the_chip_is_the_geometry_plus_margin_and_the_ground_plane_has_the_cut_outs():
    comp, _layout = straight_chip()
    out = export_layout(comp)
    # geometry: x -0.1 .. 0.611 (the rotated etch), y -0.1 .. 0.4 -> margins 0.2 mm
    assert out['chips'][0]['bounds'] == pytest.approx([-0.3, -0.3, 0.811, 0.6])
    assert out['bounds'] == pytest.approx(out['chips'][0]['bounds'])
    assert len(out['ground']) == 1 and out['ground'][0]['layer'] == 1


def test_qudes_chip_and_the_design_name_can_be_given():
    comp, _layout = straight_chip()
    out = export_layout(comp, chip={'size_x': 6, 'size_y': 4}, name='mine')
    assert out['design_name'] == 'mine' and out['chips'][0]['bounds'] == [-3.0, -2.0, 3.0, 2.0]
    assert out['bounds'] == [-3.0, -2.0, 3.0, 2.0]


def test_instances_mapped_to_one_name_merge_into_one_component_with_all_their_pins():
    comp, _layout = straight_chip()
    out = export_layout(comp, names={'S': 'bus'})
    names = sorted(c['name'] for c in out['components'])
    assert names == ['bus', 'chip']
    bus = next(c for c in out['components'] if c['name'] == 'bus')
    assert [p['name'] for p in bus['pins']] == ['o1', 'o2', 'o1']
    assert bus['shape_count'] == 2  # one metal, one etch: the two straights merged per layer
    metal = next(s for s in out['shapes'] if s['component'] == 'bus' and not s['subtract'])
    assert len(metal['polygons']) == 2  # two separate pieces in one shape


def test_helper_layers_are_exported_but_do_not_size_the_chip():
    layout = new_layout()
    top = layout.create_cell('TOP')
    add_box(layout, top, 1, 0, 0, 0, 100, 100)
    add_box(layout, top, 63, 0, 0, 0, 5000, 5000)  # a big text / marker layer
    out = export_layout(FakeComponent(top, []))
    helper = next(s for s in out['shapes'] if s['helper'])
    assert helper['layer'] == 63 and helper['element'] == '63/0'
    assert out['chips'][0]['bounds'] == pytest.approx([-0.2, -0.2, 0.3, 0.3])
    assert out['bounds'] == pytest.approx([-0.2, -0.2, 5.0, 5.0])  # the view still shows everything
    assert out['layers'] == [1, 63] and out['design_name'] == 'TOP'  # no name on the object: the cell's


def test_a_layer_map_turns_a_custom_layer_into_a_cut_out():
    layout = new_layout()
    top = layout.create_cell('TOP')
    add_box(layout, top, 33, 0, 0, 0, 100, 100)
    out = export_layout(FakeComponent(top, []), layer_map={(33, 0): {'layer': 1, 'subtract': True}})
    shape = out['shapes'][0]
    assert shape['layer'] == 1 and shape['subtract'] and not shape['helper']


def test_the_etch_bias_in_micrometers_shrinks_the_metal():
    layout = new_layout()
    top = layout.create_cell('TOP')
    add_box(layout, top, 1, 0, 0, 0, 100, 100)
    plain = export_layout(FakeComponent(top, []))
    biased = export_layout(FakeComponent(top, []), etch_bias=1.0)  # 1 um off every edge

    def width(out):
        xs = [p[0] for p in out['shapes'][0]['polygons'][0][0]]
        return max(xs) - min(xs)

    assert width(plain) == pytest.approx(0.1) and width(biased) == pytest.approx(0.098)


def test_polygons_with_holes_keep_them():
    layout = new_layout()
    top = layout.create_cell('TOP')
    li = layout.layer(1, 0)
    ring = kdb.DPolygon(kdb.DBox(0, 0, 100, 100))
    ring.insert_hole(kdb.DBox(25, 25, 75, 75))
    top.shapes(li).insert(ring)
    out = export_layout(FakeComponent(top, []))
    rings = out['shapes'][0]['polygons'][0]
    assert len(rings) == 2  # exterior + one hole


def test_an_empty_instance_has_no_shapes_but_is_still_a_component_with_its_pins():
    layout = new_layout()
    top = layout.create_cell('TOP')
    empty = layout.create_cell('empty')
    out = export_layout(FakeComponent(top, [FakeInst('E', empty, kdb.DCplxTrans(), [FakePort('p', (0, 0), 0, 1.0)])]))
    assert out['shapes'] == [] and out['ground'] == []
    assert out['components'][0]['name'] == 'E' and out['components'][0]['shape_count'] == 0
    assert out['chips'][0]['bounds'] == [-1.0, -1.0, 1.0, 1.0]


def test_a_ready_made_pin_dict_from_the_gds_adapter_is_passed_on_as_it_is():
    layout = new_layout()
    top = layout.create_cell('TOP')
    cell = layout.create_cell('c')
    add_box(layout, cell, 1, 0, 0, 0, 10, 10)
    ready = {'name': 'a', 'middle': [0.1, 0.2], 'normal': [1.0, 0.0], 'width': 0.0, 'gap': 0.0}
    out = export_layout(FakeComponent(top, [FakeInst('C', cell, kdb.DCplxTrans(), [ready])]))
    assert out['components'][0]['pins'] == [ready]


# --- gdswell: the same, read through a gdswell Cell's attributes ---------------------------------------------------------

def _gdswell_cell(kcell, instances):
    cls = type('Cell', (), {'__module__': 'gdswell.cell'})  # what makes it a gdswell object: its module
    obj = cls()
    obj.kdb, obj.instances, obj.name = kcell, instances, None
    return obj


def test_a_gdswell_cell_is_exported_with_its_instances_ports_and_readable_names():
    layout = new_layout()
    top = layout.create_cell('top')
    straight = layout.create_cell('straight_ab_cd')
    add_box(layout, straight, 1, 0, 0, -5, 200, 5)

    class Port:
        def __init__(self, name, position, angle):
            self.name, self.position, self.angle = name, position, angle
            self.cross_section = CrossSection(Section(1, 0, 10.0), Section(1, 1, 22.0))

    class GwCell:
        function_name = 'straight'
        kdb = straight

    class GwInst:
        name = 'straight_ab_cd_1'
        cell = GwCell()
        dtrans = kdb.DTrans(kdb.DVector(100, 0))
        ports = {'o1': Port('o1', (100, 0), 180), 'o2': Port('o2', (300, 0), 0)}

    out = export_layout(_gdswell_cell(top, [GwInst()]))
    assert out['design_class'] == 'GdswellDesign' and out['design_name'] == 'top'
    comp = out['components'][0]
    assert comp['name'] == 'straight_1' and comp['class_name'] == 'straight'
    assert comp['pins'][0] == {'name': 'o1', 'middle': [0.1, 0.0], 'normal': [-1.0, 0.0], 'width': 0.01, 'gap': 0.006}
    xs = [p[0] for p in out['shapes'][0]['polygons'][0][0]]
    assert (min(xs), max(xs)) == pytest.approx((0.1, 0.3))


def test_qudes_names_are_matched_against_gdswells_own_instance_names():
    layout = new_layout()
    top = layout.create_cell('top')
    cell = layout.create_cell('pad')
    add_box(layout, cell, 1, 0, 0, 0, 10, 10)

    class GwCell:
        kdb = cell

    class GwInst:
        name = 'pad_aa_bb_4'
        cell = GwCell()
        dtrans = kdb.DTrans()
        ports = []

    out = export_layout(_gdswell_cell(top, [GwInst()]), names={'pad_aa_bb_4': 'Q1'})
    assert [c['name'] for c in out['components']] == ['Q1']


# --- GDS files: load_gds and DeviceLayout.jl's node cells ----------------------------------------------------------------

def _write_gds(layout, path):
    layout.write(str(path))
    return path


def test_load_gds_reads_the_top_cell_and_each_child_is_a_component(tmp_path):
    layout = new_layout()
    top = layout.create_cell('TOP')
    pad = layout.create_cell('PAD')
    add_box(layout, pad, 1, 0, 0, 0, 100, 100)
    top.insert(kdb.DCellInstArray(pad.cell_index(), kdb.DTrans(kdb.DVector(500, 0))))
    obj = le.load_gds(_write_gds(layout, tmp_path / 'chip.gds'))
    out = export_layout(obj)
    assert out['design_name'] == 'TOP' and [c['name'] for c in out['components']] == ['PAD']
    xs = [p[0] for p in out['shapes'][0]['polygons'][0][0]]
    assert (min(xs), max(xs)) == pytest.approx((0.5, 0.6))


def test_load_gds_can_pick_a_named_cell_and_refuses_a_file_without_cells(tmp_path):
    layout = new_layout()
    a = layout.create_cell('A')
    add_box(layout, a, 1, 0, 0, 0, 10, 10)
    b = layout.create_cell('B')
    add_box(layout, b, 1, 0, 0, 0, 20, 20)
    path = _write_gds(layout, tmp_path / 'two.gds')
    assert le.load_gds(path, top='B').name == 'B'
    empty = _write_gds(new_layout(), tmp_path / 'empty.gds')
    with pytest.raises(LayoutExportError, match='No top cell'):
        le.load_gds(empty)


def test_devicelayout_groups_are_looked_through_and_node_cells_are_components_with_their_parts(tmp_path):
    layout = new_layout()
    top = layout.create_cell('TOP')
    group = layout.create_cell('qudes_group1')  # no shapes of its own: looked through
    q1 = layout.create_cell('Q1_node')
    add_box(layout, q1, 1, 0, 0, 0, 100, 100)  # the node's own shape
    island = layout.create_cell('island')
    add_box(layout, island, 1, 0, 0, 0, 10, 10)  # a non-node child: part of Q1
    r1 = layout.create_cell('R1_node')
    add_box(layout, r1, 1, 0, 0, 0, 50, 5)  # a node fused to Q1: a component of its own
    plain = layout.create_cell('MARK')
    add_box(layout, plain, 1, 0, 0, 0, 5, 5)
    q1.insert(kdb.DCellInstArray(island.cell_index(), kdb.DTrans(kdb.DVector(200, 0))))
    q1.insert(kdb.DCellInstArray(r1.cell_index(), kdb.DTrans(kdb.DVector(0, 300))))
    group.insert(kdb.DCellInstArray(q1.cell_index(), kdb.DTrans(kdb.DVector(1000, 0))))
    top.insert(kdb.DCellInstArray(group.cell_index(), kdb.DTrans(kdb.DVector(0, 1000))))
    top.insert(kdb.DCellInstArray(plain.cell_index(), kdb.DTrans()))
    path = _write_gds(layout, tmp_path / 'dl.gds')

    obj = le.load_gds(path, pins={'Q1': [('a', 1100.0, 1000.0, 0.0)]})
    assert sorted(i.name for i in obj.insts) == ['MARK', 'Q1', 'R1']
    out = export_layout(obj)
    by = {c['name']: c for c in out['components']}
    assert by['Q1']['pins'] == [{'name': 'a', 'middle': [1.1, 1.0], 'normal': [1.0, 0.0], 'width': 0.0, 'gap': 0.0}]
    assert by['R1']['pins'] == [] and by['Q1']['class_name'] == 'Q1_node'

    def extent(name):
        pts = [p for s in out['shapes'] if s['component'] == name for poly in s['polygons'] for p in poly[0]]
        return (min(p[0] for p in pts), min(p[1] for p in pts), max(p[0] for p in pts), max(p[1] for p in pts))

    assert extent('Q1') == pytest.approx((1.0, 1.0, 1.21, 1.1))  # its own square and the island, both moved by group + node
    assert extent('R1') == pytest.approx((1.0, 1.3, 1.05, 1.305))  # not inside Q1's shapes
    assert extent('MARK') == pytest.approx((0.0, 0.0, 0.005, 0.005))
