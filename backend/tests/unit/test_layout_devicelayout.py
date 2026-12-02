"""DeviceLayout.jl engine, the parts that need no Julia (services/layout/engine_devicelayout.py):
status without a usable Julia, and the Julia source written for a document.

The generated Julia follows DeviceLayout's schematic API: one SchematicGraph per
group of snap-connected instances (fuse! for snaps, route! for routes), planned,
checked and rendered into its own cell that the top cell references at the
group's pose. Running it needs Julia >= 1.10 with DeviceLayout (see TESTING.md).
"""
from pathlib import Path

import pytest

from backend.services.layout import engine_devicelayout as dl

DOC = {
    'tool': 'devicelayout', 'name': 'chip',
    'instances': [
        {'id': 'Q1', 'component': 'ExampleRectangleTransmon', 'x': 1.0, 'y': 2.0, 'rotation': 90,
         'params': {'cap_length': 400.0}},
        {'id': 'R1', 'component': 'ExampleClawedMeanderReadout'},
        {'id': 'F1', 'component': 'CPWStraight', 'params': {'length': 2000.0}},
        {'id': 'L1', 'component': 'Launcher', 'x': -3.0},
    ],
    'connections': [
        {'id': 'c1', 'a': {'instance': 'Q1', 'port': 'readout'}, 'b': {'instance': 'R1', 'port': 'qubit'}, 'kind': 'snap'},
        {'id': 'c2', 'a': {'instance': 'R1', 'port': 'feedline'}, 'b': {'instance': 'F1', 'port': 'p0'}, 'kind': 'snap'},
    ],
}
CROSS_GROUP_ROUTE = {'id': 'c3', 'a': {'instance': 'F1', 'port': 'p1'}, 'b': {'instance': 'L1', 'port': 'p1'},
                     'kind': 'route', 'params': {'radius': 80.0}}


def test_status_reports_missing_julia(monkeypatch, tmp_path):
    monkeypatch.delenv('QUDES_JULIA', raising=False)
    monkeypatch.setattr(dl, 'JULIA_DIR', tmp_path)  # no bundled Julia
    monkeypatch.setattr(dl.shutil, 'which', lambda _name: None)
    s = dl.status()
    assert s['available'] is False and 'Julia not found' in s['note']


def test_building_without_julia_says_how_to_set_it_up(monkeypatch, tmp_path):
    monkeypatch.delenv('QUDES_JULIA', raising=False)
    monkeypatch.setattr(dl, 'JULIA_DIR', tmp_path)
    monkeypatch.setattr(dl.shutil, 'which', lambda _name: None)
    with pytest.raises(RuntimeError, match='Julia not found'):
        dl._run_julia(['--version'], 5)


def test_the_bundled_julia_wins_over_path(monkeypatch, tmp_path):
    (tmp_path / 'bin').mkdir()
    exe = tmp_path / 'bin' / 'julia.exe'
    exe.write_text('', encoding='utf-8')
    monkeypatch.delenv('QUDES_JULIA', raising=False)
    monkeypatch.setattr(dl, 'JULIA_DIR', tmp_path)
    monkeypatch.setattr(dl.shutil, 'which', lambda _n: 'C:/old/julia.exe')
    assert dl._julia() == str(exe)
    monkeypatch.setenv('QUDES_JULIA', str(tmp_path / 'nope'))
    assert dl._julia() is None  # an explicit override that does not exist is not silently replaced


def test_status_rejects_an_old_julia(monkeypatch):
    monkeypatch.setattr(dl, '_julia', lambda: 'julia')

    class Done:
        stdout, stderr, returncode = 'julia version 1.6.4', '', 0

    monkeypatch.setattr(dl, '_run_julia', lambda args, timeout: Done())
    s = dl.status()
    assert s['available'] is False and 'needs Julia 1.10+' in s['note']


def test_groups_follow_snaps_and_start_at_the_root():
    doc = dl.docmod.normalize(DOC)
    assert dl._groups(doc) == [['Q1', 'R1', 'F1'], ['L1']]


