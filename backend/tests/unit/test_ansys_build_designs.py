"""ansys_build per-design content: setups, sweeps, Q3D nets and circuit
hints, Maxwell excitations, and what an analysis run collects (eigenmodes,
EPR, Touchstone files, capacitance matrix) - against the fake AEDT in
fake_aedt.py. The build order itself is in test_ansys_build_order.py.
"""
import json
import sys
import types
from pathlib import Path

import pytest
from fake_aedt import GDS, FakeApp, default_gds, design_settings, install, make_builder, world_with_metal

from backend.services import ansys_build as ab
from backend.services.ansys_build import BuildError

JJ = {'key': 'jj/J1', 'row_key': 'J1', 'component': 'jj', 'element': 'J1', 'layer': 1, 'center_um': [0, 0],
      'line_um': [[-5, 0], [5, 0]]}


def _builder(monkeypatch, tmp_path, key, run=False, junctions=False, **s):
    world = install(monkeypatch, world_with_metal())
    gds = default_gds(junctions=[JJ], junction_layer=14) if junctions else default_gds()
    b, logs = make_builder(tmp_path, settings={key: design_settings(key, **s)}, gds=gds, run=run)
    if junctions:
        world.gds[(GDS, 14)] = [(-5, -5, 5, 5)]
        b.model['junctions'] = [{'key': 'J1', 'lj': '10nH', 'cj': '0fF', 'rj': ''}]
    return world, b, logs


# ---------------------------------------------------------------- eigenmode


def test_eigenmode_setup_and_result(monkeypatch, tmp_path):
    """The eigenmode setup takes the tab's values in AEDT's names; without
    a run the result is the design, setup and junctions (for EPR later)."""
    world, b, _ = _builder(monkeypatch, tmp_path, 'eigenmode', junctions=True, converge_real_freq=1)
    res = b.build_eigenmode('p')
    (setup,) = world.find('create_setup')
    assert setup.args == ('Setup1',)
    assert setup.kwargs == {'MinimumFrequency': '2GHz', 'NumModes': 3, 'MaximumPasses': 10, 'MinimumPasses': 1,
                            'MinimumConvergedPasses': 1, 'PercentRefinement': 30.0, 'MaxDeltaFreq': 1.0,
                            'BasisOrder': 1, 'ConvergeOnRealFreq': True}
    assert res['design_name'] == 'HFSS_Eigen' and res['setup'] == 'Setup1'
    assert [j['sheet'] for j in res['junctions']] == ['JJ1_J1']
    assert 'modes' not in res and not world.find('analyze_setup')


def test_eigenmode_run_collects_modes_and_epr(monkeypatch, tmp_path):
    """With run: analyze, export the eigenmodes (Solutions module, nominal
    variation) into results_dir and parse them; EPR when asked and there
    are junctions."""
    world, b, _ = _builder(monkeypatch, tmp_path, 'eigenmode', run=True, junctions=True, run_epr=True)
    world.eigenmodes_text = '  1  5.0e9  + 1.0e4 i\n  2  7.5\n'
    monkeypatch.setattr(b, 'run_epr', lambda app, s, jjs: {'junctions': [j['sheet'] for j in jjs]})
    res = b.build_eigenmode('p')
    (exp,) = world.find('osolution.ExportEigenmodes')
    assert exp.args[:2] == ('Setup1 : LastAdaptive', '')
    assert Path(exp.args[2]) == tmp_path / 'HFSS_Eigen_eigenmodes.txt'
    assert [m['freq_ghz'] for m in res['modes']] == [5.0, 7.5] and res['modes'][0]['q'] == pytest.approx(2.5e5)
    assert res['epr'] == {'junctions': ['JJ1_J1']}


def test_eigenmode_epr_without_junctions_is_skipped(monkeypatch, tmp_path):
    world, b, _ = _builder(monkeypatch, tmp_path, 'eigenmode', run=True, run_epr=True)
    world.eigenmodes_text = '1 5.0\n'
    res = b.build_eigenmode('p')
    assert 'epr' not in res and 'EPR skipped: the design has no junctions.' in b.warnings


def test_failed_analysis_is_an_error(monkeypatch, tmp_path):
    """A failing analyze_setup stops that design with a pointer to AEDT's log."""
    world, b, _ = _builder(monkeypatch, tmp_path, 'eigenmode', run=True)
    app = FakeApp(world, design='D')
    app.fail.add('analyze_setup')
    with pytest.raises(BuildError, match='Analysis of D / Setup1 failed'):
        b.solve(app, 'Setup1')


def test_solve_logs_the_time(monkeypatch, tmp_path):
    _, b, logs = _builder(monkeypatch, tmp_path, 'eigenmode')
    b.solve(FakeApp(design='D'), 'S')
    assert logs[-2:] == ['  solving D / S ...', '  solved in 0 s']


# ---------------------------------------------------------------- driven modal


