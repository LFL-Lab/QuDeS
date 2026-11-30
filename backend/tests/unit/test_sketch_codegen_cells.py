"""The gdsfactory / gdswell cell a Component Builder definition is saved as (services/sketch/codegen_cells.py).

codegen_cells.generate(definition, tool) returns the source of one self-contained Python module: a cell function named
after the component in snake case (MyLaunchpad -> my_launchpad) whose keyword arguments are the
exposed parameters (floats in micrometers; a whole plain number - a count - is an int), one argument per side for a
parameter an attachment's sides each have their own value of, a ``<option>: str`` per attachment naming the sides it is
on, and ``layer`` (1). Every formula becomes an assignment in dependency order and the shapes go on the app's layer
roles: metal -> (layer, 0), gap -> (layer, 1), helper -> (90, 0). Booleans are worked out with KLayout regions. Pins
become ports: gdsfactory electrical ports on (layer, 0) with their angle modulo 360; gdswell ports with the
coplanar-waveguide cross-section the module defines itself (``_cpw``), the angle rounded to a quarter turn. The module ends with QUDES_CELLS (the cell for
the Design tab) and, with attachments, QUDES_CHOICES (the sides each option can name).

gdsfactory and gdswell live in the separate layout environment, so these tests run the generated code against small
stand-ins for them that record the polygons and ports a cell makes (klayout.db is real), and compare what the cell
draws with what the builder evaluated (model.evaluate) - the two must agree.
"""
import types

import klayout.db as kdb
import pytest

from backend.services.sketch import codegen_cells, codegen_metal, model
from backend.tests import sketch_cases as cases


class _Shapes(list):
    def insert(self, poly):
        self.append(poly)


class _GfComponent:
    def __init__(self):
        self.layers, self.ports = {}, []
        self.kcl = types.SimpleNamespace(layout=types.SimpleNamespace(layer=lambda layer, datatype: (layer, datatype)))

    def shapes(self, key):
        return self.layers.setdefault(key, _Shapes())

    def add_port(self, **kw):
        self.ports.append(kw)


class _GwCell:
    def __init__(self):
        self.layers, self.ports = {}, []
        self.kdb = types.SimpleNamespace(shapes=lambda key: self.layers.setdefault(key, _Shapes()))

    def layer(self, key):
        return key

    def add_port(self, port):
        self.ports.append(port)


@pytest.fixture(autouse=True)
def fake_tools(monkeypatch):
    gf = types.ModuleType('gdsfactory')
    gf.cell, gf.Component = (lambda f: f), _GfComponent
    gw = types.ModuleType('gdswell')
    gw.cell, gw.Cell, gw.Layer = (lambda f: f), _GwCell, (lambda layer, datatype: (layer, datatype))
    gw.Port = lambda name, at, angle, xs: {'name': name, 'at': at, 'angle': angle, 'xs': xs}
    gw.LayerSection = lambda name, layer, width, offset=0.0: (name, layer, width, offset)
    gw.CrossSection = lambda sections: sections
    for name, mod in (('gdsfactory', gf), ('gdswell', gw)):
        monkeypatch.setitem(__import__('sys').modules, name, mod)


def load(defn, tool='gdsfactory'):
    """(cell function, module namespace) of the generated source."""
    ns = {}
    exec(compile(codegen_cells.generate(defn, tool), f'{defn["name"]}.py', 'exec'), ns)
    return ns[ns['QUDES_CELLS'][0]], ns


def region(polys):
    r = kdb.Region()
    for p in polys:
        r.insert(p.to_itype(0.001))
    return r.merged()


def dpoly(points):
    return kdb.DPolygon([kdb.DPoint(x, y) for x, y in points])


def same(a: kdb.Region, b: kdb.Region, nm2=20.0):
    """Equal up to rounding on the 1 nm grid (an XOR of at most a few square nanometers per edge)."""
    return (a ^ b).area() <= nm2 * max(1, a.count())


def expected_by_layer(defn, layer=1):
    """What the builder evaluated, as {(layer, datatype): [polygon]} (no booleans or attachments)."""
    ev = model.evaluate(model.normalize(defn))
    keys = {'metal': (layer, 0), 'gap': (layer, 1), 'helper': (90, 0)}
    out = {}
    by_id = {s['id']: s for s in ev['shapes']}
    for s in ev['shapes']:
        key = keys[s['layer']]
        if s['kind'] == 'path':
            out.setdefault(key, []).append(kdb.DPath([kdb.DPoint(x, y) for x, y in s['outline']], s['width']).polygon())
        elif s['kind'] == 'repeat':
            src = by_id[s['of']]['polygon']
            out.setdefault(key, []).extend(dpoly([(x + dx, y + dy) for x, y in src]) for dx, dy in s['offsets'])
        else:
            out.setdefault(key, []).append(dpoly(s['polygon']))
    return out


# --- the drawing ----------------------------------------------------------------------------------------------------

