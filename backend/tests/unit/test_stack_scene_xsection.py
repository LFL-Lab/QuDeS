"""A chip stack in the Simulate page's 3D model preview (sim_scene.py) and in a Q2D cross-section (cross_section.py):
every chip's substrate at its height, each chip's metal at its face (a flipped chip's below it), the bumps between the
chips, a dielectric gap fill, the vacuum box around the whole stack; a cross-section line over both chips cuts each
chip's metal at its height and each substrate where the line is over it."""
import pytest

from backend.services import cross_section, sim_scene
from backend.tests.unit import stack_case


def _model(**over):
    return {'layers': stack_case.layer_rows(), 'substrate_material': 'silicon', 'vacuum_above': 400,
            'vacuum_below': 300, 'margin_x': 0, 'margin_y': 0, **over}


def test_the_scene_has_a_substrate_per_chip_the_bumps_and_a_box_around_the_stack():
    sc = sim_scene.build(stack_case.merged(), _model())
    one, two = sc['substrates']
    assert one['box'] == pytest.approx([-1000, -1000, -500, 1000, 1000, 0])
    assert two['box'] == pytest.approx([-600, -800, 12.3, 1000, 800, 512.3]) and two['flipped'] and two['material'] == 'sapphire'
    assert sc['substrate'] == one['box']
    assert sc['box'] == pytest.approx([-1000, -1000, -800, 1000, 1000, 912.3])
    L1, L2 = sc['layers']
    assert (L1['z0'], L1['z1']) == (0.0, 0.15) and (L2['z0'], L2['z1']) == (pytest.approx(12.15), pytest.approx(12.3))
    assert [(b['id'], b['z0'], b['z1']) for b in sc['bumps']] == [('B1', 0.15, pytest.approx(12.15)), ('B2', 0.15, pytest.approx(12.15))]
    assert sc['gap_fills'] == []
    filled = sim_scene.build(stack_case.merged(), _model(stack_gap_fill='dielectric'))
    assert filled['gap_fills'] == [pytest.approx([-600, -800, 0, 1000, 800, 12.3])]


def test_a_lumped_port_on_the_flip_chip_is_drawn_on_the_underside_of_its_metal():
    d = stack_case.merged()
    d['ports'] = [{'name': 'P2', 'kind': 'lumped', 'layer': 1001,
                   'polygon': [[[-0.1, -0.005], [-0.12, -0.005], [-0.12, 0.005], [-0.1, 0.005], [-0.1, -0.005]]]}]
    (port,) = sim_scene.build(d, _model())['ports']
    assert [c[2] for c in port['corners']] == pytest.approx([12.15] * 4)


def test_a_single_chip_scene_has_no_stack_parts():
    sc = sim_scene.build(stack_case.BOTTOM, {'layers': stack_case.layer_rows()[:1], 'substrate_thickness': 500})
    assert 'substrates' not in sc and 'bumps' not in sc and sc['substrate'][2] == -500


def test_a_cross_section_of_a_loaded_stack_cuts_each_chip_at_its_height():
    # along y = 0 from x = -0.9 to 0.9 mm: Level 1's pad (0.1..0.3) and Level 2's (-0.1..0.1), both grounds
    xs = cross_section.build(stack_case.merged(), _model(), [[-900, 0], [900, 0]])
    assert xs['stacked']
    subs = {s['chip']: s for s in xs['substrates']}
    assert subs['chip1']['intervals'] == [[0.0, 1800.0]] and subs['chip2']['intervals'] == [[300.0, 1800.0]]
    rows = {r['layer']: r for r in xs['layers']}
    assert (rows[1]['z0_um'], rows[1]['chip']) == (0.0, 'chip1')
    assert rows[1001]['z0_um'] == pytest.approx(11.85) and rows[1001]['chip'] == 'chip2'
    assert sorted(xs['nets']['signals']) == ['Q1', 'R1'] and xs['nets']['ground']


def test_a_sheet_on_the_flip_chip_hangs_from_its_face_in_the_cross_section():
    xs = cross_section.build(stack_case.merged(), _model(layers=stack_case.layer_rows(thickness=0, model='sheet')),
                             [[-900, 0], [900, 0]])
    row = next(r for r in xs['layers'] if r['layer'] == 1001)
    assert row['down'] and row['z0_um'] == pytest.approx(12.0)