def test_driven_setup_and_sweeps(monkeypatch, tmp_path):
    """HFSSDriven setup at the solution frequency; one linear-count sweep per
    row. Interpolating sweeps never save fields (AEDT cannot), discrete ones
    do when asked; interpolation tolerance / max solutions are shared."""
    sweeps = [{'name': 'Coarse', 'sweep_type': 'Interpolating', 'start': 1, 'stop': 10, 'points': 901,
               'save_fields': True},
              {'name': 'Fine', 'sweep_type': 'Discrete', 'start': 4.5, 'stop': 5.5, 'points': 11, 'save_fields': True}]
    world, b, logs = _builder(monkeypatch, tmp_path, 'drivenmodal', sweeps=sweeps, interp_tol=0.1)
    res = b.build_drivenmodal('p')
    (setup,) = world.find('create_setup')
    assert setup['setup_type'] == 'HFSSDriven' and setup['Frequency'] == '5GHz' and setup['MaxDeltaS'] == 0.02
    coarse, fine = world.find('create_linear_count_sweep')
    assert coarse.kwargs == {'setup': 'Setup1', 'units': 'GHz', 'start_frequency': 1.0, 'stop_frequency': 10.0,
                             'num_of_freq_points': 901, 'name': 'Coarse', 'save_fields': False,
                             'sweep_type': 'Interpolating', 'interpolation_tol': 0.1,
                             'interpolation_max_solutions': 250}
    assert fine['save_fields'] is True and fine['sweep_type'] == 'Discrete'
    assert res['sweeps'] == ['Coarse', 'Fine'] and res['ports'] == []
    assert '  sweep Fine: Discrete, 4.5-5.5 GHz, 11 points' in logs


def test_driven_without_ports_warns(monkeypatch, tmp_path):
    """No ports and junctions not as ports: nothing to give S-parameters."""
    _, b, _ = _builder(monkeypatch, tmp_path, 'drivenmodal', junction_mode='rlc')
    b.build_drivenmodal('p')
    assert 'Driven modal design has no ports - it will not produce S-parameters.' in b.warnings


def test_driven_junction_mode_defaults_to_port(monkeypatch, tmp_path):
    world, b, _ = _builder(monkeypatch, tmp_path, 'drivenmodal', junctions=True)
    b.build_drivenmodal('p')
    assert world.find('lumped_port')[0]['name'] == 'JJport1' and not b.warnings


def test_driven_run_exports_one_touchstone_per_sweep(monkeypatch, tmp_path):
    """After the solve, each sweep is exported as <design>_<sweep>.s<N>p,
    N counting the ports plus junction ports; files that AEDT did not write
    are left out."""
    sweeps = [{'name': 'A', 'start': 1, 'stop': 2, 'points': 3}, {'name': 'B', 'start': 2, 'stop': 3, 'points': 3}]
    world, b, _ = _builder(monkeypatch, tmp_path, 'drivenmodal', run=True, junctions=True, sweeps=sweeps,
                           ports=[{'x': -0.02, 'y': 0, 'width': 10, 'gap': 6}])
    res = b.build_drivenmodal('p')
    assert res['touchstones'] == [str(tmp_path / 'HFSS_Driven_A.s2p'), str(tmp_path / 'HFSS_Driven_B.s2p')]
    assert res['touchstone'] == res['touchstones'][0]
    assert [c['sweep'] for c in world.find('export_touchstone')] == ['A', 'B']


def test_driven_run_without_written_touchstone(monkeypatch, tmp_path):
    world, b, _ = _builder(monkeypatch, tmp_path, 'drivenmodal', run=True, junctions=True)
    orig = world.Hfss

    def hfss(**kw):
        app = orig(**kw)
        app.fail.add('export_touchstone')
        return app

    monkeypatch.setattr(sys.modules['ansys.aedt.core'], 'Hfss', hfss)
    res = b.build_drivenmodal('p')
    assert res['touchstones'] == [] and res['touchstone'] is None


def test_driven_run_without_any_port_exports_nothing(monkeypatch, tmp_path):
    world, b, _ = _builder(monkeypatch, tmp_path, 'drivenmodal', run=True, junction_mode='rlc')
    res = b.build_drivenmodal('p')
    assert 'touchstones' not in res and not world.find('export_touchstone')


# ---------------------------------------------------------------- Q3D


CAP_TEXT = 'Capacitance Matrix\n\tground\tQ1\nground\t120.5\t-10.25\nQ1\t-10.25\t80\n\n'


def test_q3d_setup_props_and_solve_switches(monkeypatch, tmp_path):
    """Q3D setup: adaptive frequency and save-fields at creation, the Cap
    solver's pass / error settings through props; the wanted solves are
    switched on BEFORE the others are switched off (AEDT needs one on)."""
    world, b, _ = _builder(monkeypatch, tmp_path, 'q3d', solve_cg=False, solve_ac_rl=True, solution_order='Normal')
    b.build_q3d('p')
    (setup,) = world.find('create_setup')
    assert setup.kwargs == {'AdaptiveFreq': '5GHz', 'SaveFields': True}
    (upd,) = world.find('setup.update')
    assert upd['props']['Cap'] == {'MaxPass': 10, 'MinPass': 1, 'MinConvPass': 1, 'PerError': 0.5,
                                   'PerRefine': 30.0, 'AutoIncreaseSolutionOrder': False, 'SolutionOrder': 'Normal'}
    switches = [c.args[1:] for c in world.find('setup.set')]
    assert switches == [('ac_rl_enabled', True), ('capacitance_enabled', False), ('dc_enabled', False)]


def test_q3d_nets_and_circuit_hints(monkeypatch, tmp_path):
    """Nets: the ground-plane bodies are 'ground', every other body its own
    signal net named after its components. The LOM circuit hints file
    lists the nets and the junctions (not in the Q3D model) with the nets
    they bridge."""
    world, b, _ = _builder(monkeypatch, tmp_path, 'q3d', junctions=True)
    b.gds['junctions'][0]['bodies'] = [list(default_gds()['bodies'][1][0]['bbox_um']),
                                       list(default_gds()['bodies'][1][1]['bbox_um'])]
    res = b.build_q3d('p')
    gnd, sig = world.find('assign_net')
    assert gnd.args[0] == ['metal_2'] and gnd['net_type'] == 'Ground' and gnd['net_name'] == 'ground'
    assert sig.args[0] == ['metal_1'] and sig['net_name'] == 'Q1' and sig['net_type'] == 'Signal'
    assert res['nets'] == {'ground': ['metal_2'], 'signals': [{'net': 'Q1', 'object': 'metal_1',
                                                                'components': ['Q1']}]}
    hints = json.loads((tmp_path / 'Q3D_circuit.json').read_text(encoding='utf-8'))
    assert hints == {'nets': ['Q1'], 'junctions': [{'name': 'jj_J1', 'key': 'jj/J1', 'a': 'Q1', 'b': 'ground',
                                                    'lj': '10nH', 'cj': '0fF', 'bridges': ['Q1', 'ground']}]}
    assert all(14 not in c.args[1] for c in world.find('import_gds_3d'))  # junction layer never imported


