"""Bringing a design script into the Design tab (services/layout/script_import.py), without running real tools.

The import runs the script in its tool's interpreter (script_import_worker.py, faked here), turns what it placed into a
layout document, then builds that document and compares every editable part with what the script drew:

- names become instance ids (``_ident``): non-identifier characters -> '_', a leading digit gets ``c_``, a reserved name
  gets ``_1``, repeats get ``_2``, ``_3``;
- Qiskit Metal (``_metal_doc``): a component whose class is in the library becomes an instance with the options the
  library knows; a route between two editable components becomes a route connection (RouteStraight -> straight,
  RouteMeander -> meander, RoutePathfinder -> pathfinder, RouteMixed / RouteAnchors / RouteFramed -> path with their
  anchors), with its fillet, leads, trace size and, for a meander, its length and spacing;
- gdswell / gdsfactory (``_layout_doc``): an instance of a library cell becomes an instance with the settings the
  library knows - unless it is an array, magnified, or (outside Metal) turned by an angle that is not a multiple of 90;
  geometry drawn in the top cell itself is one more polygons part ('drawn');
- everything else - and every part whose rebuild differs from the script's geometry by more than 0.1 % of its area -
  comes in as an ``imported_polygons`` instance holding the script's exact polygons (micrometers, relative to where it
  is placed); a route that rebuilds but bends differently stays a route and is listed as ``drawn_differently``; a route
  to a component that became polygons becomes polygons too.
"""
from __future__ import annotations

import json
import subprocess
from pathlib import Path

import pytest

from backend.services.layout import script_import as si
from backend.services.layout.script_import import ScriptImportError

SQUARE_UM = [[[0, 0], [100, 0], [100, 100], [0, 100]]]  # one polygon, one ring


def square_mm(x0=0.0, y0=0.0, size=0.1):
    return [[[x0, y0], [x0 + size, y0], [x0 + size, y0 + size], [x0, y0 + size], [x0, y0]]]


# --- names and pieces ----------------------------------------------------------------------------------------------------

def test_names_become_unique_identifiers_clear_of_reserved_words():
    used = set()
    assert si._ident('Q 1', used) == 'Q_1'
    assert si._ident('Q-1', used) == 'Q_1_2'  # the same identifier again
    assert si._ident('3pad', used) == 'c_3pad'
    assert si._ident('design', used) == 'design_1'  # a name the generated scripts use themselves
    assert si._ident('', used) == 'part' and si._ident('***', used, 'route') == 'route'
    assert used == {'Q_1', 'Q_1_2', 'c_3pad', 'design_1', 'part', 'route'}


@pytest.mark.parametrize('text, mm', [('120um', 0.12), ('0.3mm', 0.3), (' 2 mm ', 2.0), ('1e3nm', 0.001), ('1cm', 10.0),
                                       ('0.001m', 1.0), ('5', 5.0), (0.25, 0.25), (3, 3.0)])
def test_metal_lengths_are_read_in_mm(text, mm):
    assert si.manager_parse(text) == pytest.approx(mm)


def test_a_value_that_is_not_a_length_is_refused():
    with pytest.raises(ValueError, match="not a length: 'wide'"):
        si.manager_parse('wide')


def test_the_polygons_part_is_placed_where_the_script_put_it_and_holds_its_geometry_relative_to_that():
    inst = si._polygons_instance('gdsfactory', 'P1', 0.5, -0.25, [{'role': '1/0', 'polygons': [SQUARE_UM]},
                                                                   {'role': '2/1', 'polygons': []}])
    assert inst['component'] == 'imported_polygons' and (inst['x'], inst['y'], inst['rotation'], inst['mirror']) == (0.5, -0.25, 0.0, False)
    shapes = json.loads(inst['params']['shapes'])['shapes']
    assert shapes == [{'role': '1/0', 'polygons': [[[[-500, 250], [-400, 250], [-400, 350], [-500, 350]]]]}]  # empty roles dropped
    assert si._polygons_instance('metal', 'P1', 0, 0, [{'role': '1/0', 'polygons': [SQUARE_UM]}])['component'] == 'ImportedPolygons'
    assert si._polygons_instance('metal', 'P1', 0, 0, [{'role': '1/0', 'polygons': []}]) is None  # nothing to keep


