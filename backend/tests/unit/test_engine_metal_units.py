"""The Design tab's Qiskit Metal engine (services/layout/engine_metal.py), run in this process.

In the app the engine runs inside an engine host process (engine_host.py), which is why whole-suite coverage hardly sees
it; Qiskit Metal is in the main environment, so its logic is specified here directly.

What it does:

- **library**: every concrete ``QComponent`` of ``qiskit_metal.qlibrary`` (routes excluded: those are connections) plus
  the custom components (metal_custom.py; a custom class replaces a library one of the same name). Each entry has a
  category (from the qlibrary folder: qubits -> Qubits, terminations -> Terminations, ...; 'Custom' for user classes), the
  docstring's first line, and its parameters: scalar options keep their type (string / number / integer / boolean),
  nested option groups are 'json', placement options (pos_x, pos_y, orientation) and private ones are left out. A qubit
  gets a ``connection_pads`` json parameter with ``pad_defaults`` (what each pad gets for options it does not list);
  TransmonCross starts with one pad ('a') so its claw is drawn.
- **build**: a DesignPlanar of the document's chip size (an etch bias goes into the design's metadata). Free instances
  are placed at their x / y / rotation; a *snap* connection is solved by building the child once at the origin to read
  its pin, then rotating / moving it so that pin sits on the parent's pin with the normals opposed; a *route* connection
  is a Metal route between the two pins (style path / meander -> RouteWaypoints, pathfinder, straight). One bad instance
  or connection never blanks the chip: it is reported in ``errors`` / the connection's ``error``.
- **script**: the Python script that rebuilds the same design in plain Qiskit Metal (RouteWaypoints' source is inlined,
  custom components' folders go on sys.path).
"""
from __future__ import annotations

import math

import pytest

from backend.services.layout import engine_metal as em
from backend.services.layout import metal_custom


def conn(cid, a, pa, b, pb, kind='snap', **params):
    return {'id': cid, 'a': {'instance': a, 'port': pa}, 'b': {'instance': b, 'port': pb}, 'kind': kind, 'params': params}


def doc_of(instances, connections=(), **extra):
    return {'tool': 'metal', 'name': 'demo', 'chip': {'size_x': 4, 'size_y': 3}, 'instances': list(instances),
            'connections': list(connections), **extra}


PADS_AB = {'a': {'loc_W': 1, 'loc_H': 1}, 'b': {'loc_W': -1, 'loc_H': -1}}


def port(result, iid, name):
    return next(p for p in result['instances'][iid]['ports'] if p['name'] == name)


# --- status, library, route options --------------------------------------------------------------------------------------

def test_status_reports_the_installed_qiskit_metal_version():
    import qiskit_metal

    assert em.status() == {'available': True, 'version': f'qiskit-metal {qiskit_metal.__version__}', 'note': None}


def test_the_library_lists_metals_components_by_category_and_name_without_routes():
    lib = em.library()
    names = {e['name']: e for e in lib}
    assert names['TransmonPocket']['category'] == 'Qubits'
    assert names['LaunchpadWirebond']['category'] == 'Terminations'
    assert names['CoupledLineTee']['category'] == 'Couplers'
    assert names['Rectangle']['category'] == 'Shapes'
    assert not any(n.startswith('Route') for n in names)  # routes are connections, not components
    assert 'MyQComponent' not in names
    assert lib == sorted(lib, key=lambda e: (e['category'], e['name']))
    assert names['TransmonPocket']['doc']  # the docstring's first line


def test_the_apps_own_parts_are_in_the_library():
    names = {e['name']: e for e in em.library()}
    assert names['PinPoint']['category'] == 'Terminations'  # its QUDES_CATEGORY (metal_internal/pin_point.py)
    assert em._all_classes()['PinPoint'].__module__ == 'pin_point'
    assert names['ImportedPolygons']['internal'] is True and 'internal' not in names['PinPoint']
    assert em.library_warnings() == metal_custom.load()[2]


def test_a_qubit_gets_connection_pads_with_the_defaults_each_pad_takes():
    params = {p['name']: p for p in em._params_of(em._all_classes()['TransmonPocket'])}
    pads = params['connection_pads']
    assert pads['type'] == 'json' and pads['default'] == {}  # pins only for the pads the user lists
    assert pads['pad_defaults']['pad_width'] == '125um'
    assert not {'pos_x', 'pos_y', 'orientation'} & set(params)  # placement belongs to the document
    assert params['pad_gap'] == {'name': 'pad_gap', 'type': 'string', 'default': '30um'}