def test_q3d_box_wall_joins_the_ground_net(monkeypatch, tmp_path):
    world, b, _ = _builder(monkeypatch, tmp_path, 'q3d', box_wall=True)
    b.build_q3d('p')
    assert world.find('assign_net')[0].args[0] == ['metal_2', 'box_wall']


def test_q3d_run_collects_matrix_and_convergence(monkeypatch, tmp_path):
    """With run and the capacitance solve: the matrix is exported (units as
    set) and parsed, and the off-diagonal convergence check runs on the
    signal nets."""
    world, b, _ = _builder(monkeypatch, tmp_path, 'q3d', run=True, cap_units='pF')
    world.cap_text = CAP_TEXT
    seen = {}
    monkeypatch.setattr(b, 'matrix_convergence', lambda app, s, nets: seen.setdefault('nets', nets) and 'report')
    res = b.build_q3d('p')
    (exp,) = world.find('export_matrix_data')
    assert exp['problem_type'] == 'C' and exp['sweep'] == 'LastAdaptive' and exp['c_unit'] == 'pF'
    assert res['capacitance'] == {'unit': 'pF', 'file': str(tmp_path / 'Q3D_capacitance.txt'),
                                  'nets': ['ground', 'Q1'], 'matrix': [[120.5, -10.25], [-10.25, 80.0]]}
    assert seen['nets'] == ['Q1'] and res['convergence'] == 'report'


def test_q3d_run_without_matrix_export(monkeypatch, tmp_path):
    world, b, _ = _builder(monkeypatch, tmp_path, 'q3d', run=True, export_matrix=False)
    monkeypatch.setattr(b, 'matrix_convergence', lambda *a: None)
    res = b.build_q3d('p')
    assert 'capacitance' not in res and 'convergence' in res


def test_cap_matrix_export_failure_warns(tmp_path):
    b, _ = make_builder(tmp_path)
    app = FakeApp(design='Q3D')
    app.fail.add('export_matrix_data')
    assert b.cap_matrix(app, {'setup_name': 'S'}) is None
    assert b.warnings == ['Could not export the capacitance matrix.']


# ---------------------------------------------------------------- nets


def _nets(ground_net='', auto_nets=True, extra=None, bodies=None):
    b, _ = make_builder()
    b.obj_body = bodies if bodies is not None else {
        'm_1': {'components': ['Q1'], 'is_ground': False}, 'm_2': {'components': [], 'is_ground': True},
        'm_3': {'components': ['Q1'], 'is_ground': False}, 'n_1': {'components': ['bus', 'Q2']}}
    app = FakeApp()
    s = {'ground_net': ground_net, 'auto_nets': auto_nets}
    return b, app, b.assign_nets(app, s, {'m': ['m_1', 'm_2', 'm_3'], 'n': ['n_1']}, extra_ground=extra)


def test_signal_nets_named_after_components_and_made_unique():
    """Signal nets carry their components' names (joined), deduplicated
    with _2, _3 ... so two bodies of one component stay separate nets."""
    _, _, nets = _nets()
    assert [s['net'] for s in nets['signals']] == ['Q1', 'Q1_2', 'bus_Q2']
    assert nets['ground'] == ['m_2']


def test_auto_nets_off_names_nets_after_objects():
    _, _, nets = _nets(auto_nets=False)
    assert [s['net'] for s in nets['signals']] == ['m_1', 'm_3', 'n_1']


def test_explicit_ground_net_by_layer_or_object():
    """ground_net may name a layer (all its objects) or one object."""
    _, _, nets = _nets(ground_net='n')
    assert nets['ground'] == ['n_1']
    _, _, nets = _nets(ground_net='m_3')
    assert nets['ground'] == ['m_3']


def test_unknown_ground_net_falls_back_to_ground_bodies():
    b, _, nets = _nets(ground_net='nope')
    assert nets['ground'] == ['m_2'] and 'Ground net "nope" does not match' in b.warnings[0]


def test_no_ground_metal_warns_about_the_reference():
    """No ground body: every body floats, referenced to infinity - or to
    the grounded box wall when there is one."""
    bodies = {'m_1': {}, 'm_2': {}, 'm_3': {}, 'n_1': {}}
    b, app, nets = _nets(bodies=bodies)
    assert nets['ground'] == [] and b.warnings[-1].endswith('infinity.')
    assert all(c['net_type'] == 'Signal' for c in app.world.find('assign_net'))
    b, _, nets = _nets(bodies=bodies, extra=['box_wall'])
    assert nets['ground'] == ['box_wall'] and b.warnings[-1].endswith('the grounded box wall.')


def test_circuit_hints_warn_about_junctions_not_bridging_two_nets(tmp_path):
    """A junction touching one conductor gets b = 'ground'; the user is told
    to check its ends unless it bridges exactly two."""
    b, _ = make_builder(tmp_path, gds=default_gds(junctions=[{**JJ, 'bodies': []}]))
    b.write_circuit_hints('Q3D', {'signals': [], 'ground': []})
    hints = json.loads((tmp_path / 'Q3D_circuit.json').read_text(encoding='utf-8'))
    assert hints['junctions'][0]['a'] is None and hints['junctions'][0]['b'] == 'ground'
    assert any('touches 0 conductor(s) (none)' in w for w in b.warnings)