def test_metal_shapes_become_roles_in_micrometers():
    comp = {'shapes': [{'layer': 1, 'subtract': False, 'helper': False, 'polygons': [square_mm()]},
                       {'layer': 2, 'subtract': True, 'helper': False, 'polygons': []},
                       {'layer': 3, 'subtract': True, 'helper': True, 'polygons': []}]}
    parts = si._metal_parts(comp, 1000.0)
    assert [p['role'] for p in parts] == ['1/0', '2/1', 'helper:3/0']
    assert parts[0]['polygons'][0][0][1] == [100.0, 0.0]
    assert si._metal_parts({}, 1000.0) == []
    assert si._layout_parts([{'layer': 15, 'datatype': 1, 'polygons': ['p']}]) == [{'role': '15/1', 'polygons': ['p']}]


# --- Qiskit Metal scripts -----------------------------------------------------------------------------------------------

METAL_LIBRARY = {'TransmonPocket': {'params': [{'name': 'pad_gap'}, {'name': 'connection_pads'}]},
                 'LaunchpadWirebond': {'params': [{'name': 'pad_width'}]}}


def metal_data(*routes):
    comps = [
        {'name': 'Q1', 'class': 'TransmonPocket', 'route': False, 'x': -1.0, 'y': 0.0, 'rotation': 0.0,
         'options': {'pad_gap': '20um', 'pos_x': '-1mm', 'hfss_inductance': '10nH'}, 'shapes': []},
        {'name': 'pad 2', 'class': 'LaunchpadWirebond', 'route': False, 'x': 1.0, 'y': 0.5, 'rotation': 180.0,
         'options': {}, 'shapes': []},
        {'name': 'Spiral', 'class': 'MySpiral', 'route': False, 'x': 0.2, 'y': 0.3, 'rotation': 0.0, 'options': {},
         'shapes': [{'layer': 1, 'subtract': False, 'helper': False, 'polygons': [square_mm(0.2, 0.3)]}]},
    ]
    return {'units': 'mm', 'chip': {'size_x': 6.0, 'size_y': 4.0}, 'components': comps + list(routes)}


def route(name, cls, start='Q1', end='pad 2', **options):
    return {'name': name, 'class': cls, 'route': True, 'options': options, 'shapes': [],
            'start': {'component': start, 'pin': 'a'}, 'end': {'component': end, 'pin': 'tie'}}


def test_metal_components_from_the_library_become_instances_with_the_options_it_knows():
    doc, extra = si._metal_doc(metal_data(), METAL_LIBRARY, 'imported')
    assert doc['tool'] == 'metal' and doc['name'] == 'imported' and doc['chip'] == {'size_x': 6.0, 'size_y': 4.0}
    assert doc['instances'] == [
        {'id': 'Q1', 'component': 'TransmonPocket', 'params': {'pad_gap': '20um'}, 'x': -1.0, 'y': 0.0, 'rotation': 0.0, 'mirror': False},
        {'id': 'pad_2', 'component': 'LaunchpadWirebond', 'params': {}, 'x': 1.0, 'y': 0.5, 'rotation': 180.0, 'mirror': False}]
    assert extra['fallback'] == {'Spiral': 'MySpiral is not in the library'}
    assert extra['poses']['Spiral'] == (0.2, 0.3)
    assert extra['parts']['Spiral'][0]['polygons'][0][0][0] == [200.0, 300.0]  # micrometers


