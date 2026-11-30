"""The Q2D Extractor design of the Ansys build (Builder.build_q2d / draw_cross_section): the cross-section along the line
drawn in the viewer becomes 2D rectangles (substrate, vacuum, the metal the line crosses), one conductor per signal net
and a reference ground, the setup with the tab's values, and what a run collects - against the fake AEDT of fake_aedt.py.
The geometry of the cross-section itself is in test_cross_section.py."""
import pytest
from fake_aedt import default_model, design_settings, install, layer_row, make_builder

import test_cross_section as tcs
from backend.services.ansys_build import BuildError


def _builder(monkeypatch, tmp_path, run=False, design=None, model_over=None, **s):
    world = install(monkeypatch)
    over = {'layers': [layer_row(thickness=150, material='aluminum')], 'xsec_x1': -0.05, 'xsec_y1': 0.0,
            'xsec_x2': 0.05, 'xsec_y2': 0.0, **(model_over or {})}
    model = default_model(**over)
    b, logs = make_builder(tmp_path, model=model, design=design or tcs.design(),
                           settings={'q2d': design_settings('q2d', **s)}, run=run)
    return world, b, logs


def rects(world):
    return {c['name']: c for c in world.find('modeler.create_rectangle')}


def test_the_cross_section_is_drawn_in_um_as_substrate_vacuum_and_metal(monkeypatch, tmp_path):
    world, b, _ = _builder(monkeypatch, tmp_path)
    b.build_q2d('p')
    assert world.find('modeler.model_units')[0].args == ('um',)
    r = rects(world)
    # substrate: 100 um wide (the line), 500 um deep below the chip's top surface; vacuum above 1000 um, below 500 um
    assert r['substrate'].args == ([0, -500.0, 0], [pytest.approx(100), 500.0]) and r['substrate']['material'] == 'cryo_silicon'
    assert r['vacuum_above'].args == ([0, 0, 0], [pytest.approx(100), 1000.0]) and r['vacuum_above']['material'] == 'vacuum'
    assert r['vacuum_below'].args == ([0, -1000.0, 0], [pytest.approx(100), 500.0])
    # the metal the line crosses: ground left (0..39), the trace (45..55), ground right (61..100), 150 nm high
    metal = {n: c for n, c in r.items() if c['material'] == 'aluminum'}
    assert sorted(round(c.args[0][0]) for c in metal.values()) == [0, 45, 61]
    assert all(c.args[0][1] == 0 and c.args[1][1] == pytest.approx(0.15) for c in metal.values())
    widths = sorted(round(c.args[1][0]) for c in metal.values())
    assert widths == [10, 39, 39]
    # the vacuum above does not include the metal
    (sub,) = [c for c in world.find('modeler.subtract') if c.args[0] == 'vacuum_above']
    assert sorted(sub.args[1]) == sorted(metal) and sub['keep_originals'] is True


def test_conductors_one_signal_line_per_net_and_the_ground_as_reference(monkeypatch, tmp_path):
    world, b, _ = _builder(monkeypatch, tmp_path)
    res = b.build_q2d('p')
    conductors = {c['name']: c for c in world.find('assign_single_conductor')}
    assert set(conductors) == {'cpw', 'ground'}
    assert conductors['cpw']['conductor_type'] == 'SignalLine' and conductors['cpw']['solve_option'] == 'SolveOnBoundary'
    assert len(conductors['cpw'].args[0]) == 1 and len(conductors['ground'].args[0]) == 2
    assert conductors['ground']['conductor_type'] == 'ReferenceGround'
    assert res['nets']['signals'] == [{'net': 'cpw', 'objects': conductors['cpw'].args[0]}]
    assert res['nets']['ground'] == conductors['ground'].args[0]


def test_solve_inside_switches_the_conductor_option(monkeypatch, tmp_path):
    world, b, _ = _builder(monkeypatch, tmp_path, solve_inside=True)
    b.build_q2d('p')
    assert {c['solve_option'] for c in world.find('assign_single_conductor')} == {'SolveInside'}


def test_the_setup_takes_the_tabs_values_and_the_solves(monkeypatch, tmp_path):
    world, b, _ = _builder(monkeypatch, tmp_path, solve_cg=False, solve_rl=True, solution_order='Normal', percent_error=0.7,
                           auto_increase_order=True, save_fields=False, adaptive_freq=3)
    b.build_q2d('p')
    (setup,) = world.find('create_setup')
    assert setup.args == ('Setup1',) and setup.kwargs == {'AdaptiveFreq': '3GHz', 'SaveFields': False}
    (upd,) = world.find('setup.update')
    assert upd['props']['Cap'] == {'MaxPass': 10, 'MinPass': 1, 'MinConvPass': 1, 'PerError': 0.7, 'PerRefine': 30.0,
                                   'AutoIncreaseSolutionOrder': True, 'SolutionOrder': 'Normal'}
    sets = [(c.args[1], c.args[2]) for c in world.find('setup.set')]
    assert sets == [('ac_rl_enabled', True), ('capacitance_enabled', False)]  # the wanted one first: AEDT needs one on


