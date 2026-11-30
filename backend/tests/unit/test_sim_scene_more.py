"""The Simulate page's 3D scene (services/sim_scene.py): units, the chip outline, layers without metal, ports on the y faces
of the vacuum box, and the margins.

Rules specified here:
- The design's units (m, cm, mm, um, nm) are converted to um; any other unit is a SceneError. Without a chip and without
  design bounds there is no outline to build on (SceneError).
- The first chip's outline wins over the design bounds; the substrate is that outline, from -thickness to 0. The
  substrate's and a 3D-solid layer's thickness are the user's: a blank one is a SceneError naming the field.
- The vacuum box uses margin_x / margin_y, or margin_xy for both when they are not given; 1000 um above and below
  by default. include_vacuum_box False means no box.
- A layer row that is not included, or that has no metal in the design, draws nothing; subtracted, helper and junction
  shapes are never metal; a layer's name defaults to metal_L<n> and its material to pec.
- A wave port whose normal points along y stands on a y face of the box: the y-min face when the normal is +y, the y-max
  face when it is -y, spanning its width along x.
"""
import pytest

from backend.services import sim_scene
from backend.services.mesh import spec as ms


def _sq(x0, y0, x1, y1):
    return [[[x0, y0], [x1, y0], [x1, y1], [x0, y1], [x0, y0]]]


def shape(layer=1, poly=None, **kw):
    return {'component': 'c', 'element': 'e', 'kind': 'poly', 'layer': layer, 'subtract': False, 'helper': False,
            'polygons': [poly or _sq(-0.1, -0.1, 0.1, 0.1)], **kw}


def design(units='mm', shapes=None, ports=None, chips=True):
    d = {'units': units, 'bounds': [-1, -1, 1, 1], 'shapes': shapes if shapes is not None else [shape()], 'ground': [],
         'ports': ports or []}
    if chips:
        d['chips'] = [{'name': 'main', 'bounds': [-0.5, -0.5, 0.5, 0.5]}]
    return d


ROW = {'layer': 1, 'elevation': 0, 'thickness': 100}
SUB = 430  # um: an illustrative substrate thickness (the app has none of its own)


def test_units_are_converted_to_um_and_unknown_units_refused():
    assert sim_scene.build(design('um'), {'substrate_thickness': SUB, 'layers': [ROW]})['substrate'][:2] == [-0.5, -0.5]
    assert sim_scene.build(design('nm'), {'substrate_thickness': SUB, 'layers': [ROW]})['substrate'][:2] == [-0.0005, -0.0005]
    with pytest.raises(sim_scene.SceneError, match="Unsupported design units: 'ft'"):
        sim_scene.build(design('ft'), {'substrate_thickness': SUB})


def test_the_first_chip_wins_over_the_design_bounds_and_one_of_them_is_needed():
    assert sim_scene.build(design(), {'substrate_thickness': SUB})['substrate'] == [-500, -500, -SUB, 500, 500, 0]
    assert sim_scene.build(design(chips=False), {'substrate_thickness': SUB})['substrate'] == [-1000, -1000, -SUB, 1000, 1000, 0]
    d = design(chips=False)
    d['bounds'] = None
    with pytest.raises(sim_scene.SceneError, match='no chip outline'):
        sim_scene.build(d, {'substrate_thickness': SUB})


def test_the_single_margin_applies_to_both_sides_and_the_box_defaults():
    sc = sim_scene.build(design(), {'substrate_thickness': SUB, 'margin_xy': 50})
    assert sc['box'] == [-550, -550, -SUB - 1000, 550, 550, 1000]
    sc = sim_scene.build(design(), {'substrate_thickness': SUB, 'margin_xy': 50, 'margin_y': 0})
    assert sc['box'][:2] == [-550, -500]
    assert sim_scene.build(design(), {'substrate_thickness': SUB, 'include_vacuum_box': False})['box'] is None