def test_metal_routes_become_route_connections_with_their_settings():
    data = metal_data(
        route('bus', 'RouteMeander', fillet='50um', total_length='6mm', meander={'spacing': '150um', 'asymmetry': '10um'},
              lead={'start_straight': '100um', 'end_straight': '0um'}, trace_width='15um'),
    )
    doc, _extra = si._metal_doc(data, METAL_LIBRARY, 'x')
    [c] = doc['connections']
    assert c == {'id': 'bus', 'kind': 'route', 'a': {'instance': 'Q1', 'port': 'a'}, 'b': {'instance': 'pad_2', 'port': 'tie'},
                 'params': {'style': 'meander', 'fillet': '50um', 'start_lead': '100um', 'end_lead': '0um', 'trace_width': '15um',
                            'total_length': '6mm', 'meander_spacing': '150um', 'meander_asymmetry': '10um'}}


@pytest.mark.parametrize('cls, style', [('RouteStraight', 'straight'), ('RoutePathfinder', 'pathfinder'), ('RouteMixed', 'path'),
                                        ('RouteAnchors', 'path'), ('RouteFramed', 'path')])
def test_each_metal_route_class_has_its_style(cls, style):
    doc, _ = si._metal_doc(metal_data(route('r', cls)), METAL_LIBRARY, 'x')
    assert doc['connections'][0]['params'] == {'style': style, 'fillet': '40um'}  # Metal's default fillet when none is set


def test_a_path_route_keeps_its_anchors_in_mm():
    anchors = {'0': ['0.5mm', '200um'], '1': [0.7, 0.1]}  # Metal keeps anchors as an ordered dict
    doc, _ = si._metal_doc(metal_data(route('r', 'RouteAnchors', anchors=anchors)), METAL_LIBRARY, 'x')
    assert doc['connections'][0]['params']['anchors'] == [[0.5, 0.2], [0.7, 0.1]]
    doc, _ = si._metal_doc(metal_data(route('r', 'RouteMixed', anchors=[[1, 2]])), METAL_LIBRARY, 'x')
    assert doc['connections'][0]['params']['anchors'] == [[1.0, 2.0]]


def test_routes_that_cannot_be_connections_become_polygons():
    data = metal_data(route('odd', 'RouteSpiral'), route('to_spiral', 'RouteStraight', end='Spiral'))
    doc, extra = si._metal_doc(data, METAL_LIBRARY, 'x')
    assert doc['connections'] == []
    assert extra['fallback']['odd'] == 'RouteSpiral routes are not in the Design tab'
    assert extra['fallback']['to_spiral'] == 'it joins a component that came in as polygons'


def test_metal_parts_are_in_micrometers_whatever_the_designs_units():
    data = metal_data()
    data['units'] = 'um'
    _doc, extra = si._metal_doc(data, METAL_LIBRARY, 'x')
    assert extra['parts']['Spiral'][0]['polygons'][0][0][0] == [0.2, 0.3]
    data.pop('chip')
    doc, _ = si._metal_doc(data, METAL_LIBRARY, 'x')
    assert doc['chip'] == {'size_x': 5.0, 'size_y': 3.0}  # no chip in the script: the default


# --- gdswell / gdsfactory scripts --------------------------------------------------------------------------------------

LAYOUT_LIBRARY = {'straight': {'params': [{'name': 'length'}]}, 'pad': {'params': []}}


def layout_comp(name, function, **kw):
    base = {'name': name, 'function': function, 'cell': f'{function}_cell', 'params': {}, 'x': 0.0, 'y': 0.0, 'rotation': 0.0,
            'mirror': False, 'array': False, 'magnification': 1.0, 'polygons': [{'layer': 1, 'datatype': 0, 'polygons': [SQUARE_UM]}]}
    return {**base, **kw}