# ---------------------------------------------------------------- Maxwell


@pytest.mark.parametrize('solution, extra, expected', [
    ('Transient', {'stop_time': 10, 'time_step': 5}, {'StopTime': '10ns', 'TimeStep': '5ps'}),
    ('Magnetostatic', {'nonlinear_residual': 0.001}, {'NonLinearResidual': 0.001}),
    ('EddyCurrent', {'frequency': 2}, {'Frequency': '2GHz'}),
])
def test_maxwell_setups(monkeypatch, tmp_path, solution, extra, expected):
    """Transient: stop time / time step only; static and eddy-current
    setups: pass / error settings plus their own extra."""
    world, b, _ = _builder(monkeypatch, tmp_path, 'maxwell', solution_type=solution, **extra)
    res = b.build_maxwell('p')
    (setup,) = world.find('create_setup')
    for k, v in expected.items():
        assert setup[k] == v
    if solution != 'Transient':
        assert setup['PercentError'] == 1.0 and setup['MaximumPasses'] == 10
    assert res == {'design_name': 'Maxwell', 'setup': 'Setup1', 'excitations': []}


def test_maxwell_run_solves(monkeypatch, tmp_path):
    world, b, _ = _builder(monkeypatch, tmp_path, 'maxwell', run=True)
    b.build_maxwell('p')
    assert world.find('analyze_setup')[0].args == ('Setup1',)


def test_excitations_by_object_or_single_object_layer():
    """Excitations target an object, or a layer holding exactly one object;
    voltage or current, amplitude as an AEDT quantity."""
    b, _ = make_builder()
    app = FakeApp()
    for n in ('a_1', 'b_1', 'b_2'):
        app.world.add_object(n, [0] * 6)
    rows = [{'name': 'V1', 'kind': 'voltage', 'target': 'a', 'value': '1 mV'},
            {'kind': 'current', 'target': 'b_2', 'value': '2 mA'},
            {'name': 'bad', 'target': 'b', 'value': '1A'},
            {'name': 'none', 'target': 'zzz', 'value': '1A'}]
    made = b.excitations(app, rows, {'a': ['a_1'], 'b': ['b_1', 'b_2']})
    assert made == ['V1', 'Exc2']
    assert app.world.find('assign_voltage')[0].args == ('a_1',)
    assert app.world.find('assign_voltage')[0]['amplitude'] == '1mV'
    assert app.world.find('assign_current')[0]['amplitude'] == '2mA'
    assert 'layer b has 2 objects' in b.warnings[0] and "no object named 'zzz'" in b.warnings[1]


def test_body_components():
    b, _ = make_builder()
    b.obj_body = {'x': {'components': ['Q1']}}
    assert b.body_components('x') == ['Q1'] and b.body_components('y') == []


# ---------------------------------------------------------------- convergence edge cases


def test_convergence_check_needs_a_net():
    b, logs = make_builder()
    assert b.matrix_convergence(FakeApp(), {'percent_error': 1}, []) is None
    assert 'no signal net' in logs[-1]


def test_convergence_check_survives_report_errors():
    """No ReportSetup data (pyaedt / AEDT error): a warning, no report."""
    b, _ = make_builder()
    app = FakeApp()
    app.odesign = types.SimpleNamespace(GetModule=lambda name: (_ for _ in ()).throw(RuntimeError('x')))
    assert b.matrix_convergence(app, {'percent_error': 1, 'setup_name': 'S', 'max_passes': 5}, ['a', 'b']) is None
    assert 'Could not read per-pass capacitances' in b.warnings[0]


def test_convergence_drops_unsolved_passes():
    """A pass that has no solution reads back as NaN: it is left out."""
    fF = 1e-15
    data = types.SimpleNamespace(GetSweepValues=lambda n: [1, 2, 3],
                                 GetRealDataValues=lambda e, si: [-1 * fF, -1.0001 * fF, float('nan')])
    report = types.SimpleNamespace(GetSolutionDataPerVariation=lambda *a: [data])
    app = FakeApp()
    app.odesign = types.SimpleNamespace(GetModule=lambda name: report)
    b, _ = make_builder()
    rep = b.matrix_convergence(app, {'percent_error': 1, 'setup_name': 'S', 'max_passes': 3, 'min_converged': 1},
                                ['a', 'b'])
    assert rep['passes'] == 2 and rep['hit_max_passes'] and rep['all_converged']


def test_convergence_does_not_claim_the_pass_limit_when_few_passes_ran():
    """AEDT lists every pass up to the limit; the unsolved ones are NaN and are not passes that ran."""
    fF = 1e-15
    solved = [-1 * fF * (1 + 0.1 / k) for k in range(1, 9)]
    vals = solved + [float('nan')] * 42
    data = types.SimpleNamespace(GetSweepValues=lambda n: list(range(1, 51)), GetRealDataValues=lambda e, si: vals)
    report = types.SimpleNamespace(GetSolutionDataPerVariation=lambda *a: [data])
    app = FakeApp()
    app.odesign = types.SimpleNamespace(GetModule=lambda name: report)
    b, _ = make_builder()
    rep = b.matrix_convergence(app, {'percent_error': 0.0001, 'setup_name': 'S', 'max_passes': 50, 'min_converged': 3},
                                ['a', 'b'])
    assert rep['passes'] == 8 and not rep['hit_max_passes']
    assert 'hit the maximum' not in b.warnings[-1]