def test_source_builds_a_schematic_per_group():
    src = dl.julia_source(DOC, 'C:/tmp/out.gds')
    assert 'g = SchematicGraph("group1")' in src and 'g = SchematicGraph("group2")' in src
    assert 'n_Q1 = add_node!(g, ExampleRectangleTransmon(name="Q1", cap_width=24μm, cap_length=400μm' in src
    assert 'fuse!(g, n_Q1 => :readout, n_R1 => :qubit)' in src
    assert 'fuse!(g, n_R1 => :feedline, n_F1 => :p0)' in src


def test_source_places_each_group_at_its_pose():
    src = dl.julia_source(DOC, 'C:/tmp/out.gds')
    assert 'addref!(top, cell, Point(1000μm, 2000μm); rot=90°, xrefl=false)' in src
    assert 'addref!(top, cell, Point(-3000μm, 0μm); rot=0°, xrefl=false)' in src


def test_a_route_needs_both_ends_in_one_group():
    with pytest.raises(ValueError, match='same group'):
        dl.julia_source({**DOC, 'connections': [*DOC['connections'], CROSS_GROUP_ROUTE]}, 'x.gds')  # F1 and L1 are in different groups


def test_route_inside_a_group_uses_straight_and_90():
    doc = {**DOC, 'connections': [*DOC['connections'],
        {'id': 'c3', 'a': {'instance': 'F1', 'port': 'p1'}, 'b': {'instance': 'Q1', 'port': 'xy'}, 'kind': 'route',
         'params': {'radius': 80.0, 'trace': 12.0, 'gap': 5.0}}]}
    src = dl.julia_source(doc, 'x.gds')
    assert 'route!(g, Paths.StraightAnd90(80μm), n_F1 => :p1, n_Q1 => :xy, Paths.CPW(12μm, 5μm), SemanticMeta(:metal_negative))' in src


def test_source_maps_layers_to_the_qudes_convention_and_saves_the_gds():
    # A path with this OS's separators: Julia gets it with forward slashes.
    gds = str(Path('tmp', 'designs', 'out.gds').absolute())
    src = dl.julia_source({**DOC, 'connections': DOC['connections'][:2]}, gds)
    assert 'metal_positive=GDSMeta(1, 0), metal_negative=GDSMeta(1, 1)' in src
    assert f'save("{Path(gds).as_posix()}", top)' in src and '\\' not in Path(gds).as_posix()
    assert 'println("HOOK|' in src and 'println("NODE|' in src


def test_unknown_component_and_parameter():
    with pytest.raises(KeyError):
        dl.julia_source({**DOC, 'instances': [{'id': 'X', 'component': 'Nope'}], 'connections': []}, 'x.gds')
    with pytest.raises(ValueError, match='Unknown parameter'):
        dl.julia_source({**DOC, 'instances': [{'id': 'X', 'component': 'Launcher', 'params': {'bogus': 1}}],
                         'connections': []}, 'x.gds')


def test_pose_composition_of_a_rotated_group():
    group = {'x_um': 100.0, 'y_um': 50.0, 'rotation': 90.0, 'mirror': False}
    x, y, rot, mirror = dl._compose(group, 10.0, 0.0, 180.0, False)
    assert (round(x, 6), round(y, 6), rot, mirror) == (100.0, 60.0, 270.0, False)


def test_pose_composition_of_a_mirrored_group_flips_y_and_angle():
    group = {'x_um': 0.0, 'y_um': 0.0, 'rotation': 0.0, 'mirror': True}
    x, y, rot, mirror = dl._compose(group, 5.0, 3.0, 90.0, False)
    assert (x, y, rot, mirror) == (5.0, -3.0, 270.0, True)


# --- output parsing (no Julia needed) -------------------------------------------

def test_hooks_hide_internal_and_left_handed_names():
    assert [dl._public_hook(n) for n in ('readout', 'p0', '_1_junction', 'p0_lh', 'p1_east')] == [True, True, False, False, True]


