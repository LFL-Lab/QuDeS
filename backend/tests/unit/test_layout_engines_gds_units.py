"""The gdswell and gdsfactory engines of the Design tab (services/layout/engine_gdswell.py, engine_gdsfactory.py): the
parts that do not need the tools themselves.

The engines run in the layout environment (tools/layout_env, numpy 2), where the integration tests drive them through the
engine host. What is specified here runs anywhere:

- the route options each tool offers and how the UI's values become the router's arguments
  (gdswell ``route_manhattan``: radius, default 100 um, and a start straight; gdsfactory ``route_single``: qpdk's 'cpw'
  cross-section, circular bends, the cross-section's minimum radius unless one is given, straights at both ends,
  width mismatches allowed);
- how a placed reference reports its pose (mm, degrees, mirror) and its ports;
- the generated script: free instances placed at their origin (um) / rotation / mirror, snapped ones placed by their
  connection (gdswell ``add_ref_connected``, gdsfactory ``ref.connect``), routes, the cells table (qpdk's for
  gdsfactory, the source of gdswell_cells.py for gdswell, plus the GDS import's ``imported_polygons`` source and the custom cells' imports when the design uses them),
  ``QUDES_NAMES`` / ``QUDES_CHIP`` / ``QUDES_ETCH_BIAS`` for the Simulate tab. The scripts are run here against stand-ins
  for gdswell / gdsfactory to check what they do, call by call.
"""
from __future__ import annotations

import sys
import types

import klayout.db as kdb
import pytest

from backend.services.layout import engine_gdsfactory as gf_engine
from backend.services.layout import engine_gdswell as gw_engine
from backend.services.layout import gdswell_cells, imported_polygons, sketch_cells


def conn(cid, a, pa, b, pb, kind='snap', **params):
    return {'id': cid, 'a': {'instance': a, 'port': pa}, 'b': {'instance': b, 'port': pb}, 'kind': kind, 'params': params}


def doc_of(tool, **extra):
    base = {'tool': tool, 'name': 'demo', 'chip': {'size_x': 4, 'size_y': 3},
            'instances': [{'id': 'L1', 'component': 'launcher', 'x': -1.5, 'y': 0.25},
                          {'id': 'S1', 'component': 'straight', 'params': {'length': 400.0}},
                          {'id': 'S2', 'component': 'straight', 'params': {'length': 300.0}, 'x': 0.5, 'y': 0.6, 'rotation': 90,
                           'mirror': True}],
            'connections': [conn('c1', 'L1', 'o1', 'S1', 'o1', mirror=True), conn('c2', 'S1', 'o2', 'S2', 'o1', 'route', radius=50)]}
    base.update(extra)
    return base


@pytest.fixture
def no_tools(monkeypatch):
    """The engines' cell tables without the PDKs: an empty table and no custom cells."""
    for engine in (gw_engine, gf_engine):
        monkeypatch.setattr(engine, '_cells', lambda e=engine: e._custom.clear() or {})


# --- status and route options -----------------------------------------------------------------------------------------------

def test_without_the_tools_installed_the_engines_say_why():
    if 'gdswell' in sys.modules or 'gdsfactory' in sys.modules:
        pytest.skip('the tools are importable here')
    gw = gw_engine.status()
    assert gw['available'] is False and gw['version'] is None and gw['note'].startswith('gdswell not importable:')
    gf = gf_engine.status()
    assert gf['available'] is False and gf['note'].startswith('gdsfactory / qpdk not importable:')


def test_gdswell_routes_take_a_bend_radius_and_a_start_straight():
    assert [p['name'] for p in gw_engine.route_params()] == ['radius', 'start_straight_length']
    assert gw_engine.route_params()[0]['default'] == 100.0
    assert gw_engine._route_args(None) == {'radius': 100.0, 'start_straight_length': 0.0}
    assert gw_engine._route_args({'radius': '', 'start_straight_length': None}) == {'radius': 100.0, 'start_straight_length': 0.0}
    assert gw_engine._route_args({'radius': '25', 'start_straight_length': 10}) == {'radius': 25.0, 'start_straight_length': 10.0}