@pytest.mark.parametrize('case', ['rounded_rect', 'circle_and_path', 'constrained', 'formulas', 'interdigital', 'island',
                                  'centered_stub'])
@pytest.mark.parametrize('tool', ['gdsfactory', 'gdswell'])
def test_the_cell_draws_what_the_builder_evaluated(case, tool):
    defn = cases.CASES[case]()
    cell, _ = load(defn, tool)
    got = cell().layers
    want = expected_by_layer(defn)
    assert sorted(got) == sorted(want)
    for key in want:
        assert same(region(got[key]), region(want[key])), key


def test_the_layer_argument_moves_metal_and_gap_but_not_helper_shapes():
    cell, _ = load(cases.circle_and_path())
    assert sorted(cell(layer=7).layers) == [(7, 0), (7, 1)]
    helper_cell, _ = load(cases.formulas())  # its one shape is on the helper layer
    assert sorted(helper_cell(layer=7).layers) == [(90, 0)]


def test_arguments_change_the_drawing():
    cell, _ = load(cases.rounded_rect())
    box = region(cell(w=200.0, h=30.0).layers[(1, 0)]).bbox()
    assert (box.width(), box.height()) == (200_000, 30_000)  # nanometers


def test_a_repeat_count_is_an_integer_argument():
    cell, _ = load(cases.interdigital())
    assert len(cell().layers[(1, 0)]) == 2 + 3 + 2  # two fingers drawn, three and two copies
    assert len(cell(n=6).layers[(1, 0)]) == 2 + 5 + 4


# --- booleans ---------------------------------------------------------------------------------------------------------

def test_booleans_draw_their_result_in_place_of_the_shapes_they_combine():
    cell, _ = load(cases.booleans())
    layers = cell().layers
    gap = region(layers[(1, 1)])
    # pocket = the etch (140 x 100) minus the pad (100 x 60), plus 'either' = left xor right (two 80 x 40 boxes overlapping
    # 40 x 30): the rounded corners change the pocket's area by a few square micrometers only
    pocket = 140 * 100 - 100 * 60
    either = 2 * (80 * 40 - 40 * 30)
    assert gap.area() * 1e-6 == pytest.approx(pocket + either, abs=40)
    metal = region(layers[(1, 0)])
    lens = metal & kdb.Region(kdb.Box(-30_000, 95_000, 30_000, 145_000))
    disc = kdb.Region(kdb.DPolygon.ellipse(kdb.DBox(-25, 95, 25, 145), 64).to_itype(0.001))
    bar = kdb.Region(kdb.Box(-30_000, 100_000, 30_000, 140_000))
    assert lens.area() == pytest.approx((disc & bar).area(), rel=0.01)  # the intersection, nothing of the bar outside it
    comb = metal & kdb.Region(kdb.Box(140_000, -30_000, 300_000, 30_000))
    teeth = 3 * 4 * 10  # three 4 um teeth, each cutting through the 10 um trace
    lead = 100 * 10 + 3.14159 * 20 ** 2 - 10 * 20  # the trace and the knob, less their overlap (approximately)
    assert comb.area() * 1e-6 == pytest.approx(lead - teeth, rel=0.02)


def test_a_boolean_that_comes_apart_is_drawn_in_pieces():
    cell, _ = load(cases.booleans())
    # the three teeth cut the lead's 10 um trace right through: four comb pieces, and the lens
    assert len(cell().layers[(1, 0)]) == 5


# --- attachments ------------------------------------------------------------------------------------------------------

def _claw_parts():
    ev = model.evaluate(model.normalize(cases.claw_cross_own()))
    by_name = {s['name']: s for s in ev['shapes']}
    sites = {s['name']: s for s in by_name['claws']['sites']}
    return by_name, sites


def _placed(points, m):
    a, b, c, d, e, f = m
    return dpoly([(a * x + b * y + e, c * x + d * y + f) for x, y in points])


def test_an_attachment_is_drawn_on_the_sides_its_option_names_with_each_sides_own_values():
    by_name, sites = _claw_parts()
    cell, ns = load(cases.claw_cross_own())
    assert ns['QUDES_CHOICES'] == {'claw_cross_own': {'claw_sides': ['east', 'north', 'west', 'south', 'far']}}
    got = region(cell().layers[(1, 0)])  # east and north by default; the north claw is 40 um wide, the east one 60
    want = region([dpoly(by_name['bar_x']['polygon']), dpoly(by_name['bar_y']['polygon']), dpoly(by_name['claw']['polygon']),
                   _placed(sites['north']['shapes'][0]['polygon'], sites['north']['matrix'])])
    assert same(got, want)
    bare = region(cell(claw_sides='').layers[(1, 0)])
    assert same(bare, region([dpoly(by_name['bar_x']['polygon']), dpoly(by_name['bar_y']['polygon'])]))