def test_a_transmon_cross_starts_with_one_pad_so_its_claw_is_drawn():
    pads = next(p for p in em._params_of(em._all_classes()['TransmonCross']) if p['name'] == 'connection_pads')
    assert pads['default'] == {'a': {'connector_location': '0'}}


def test_option_types_follow_the_default_values_and_nested_groups_are_json():
    class Fake:
        default_options = {'pos_x': '0mm', 'orientation': '0', '_hidden': 1, 'width': '10um', 'n': 3, 'scale': 1.5,
                           'flag': True, 'group': {'a': ('1um', 2)}, 'items': ['x'], 'thing': None}
        QUDES_CHOICES = {'width': ['east', 'west']}

    params = em._params_of(Fake)
    assert params == [
        {'name': 'width', 'type': 'sides', 'default': '10um', 'choices': ['east', 'west']},  # Component Builder side choices
        {'name': 'n', 'type': 'integer', 'default': 3},
        {'name': 'scale', 'type': 'number', 'default': 1.5},
        {'name': 'flag', 'type': 'boolean', 'default': True},
        {'name': 'group', 'type': 'json', 'default': {'a': ['1um', 2]}},  # tuples become lists
    ]  # a list or None option has no editor and is left out


def test_plain_turns_option_values_into_json():
    assert em._plain({'a': (1, [2, object])}) == {'a': [1, [2, str(object)]]}
    assert em._plain(None) is None and em._plain(1.5) == 1.5


def test_the_category_comes_from_the_qlibrary_folder_or_the_name():
    custom = type('Mine', (), {'__module__': 'my_file'})
    assert em._category(custom) == 'Custom'
    odd = type('ReadoutResonator', (), {'__module__': 'qiskit_metal.qlibrary.other.readout'})
    assert em._category(odd) == 'Resonators'  # unknown folder: by the words in the name
    assert em._category(type('X', (), {'__module__': 'qiskit_metal.qlibrary.lumped.cap'})) == 'Lumped elements'


def test_route_options_offer_the_four_styles_with_path_first():
    params = {p['name']: p for p in em.route_params()}
    assert params['style'] == {'name': 'style', 'type': 'choice', 'choices': ['path', 'meander', 'pathfinder', 'straight'],
                               'default': 'path', 'label': 'Route style'}
    assert params['meander_mode']['choices'] == ['length', 'free', 'edited']
    assert params['slanted']['type'] == 'boolean' and params['slanted']['default'] is False
    assert params['trace_width']['default'] == '' and params['trace_gap']['default'] == ''


# --- the options a component is made with ----------------------------------------------------------------------------------

def test_options_carry_the_pose_and_the_parameters():
    cls = em._all_classes()['LaunchpadWirebond']
    inst = {'params': {'pad_width': '100um'}}
    opts = em._options(inst, cls, 1.25, -0.5, 90.0)
    assert opts == {'pos_x': '1.25mm', 'pos_y': '-0.5mm', 'orientation': '90', 'pad_width': '100um'}
    with pytest.raises(ValueError, match="Unknown option 'colour'"):
        em._options({'params': {'colour': 'red'}}, cls, 0, 0, 0)


def test_a_transmon_cross_gets_its_starter_pad_unless_the_document_sets_the_pads():
    cls = em._all_classes()['TransmonCross']
    assert em._options({'params': {}}, cls, 0, 0, 0)['connection_pads'] == {'a': {'connector_location': '0'}}
    assert em._options({'params': {'connection_pads': {}}}, cls, 0, 0, 0)['connection_pads'] == {}  # {} removes the claw


def test_options_are_copies_so_metal_cannot_change_the_document():
    cls = em._all_classes()['TransmonPocket']
    inst = {'params': {'connection_pads': {'a': {'loc_W': 1}}}}
    opts = em._options(inst, cls, 0, 0, 0)
    opts['connection_pads']['a']['loc_W'] = 99
    assert inst['params']['connection_pads']['a']['loc_W'] == 1


def test_a_metal_pin_becomes_position_angle_and_width():
    pin = {'middle': [1.0, 2.0], 'normal': [0.0, -1.0], 'width': 0.01}
    assert em._pin_dict({**pin, 'gap': 0.006})['gap'] == 0.006  # a CPW pin's gap goes with it (the route's CPW fields)
    assert em._pin_dict(pin) == {'x': 1.0, 'y': 2.0, 'angle': 270.0, 'width': 0.01, 'gap': 0.0}  # no gap given: 0
    assert em._pin_dict({'middle': [0, 0], 'normal': [1, 0], 'width': None})['width'] == 0.0