def test_gdsfactory_routes_use_qpdks_cpw_and_the_minimum_radius_unless_one_is_given():
    assert [p['name'] for p in gf_engine.route_params()] == ['radius', 'start_straight_length', 'end_straight_length']
    assert gf_engine.route_params()[0]['default'] is None
    assert gf_engine._route_kwargs({}) == {'cross_section': 'cpw', 'bend': 'bend_circular', 'start_straight_length': 0.0,
                                           'end_straight_length': 0.0, 'allow_width_mismatch': True}
    out = gf_engine._route_kwargs({'radius': '80', 'end_straight_length': '5', 'cross_section': 'cpw_narrow', 'bend': '',
                                   'allow_width_mismatch': False, 'start_straight_length': None})
    assert out == {'cross_section': 'cpw_narrow', 'bend': 'bend_circular', 'start_straight_length': 0.0, 'end_straight_length': 5.0,
                   'allow_width_mismatch': False, 'radius': 80.0}  # blank / None values keep the defaults


# --- poses and ports of placed references ------------------------------------------------------------------------------------

def test_a_gdswell_reference_reports_its_pose_in_mm_whether_it_turns_by_quarters_or_degrees():
    quarter = types.SimpleNamespace(dtrans=kdb.DTrans(1, True, 1500, -250))
    assert gw_engine._pose(quarter) == {'x': 1.5, 'y': -0.25, 'rotation': 90.0, 'mirror': True}
    any_angle = types.SimpleNamespace(dtrans=kdb.DCplxTrans(1.0, -45.0, False, 0, 2000))
    assert gw_engine._pose(any_angle) == {'x': 0.0, 'y': 2.0, 'rotation': 315.0, 'mirror': False}


def test_a_gdsfactory_reference_reports_its_pose_and_ports():
    ref = types.SimpleNamespace(
        dcplx_trans=kdb.DCplxTrans(1.0, 270.0, False, -500, 100),
        ports=[types.SimpleNamespace(name='o1', dcenter=(-500.0, 100.0), orientation=-90.0, dwidth=10.0)])
    assert gf_engine._pose(ref) == {'x': -0.5, 'y': 0.1, 'rotation': 270.0, 'mirror': False}
    assert gf_engine._ports_of(ref) == [{'name': 'o1', 'x': -0.5, 'y': 0.1, 'angle': 270.0, 'width': 0.01}]


def test_a_gdswell_port_width_is_the_center_conductor_of_its_cross_section():
    section = lambda dt, w: types.SimpleNamespace(offset=0.0, width=w, layer=types.SimpleNamespace(as_tuple=lambda: (1, dt)))  # noqa: E731
    xs = types.SimpleNamespace(layer_sections=[section(0, 10.0), section(1, 22.0)])
    port = types.SimpleNamespace(name='o2', position=(400.0, 0.0), angle=0, cross_section=xs)
    ref = {'o2': port}
    assert gw_engine._ports_of(types.SimpleNamespace(values=ref.values)) == [
        {'name': 'o2', 'x': 0.4, 'y': 0.0, 'angle': 0.0, 'width': 0.01}]


# --- the generated scripts -------------------------------------------------------------------------------------------------

class Recorder:
    """A stand-in for a layout library: every call is written down, references hand out their ports by name."""

    def __init__(self):
        self.log = []

    def ref(self, label):
        rec = self

        class Ref:
            name = f'inst_{label}'

            def get(self, port):
                return f'{label}.{port}'

            @property
            def ports(self):
                return {p: f'{label}.{p}' for p in ('o1', 'o2')}

            def connect(self, port, other, **kw):
                rec.log.append(('connect', label, port, other, kw))

        return Ref()