def test_layout_instances_of_library_cells_become_instances_and_the_rest_polygons():
    data = {'chip': None, 'components': [
        layout_comp('straight_1', 'straight', params={'length': 300.0, 'cross_section': 'xs_x'}, x=0.1, rotation=90.0000001, mirror=True),
        layout_comp('straight_2', 'straight', array=True),
        layout_comp('straight_3', 'straight', magnification=2.0),
        layout_comp('straight_4', 'straight', rotation=45.0),
        layout_comp('thing_1', None, cell='Unnamed_7'),
        layout_comp('ring_1', 'ring'),
    ], 'loose': [{'layer': 1, 'datatype': 0, 'polygons': [SQUARE_UM]}]}
    doc, extra = si._layout_doc(data, LAYOUT_LIBRARY, 'chip', 'gdsfactory')
    assert doc['tool'] == 'gdsfactory' and doc['chip'] == {'size_x': 5.0, 'size_y': 3.0} and doc['connections'] == []
    assert doc['instances'] == [{'id': 'straight_1', 'component': 'straight', 'params': {'length': 300.0}, 'x': 0.1, 'y': 0.0,
                                 'rotation': 90, 'mirror': True}]  # a setting the library has no field for is left out
    assert extra['fallback'] == {
        'straight_2': 'it is an array of copies', 'straight_3': 'it is magnified',
        'straight_4': 'it is turned by an angle that is not a multiple of 90 degrees',
        'thing_1': 'Unnamed_7 is not in the library', 'ring_1': 'ring is not in the library',
        'drawn': 'drawn in the top cell itself'}
    assert extra['parts']['drawn'] == [{'role': '1/0', 'polygons': [SQUARE_UM]}] and extra['poses']['drawn'] == (0.0, 0.0)


def test_nothing_drawn_in_the_top_cell_adds_no_drawn_part():
    data = {'components': [], 'loose': [{'layer': 1, 'datatype': 0, 'polygons': []}], 'chip': {'size_x': 2, 'size_y': 2}}
    doc, extra = si._layout_doc(data, LAYOUT_LIBRARY, 'chip', 'gdswell')
    assert extra['fallback'] == {} and doc['chip'] == {'size_x': 2, 'size_y': 2}


# --- checking the rebuild ------------------------------------------------------------------------------------------------

def test_the_mismatch_is_the_relative_area_of_the_difference():
    assert si._area_mismatch([square_mm()], [square_mm()]) == 0.0
    assert si._area_mismatch([square_mm(size=0.1)], [square_mm(size=0.2)]) == pytest.approx(0.75)
    assert si._area_mismatch([], [square_mm()]) == 1.0
    assert si._area_mismatch([[[[0, 0], [1, 1]]], []], []) == 0.0  # too few points, or nothing at all: no area


def built(shapes, errors=None, connections=()):
    return {'design': {'shapes': shapes}, 'errors': errors or {}, 'connections': list(connections)}


def test_parts_that_rebuild_differently_or_fail_are_reported_and_routes_that_bend_differently_kept(monkeypatch):
    doc = {'tool': 'gdsfactory', 'instances': [{'id': 'A'}, {'id': 'B'}, {'id': 'C'}, {'id': 'D'}],
           'connections': [{'id': 'r1'}, {'id': 'r2'}]}
    um = lambda poly: [[[x * 1000, y * 1000] for x, y in ring] for ring in poly]  # noqa: E731
    extra = {'parts': {
        'A': [{'role': '1/0', 'polygons': [um(square_mm())]}],
        'B': [{'role': '1/0', 'polygons': [um(square_mm())]}, {'role': 'helper:9/0', 'polygons': [um(square_mm(5, 5))]}],
        'C': [{'role': '1/0', 'polygons': [um(square_mm())]}],
        'r1': [{'role': '1/0', 'polygons': [um(square_mm())]}],
    }}
    shapes = [{'component': 'A', 'polygons': [square_mm()]},
              {'component': 'B', 'polygons': [square_mm(size=0.2)]},
              {'component': 'B', 'helper': True, 'polygons': [square_mm(size=0.1)]},
              {'component': 'r1', 'polygons': [square_mm(1, 1)]}]
    monkeypatch.setattr(si.manager, 'build', lambda d: built(shapes, errors={'C': 'KeyError: x'},
                                                              connections=[{'id': 'r2', 'ok': False, 'error': 'no pin'}, {'id': 'r1'}]))
    differently: set = set()
    bad = si._check(doc, extra, differently)
    assert bad == {'B': 'the library draws it differently from the script', 'C': 'it could not be built: KeyError: x',
                   'r2': 'the route could not be built: no pin'}
    assert differently == {'r1'}  # A matches; D has no script geometry to compare with