def test_rotate_turns_a_point_counterclockwise_about_the_origin():
    assert em._rotate(1.0, 0.0, 90) == pytest.approx((0.0, 1.0))
    assert em._rotate(1.0, 2.0, 180) == pytest.approx((-1.0, -2.0))


# --- free meander runs, and the coupled line tee's own trace ------------------------------------------------------------

def test_the_secondary_trace_of_a_coupled_line_tee_counts_towards_a_route_from_its_second_end():
    class CoupledLineTee:
        p = type('P', (), {'fillet': 0.025, 'coupling_length': 0.1, 'down_length': 0.1})()

    corner = (2 - math.pi / 2) * 0.025
    assert em._secondary_length(CoupledLineTee(), 'second_end') == pytest.approx(0.2 - corner)
    assert em._secondary_length(CoupledLineTee(), 'prime_start') == 0.0  # only the secondary trace's pin
    assert em._secondary_length(object(), 'second_end') == 0.0  # other components: nothing


# --- build -----------------------------------------------------------------------------------------------------------------

def test_a_new_design_has_the_documents_chip_and_etch_bias():
    design = em._new_design({'chip': {'size_x': 4.5, 'size_y': 3}, 'etch_bias': 0.3})
    assert design.chips.main.size.size_x == '4.5mm' and design.chips.main.size.size_y == '3mm'
    assert design.metadata['qudes_etch_bias_um'] == 0.3
    assert 'qudes_etch_bias_um' not in em._new_design({'chip': {'size_x': 1, 'size_y': 1}}).metadata


def test_free_instances_are_placed_where_the_document_puts_them():
    out = em.build(doc_of([{'id': 'L1', 'component': 'LaunchpadWirebond', 'x': 1.5, 'y': -0.5, 'rotation': 90}]))
    assert out['ok'] and out['errors'] == {} and out['connections'] == []
    l1 = out['instances']['L1']
    assert {k: l1[k] for k in ('x', 'y', 'rotation', 'mirror', 'placed_by')} == {
        'x': 1.5, 'y': -0.5, 'rotation': 90, 'mirror': False, 'placed_by': None}
    assert [p['name'] for p in l1['ports']] == ['tie']
    assert [c['name'] for c in out['design']['components']] == ['L1']
    assert out['design']['chips'][0]['name'] == 'main'


def test_a_snap_puts_the_childs_pin_on_the_parents_pin_facing_it():
    out = em.build(doc_of(
        [{'id': 'Q1', 'component': 'TransmonPocket', 'x': -0.5, 'y': 0.2, 'rotation': 30, 'params': {'connection_pads': PADS_AB}},
         {'id': 'L1', 'component': 'LaunchpadWirebond', 'x': 9, 'y': 9}],  # its own x / y are ignored: the snap places it
        [conn('c1', 'Q1', 'a', 'L1', 'tie')]))
    assert out['errors'] == {} and [{k: v for k, v in c.items() if k != 'hold'} for c in out['connections']] == [{'id': 'c1', 'kind': 'snap', 'ok': True, 'error': None}]
    qa, tie = port(out, 'Q1', 'a'), port(out, 'L1', 'tie')
    assert out['connections'][0]['hold']['gap'] == 0.0  # where it is held, for the Design tab's tools
    assert (tie['x'], tie['y']) == pytest.approx((qa['x'], qa['y']), abs=1e-6)
    assert (tie['angle'] - qa['angle']) % 360 == pytest.approx(180, abs=1e-3)
    assert out['instances']['L1']['placed_by'] == 'c1' and out['instances']['Q1']['placed_by'] is None


def test_the_snap_pose_probe_component_is_removed_again():
    design = em._new_design({'chip': {'size_x': 4, 'size_y': 3}})
    classes = em._all_classes()
    lp = classes['LaunchpadWirebond']
    lp(design, 'P', options={'pos_x': '0mm'})
    x, y, phi = em._snap_pose(design, lp, {'id': 'C', 'component': 'LaunchpadWirebond', 'params': {}}, 'tie',
                              {'middle': [1.0, 0.0], 'normal': [1.0, 0.0], 'width': 0.01})
    assert phi == pytest.approx(180.0)  # the launchpad's tie points along +x at rotation 0: it is turned round
    assert list(design.components) == ['P']  # no '_probe_C' left behind