def run_gdswell_script(source, monkeypatch):
    rec = Recorder()
    counter = iter(range(100))

    class Cell:
        def __init__(self):
            self.instances = []

        def add_ref(self, cell, **kw):
            rec.log.append(('add_ref', cell, kw))
            return rec.ref(cell)

        def add_ref_connected(self, cell, port, parent_port, **kw):
            rec.log.append(('add_ref_connected', cell, port, parent_port, kw))
            return rec.ref(cell)

    def route_manhattan(design, p1, p2, **kw):
        rec.log.append(('route', p1, p2, kw))
        return rec.ref(f'route{next(counter)}')

    gw = types.ModuleType('gdswell')
    gw.Cell, gw.route_manhattan = Cell, route_manhattan
    monkeypatch.setitem(sys.modules, 'gdswell', gw)
    # The script's own copy of the cell library is swapped for stand-in cells that show how they were called.
    source = source.replace(gdswell_cells.source().strip(), '')
    ns: dict = {'CELLS': {'launcher': lambda **kw: f'launcher{kw}', 'straight': lambda **kw: f'straight{kw}'}}
    exec(compile(source, 'design.py', 'exec'), ns)
    return ns, rec.log


def test_the_gdswell_script_places_snaps_and_routes_like_the_engine(no_tools, monkeypatch):
    source = gw_engine.script(doc_of('gdswell', etch_bias=0.2))
    assert source.splitlines()[:5] == ['# qudes: gdswell', '"""demo - generated by the QuDeS Design tab (gdswell)."""',
                                       'import gdswell as gw', '',
                                       "# The Design tab's cell library, built from gdswell's own components"]
    assert gdswell_cells.source().strip() in source
    assert 'cells = CELLS' in source
    ns, log = run_gdswell_script(source, monkeypatch)
    assert log[0] == ('add_ref', 'launcher{}', {'origin': (-1500, 250), 'rotation': 0, 'mirror': False})
    assert log[1] == ('add_ref', "straight{'length': 300.0}", {'origin': (500, 600), 'rotation': 90, 'mirror': True})
    assert log[2] == ('add_ref_connected', "straight{'length': 400.0}", 'o1', 'launcher{}.o1',
                      {'ignore_xs_mismatch': True, 'mirror': True})  # S1 is placed by c1
    assert log[3] == ('route', "straight{'length': 400.0}.o2", "straight{'length': 300.0}.o1",
                      {'radius': 50.0, 'start_straight_length': 0.0})
    assert len(log) == 4
    assert ns['QUDES_NAMES'] == {"inst_launcher{}": 'L1', "inst_straight{'length': 400.0}": 'S1',
                                 "inst_straight{'length': 300.0}": 'S2', 'inst_route0': 'c2_route'}
    assert ns['QUDES_CHIP'] == {'size_x': 4, 'size_y': 3} and ns['QUDES_ETCH_BIAS'] == 0.2


def test_a_gdswell_script_without_connections_or_bias_has_none_of_their_lines(no_tools):
    source = gw_engine.script({'tool': 'gdswell', 'instances': [{'id': 'P1', 'component': 'pad'}]})
    assert 'Snap connections' not in source and 'Routes' not in source and 'QUDES_ETCH_BIAS' not in source
    assert "QUDES_NAMES = {P1.name: 'P1'}" in source
    compile(source, 'x.py', 'exec')


def run_gdsfactory_script(source, monkeypatch):
    rec = Recorder()

    class Component:
        def __init__(self, name):
            rec.log.append(('Component', name))
            self.insts = []

        def add_ref(self, cell, name):
            rec.log.append(('add_ref', cell, name))
            ref = rec.ref(name)
            self.insts.append(ref)
            return ref

    class Routing:
        @staticmethod
        def route_single(design, p1, p2, **kw):
            rec.log.append(('route', p1, p2, kw))
            piece = rec.ref('bend')
            piece.name = 'bend_1'
            design.insts.append(piece)

    gf = types.ModuleType('gdsfactory')
    gf.Component, gf.routing = Component, Routing
    qpdk = types.ModuleType('qpdk')
    qpdk.PDK = types.SimpleNamespace(cells={'launcher': lambda **kw: 'launcher', 'straight': lambda **kw: f"straight{kw['length']:g}"},
                                     activate=lambda: rec.log.append(('activate',)))
    monkeypatch.setitem(sys.modules, 'gdsfactory', gf)
    monkeypatch.setitem(sys.modules, 'qpdk', qpdk)
    ns: dict = {}
    exec(compile(source, 'design.py', 'exec'), ns)
    return ns, rec.log