# --- the whole import, with the worker and the engines faked ---------------------------------------------------------------

@pytest.fixture
def fake_import(tmp_path, monkeypatch):
    script = tmp_path / '2 my chip.py'
    script.write_text('# a script\n', encoding='utf-8')

    def install(tool, data, library, build):
        monkeypatch.setattr(si.script_kind, 'tool_of', lambda path: tool)
        monkeypatch.setattr(si, '_run_worker', lambda t, s: {'ok': True, **data})
        monkeypatch.setattr(si.manager, 'library', lambda t: [{'name': k, **v} for k, v in library.items()])
        monkeypatch.setattr(si.manager, 'build', build)
        return script

    return install


def test_an_import_keeps_what_rebuilds_and_turns_the_rest_into_polygons(fake_import):
    data = metal_data(route('bus', 'RouteStraight'))
    data['warning'] = 'MetalGUI is not shown'

    def build(doc):
        return built([], errors={'Q1': 'ValueError: bad pad'})  # Q1 does not rebuild

    script = fake_import('metal', data, METAL_LIBRARY, build)
    out = si.import_script(str(script))
    doc, report = out['doc'], out['report']
    assert doc['name'] == 'd_2_my_chip'  # from the file name, made an identifier
    assert report['tool'] == 'metal' and report['script'] == str(script) and report['warning'] == 'MetalGUI is not shown'
    assert report['editable'] == ['pad_2'] and report['routes'] == []
    assert {p['id']: p['why'] for p in report['polygons']} == {
        'Spiral': 'MySpiral is not in the library', 'Q1': 'it could not be built: ValueError: bad pad',
        'bus': 'it joins a component that came in as polygons'}
    spiral = next(i for i in doc['instances'] if i['id'] == 'Spiral')
    assert spiral['component'] == 'ImportedPolygons' and (spiral['x'], spiral['y']) == (0.2, 0.3)
    assert not any(i['id'] == 'Q1' for i in doc['instances'])  # Q1 drew nothing the script exported: no polygons to keep


def test_an_import_whose_parts_all_rebuild_is_fully_editable(fake_import):
    data = {'chip': {'size_x': 3, 'size_y': 3}, 'loose': [],
            'components': [layout_comp('pad_1', 'pad', x=0.0, y=0.0, polygons=[{'layer': 1, 'datatype': 0, 'polygons': [SQUARE_UM]}])]}
    script = fake_import('gdswell', data, LAYOUT_LIBRARY, lambda doc: built([{'component': 'pad_1', 'polygons': [square_mm()]}]))
    out = si.import_script(str(script))
    assert out['report']['editable'] == ['pad_1'] and out['report']['polygons'] == [] and out['report']['drawn_differently'] == []
    assert out['doc']['tool'] == 'gdswell' and out['doc']['instances'][0]['component'] == 'pad'


def test_only_existing_python_files_can_be_imported(tmp_path):
    (tmp_path / 'notes.txt').write_text('x', encoding='utf-8')
    for bad in (tmp_path / 'notes.txt', tmp_path / 'missing.py'):
        with pytest.raises(ScriptImportError, match='Not a Python script'):
            si.import_script(str(bad))


# --- running the worker ----------------------------------------------------------------------------------------------------