def test_sheet_layers_get_the_sheet_thickness(monkeypatch, tmp_path):
    world, b, _ = _builder(monkeypatch, tmp_path, sheet_thickness=0.2,
                           model_over={'layers': [layer_row(thickness=0, material='pec')]})
    b.build_q2d('p')
    metal = [c for c in rects(world).values() if c['material'] == 'pec']
    assert metal and all(c.args[1][1] == pytest.approx(0.2) for c in metal)


def test_side_margin_widens_the_substrate_and_vacuum(monkeypatch, tmp_path):
    world, b, _ = _builder(monkeypatch, tmp_path, side_margin=25)
    b.build_q2d('p')
    r = rects(world)
    assert r['substrate'].args[0][0] == -25 and r['substrate'].args[1][0] == pytest.approx(150)


def test_a_line_that_misses_the_ground_warns(monkeypatch, tmp_path):
    # only the trace and its gap: draw the line across the cutout, short of the ground plane
    world, b, _ = _builder(monkeypatch, tmp_path, model_over={'xsec_x1': -0.008, 'xsec_x2': 0.008})
    b.build_q2d('p')
    assert [c['name'] for c in world.find('assign_single_conductor')] == ['cpw']
    assert any('no ground metal' in w for w in b.warnings)


def test_an_unusable_cross_section_stops_the_design_with_the_reason(monkeypatch, tmp_path):
    world, b, _ = _builder(monkeypatch, tmp_path, model_over={'xsec_x1': None})
    with pytest.raises(BuildError, match='Draw the cross-section line'):
        b.build_q2d('p')
    assert not world.find('modeler.create_rectangle')  # nothing was drawn
    world, b, _ = _builder(monkeypatch, tmp_path, model_over={'xsec_y1': 0.45, 'xsec_y2': 0.45})
    with pytest.raises(BuildError, match='no signal conductor'):
        b.build_q2d('p')


def test_run_exports_the_capacitance_matrix(monkeypatch, tmp_path):
    world, b, _ = _builder(monkeypatch, tmp_path, run=True, cap_units='pF')
    world.cap_text = 'Capacitance Matrix\n\tcpw\tground\ncpw\t1.5\t-1.5\nground\t-1.5\t1.5\n'
    res = b.build_q2d('p')
    (solve,) = world.find('analyze_setup')
    assert solve.args == ('Setup1',)
    (exp,) = world.find('export_matrix_data')
    assert exp['problem_type'] == 'C' and exp['c_unit'] == 'pF' and exp['setup'] == 'Setup1'
    assert res['capacitance']['unit'] == 'pF'


def test_run_without_the_cg_solve_exports_nothing(monkeypatch, tmp_path):
    world, b, _ = _builder(monkeypatch, tmp_path, run=True, solve_cg=False, solve_rl=True)
    res = b.build_q2d('p')
    assert 'capacitance' not in res and not world.find('export_matrix_data')


def test_the_design_name_and_cross_section_are_in_the_result(monkeypatch, tmp_path):
    world, b, _ = _builder(monkeypatch, tmp_path)
    res = b.build_q2d('p')
    assert res['design_name'] == 'Q2D' and res['setup'] == 'Setup1'
    assert res['cross_section']['length_um'] == pytest.approx(100) and res['cross_section']['line_um'] == [[-50.0, 0.0], [50.0, 0.0]]


def test_a_chip_of_a_stack_draws_every_chip_its_substrate_and_its_metal_at_its_height(monkeypatch, tmp_path):
    from backend.services import cross_section as xs
    monkeypatch.setattr(xs, '_chip_design', lambda path: tcs._top_chip_design())
    world, b, _ = _builder(monkeypatch, tmp_path, design={**tcs.design(), 'stack': tcs._stack()},
                           model_over={'xsec_x1': -0.45, 'xsec_x2': 0.45})
    b.build_q2d('p')
    r = rects(world)
    # a substrate per chip, over the part of the line it covers: the bottom chip 900 um, the top one 800 um, 430 um thick
    assert r['substrate_Level_1_1'].args == ([pytest.approx(0), pytest.approx(-430), 0], [pytest.approx(900), pytest.approx(430)])
    assert r['substrate_Level_2_1'].args == ([pytest.approx(50), pytest.approx(10), 0], [pytest.approx(800), pytest.approx(430)])
    assert 'vacuum_below' not in r and 'substrate' not in r  # one vacuum around the whole stack
    # the top chip's metal hangs from its face at 10 um: 9.85..10
    top = [c for n, c in r.items() if n.startswith('L2_res')]
    assert top and all(c.args[0][1] == pytest.approx(9.85) for c in top)
    conductors = {c['name'] for c in world.find('assign_single_conductor')}
    assert conductors == {'L1_cpw', 'L2_res', 'ground'}