def test_the_gdsfactory_script_places_snaps_and_routes_like_the_engine(no_tools, monkeypatch):
    source = gf_engine.script(doc_of('gdsfactory'))
    assert source.startswith('# qudes: gdsfactory\n"""demo - generated by the QuDeS Design tab (gdsfactory + qpdk)."""\n')
    ns, log = run_gdsfactory_script(source, monkeypatch)
    assert log[:5] == [('activate',), ('Component', 'demo'), ('add_ref', 'launcher', 'L1'), ('add_ref', 'straight400', 'S1'),
                       ('add_ref', 'straight300', 'S2')]
    assert ('connect', 'S1', 'o1', 'L1.o1', {'allow_width_mismatch': True, 'mirror': True}) in log
    route = next(e for e in log if e[0] == 'route')
    assert route[1:3] == ('S1.o2', 'S2.o1') and route[3]['radius'] == 50.0 and route[3]['cross_section'] == 'cpw'
    assert ns['QUDES_NAMES'] == {'bend_1': 'c2_route'}  # the router's pieces are named after the connection
    # free instances get their transformation; the snapped one does not (the connection places it)
    assert ns['L1'] is not None and 'L1.dcplx_trans = kdb.DCplxTrans(1.0, 0, False, -1500, 250)' in source
    assert 'S2.dcplx_trans = kdb.DCplxTrans(1.0, 90, True, 500, 600)' in source
    assert 'S1.dcplx_trans' not in source
    assert ns['QUDES_CHIP'] == {'size_x': 4, 'size_y': 3} and 'QUDES_ETCH_BIAS' not in ns


def test_a_design_using_imported_polygons_carries_its_source_and_custom_cells_their_imports(monkeypatch, tmp_path):
    custom_file = tmp_path / 'my_cells.py'
    for engine in (gw_engine, gf_engine):
        monkeypatch.setattr(engine, '_cells', lambda e=engine: (e._custom.clear(), e._custom.update({'my_pad': object()})))
    monkeypatch.setattr(sketch_cells, 'file_of', lambda tool, name: custom_file if name == 'my_pad' else None)
    doc = {'instances': [{'id': 'P1', 'component': 'imported_polygons', 'params': {'shapes': '{}'}},
                         {'id': 'P2', 'component': 'my_pad'}]}
    for tool, engine, table in (('gdswell', gw_engine, 'CELLS'), ('gdsfactory', gf_engine, 'PDK.cells')):
        source = engine.script({**doc, 'tool': tool})
        assert imported_polygons.source(tool).strip() in source
        assert f'sys.path.insert(0, {str(tmp_path)!r})' in source and 'from my_cells import my_pad' in source
        assert f"cells = {{**{{**{table}, 'imported_polygons': imported_polygons}}, 'my_pad': my_pad}}" in source
        compile(source, f'{tool}.py', 'exec')


# --- imported_polygons: the GDS import's fallback component ---------------------------------------------------------------

def test_imported_polygons_has_one_text_parameter_and_a_source_per_tool():
    assert imported_polygons.entry() == {'name': 'imported_polygons', 'category': 'Imported', 'doc': imported_polygons.DOC,
                                         'params': [{'name': 'shapes', 'type': 'string', 'default': '{}'}]}
    assert imported_polygons.entry('ImportedPolygons')['name'] == 'ImportedPolygons'
    assert '@gw.cell' in imported_polygons.source('gdswell') and '@gf.cell' in imported_polygons.source('gdsfactory')
    assert imported_polygons.source('anything else') == imported_polygons.GDSFACTORY_SOURCE
    for tool in ('gdswell', 'gdsfactory'):
        compile(imported_polygons.source(tool), tool, 'exec')


def test_imported_polygons_roles_are_parsed_into_layer_and_datatype():
    text = '{"shapes": [{"role": "2/1", "polygons": [[[[0, 0], [1, 0], [1, 1]]]]}, {"role": "helper:63/3"}, {"role": "4"}]}'
    assert imported_polygons.parse(text) == [{'layer': 2, 'datatype': 1, 'polygons': [[[[0, 0], [1, 0], [1, 1]]]]},
                                             {'layer': 63, 'datatype': 3, 'polygons': []},
                                             {'layer': 4, 'datatype': 0, 'polygons': []}]
    assert imported_polygons.parse('') == []