def test_each_side_has_its_own_argument_for_a_value_of_its_own():
    cell, _ = load(cases.claw_cross_own())
    narrow = region(cell(claw_sides='north', claw_w_north=20.0).layers[(1, 0)])
    wide = region(cell(claw_sides='north', claw_w_north=50.0).layers[(1, 0)])
    assert (wide - narrow).area() > 0 and (narrow - wide).is_empty()
    # the claw on the north side runs along y, so its width shows in x
    assert (wide & kdb.Region(kdb.Box(-100_000, 200_000, 100_000, 300_000))).bbox().width() == 50_000


def test_the_ports_of_an_attachment_are_named_after_their_sides():
    cell, _ = load(cases.claw_cross_own())
    ports = {p['name']: p for p in cell().ports}
    assert sorted(ports) == ['east', 'north', 'tip']
    assert ports['north']['center'] == pytest.approx((0.0, 255.0)) and ports['north']['orientation'] == 90
    assert sorted(p['name'] for p in cell(claw_sides='').ports) == ['tip']


def test_an_attachment_without_own_values_is_drawn_from_its_template():
    by_name, sites = _claw_parts()
    cell, _ = load(cases.claw_cross())
    got = region(cell(claw_sides='west').layers[(1, 0)])
    want = region([dpoly(by_name['bar_x']['polygon']), dpoly(by_name['bar_y']['polygon']),
                   _placed(sites['west']['shapes'][0]['polygon'], sites['west']['matrix'])])
    assert same(got, want)


# --- ports ------------------------------------------------------------------------------------------------------------

def test_gdsfactory_ports_are_electrical_on_the_metal_layer():
    cell, _ = load(cases.circle_and_path())
    assert cell(layer=3).ports == [{'name': 'out', 'center': (200, 80), 'width': 10, 'orientation': 0, 'layer': (3, 0),
                                    'port_type': 'electrical'}]


def test_gdswell_ports_have_a_cpw_cross_section_and_face_a_quarter_turn():
    d = cases.circle_and_path()
    d['pins'][0]['angle'] = '-100'
    cell, _ = load(d, 'gdswell')
    (port,) = cell().ports
    assert port['angle'] == 270 and port['at'] == (200, 80)
    # a coplanar waveguide: the pin's width on (1, 0) and a 6 um gap each side on (1, 1)
    assert port['xs'] == (('conductor', (1, 0), 10, 0.0), ('gap_pos', (1, 1), 6.0, 8.0), ('gap_neg', (1, 1), 6.0, -8.0))


def test_gdsfactory_takes_any_angle_modulo_a_full_turn():
    d = cases.circle_and_path()
    d['pins'][0]['angle'] = '-100'
    cell, _ = load(d)
    assert cell().ports[0]['orientation'] == pytest.approx(260)


def test_a_component_without_pins_has_no_ports():
    d = cases.rounded_rect()
    cell, _ = load(d)
    assert cell().ports == []


# --- the text ---------------------------------------------------------------------------------------------------------

def test_the_source_is_marked_and_documents_its_arguments():
    d = cases.circle_and_path()
    d['description'] = 'A path to """somewhere""".'
    src = codegen_cells.generate(d, 'gdsfactory')
    assert src.startswith(f'{codegen_metal.MARKER} (CirclePath.sketch.json).')
    assert "def circle_path(r: float = 12.5, layer: int = 1) -> _gf.Component:" in src
    assert "A path to '''somewhere'''." in src  # a triple quote would end the docstring
    assert '        r: r (um).' in src and "QUDES_CELLS = ['circle_path']" in src
    assert 'QUDES_CHOICES' not in src  # only with attachments


def test_a_whole_plain_number_is_an_int_argument_and_a_fraction_a_float():
    d = cases.base('Counts', params=[{'name': 'n', 'value': 3, 'unit': '', 'exposed': True},
                                     {'name': 'k', 'value': 2.5, 'unit': '', 'exposed': True},
                                     {'name': 'm', 'value': 4.0, 'unit': '', 'exposed': True},
                                     {'name': 'w', 'value': 7, 'unit': 'um', 'exposed': True}])
    src = codegen_cells.generate(d, 'gdswell')
    assert 'def counts(n: int = 3, k: float = 2.5, m: float = 4.0, w: float = 7.0, layer: int = 1) -> _gw.Cell:' in src


def test_function_names_are_snake_case():
    assert codegen_cells.function_name('MyLaunchpad') == 'my_launchpad'


def test_an_unknown_tool_is_refused():
    with pytest.raises(model.SketchError, match="Unknown tool 'metal'"):
        codegen_cells.generate(cases.rounded_rect(), 'metal')


def test_a_parameter_named_layer_clashes_with_the_cells_own_argument():
    d = cases.rounded_rect()
    d['params'].append({'name': 'layer', 'value': 2, 'unit': '', 'exposed': True})
    with pytest.raises(model.SketchError, match='"layer" clashes'):
        codegen_cells.generate(d, 'gdsfactory')