def test_a_blank_axis_margin_is_the_single_margin_in_the_scene_and_in_the_mesh_spec():
    model = {'substrate_thickness': SUB, 'margin_xy': 40, 'margin_x': ''}
    sc = sim_scene.build(design(), model)
    assert ms.margins_um(model)[0] == 40
    assert sc['box'][0] == -500 - 40


def test_layers_without_metal_or_left_out_draw_nothing():
    shapes = [shape(1), shape(2, subtract=True), shape(3, helper=True), shape(4, kind='junction'), shape(5, poly=None) | {'polygons': []}]
    rows = [{'layer': n, 'elevation': 0, 'thickness': 100} for n in (1, 2, 3, 4, 5, 6)] + [{'layer': 7, 'include': False}]
    sc = sim_scene.build(design(shapes=shapes + [shape(7)]), {'substrate_thickness': SUB, 'layers': rows})
    (only,) = sc['layers']
    assert only['layer'] == 1 and only['name'] == 'metal_L1' and only['material'] == 'pec'


@pytest.mark.parametrize('normal,face_y', [((0, 1), -600), ((0, -1), 600)])
def test_a_wave_port_facing_along_y_stands_on_a_y_face(normal, face_y):
    port = {'name': 'W', 'kind': 'wave', 'layer': 1, 'center': [0.2, 0.5], 'normal': list(normal), 'width_um': 40,
            'height_um': 20}
    sc = sim_scene.build(design(ports=[port]), {'substrate_thickness': SUB, 'margin_y': 100, 'layers': [{'layer': 1, 'elevation': 0, 'thickness': 0,
                                                                             'model': 'sheet'}]})
    (w,) = sc['ports']
    assert {c[1] for c in w['corners']} == {face_y}
    assert sorted({c[0] for c in w['corners']}) == pytest.approx([180, 220])  # 40 um wide around x = 200 um
    assert sorted({c[2] for c in w['corners']}) == pytest.approx([-10, 10])  # centered on the sheet at z = 0
    assert w['error'] is None


def test_a_wave_port_is_clipped_to_the_box_height():
    port = {'name': 'W', 'kind': 'wave', 'layer': 1, 'center': [-0.5, 0], 'normal': [1, 0], 'width_um': 10, 'height_um': 5000}
    sc = sim_scene.build(design(ports=[port]), {'substrate_thickness': SUB, 'vacuum_above': 300, 'vacuum_below': 200, 'layers': [ROW]})
    assert sorted({c[2] for c in sc['ports'][0]['corners']}) == pytest.approx([-SUB - 200, 300])


def test_a_port_without_a_polygon_that_is_not_a_wave_port_is_not_drawn():
    sc = sim_scene.build(design(ports=[{'name': 'L', 'kind': 'lumped', 'layer': 1}]), {'substrate_thickness': SUB, 'layers': [ROW]})
    assert sc['ports'] == []


@pytest.mark.parametrize('model, words', [
    ({}, 'the substrate thickness (Model & GDS tab, Substrate, Thickness)'),
    ({'substrate_thickness': 'not a number'}, 'the substrate thickness'),
    ({'substrate_thickness': SUB, 'layers': [{'layer': 1, 'name': 'm1', 'model': 'solid', 'thickness': ''}]},
     'the thickness of layer 1 (m1), a 3D solid'),
])
def test_a_blank_substrate_or_solid_layer_thickness_is_refused_by_name(model, words):
    with pytest.raises(sim_scene.SceneError, match='The app has no process thicknesses of its own') as err:
        sim_scene.build(design(), model)
    assert words in str(err.value)


def test_a_2d_sheet_needs_no_thickness():
    sc = sim_scene.build(design(), {'substrate_thickness': SUB, 'layers': [{'layer': 1, 'model': 'sheet', 'thickness': ''}]})
    assert sc['layers'][0]['z0'] == sc['layers'][0]['z1'] == 0 and not sc['layers'][0]['solid']