def test_a_snap_to_a_pin_the_child_does_not_have_fails_that_connection_only_and_names_its_pins():
    out = em.build(doc_of(
        [{'id': 'Q1', 'component': 'TransmonPocket', 'params': {'connection_pads': PADS_AB}},
         {'id': 'L1', 'component': 'LaunchpadWirebond'}],
        [conn('c1', 'Q1', 'a', 'L1', 'nope')]))
    assert out['connections'][0]['ok'] is False and 'L1' in out['errors']
    assert 'L1' not in out['instances'] and 'Q1' in out['instances']
    assert "LaunchpadWirebond has no pin 'nope' (pins: tie)" in out['errors']['L1']


def test_a_snap_onto_a_pin_the_parent_does_not_have_fails_that_connection_only_and_says_which_pin():
    out = em.build(doc_of(
        [{'id': 'Q1', 'component': 'TransmonPocket', 'params': {'connection_pads': PADS_AB}},
         {'id': 'L1', 'component': 'LaunchpadWirebond'}],
        [conn('c1', 'Q1', 'zz', 'L1', 'tie')]))
    assert out['connections'][0]['ok'] is False and 'L1' in out['errors']
    assert 'Q1' in out['instances']
    assert 'zz' in out['connections'][0]['error']


def test_a_mirrored_metal_component_is_reflected_across_its_own_x_axis_in_the_build_and_the_script():
    plain = em.build(doc_of([{'id': 'L1', 'component': 'LaunchpadWirebond', 'x': 0.1, 'y': 0.2, 'rotation': 90}]))
    out = em.build(doc_of([{'id': 'L1', 'component': 'LaunchpadWirebond', 'x': 0.1, 'y': 0.2, 'rotation': 90, 'mirror': True}]))
    assert out['errors'] == {}
    xs = lambda o: sorted(round(p[0], 6) for s in o['design']['shapes'] if s['component'] == 'L1' for p in s['polygons'][0][0])  # noqa: E731
    # turned 90: its own x axis runs along y through x = 0.1, so the reflection takes x to 0.2 - x
    assert xs(out) == sorted(round(0.2 - x, 6) for x in xs(plain))
    (tie,) = out['instances']['L1']['ports']
    (tie0,) = plain['instances']['L1']['ports']
    assert (tie['x'], tie['y']) == pytest.approx((0.2 - tie0['x'], tie0['y'])) and tie['angle'] == tie0['angle']  # along its axis
    assert 'def qudes_mirror' in out['script'] and "qudes_mirror(design, L1, 0.1, 0.2, 90" in out['script']
    # the script mirrors after gui.rebuild() (which draws every component again), so what it builds is mirrored too
    from backend.services import metal_capture
    from backend.services.geometry_export import export_design
    metal_capture.install_gui_stub()
    ns = {}
    exec(compile(out['script'], 'design.py', 'exec'), ns)
    assert xs({'design': export_design(ns['design'])}) == xs(out)
    out = em.build(doc_of(
        [{'id': 'Q1', 'component': 'TransmonPocket', 'params': {'connection_pads': PADS_AB}},
         {'id': 'L1', 'component': 'LaunchpadWirebond'}],
        [conn('c1', 'Q1', 'a', 'L1', 'tie', mirror=True)]))
    assert out['connections'][0]['error'] == 'ValueError: Qiskit Metal components cannot be mirrored'


def test_an_unknown_component_or_option_is_reported_and_the_rest_still_builds():
    out = em.build(doc_of([{'id': 'X1', 'component': 'NoSuchThing'},
                           {'id': 'L1', 'component': 'LaunchpadWirebond', 'params': {'colour': 'red'}},
                           {'id': 'L2', 'component': 'LaunchpadWirebond', 'x': 1}]))
    assert out['errors'] == {'X1': "KeyError: \"Unknown component 'NoSuchThing'\"", 'L1': "ValueError: Unknown option 'colour'"}
    assert list(out['instances']) == ['L2']


def test_a_connection_to_an_instance_that_failed_is_marked_not_built():
    out = em.build(doc_of([{'id': 'X1', 'component': 'NoSuchThing'}, {'id': 'L1', 'component': 'LaunchpadWirebond'},
                           {'id': 'L2', 'component': 'LaunchpadWirebond', 'x': 1}],
                          [conn('c1', 'X1', 'a', 'L1', 'tie'), conn('c2', 'X1', 'b', 'L2', 'tie', kind='route')]))
    errors = {c['id']: c['error'] for c in out['connections']}
    assert errors == {'c1': 'An instance of this connection could not be built', 'c2': 'An instance of this connection could not be built'}