def test_parse_output_composes_poses_and_keeps_only_public_hooks():
    stdout = '\n'.join([
        'NODE|1|Q1|0.0|0.0|0.0|false',
        'HOOK|1|Q1|readout|0.0|562.0|90.0',
        'HOOK|1|Q1|_1_junction|0.0|12.0|270.0',
        'NODE|1|R1|0.0|2218.0|0.0|false',
        'HOOK|1|R1|p0_lh|1.0|1.0|0.0',
        'GROUPERR|2|boom',
        'noise from Julia',
    ])
    groups = [['Q1', 'R1'], ['L1']]
    poses = {1: {'x_um': 1000.0, 'y_um': 0.0, 'rotation': 90.0, 'mirror': False}, 2: {'x_um': 0.0, 'y_um': 0.0, 'rotation': 0.0, 'mirror': False}}
    instances, errors, pins = dl.parse_output(stdout, groups, poses)
    assert errors == {'L1': 'boom'}
    assert instances['Q1']['rotation'] == 90.0
    assert [p['name'] for p in instances['Q1']['ports']] == ['readout']
    assert instances['Q1']['ports'][0]['x'] == pytest.approx(0.438)  # (0, 562) rotated 90 deg about the group origin (1000, 0)
    assert instances['Q1']['ports'][0]['angle'] == 180.0
    assert pins['Q1'][0][0] == 'readout' and 'R1' not in pins


def test_julia_error_details_pull_the_logged_reasons():
    stderr = ('┌ Error: StraightAnd90 routing cannot go backwards from (0 nm,0 nm) to (1 nm,1 nm).\n'
              '│  exception = ...\n'
              '└ @ DeviceLayout\n'
              '┌ Error: StraightAnd90 routing cannot go backwards from (0 nm,0 nm) to (1 nm,1 nm).\n'
              '┌ Warning: second thing\n')
    assert dl.julia_error_details(stderr) == ('StraightAnd90 routing cannot go backwards from (0 nm,0 nm) to (1 nm,1 nm). | second thing')


def test_explain_replaces_only_the_generic_message():
    out = dl._explain({'A': 'Encountered errors while rendering. See output for details. Render with strict...', 'B': 'no hook :x on B'},
                      '┌ Error: the real reason\n')
    assert out['A'] == 'Encountered errors while rendering. the real reason' and out['B'] == 'no hook :x on B'


def test_route_components_are_named_after_their_connection():
    doc = dl.docmod.normalize({**DOC, 'connections': [*DOC['connections'], {
        'id': 'c9', 'a': {'instance': 'F1', 'port': 'p1'}, 'b': {'instance': 'Q1', 'port': 'xy'}, 'kind': 'route'}]})
    assert dl.route_names(doc) == {'r_F1_Q1': 'c9_route'}


def test_source_checks_hooks_before_fusing():
    src = dl.julia_source(DOC, 'x.gds')
    assert '_chk(n_Q1, :readout); _chk(n_R1, :qubit)' in src
    assert 'function _chk(node, hook)' in src


def test_generated_script_is_valid_python_and_carries_the_poses():
    import ast

    text = dl.script(DOC)
    ast.parse(text)
    assert text.startswith('# qudes: devicelayout') and 'POSES = ' in text and "load_gds(str(gds_path), pins=QUDES_PINS)" in text


def test_devicelayout_has_no_custom_component_files_to_warn_about():
    assert dl.library_warnings() == []


@pytest.mark.parametrize('engine', ['devicelayout', 'gdsfactory', 'gdswell', 'metal'])
def test_the_ops_the_host_calls_by_name_exist_on_every_engine_module(engine):
    import importlib

    from backend.services.layout import engine_host

    by_name = [op for op in engine_host.OPS if op not in ('sensitivity', 'ruler_params', 'import_match', 'thumbnail')]
    try:
        module = importlib.import_module(f'backend.services.layout.engine_{engine}')
    except ImportError as exc:
        # Only a missing third-party library is a skip; a broken import inside this repository's own code fails.
        if (exc.name or '').split('.')[0] == 'backend':
            raise
        pytest.skip(f'the {engine} engine needs {exc.name}, which is not installed')
    assert [op for op in by_name if not callable(getattr(module, op, None))] == [], engine