def test_the_worker_runs_in_the_tools_interpreter_from_the_scripts_folder(tmp_path, monkeypatch):
    script = tmp_path / 'chip.py'
    script.write_text('', encoding='utf-8')
    seen = {}

    def run(cmd, capture_output, text, timeout, cwd, env):
        seen.update(cmd=cmd, cwd=cwd, timeout=timeout, env=env)
        Path(cmd[4]).write_text(json.dumps({'ok': True, 'components': []}), encoding='utf-8')
        return subprocess.CompletedProcess(cmd, 0, '', '')

    monkeypatch.setattr(si.script_kind, 'interpreter_for', lambda kind: ('/layout/python', None))
    monkeypatch.setattr(si.subprocess, 'run', run)
    assert si._run_worker('gdswell', script) == {'ok': True, 'components': []}
    assert seen['cmd'][:4] == ['/layout/python', str(si.WORKER), 'gdswell', str(script)]
    assert seen['cwd'] == str(tmp_path) and seen['timeout'] == si.TIMEOUT_S
    assert 'QUDES_TOKEN' not in seen['env']


def test_worker_failures_are_import_errors_with_the_reason(tmp_path, monkeypatch):
    script = tmp_path / 'chip.py'
    script.write_text('', encoding='utf-8')
    monkeypatch.setattr(si.script_kind, 'interpreter_for', lambda kind: (None, 'the layout environment is not set up'))
    with pytest.raises(ScriptImportError, match='not set up'):
        si._run_worker('gdsfactory', script)

    monkeypatch.setattr(si.script_kind, 'interpreter_for', lambda kind: ('py', None))

    def timeout(cmd, **kw):
        raise subprocess.TimeoutExpired(cmd, kw['timeout'])

    monkeypatch.setattr(si.subprocess, 'run', timeout)
    with pytest.raises(ScriptImportError, match='more than 10 minutes'):
        si._run_worker('metal', script)

    monkeypatch.setattr(si.subprocess, 'run', lambda cmd, **kw: subprocess.CompletedProcess(cmd, 1, '', 'Traceback: boom'))
    with pytest.raises(ScriptImportError, match='The script could not be run: Traceback: boom'):
        si._run_worker('metal', script)

    def not_ok(cmd, **kw):
        Path(cmd[4]).write_text(json.dumps({'ok': False, 'error': 'NameError: x'}), encoding='utf-8')
        return subprocess.CompletedProcess(cmd, 0, '', '')

    monkeypatch.setattr(si.subprocess, 'run', not_ok)
    with pytest.raises(ScriptImportError, match='NameError: x'):
        si._run_worker('metal', script)

    def no_reason(cmd, **kw):
        Path(cmd[4]).write_text(json.dumps({'ok': False}), encoding='utf-8')
        return subprocess.CompletedProcess(cmd, 0, '', '')

    monkeypatch.setattr(si.subprocess, 'run', no_reason)
    with pytest.raises(ScriptImportError, match='The script did not give a design'):
        si._run_worker('metal', script)


def test_a_metal_components_position_is_given_in_mm_whatever_the_designs_unit():
    from types import SimpleNamespace

    from backend.services import script_import_worker as worker

    class Component:
        options = {'pos_x': '2500', 'pos_y': '-1000', 'orientation': '90'}

    design = SimpleNamespace(parse_value=float)  # Qiskit Metal answers in the design's own unit (here um)
    entry = worker._metal_component(design, 'Q1', Component(), {}, type('Route', (), {}), to_mm=1e-3)
    assert (entry['x'], entry['y'], entry['rotation']) == (pytest.approx(2.5), pytest.approx(-1.0), 90)


def test_a_devicelayout_script_is_refused_before_anything_runs(fake_import):
    def build(doc):
        raise AssertionError('nothing is built')

    script = fake_import('devicelayout', {}, {}, build)
    with pytest.raises(si.ScriptImportError, match='open the saved design instead'):
        si.import_script(str(script))