def two_pads(**params):
    return doc_of([{'id': 'L1', 'component': 'LaunchpadWirebond', 'x': -1.2},
                   {'id': 'L2', 'component': 'LaunchpadWirebond', 'x': 1.2, 'y': 0.4, 'rotation': 180}],
                  [conn('c1', 'L1', 'tie', 'L2', 'tie', kind='route', **params)])


def test_a_path_route_is_drawn_between_the_pins_and_reports_its_guide():
    out = em.build(two_pads())
    c1 = out['connections'][0]
    assert c1['ok'] and c1['error'] is None
    t1, t2 = port(out, 'L1', 'tie'), port(out, 'L2', 'tie')
    guide = c1['guide']
    # lead tip to lead tip: 40 um (the fillet) straight out of each pin, at right angles in between
    assert guide[0] == pytest.approx([t1['x'] + 0.04, t1['y']], abs=1e-6)
    assert guide[-1] == pytest.approx([t2['x'] - 0.04, t2['y']], abs=1e-6)
    assert all(abs(a[0] - b[0]) < 1e-9 or abs(a[1] - b[1]) < 1e-9 for a, b in zip(guide, guide[1:]))
    route = [c for c in out['design']['components'] if c['name'] == 'c1_route']
    assert route and route[0]['class_name'] == 'RouteWaypoints'


def test_a_meander_route_reaches_its_total_length():
    out = em.build(two_pads(style='meander', total_length='5mm'))
    assert out['connections'][0]['ok']
    route = next(c for c in out['design']['components'] if c['name'] == 'c1_route')
    actual = [s for s in out['design']['shapes'] if s['component'] == 'c1_route']
    assert actual  # the trace and its cut-out
    assert 'c1_route = RouteWaypoints(' in out['script'] and "'total_length': '5mm'" in out['script']
    assert route['class_name'] == 'RouteWaypoints'


def test_an_edited_meander_asks_for_no_length_and_a_free_one_for_its_runs():
    edited = em.build(two_pads(style='meander', meander_mode='edited', total_length='9mm'))
    assert "'total_length': '0mm'" in edited['script']  # the points already are the meander
    free = em.build(two_pads(style='meander', meander_mode='free', meander_count='3', meander_height='0.3mm'))
    assert "'free': True, 'count': 3, 'height': '0.3mm'" in free['script']
    bad = em.build(two_pads(style='meander', meander_mode='free', meander_count='1'))
    assert bad['connections'][0]['ok'] is False and 'at least 2 runs' in bad['connections'][0]['error']


def test_route_options_are_checked_and_passed_on():
    unknown = em.build(two_pads(style='zigzag'))
    assert unknown['connections'][0]['error'] == "ValueError: Unknown route style 'zigzag'"
    for bad in (0, -1, 'long', True, float('inf')):
        out = em.build(two_pads(last_piece_length=bad))
        assert 'last_piece_length must be a number of millimeters above 0' in out['connections'][0]['error']
    out = em.build(two_pads(fillet='30um', start_lead='70um', trace_width='15um', trace_gap='8um', slanted=True,
                            anchors=[[0.0, 0.0, 1, 50]], last_piece_length=0.3))
    assert out['connections'][0]['ok'], out['connections'][0]['error']
    s = out['script']
    assert "'fillet': '30um'" in s and "'trace_width': '15um'" in s and "'trace_gap': '8um'" in s and "'slanted': True" in s
    assert "'lead': {'start_straight': '70um', 'end_straight': '30um'}" in s  # an unset lead is the fillet
    assert "'waypoints': [[0.0, 0.0, 0.05]]" in s and "'last_piece_length': '0.3mm'" in s


def test_bad_anchors_fail_the_route_with_the_reason():
    out = em.build(two_pads(anchors=[[0, 0, 0, -3]]))
    assert out['connections'][0]['ok'] is False and 'the fillet must be a number of micrometers' in out['connections'][0]['error']


@pytest.mark.parametrize('style, cls_name, module', [
    ('pathfinder', 'RoutePathfinder', 'qiskit_metal.qlibrary.tlines.pathfinder'),
    ('straight', 'RouteStraight', 'qiskit_metal.qlibrary.tlines.straight_path'),
])
def test_metals_own_routes_are_imported_in_the_script(style, cls_name, module):
    out = em.build(two_pads(style=style))
    assert out['connections'][0]['ok'], out['connections'][0]['error']
    assert f'from {module} import {cls_name}' in out['script']
    assert 'class RouteWaypoints' not in out['script']  # only inlined when used
    assert 'waypoints' not in out['script'] and "'lead'" not in out['script']  # path / meander options only