# ---------------------------------------------------------------- Q3D source voltages


def test_volts_reads_a_voltage():
    from backend.services.ansys_build import _volts

    assert _volts('1V') == 1 and _volts('500 mV') == 0.5 and _volts('2') == 2 and _volts('-1.5e-1V') == -0.15
    assert _volts('3µV') == pytest.approx(3e-6) and _volts('abc') is None and _volts('1A') is None


def test_charges_are_the_matrix_times_the_voltages():
    from backend.services.ansys_build import charges

    cap = {'unit': 'fF', 'nets': ['a', 'b', 'g'], 'matrix': [[100, -2, -98], [-2, 80, -78], [-98, -78, 176]]}
    q = charges(cap, {'a': 1.0, 'b': 0.5})
    assert q['unit'] == 'fC' and q['voltages'] == {'a': 1.0, 'b': 0.5, 'g': 0.0}
    assert q['values'] == pytest.approx({'a': 99.0, 'b': 38.0, 'g': -137.0})
    assert charges(cap, {}) is None and charges({'file': 'x'}, {'a': 1}) is None


def test_source_voltages_go_to_aedt_and_bad_rows_are_warned_about():
    b, _ = make_builder()
    app = FakeApp()
    nets = {'ground': [], 'signals': [{'net': 'Q1'}, {'net': 'ground_plane'}]}
    rows = [{'net': 'Q1', 'value': '500mV'}, {'net': 'ground_plane', 'value': '0V'}, {'net': 'Q9', 'value': '1V'},
            {'net': 'Q1_2', 'value': 'x'}, {'net': '', 'value': '1V'}]
    volts = b.source_voltages(app, rows, nets)
    assert volts == {'Q1': 0.5, 'ground_plane': 0.0}
    (call,) = app.world.find('edit_sources')
    assert call.args[0] == {'Q1': ('0.5V', '0deg'), 'ground_plane': ('0V', '0deg')}
    assert any('Q9' in w for w in b.warnings)


def test_no_source_voltages_leaves_aedt_alone():
    b, _ = make_builder()
    app = FakeApp()
    assert b.source_voltages(app, [], {'ground': [], 'signals': []}) == {} and not app.world.find('edit_sources')


def test_q3d_build_sets_the_voltages(monkeypatch, tmp_path):
    world, b, _ = _builder(monkeypatch, tmp_path, 'q3d', ground_plane_net='signal', source_voltages=[{'net': 'ground_plane', 'value': '1V'}])
    res = b.build_q3d('p')
    assert res['source_voltages'] == {'ground_plane': 1.0} and len(world.find('edit_sources')) == 1


# ---------------------------------------------------------------- pyEPR


def _fake_pyepr(monkeypatch, fail=False):
    """A fake pyEPR package: ProjectInfo / DistributedAnalysis /
    QuantumAnalysis with the attributes run_epr reads."""
    seen = {}
    epr = types.ModuleType('pyEPR')
    cda = types.ModuleType('pyEPR.core_distributed_analysis')
    cda.ureg = lambda v, *a, **k: ('pint', v)
    epr.core_distributed_analysis = cda

    class ProjectInfo:
        def __init__(self, **kw):
            seen['pinfo'] = kw
            self.junctions = {}
            seen['junctions'] = self.junctions

        def validate_junction_info(self):
            if fail:
                raise ValueError('bad junction')

    class DistributedAnalysis:
        data_filename = 'epr.npz'

        def __init__(self, pinfo):
            pass

        def do_EPR_analysis(self):  # noqa: N802
            seen['epr'] = True

    class QuantumAnalysis:
        def __init__(self, filename):
            self.results = {'0': {'f_ND': [5000 + 0j], 'chi_ND': types.SimpleNamespace(values=[[-200 + 0j]])}}

        def analyze_all_variations(self, cos_trunc, fock_trunc):
            seen['trunc'] = (cos_trunc, fock_trunc)

    epr.ProjectInfo, epr.DistributedAnalysis, epr.QuantumAnalysis = ProjectInfo, DistributedAnalysis, QuantumAnalysis
    monkeypatch.setitem(sys.modules, 'pyEPR', epr)
    monkeypatch.setitem(sys.modules, 'pyEPR.core_distributed_analysis', cda)
    return seen


def test_run_epr_passes_the_junctions_and_returns_real_numbers(monkeypatch, tmp_path):
    """pyEPR gets the project / design / setup and, per junction, its Lj / Cj
    variables, sheet and current line; chi and frequencies come back as
    plain floats (pyEPR's are complex)."""
    seen = _fake_pyepr(monkeypatch)
    b, _ = make_builder(tmp_path)
    jjs = [{'sheet': 'JJ1_J1', 'line': 'JJline1', 'lj_var': 'Lj1', 'cj_var': 'Cj1'}]
    out = b.run_epr(FakeApp(design='HFSS_Eigen'), {'setup_name': 'Setup1', 'cos_trunc': 8, 'fock_trunc': 7}, jjs)
    assert seen['pinfo']['project_name'] == 'project' and seen['pinfo']['design_name'] == 'HFSS_Eigen'
    assert seen['junctions'] == {'JJ1_J1': {'Lj_variable': 'Lj1', 'Cj_variable': 'Cj1', 'rect': 'JJ1_J1',
                                            'line': 'JJline1'}}
    assert seen['trunc'] == (8, 7)
    assert out == {'variation': '0', 'junctions': ['JJ1_J1'], 'f_nd_mhz': [5000.0], 'chi_nd_mhz': [[-200.0]],
                   'data_file': 'epr.npz'}


