"""services/sim_scene.py: the 3D model a build makes, for the Simulate page's 3D view - substrate, vacuum box, each
layer's metal at its height, wave ports on the box's faces and lumped ports on the metal - placed as ansys_build does."""
import pytest

from backend.services import ports, sim_scene
from backend.services.geometry_export import compute_ground, geom_from_polygons


def _sq(x0, y0, x1, y1):
    return [[[x0, y0], [x1, y0], [x1, y1], [x0, y1], [x0, y0]]]


def _shape(i, comp, el, poly, subtract=False):
    return {'id': i, 'component': comp, 'element': el, 'kind': 'poly', 'layer': 1, 'chip': 'main',
            'subtract': subtract, 'helper': False, 'polygons': [poly], 'lines': []}


def _design():
    shapes = [_shape(0, 'cpw', 'trace', _sq(-0.5, -0.005, -0.05, 0.005)),
              _shape(1, 'cpw', 'cut', _sq(-0.5, -0.011, -0.05, 0.011), subtract=True),
              _shape(2, 'lp', 'pad', _sq(-0.05, -0.05, 0.05, 0.05)),
              _shape(3, 'lp', 'cut', _sq(-0.07, -0.07, 0.07, 0.07), subtract=True)]
    chips = [{'name': 'main', 'bounds': [-0.5, -0.5, 0.5, 0.5]}]
    d = {'units': 'mm', 'bounds': [-0.5, -0.5, 0.5, 0.5], 'chips': chips, 'layers': [1], 'shapes': shapes,
         'ground': compute_ground(chips, shapes), 'components': [{'name': 'cpw'}, {'name': 'lp'}]}
    wave = {**ports.propose(d, 'wave', [[-0.5, -0.005], [-0.5, 0.005]]), 'name': 'W1', 'width_um': 150, 'height_um': 200}
    edge = {**ports.propose(d, 'edge', [[0.05, -0.05], [0.05, 0.05]]), 'name': 'L1'}
    d['ports'] = ports.validate(ports.normalize([wave, edge], d), d)
    return d


MODEL = {'substrate_thickness': 430, 'include_vacuum_box': True, 'margin_x': 0, 'margin_y': 100, 'vacuum_above': 1000,
         'vacuum_below': 500, 'layers': [{'layer': 1, 'include': True, 'name': 'metal_L1', 'model': 'solid',
                                          'elevation': 0, 'thickness': 150, 'material': 'aluminum'}]}


def test_substrate_box_and_metal_where_the_build_puts_them():
    sc = sim_scene.build(_design(), MODEL)
    assert sc['substrate'] == [-500, -500, -430, 500, 500, 0]  # top at z = 0
    assert sc['box'] == [-500, -600, -930, 500, 600, 1000]  # margins x 0 / y 100, 500 below the bottom, 1000 above
    (layer,) = sc['layers']
    assert (layer['z0'], layer['z1'], layer['solid'], layer['material']) == (0, 0.15, True, 'aluminum')
    metal = geom_from_polygons(layer['polygons'])
    # the ground plane (the chip less the two cutouts, which overlap by 20 x 22 um) plus the trace and the pad
    cutouts = 450 * 22 + 140 * 140 - 20 * 22
    assert metal.area == pytest.approx(1000 * 1000 - cutouts + 450 * 10 + 100 * 100, rel=1e-4)
    assert sc['bounds'] == [[-500, -600, -930], [500, 600, 1000]]


def test_a_wave_port_stands_on_the_box_face_centered_on_its_metal_and_a_lumped_port_lies_on_the_metal():
    sc = sim_scene.build(_design(), MODEL)
    wave = next(p for p in sc['ports'] if p['kind'] == 'wave')
    xs = {c[0] for c in wave['corners']}
    assert xs == {-500}  # on the box's x-min face
    ys = sorted({c[1] for c in wave['corners']})
    zs = sorted({c[2] for c in wave['corners']})
    assert ys == pytest.approx([-75, 75]) and zs == pytest.approx([0.075 - 100, 0.075 + 100])  # 150 wide, 200 tall
    lumped = next(p for p in sc['ports'] if p['kind'] == 'lumped')
    assert {c[2] for c in lumped['corners']} == {0.15}  # on top of the metal


def test_a_wave_port_from_a_bottom_z_and_a_2d_sheet_layer():
    d = _design()
    d['ports'][0]['z0_um'] = -430
    model = {**MODEL, 'layers': [{**MODEL['layers'][0], 'model': 'sheet', 'thickness': 0}]}
    sc = sim_scene.build(d, model)
    (layer,) = sc['layers']
    assert (layer['z0'], layer['z1'], layer['solid']) == (0, 0, False)
    wave = next(p for p in sc['ports'] if p['kind'] == 'wave')
    assert sorted({c[2] for c in wave['corners']}) == pytest.approx([-430, -230])


def test_without_the_vacuum_box_a_wave_port_says_it_needs_one():
    sc = sim_scene.build(_design(), {**MODEL, 'include_vacuum_box': False})
    assert sc['box'] is None
    wave = next(p for p in sc['ports'] if p['kind'] == 'wave')
    assert wave['corners'] == [] and 'vacuum box' in wave['error']