def test_a_meander_from_a_coupled_line_tee_counts_its_secondary_trace():
    out = em.build(doc_of(
        [{'id': 'T1', 'component': 'CoupledLineTee', 'x': -1},
         {'id': 'L1', 'component': 'LaunchpadWirebond', 'x': 1.5, 'rotation': 180}],
        [conn('c1', 'T1', 'second_end', 'L1', 'tie', kind='route', style='meander', total_length='4mm')]))
    c1 = out['connections'][0]
    assert c1['ok'], c1['error']
    expected = 0.1 + 0.1 - (2 - math.pi / 2) * 0.025  # coupling + down length less the rounded corner (defaults, mm)
    assert c1['extra_length'] == pytest.approx(expected, abs=1e-6)
    assert f"'extra_length': '{expected:.6f}mm'" in out['script']


# --- the generated script --------------------------------------------------------------------------------------------------

def test_the_script_rebuilds_the_design_in_plain_qiskit_metal():
    out = em.build(doc_of(
        [{'id': 'Q1', 'component': 'TransmonPocket', 'params': {'connection_pads': PADS_AB}},
         {'id': 'L1', 'component': 'LaunchpadWirebond'}, {'id': 'L2', 'component': 'LaunchpadWirebond', 'x': 1.5}],
        [conn('c1', 'Q1', 'a', 'L1', 'tie'), conn('c2', 'Q1', 'b', 'L2', 'tie', kind='route')], etch_bias=0.25))
    s = out['script']
    compile(s, 'design.py', 'exec')
    lines = s.splitlines()
    assert lines[0] == '# qudes: metal' and lines[1] == '"""demo - generated by the QuDeS Design tab (Qiskit Metal)."""'
    assert 'from qiskit_metal.qlibrary.qubits.transmon_pocket import TransmonPocket' in lines
    assert sum(1 for line in lines if 'import LaunchpadWirebond' in line) == 1  # each class imported once
    assert "design.chips.main.size.size_x = '4mm'" in lines and "design.chips.main.size.size_y = '3mm'" in lines
    assert any(line.startswith("design.metadata['qudes_etch_bias_um'] = 0.25") for line in lines)
    assert 'class RouteWaypoints(QRoute):' in s and 'backend' not in s
    pose = out['instances']['L1']
    assert f"L1 = LaunchpadWirebond(design, 'L1', options={{'pos_x': '{pose['x']:.9g}mm'" in s  # the snapped pose, written out
    assert "c2_route = RouteWaypoints(design, 'c2_route', options={'pin_inputs':" in s
    assert s.endswith('\ngui = MetalGUI(design)\ngui.rebuild()\n')


def test_a_script_with_a_custom_component_puts_its_folder_on_sys_path():
    s = em.script(doc_of([{'id': 'P1', 'component': 'PinPoint', 'params': {'width': '10um', 'gap': '6um'}}]))
    folder = str(metal_custom.load()[1]['PinPoint'])
    assert folder == str(metal_custom.INTERNAL_DIR)
    assert 'import sys' in s and f'sys.path.insert(0, {folder!r})' in s
    assert 'from pin_point import PinPoint' in s
    plain = em.script(doc_of([{'id': 'L1', 'component': 'LaunchpadWirebond'}]))
    assert 'sys.path' not in plain and 'etch_bias' not in plain


def test_instances_that_could_not_be_built_are_left_out_of_the_script():
    s = em.script(doc_of([{'id': 'X1', 'component': 'NoSuchThing'}, {'id': 'L1', 'component': 'LaunchpadWirebond'}]))
    assert 'X1 =' not in s and 'NoSuchThing' not in s and "L1 = LaunchpadWirebond(design, 'L1'" in s


# --- remembering Metal's unit parsing ------------------------------------------------------------------------------------

def test_unit_parsing_is_remembered_once_and_still_answers_for_unhashable_input(monkeypatch):
    from qiskit_metal.toolbox_metal import parsing

    calls = []

    def plain(expr):
        calls.append(expr)
        return 42.0

    monkeypatch.setattr(parsing, '_parse_string_to_float', plain)
    monkeypatch.setattr(em, '_PARSING_CACHED', False)
    em._cache_unit_parsing()
    wrapped = parsing._parse_string_to_float
    assert wrapped is not plain
    assert wrapped('15um') == 42.0 and wrapped('15um') == 42.0
    assert calls == ['15um']  # the second time from memory
    assert wrapped(['x']) == 42.0 and calls[-1] == ['x']  # a list cannot be remembered: parsed every time
    em._cache_unit_parsing()  # a second call changes nothing
    assert parsing._parse_string_to_float is wrapped