def test_run_epr_failure_is_only_a_warning(monkeypatch, tmp_path):
    """EPR is a bonus: any pyEPR error is a warning, never a failed build."""
    _fake_pyepr(monkeypatch, fail=True)
    b, _ = make_builder(tmp_path)
    assert b.run_epr(FakeApp(), {'setup_name': 'S', 'cos_trunc': 8, 'fock_trunc': 7}, []) is None
    assert b.warnings == ['pyEPR analysis failed: ValueError: bad junction']


def test_pyepr_ureg_shim_returns_ints_for_variation_indices(monkeypatch):
    """_patch_pyepr_ureg: pyEPR indexes variations with ureg('0'), which
    current pint turns into a Quantity; the shim returns ints for digit
    strings, passes everything else to pint, and is applied once."""
    _fake_pyepr(monkeypatch)
    cda = sys.modules['pyEPR.core_distributed_analysis']
    cda.ureg.some_attr = 'x'
    ab._patch_pyepr_ureg()
    shim = cda.ureg
    assert shim('12') == 12 and shim(3) == 3 and shim('1 GHz') == ('pint', '1 GHz') and shim.some_attr == 'x'
    ab._patch_pyepr_ureg()
    assert cda.ureg is shim


# ---------------------------------------------------------------- Model & GDS > Vacuum box > Include vacuum box

def _boxes(world):
    return [c.kwargs.get('name') for c in world.find('modeler.create_box')]


def test_the_vacuum_box_is_drawn_unless_switched_off(monkeypatch, tmp_path):
    world, b, _ = _builder(monkeypatch, tmp_path, 'q3d')
    b.build_q3d('p')
    assert _boxes(world) == ['substrate', 'vacuum_box']
    world, b, _ = _builder(monkeypatch, tmp_path, 'q3d')
    b.model['include_vacuum_box'] = False
    b.build_q3d('p')
    assert _boxes(world) == ['substrate']  # the substrate and the metal only


@pytest.mark.parametrize('key,build,opts,what', [
    ('eigenmode', 'build_eigenmode', {'box_boundary': 'radiation'}, 'radiation boundary'),
    ('drivenmodal', 'build_drivenmodal', {'box_boundary': 'radiation'}, 'radiation boundary'),
    ('q3d', 'build_q3d', {'box_wall': True}, 'grounded box wall'),
])
def test_what_needs_the_box_says_so_when_it_is_off(monkeypatch, tmp_path, key, build, opts, what):
    world, b, _ = _builder(monkeypatch, tmp_path, key, **opts)
    b.model['include_vacuum_box'] = False
    with pytest.raises(BuildError, match=f"{what} needs the vacuum box.*Include vacuum box"):
        getattr(b, build)('p')


def test_the_box_stays_on_when_the_option_is_missing(monkeypatch, tmp_path):
    world, b, _ = _builder(monkeypatch, tmp_path, 'q3d')
    b.model.pop('include_vacuum_box', None)
    b.build_q3d('p')
    assert 'vacuum_box' in _boxes(world)


# ---------------------------------------------------------------- the ground plane as a signal net

def _plane_nets(**s):
    b, _ = make_builder()
    b.obj_body = {'m_1': {'components': ['Q1'], 'is_ground': False}, 'm_2': {'components': [], 'is_ground': True}}
    app = FakeApp()
    return b, app, b.assign_nets(app, {'auto_nets': True, **s}, {'m': ['m_1', 'm_2']})


def test_without_the_option_the_ground_plane_is_a_ground_net():  # no option given; the page's default is 'signal'
    _, app, nets = _plane_nets()
    assert nets['ground'] == ['m_2'] and [x['net'] for x in nets['signals']] == ['Q1']
    assert [(c.kwargs['net_name'], c.kwargs['net_type']) for c in app.world.find('assign_net')] == [
        ('ground', 'Ground'), ('Q1', 'Signal')]


def test_the_ground_plane_as_a_signal_net_has_no_ground_net():
    b, app, nets = _plane_nets(ground_plane_net='signal')
    assert nets['ground'] == []
    assert nets['signals'] == [{'net': 'Q1', 'object': 'm_1', 'components': ['Q1']},
                               {'net': 'ground_plane', 'object': 'm_2', 'components': []}]
    assert [(c.kwargs['net_name'], c.kwargs['net_type']) for c in app.world.find('assign_net')] == [
        ('Q1', 'Signal'), ('ground_plane', 'Signal')]


def test_with_the_box_wall_only_the_wall_is_ground_when_the_plane_is_a_signal():
    b, app = make_builder()[0], FakeApp()
    b.obj_body = {'m_1': {'components': ['Q1'], 'is_ground': False}, 'm_2': {'components': [], 'is_ground': True}}
    nets = b.assign_nets(app, {'ground_plane_net': 'signal'}, {'m': ['m_1', 'm_2']}, extra_ground=['box_wall'])
    assert nets['ground'] == ['box_wall'] and 'ground_plane' in [x['net'] for x in nets['signals']]
    first = app.world.find('assign_net')[0]
    assert (first.args[0], first.kwargs['net_type']) == (['box_wall'], 'Ground')


def test_q3d_build_with_the_plane_as_a_signal_net(monkeypatch, tmp_path):
    world, b, _ = _builder(monkeypatch, tmp_path, 'q3d', ground_plane_net='signal')
    res = b.build_q3d('p')
    assert all(c.kwargs['net_type'] == 'Signal' for c in world.find('assign_net'))
    assert res['nets']['ground'] == [] and 'ground_plane' in [x['net'] for x in res['nets']['signals']]


# ---------------------------------------------------------------- driven terminal