def test_a_single_chips_substrate_from_the_design_tab_goes_into_the_script_and_the_design():
    """The Design tab's chip thickness and material reach Simulate (its defaults) through the design's metadata."""
    from backend.services.layout import document as docmod

    doc = docmod.normalize({'name': 't', 'chip': {'size_x': 5, 'size_y': 3}, 'instances': [],
                            'stack': [{'id': 'chip1', 'size_x': 5, 'size_y': 3, 'thickness': 0.5, 'material': 'sapphire'}]})
    assert em._substrate(doc) == {'thickness_mm': 0.5, 'material': 'sapphire'}
    assert "design.metadata['qudes_substrate'] = {'thickness_mm': 0.5, 'material': 'sapphire'}" in em._script(doc, {}, [])
    assert em._new_design(doc).metadata['qudes_substrate'] == {'thickness_mm': 0.5, 'material': 'sapphire'}
    two = docmod.normalize({**doc, 'stack': [*doc['stack'], {'id': 'chip2', 'size_x': 4, 'size_y': 2, 'thickness': 0.45, 'flipped': True, 'gap': 0.012}]})
    assert em._substrate(two) is None  # a stack's chips: the stack line says it


# --- a route ending in a round socket (route_waypoints.RouterMeanderSocket) ------------------------------------------------

def _socket_doc(**params):
    return doc_of([{'id': 'L1', 'component': 'LaunchpadWirebond', 'x': -1.5, 'y': 0},
                   {'id': 'L2', 'component': 'LaunchpadWirebond', 'x': 1.5, 'y': 0, 'rotation': 180}],
                  [conn('c1', 'L1', 'tie', 'L2', 'tie', kind='route', **params)])


def test_route_options_offer_a_socket_ending():
    params = {p['name']: p for p in em.route_params()}
    assert params['socket']['choices'] == ['none', 'start', 'end', 'both'] and params['socket']['default'] == 'none'
    assert params['socket_radius']['default'] == '50um' and params['socket_fillet']['default'] == '10um'


def test_a_socket_ending_is_a_disc_centered_on_the_pin_with_the_routes_gap_all_round():
    from shapely.geometry import Point, Polygon

    out = em.build(_socket_doc(style='path', socket='end', socket_radius='40um', socket_fillet='10um', anchors=[[0.5, 0], [0.5, 0.4], [1.0, 0.4]]))
    assert out['errors'] == {} and out['connections'][0]['ok'], out['connections']
    pin = port(out, 'L2', 'tie')
    shapes = {s['element']: s for s in out['design']['shapes'] if s['component'] == 'c1_route' and s['element'].startswith('socket')}
    assert set(shapes) == {'socket_end', 'socket_end_gap'} and shapes['socket_end_gap']['subtract']
    metal = Polygon(shapes['socket_end']['polygons'][0][0])
    gap = Polygon(shapes['socket_end_gap']['polygons'][0][0])
    center = Point(pin['x'], pin['y'])
    assert metal.is_valid and gap.is_valid and metal.contains(center)
    # a 40 um disc around the pin: out to 40 um on the side away from the trace, the gap 6 um past it
    far = Point(pin['x'] + 0.040, pin['y'])  # opposite the trace
    assert metal.exterior.distance(far) < 1e-4 and gap.exterior.distance(Point(pin['x'] + 0.046, pin['y'])) < 1e-4
    assert [c['class_name'] for c in out['design']['components'] if c['name'] == 'c1_route'] == ['RouterMeanderSocket']
    assert 'class RouterMeanderSocket(RouteWaypoints)' in out['script'] and 'c1_route = RouterMeanderSocket(design' in out['script']


def test_a_socket_ending_is_only_for_a_path_or_a_meander():
    out = em.build(_socket_doc(style='straight', socket='end'))
    assert 'path or meander' in out['connections'][0]['error']
    out = em.build(_socket_doc(socket='sideways'))
    assert 'Unknown route ending' in out['connections'][0]['error']


def test_a_socket_and_its_trace_are_one_shape_and_a_slanted_pin_keeps_its_slanted_lead():
    from shapely.geometry import Polygon
    from shapely.ops import unary_union

    doc = doc_of([{'id': 'L1', 'component': 'LaunchpadWirebond', 'x': -1.5, 'y': 0.5},
                  {'id': 'P1', 'component': 'PinPoint', 'x': 0.8, 'y': 0.0, 'rotation': 135, 'params': {'width': '10um', 'gap': '6um'}}],
                 [conn('c1', 'L1', 'tie', 'P1', 'pin', kind='route', style='path', socket='end', socket_radius='60um')])
    out = em.build(doc)
    assert out['errors'] == {} and out['connections'][0]['ok'], out['connections']
    route = [s for s in out['design']['shapes'] if s['component'] == 'c1_route']
    for subtract in (False, True):
        merged = unary_union([Polygon(p[0], p[1:]) for s in route if s['subtract'] is subtract for p in s['polygons']])
        assert len(getattr(merged, 'geoms', [merged])) == 1  # the trace stops where the socket takes over
    # the lead out of the pin goes the way the pin points (135 degrees), not squared up to a right angle
    tip = out['connections'][0]['guide'][-1]
    assert (tip[0] - 0.8) == pytest.approx(-(tip[1] - 0.0), abs=1e-6) and tip[1] > 0


def test_a_route_reports_its_length_along_the_middle_of_its_trace():
    out = em.build(_socket_doc(style='meander', total_length='5mm'))
    assert out['connections'][0]['length_mm'] == pytest.approx(5.0, abs=1e-3)  # pin to pin, leads and corners included


def test_the_length_of_a_route_from_a_coupled_line_tee_counts_the_tees_trace():
    out = em.build(doc_of([{'id': 'T1', 'component': 'CoupledLineTee', 'x': 0, 'y': 0},
                           {'id': 'L2', 'component': 'LaunchpadWirebond', 'x': 1.5, 'y': 0.5, 'rotation': 180}],
                          [conn('c1', 'T1', 'second_end', 'L2', 'tie', kind='route', style='path')]))
    c = out['connections'][0]
    assert c['tee_length_mm'] > 0 and c['length_mm'] == pytest.approx(c['route_length_mm'] + c['tee_length_mm'])


ANGLE_DECK = {'version': 2, 'name': 'angles', 'layers': {'MET': '1/0 + 1/2'}, 'rules': {'MET.ANG.1': 'angle(MET) >= 90'},
              'design_map': {'center_on_chip': True, 'chip_edge': '900/0', 'layers': {'1': {'shapes': '1/0', 'ground': '1/2'}}}}


def test_a_socket_leaves_no_sliver_of_ground_with_an_acute_corner():
    """A 30 um socket at a mirrored pin pointing 135 degrees, 10/8 um trace - where the fillet's closing meets the disc all
    but tangent it must not leave a notch a few nm deep in the gap: a ground spike of 71 degrees, which a no-acute-angles rule flags.
    (The route's own unrounded 45 degree corner further on is not the socket's.)"""
    import math

    from backend.services import drc

    doc = doc_of([{'id': 'PP1', 'component': 'PinPoint', 'x': 1.0, 'y': 1.0, 'rotation': 135, 'mirror': True,
                   'params': {'width': '10um', 'gap': '6um'}},
                  {'id': 'L1', 'component': 'LaunchpadWirebond', 'x': -1.5, 'y': 1.6}],
                 [conn('c1', 'PP1', 'pin', 'L1', 'tie', kind='route', style='path', socket='start', socket_radius='30um',
                       socket_fillet='10um', trace_width='10um', trace_gap='8um', start_lead='300um')])
    out = em.build(doc)
    res = drc.check_design(out['design'], ANGLE_DECK)
    near = [m for m in res['markers'] if m['rule'].startswith('MET.ANG')
            and math.hypot((m['bbox'][0] + m['bbox'][2]) / 2 - 1.0, (m['bbox'][1] + m['bbox'][3]) / 2 - 1.0) < 0.06]
    assert near == []


def test_a_design_for_a_foundry_says_so_in_the_metadata_and_no_foundry_says_nothing():
    """A design that names no foundry (or "none") is made for none, so only a real foundry is written into the design's
    metadata."""
    base = {'chip': {'size_x': 1, 'size_y': 1}}
    assert 'qudes_foundry' not in em._new_design(base).metadata
    assert 'qudes_foundry' not in em._new_design({**base, 'foundry': 'none'}).metadata
    assert em._new_design({**base, 'foundry': 'example'}).metadata['qudes_foundry'] == 'example'