def test_driven_terminal_is_a_terminal_design_whose_ports_refer_to_the_metal_their_line_ends_on(monkeypatch, tmp_path):
    """HFSS Driven Terminal: the same model and setup as driven modal, in a Terminal design. A lumped port's
    reference conductor is the metal its line ends on (the ground across the gap), not an integration line; the
    port is renormalized when made (no Modes to renormalize later)."""
    world, b, logs = _builder(monkeypatch, tmp_path, 'driventerminal', junction_mode='rlc',
                              ports=[{'name': 'P1', 'x': 0.014, 'y': 0, 'width': 10, 'gap': 6, 'impedance': 50}])
    res = b.build_driventerminal('p')
    assert world.apps[-1].solution_type == 'Terminal' and world.apps[-1].design_name == 'HFSS_Terminal'
    (port,) = world.find('lumped_port')
    ground = next(n for n, body in b.obj_body.items() if body['is_ground'])
    assert port['reference'] == [ground] and port['integration_line'] is None and port['renormalize'] is True
    assert res['ports'] == ['P1'] and not b.warnings
    (setup,) = world.find('create_setup')
    assert setup['setup_type'] == 'HFSSDriven' and setup['Frequency'] == '5GHz'


def test_driven_terminal_junction_port_refers_to_the_metal_across_it_and_takes_its_impedance(monkeypatch, tmp_path):
    world, b, logs = _builder(monkeypatch, tmp_path, 'driventerminal', junctions=True)
    b.gds['junctions'] = [{**JJ, 'line_um': [[-25, 0], [25, 0]]}]  # pad -> ground
    b.settings['driventerminal']['junction_freq'] = 5
    b.build_driventerminal('p')
    (jp,) = world.find('lumped_port')
    ground = next(n for n, body in b.obj_body.items() if body['is_ground'])
    assert jp['name'] == 'JJport1' and jp['reference'] == [ground]
    port_z, terminal_z = (str(c.args[0]) for c in world.find('ChangeProperty'))
    assert 'BoundarySetup:JJport1' in port_z and "'NAME:Impedance'" in port_z
    assert 'BoundarySetup:JJport1_T1' in terminal_z and 'Terminal Renormalizing Impedance' in terminal_z
    assert ' ohm' in terminal_z  # AEDT takes a complex value only with the space before the unit
    assert any('JJport1: terminal, reference' in line for line in logs)


def test_driven_terminal_without_metal_at_the_line_end_falls_back_to_ground_and_says_so(monkeypatch, tmp_path):
    world, b, _ = _builder(monkeypatch, tmp_path, 'driventerminal', junctions=True)  # line -5..5: no metal there
    b.build_driventerminal('p')
    ground = next(n for n, body in b.obj_body.items() if body['is_ground'])
    assert world.find('lumped_port')[0]['reference'] == [ground]
    assert b.warnings == ['Junction port JJport1: no metal at the end of its line - the ground metal is its reference.']


def test_driven_terminal_reference_can_be_all_ground(monkeypatch, tmp_path):
    world, b, _ = _builder(monkeypatch, tmp_path, 'driventerminal', junctions=True, port_reference='ground')
    b.gds['junctions'] = [{**JJ, 'line_um': [[25, 0], [-25, 0]]}]  # ends on the pad, but ground was asked for
    b.build_driventerminal('p')
    ground = next(n for n, body in b.obj_body.items() if body['is_ground'])
    assert world.find('lumped_port')[0]['reference'] == [ground] and not b.warnings


def test_driven_modal_ports_have_no_reference_conductor(monkeypatch, tmp_path):
    world, b, _ = _builder(monkeypatch, tmp_path, 'drivenmodal', junctions=True)
    b.build_drivenmodal('p')
    (jp,) = world.find('lumped_port')
    assert 'reference' not in jp.kwargs and jp['integration_line'] and world.apps[-1].solution_type == 'Modal'


# ---------------------------------------------------------------- several setups


def test_driven_setups_each_with_its_own_sweeps_none_one_or_several(monkeypatch, tmp_path):
    """Three setups: the first with one sweep, the second with none, the third with two. Each setup is made with its
    own values, each sweep on its own setup, every setup solved; the Touchstone files of a later setup carry its
    name. The first setup's results stay where they were; every setup's are under 'setups'."""
    one = [{'name': 'Wide', 'sweep_type': 'Interpolating', 'start': 1, 'stop': 10, 'points': 101}]
    two = [{'name': 'Low', 'sweep_type': 'Discrete', 'start': 4, 'stop': 5, 'points': 11},
           {'name': 'High', 'sweep_type': 'Fast', 'start': 6, 'stop': 7, 'points': 11}]
    world, b, logs = _builder(monkeypatch, tmp_path, 'drivenmodal', run=True, junctions=True, sweeps=one,
                              more_setups=[{'setup_name': 'Coarse', 'solution_freq': 4, 'max_passes': 3, 'sweeps': []},
                                           {'setup_name': 'Fine', 'solution_freq': 6, 'max_delta_s': 0.005,
                                            'sweeps': two}])
    res = b.build_drivenmodal('p')
    setups = world.find('create_setup')
    assert [c.args[0] for c in setups] == ['Setup1', 'Coarse', 'Fine']
    assert [c['Frequency'] for c in setups] == ['5GHz', '4GHz', '6GHz']
    assert setups[1]['MaximumPasses'] == 3 and setups[2]['MaxDeltaS'] == 0.005
    assert setups[2]['MaximumPasses'] == setups[0]['MaximumPasses']  # not set on it: the tab's value
    assert [(c['setup'], c['name']) for c in world.find('create_linear_count_sweep')] == \
        [('Setup1', 'Wide'), ('Fine', 'Low'), ('Fine', 'High')]
    assert [c.args[0] for c in world.find('analyze_setup')] == ['Setup1', 'Coarse', 'Fine']
    assert res['sweeps'] == ['Wide'] and res['touchstones'] == [
        str(tmp_path / 'HFSS_Driven_Wide.s1p'), str(tmp_path / 'HFSS_Driven_Fine_Low.s1p'),
        str(tmp_path / 'HFSS_Driven_Fine_High.s1p')]
    assert [(s['setup'], s['sweeps'], len(s['touchstones'])) for s in res['setups']] == \
        [('Setup1', ['Wide'], 1), ('Coarse', [], 0), ('Fine', ['Low', 'High'], 2)]
    assert '  Coarse: no sweep (solves at 4 GHz only)' in logs


def test_q3d_every_setup_is_solved_and_has_its_own_matrix(monkeypatch, tmp_path):
    world, b, _ = _builder(monkeypatch, tmp_path, 'q3d', run=True,
                           more_setups=[{'setup_name': 'Tight', 'percent_error': 0.01, 'solution_order': 'Highest'}])
    world.cap_text = CAP_TEXT
    monkeypatch.setattr(b, 'matrix_convergence', lambda app, s, nets: f"report {s['setup_name']}")
    res = b.build_q3d('p')
    assert [c.args[0] for c in world.find('create_setup')] == ['Setup1', 'Tight']
    assert [c['setup'] for c in world.find('export_matrix_data')] == ['Setup1', 'Tight']
    assert res['capacitance']['file'] == str(tmp_path / 'Q3D_capacitance.txt')  # the first setup's file name
    first, tight = res['setups']
    assert tight['capacitance']['file'] == str(tmp_path / 'Q3D_Tight_capacitance.txt')
    assert (first['convergence'], tight['convergence']) == ('report Setup1', 'report Tight')


def test_eigenmode_setups_each_give_their_modes(monkeypatch, tmp_path):
    world, b, _ = _builder(monkeypatch, tmp_path, 'eigenmode', run=True, run_epr=False,
                           more_setups=[{'setup_name': 'More modes', 'n_modes': 8}])
    res = b.build_eigenmode('p')
    assert [c['NumModes'] for c in world.find('create_setup')] == [3, 8]
    assert [s['setup'] for s in res['setups']] == ['Setup1', 'More modes'] and 'modes' in res


def test_one_setup_has_no_setups_list_and_setup_names_must_differ(monkeypatch, tmp_path):
    _, b, _ = _builder(monkeypatch, tmp_path, 'q3d')
    assert 'setups' not in b.build_q3d('p')
    _, b, _ = _builder(monkeypatch, tmp_path, 'q3d', more_setups=[{'setup_name': 'Setup1'}])
    with pytest.raises(BuildError, match='Two setups are named Setup1'):
        b.build_q3d('p')


def test_driven_terminal_ports_only_setup(monkeypatch, tmp_path):
    """Solve ports only (Driven Terminal, per setup): that setup's solve type is PortsOnly (as AEDT records the
    checkbox); it is solved, but no Touchstone is exported for it (it has no S-parameters). Another setup still
    exports its sweeps."""
    world, b, logs = _builder(monkeypatch, tmp_path, 'driventerminal', run=True, junctions=True, ports_only=True,
                              more_setups=[{'setup_name': 'Full', 'ports_only': False}])
    b.gds['junctions'] = [{**JJ, 'line_um': [[-25, 0], [25, 0]]}]
    res = b.build_driventerminal('p')
    first, full = world.find('create_setup')
    assert first['SolveType'] == 'PortsOnly' and full['SolveType'] == 'Single'
    # its sweep (the tab's default one) is not built: only Full's
    assert [c['setup'] for c in world.find('create_linear_count_sweep')] == ['Full']
    assert res['setups'][0]['sweeps'] == []
    assert [c.args[0] for c in world.find('analyze_setup')] == ['Setup1', 'Full']
    assert [c['setup'] for c in world.find('export_touchstone')] == ['Full']
    assert res['ports_only'] is True and res['setups'][0]['ports_only'] and 'ports_only' not in res['setups'][1]
    assert '  Setup1: solves the ports only (port Zo and gamma, no S-parameters, no sweeps)' in logs


def test_ports_only_is_a_driven_terminal_option(monkeypatch, tmp_path):
    world, b, _ = _builder(monkeypatch, tmp_path, 'drivenmodal', ports_only=True)
    b.build_drivenmodal('p')
    assert world.find('create_setup')[0]['SolveType'] == 'Single'


def test_driven_terminal_wave_port_takes_every_ground_body_its_face_cuts_as_its_reference(monkeypatch, tmp_path):
    """A terminal wave port's reference is every ground body its face cuts, not only the ground plane: a ground body
    left out is a terminal of its own, and AEDT stops on terminals that touch."""
    world, b, _ = _builder(monkeypatch, tmp_path, 'driventerminal')
    seen = {}

    def add_a_ground_island(app, metal):
        island = app.modeler.create_box([0.38, -0.05, 0], [0.02, 0.03, 0.0002], name='Q1_ground_island')  # mm
        metal.setdefault('metal', []).append(island.name)
        b.obj_body[island.name] = {'layer': 1, 'is_ground': True, 'components': [], 'mesh_um': 2}

    monkeypatch.setattr(b, 'metal_mesh', add_a_ground_island)
    monkeypatch.setattr(b, 'add_ports', lambda app, ports: seen.update(ref=b.wave_reference('x', 390, 'W1')) or [])
    b.build_driventerminal('p')
    assert 'Q1_ground_island' in seen['ref'] and len(seen['ref']) == 2  # the plane and the island, both cut by the face
