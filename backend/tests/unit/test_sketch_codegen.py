"""The Metal class generated from a Component Builder definition (services/sketch/codegen_metal.py).

The generated file must be an ordinary, self-contained Qiskit Metal component: exposed parameters are its
default_options (strings with units), formulas are assignments in dependency order, and the geometry it adds is exactly
what the builder evaluated - checked here by building the class in Metal and comparing with model.evaluate.
"""
import importlib
import math
import sys
from pathlib import Path

import pytest
from shapely.geometry import LineString, Polygon

from backend.services.sketch import codegen_metal, model
from backend.tests import sketch_cases as cases

UM = 1e-3  # mm per micrometer (Metal's design units are mm)


@pytest.fixture
def load(tmp_path, monkeypatch):
    """generate() a definition, write it as a module, import it, return (class, source)."""
    monkeypatch.syspath_prepend(str(tmp_path))

    def _load(defn):
        source = codegen_metal.generate(defn)
        stem = codegen_metal.snake(defn['name'])
        (tmp_path / f'{stem}.py').write_text(source, encoding='utf-8')
        sys.modules.pop(stem, None)
        importlib.invalidate_caches()  # a second module written to the folder within the same moment is found too
        return getattr(importlib.import_module(stem), defn['name']), source

    return _load


def build(cls, **options):
    from qiskit_metal import designs

    design = designs.DesignPlanar()
    design.overwrite_enabled = True
    design.variables['cpw_width'] = '10um'
    design.variables['cpw_gap'] = '6um'
    comp = cls(design, 'X', options=options)
    rows = {}
    for kind in ('poly', 'path'):
        table = design.qgeometry.tables[kind]
        for _, r in table.iterrows():
            rows[r['name']] = (kind, r['geometry'], bool(r['subtract']), r['width'] if kind == 'path' else None)
    return comp, rows


# --- the text -------------------------------------------------------------------------------------------------

def test_source_is_marked_documented_and_self_contained(load):
    cls, src = load(cases.rounded_rect())
    assert src.startswith(codegen_metal.MARKER)
    assert 'class RoundedRect(QComponent):' in src and 'def make(self):' in src
    assert 'backend' not in src and 'qudes' not in src.lower().replace('quDeS component builder'.lower(), '')  # nothing imported from the app
    assert cls.__doc__.startswith('RoundedRect, made in the QuDeS Component Builder.')


def test_only_exposed_parameters_become_options_with_units(load):
    cls, src = load(cases.circle_and_path())
    assert dict(cls.default_options) == {'r': '12.5um'}
    assert 'trace = 10' in src  # a constant, not an option


def test_metal_defaults_may_name_design_variables(load):
    cls, _ = load(cases.launchpad())
    assert cls.default_options['trace_width'] == 'cpw_width' and cls.default_options['pad_width'] == '80um'


def test_unitless_parameters_are_plain_numbers(load):
    cls, src = load(cases.constrained())
    assert cls.default_options['ang'] == 30 and cls.default_options['gap'] == '25um'
    assert 'ang = p.ang' in src and 'gap = p.gap / U' in src


def test_formulas_are_emitted_in_dependency_order(load):
    _, src = load(cases.constrained())
    assert src.index('half = (gap / 2)') < src.index('p4y = ') < src.index('p5y = ')


def test_a_bad_formula_stops_code_generation():
    d = cases.circle_and_path()
    d['shapes'][0]['cx'] = 'nope + 1'
    with pytest.raises(model.SketchError, match='nope'):
        codegen_metal.generate(d)


@pytest.mark.parametrize('name, stem', [('MyLaunchpad', 'my_launchpad'), ('MyQubit2', 'my_qubit2'),
                                        ('CPWCoupler', 'cpw_coupler'), ('Pad', 'pad'), ('XY', 'xy')])
def test_module_names(name, stem):
    assert codegen_metal.snake(name) == stem


# --- the geometry in Metal --------------------------------------------------------------------------------------

def test_the_class_draws_what_the_builder_evaluated(load):
    for name in ('rounded_rect', 'circle_and_path', 'constrained', 'formulas'):
        defn = model.normalize(cases.CASES[name]())
        cls, _ = load(defn)
        _, rows = build(cls)
        ev = model.evaluate(defn)
        for shape in ev['shapes']:
            kind, geom, subtract, width = rows[shape['name']]
            pts = shape['polygon'] if 'polygon' in shape else shape['outline']
            expect = [(x * UM, y * UM) for x, y in pts]
            if shape['kind'] == 'path':
                assert kind == 'path' and width == pytest.approx(shape['width'] * UM)
                assert [c for pt in geom.coords for c in pt] == pytest.approx([c for pt in expect for c in pt], abs=1e-8)
            else:
                assert kind == 'poly' and Polygon(expect).symmetric_difference(geom).area == pytest.approx(0, abs=1e-9)
            assert subtract == (shape['layer'] == 'gap')


def test_a_repeat_draws_its_copies_and_their_number_is_an_option(load):
    """The interdigital capacitor: one finger per comb, repeated n (and n - 1) times - n an option of every placed copy."""
    defn = model.normalize(cases.interdigital())
    cls, src = load(defn)
    assert cls.default_options['n'] == 4  # a plain number, not a length
    _, rows = build(cls)
    ev = model.evaluate(defn)
    finger = next(s for s in ev['shapes'] if s['name'] == 'finger_a')
    rep = next(s for s in ev['shapes'] if s['name'] == 'fingers_a')
    for i, (dx, dy) in enumerate(rep['offsets'], 1):
        expect = Polygon([((x + dx) * UM, (y + dy) * UM) for x, y in finger['polygon']])
        assert expect.symmetric_difference(rows[f'fingers_a_{i}'][1]).area == pytest.approx(0, abs=1e-9)
    assert sum(1 for k in rows if k.startswith('fingers_a_')) == 3 and sum(1 for k in rows if k.startswith('fingers_b_')) == 2
    _, rows = build(cls, n=7)
    assert sum(1 for k in rows if k.startswith('fingers_a_')) == 6 and sum(1 for k in rows if k.startswith('fingers_b_')) == 5


def test_the_gaps_to_the_etch_around_a_pad_are_options(load):
    """A pad in its etch, a different gap on each side: the etch follows the pad and the gaps in every placed copy."""
    cls, _ = load(model.normalize(cases.island()))

    def box(rows, name):
        x0, y0, x1, y1 = rows[name][1].bounds
        return [round(v / UM, 6) for v in (x0, y0, x1, y1)]

    _, rows = build(cls)
    assert box(rows, 'pad') == [-40, -20, 40, 20] and box(rows, 'etch') == [-50, -35, 60, 25]
    _, rows = build(cls, w='100um', gap_left='3um', gap_top='12um')
    assert box(rows, 'pad') == [-50, -20, 50, 20] and box(rows, 'etch') == [-53, -35, 70, 32]


def test_exposed_parameters_can_be_changed_per_instance(load):
    cls, _ = load(cases.rounded_rect())
    _, rows = build(cls, w='200um', h='30um')
    xs = [p[0] for p in rows['body'][1].exterior.coords]
    ys = [p[1] for p in rows['body'][1].exterior.coords]
    assert (max(xs) - min(xs), max(ys) - min(ys)) == pytest.approx((0.2, 0.03))


def test_fillets_and_chamfers_come_out_of_the_class(load):
    cls, _ = load(cases.rounded_rect())
    _, rows = build(cls)
    poly = rows['body'][1]
    assert poly.area < 100 * 60 * 1e-6 and len(poly.exterior.coords) > 12  # arcs, not four corners


@pytest.mark.parametrize('angle, normal', [(0, (1, 0)), (90, (0, 1)), (180, (-1, 0)), (270, (0, -1)), (45, (math.sqrt(.5), math.sqrt(.5)))])
def test_pins_face_the_way_their_angle_says(load, angle, normal):
    d = cases.base('PinTest', shapes=[{'id': 's1', 'kind': 'polygon', 'points': [cases.pt('p1', 0, 0), cases.pt('p2', 10, 0), cases.pt('p3', 0, 10)]}],
                   pins=[{'name': 'a', 'x': '30', 'y': '20', 'angle': str(angle), 'width': '12'}])
    cls, _ = load(d)
    comp, _ = build(cls)
    pin = comp.pins['a']
    assert list(pin['middle']) == pytest.approx([0.03, 0.02]) and float(pin['width']) == pytest.approx(0.012)
    assert list(pin['normal']) == pytest.approx(list(normal))


def test_pins_follow_the_components_rotation_and_position(load):
    d = cases.base('PinMove', shapes=[{'id': 's1', 'kind': 'polygon', 'points': [cases.pt('p1', 0, 0), cases.pt('p2', 10, 0), cases.pt('p3', 0, 10)]}],
                   pins=[{'name': 'a', 'x': '50', 'y': '0', 'angle': '0', 'width': '10'}])
    cls, _ = load(d)
    comp, _ = build(cls, pos_x='1mm', pos_y='2mm', orientation='90')
    assert list(comp.pins['a']['middle']) == pytest.approx([1.0, 2.05])
    assert list(comp.pins['a']['normal']) == pytest.approx([0, 1])


def test_helper_shapes_are_marked_helper(load):
    cls, _ = load(cases.formulas())
    comp, _ = build(cls)
    from qiskit_metal import designs  # noqa: F401 - the table is read through the component's design
    table = comp.design.qgeometry.tables['poly']
    assert bool(table.iloc[0]['helper']) is True


def test_a_component_with_no_pins_or_shapes_still_generates(load):
    cls, _ = load(cases.base('Empty'))
    build(cls)
    cls, _ = load(cases.base('OnlyCircle', shapes=[{'id': 's1', 'kind': 'circle', 'cx': 0, 'cy': 0, 'r': 5}]))
    _, rows = build(cls)
    assert 's1' in rows and LineString(rows['s1'][1].exterior.coords).length > 0


def test_an_attachment_goes_on_the_sides_its_option_names(load):
    """The claw of the cross: on the sides claw_sides names (east and north by default), each a copy of the claw as
    drawn turned (or flipped and moved) as its side says, with the claw's pin named after the side."""
    from shapely.affinity import affine_transform

    defn = model.normalize(cases.claw_cross())
    cls, src = load(defn)
    assert cls.default_options['claw_sides'] == 'east,north'
    assert cls.QUDES_CHOICES == {'claw_sides': ['east', 'north', 'west', 'south', 'far']}
    ev = model.evaluate(defn)
    claw = Polygon(next(s for s in ev['shapes'] if s['name'] == 'claw')['polygon'])
    sites = {x['name']: x['matrix'] for x in next(s for s in ev['shapes'] if s['kind'] == 'attach')['sites']}

    def copy_of(side):
        m = sites[side]
        return Polygon([(x * UM, y * UM) for x, y in affine_transform(claw, m).exterior.coords])

    comp, rows = build(cls)
    assert sorted(n for n in rows if n.startswith('claw')) == ['claw_east', 'claw_north']
    for side in ('east', 'north'):
        assert copy_of(side).symmetric_difference(rows[f'claw_{side}'][1]).area == pytest.approx(0, abs=1e-9)
    assert sorted(comp.pins) == ['east', 'north', 'tip']
    north = comp.pins['north']
    assert north['middle'] == pytest.approx([0, (200 + 15 + 40) * UM]) and north['normal'] == pytest.approx([0, 1])

    comp, rows = build(cls, claw_sides='all')
    assert sorted(n for n in rows if n.startswith('claw')) == ['claw_east', 'claw_far', 'claw_north', 'claw_south', 'claw_west']
    for side in ('west', 'south', 'far'):
        assert copy_of(side).symmetric_difference(rows[f'claw_{side}'][1]).area == pytest.approx(0, abs=1e-9)
    # the far side is flipped across the horizontal line, then turned 30 degrees: its pin still faces out of the claw
    import math
    far = comp.pins['far']
    assert far['middle'] == pytest.approx([c * UM for c in model.site_point(sites['far'], 255, 0)])
    assert far['normal'] == pytest.approx([math.cos(math.radians(30)), math.sin(math.radians(30))], abs=1e-6)

    comp, rows = build(cls, claw_sides='')
    assert not any(n.startswith('claw') for n in rows) and sorted(comp.pins) == ['tip']
    with pytest.raises(Exception, match='no side named'):
        build(cls, claw_sides='east,up')


def test_booleans_add_the_combined_shapes_only(load):
    """The operands of a boolean are not added; its result is, in hole-free pieces when it has holes or comes apart."""
    cls, src = load(cases.booleans())
    assert '_ga.difference(_gb)' in src and '_ga.symmetric_difference(_gb)' in src
    _, rows = build(cls)
    assert sorted(rows) == ['comb_0', 'comb_1', 'comb_2', 'comb_3', 'either_0', 'either_1', 'lens', 'pocket_0', 'pocket_1']
    assert all(kind == 'poly' and not g.interiors for kind, g, _, _ in rows.values())
    rounded = (1 - math.pi / 4) * (10 ** 2 - 5 ** 2)  # a corner of the hole filled in, an outer corner cut
    assert sum(rows[f'pocket_{i}'][1].area for i in range(2)) == pytest.approx((140 * 100 - 100 * 60 + rounded) * UM * UM, rel=1e-4)
    assert rows['pocket_0'][2] and not rows['lens'][2]  # the etch stays a cut-out of the ground, the lens metal


def test_a_boolean_inside_an_attachment_goes_to_every_side(load):
    """A claw with a notch cut out of it (a boolean), as the attachment: each chosen side gets the notched claw."""
    d = cases.claw_cross()
    notch = {'id': 's5', 'name': 'notch', 'kind': 'circle', 'layer': 'metal', 'cx': 'arm + gap', 'cy': '0', 'r': '5'}
    shaped = {'id': 's6', 'name': 'notched', 'kind': 'boolean', 'op': 'subtract', 'a': ['s3'], 'b': ['s5']}
    d['shapes'][3:3] = [notch, shaped]
    d['shapes'][5]['of'] = ['s3', 's5', 's6']
    defn = model.normalize(d)
    cls, _ = load(defn)
    ev = model.evaluate(defn)
    claw = Polygon(next(s for s in ev['shapes'] if s['name'] == 'claw')['polygon'])
    cut = Polygon(next(s for s in ev['shapes'] if s['name'] == 'notch')['polygon'])
    _, rows = build(cls, claw_sides='east,west')
    assert sorted(rows) == ['bar_x', 'bar_y', 'notched_east', 'notched_west']
    assert rows['notched_west'][1].area == pytest.approx(claw.difference(cut).area * UM * UM)
    assert rows['notched_west'][1].bounds[0] == pytest.approx(-(200 + 15 + 40) * UM)


# --- flip chip: shapes on the facing chip ----------------------------------------------------------------------

def test_a_flip_chip_part_draws_one_chip_at_a_time(load):
    """chip_face 'own': the shapes and pins of the chip it is placed on; 'facing': the facing chip's, mirrored across the
    component's y axis (that chip's own frame), no pins. The file lists the class in QUDES_FACING."""
    cls, src = load(cases.flip_mark())
    assert cls.default_options['chip_face'] == 'own'
    assert "QUDES_FACING = ['FlipMark']" in src
    comp, rows = build(cls)
    assert sorted(rows) == ['own_square'] and list(comp.pins) == ['a']
    xs = [x / UM for x, _ in rows['own_square'][1].exterior.coords]
    assert (min(xs), max(xs)) == (pytest.approx(10), pytest.approx(30))

    comp, rows = build(cls, chip_face='facing')
    assert sorted(rows) == ['bar', 'window'] and list(comp.pins) == []
    bar, window = rows['bar'], rows['window']
    assert not bar[2] and window[2]  # the bar is metal, the window cut out of the ground
    xs = [x / UM for x, _ in bar[1].exterior.coords]
    assert (min(xs), max(xs)) == (pytest.approx(-60), pytest.approx(-40))


def test_a_component_on_one_chip_has_no_chip_face_option(load):
    cls, src = load(cases.rounded_rect())
    assert 'chip_face' not in cls.default_options and 'QUDES_FACING' not in src


def test_shapes_with_a_gds_layer_of_their_own_are_listed_in_qudes_gds(load):
    d = cases.flip_mark()
    d['shapes'][0]['gds'] = '20'
    _, src = load(d)
    assert "QUDES_GDS = {'FlipMark': {'own_square': [20, 0]}}" in src
    _, plain = load(cases.rounded_rect())
    assert 'QUDES_GDS' not in plain


def test_sizes_by_category_are_a_function_the_generated_class_carries(load):
    cls, src = load(cases.tiered_islands())
    assert 'def tiers(x, otherwise, *steps):' in src and 'tiers(' in src.split('def make')[1]  # the helper, used in make()
    for stub, side in ((60, 70), (110, 90), (20, 50)):
        _, rows = build(cls, stub_len=f'{stub}um')
        xs = [x / UM for x, _ in rows['outer_l'][1].exterior.coords]
        assert max(xs) - min(xs) == pytest.approx(side)
    _, plain = load(cases.rounded_rect())
    assert 'def tiers' not in plain


def test_sizes_by_conditions_are_a_function_the_generated_class_carries(load):
    cls, src = load(cases.ranged_islands())
    assert 'def when(*args):' in src and 'when(' in src.split('def make')[1]
    for stub, side in ((60, 70), (90, 70), (110, 70), (40, 50), (2, 50)):  # inner 40/50/60 -> outer 70; 30/20 -> 50
        _, rows = build(cls, stub_len=f'{stub}um')
        xs = [x / UM for x, _ in rows['outer_l'][1].exterior.coords]
        assert max(xs) - min(xs) == pytest.approx(side)


def test_an_option_with_a_list_of_values_is_a_drop_down_in_the_design_tab(load):
    from backend.services.layout import engine_metal
    d = cases.tiered_islands()
    d['params'][0]['choices'] = [40, 60, 110]
    cls, src = load(d)
    assert "QUDES_SELECT = {'stub_len': ['40um', '60um', '110um']}" in src
    spec = next(p for p in engine_metal._params_of(cls) if p['name'] == 'stub_len')
    assert spec == {'name': 'stub_len', 'type': 'choice', 'choices': ['40um', '60um', '110um'], 'default': '60um'}
    _, rows = build(cls, stub_len='110um')  # a value picked from the list: the islands by category follow (inner 60 -> outer 90)
    xs = [x / UM for x, _ in rows['outer_l'][1].exterior.coords]
    assert max(xs) - min(xs) == pytest.approx(90)


def _builder_taper(**taper):
    """A taper drawn in the Builder (illustrative sizes): a trapezoid of trace on the metal layer, a pin on each end whose width
    is the trace width there, and the sizes and length exposed under names of the user's choosing."""
    par = lambda name, v: {'name': name, 'value': v, 'unit': 'um', 'exposed': True}  # noqa: E731
    pt = lambda i, x, y: {'id': f'p{i}', 'x': x, 'y': y}  # noqa: E731
    return {
        'version': 1, 'name': 'MyTaper', 'description': '', 'target': 'metal',
        'params': [par('ws', 4), par('gs', 3), par('we', 7), par('ge', 5), par('run', 12)],
        'shapes': [{'id': 's1', 'name': 'trace', 'kind': 'polygon', 'layer': 'metal',
                    'points': [pt(1, '0', '-ws/2'), pt(2, 'run', '-we/2'), pt(3, 'run', 'we/2'), pt(4, '0', 'ws/2')]}],
        'pins': [{'name': 'a', 'x': '0', 'y': '0', 'angle': '180', 'width': 'ws'},
                 {'name': 'b', 'x': 'run', 'y': '0', 'angle': '0', 'width': 'we'}],
        'constraints': [],
        'taper': {'trace_width_start': 'ws', 'trace_gap_start': 'gs', 'trace_width_end': 'we', 'trace_gap_end': 'ge',
                  'length': 'run', 'pin_start': 'a', 'pin_end': 'b', **taper},
    }


def test_a_route_taper_made_in_the_builder_says_so_and_its_pins_carry_the_gaps(load):
    from backend.services.layout import engine_metal
    cls, src = load(_builder_taper())
    assert 'QUDES_TAPER = True' in src
    assert engine_metal.taper_spec(cls) == {
        'options': {'trace_width_start': 'ws', 'trace_gap_start': 'gs', 'trace_width_end': 'we', 'trace_gap_end': 'ge', 'length': 'run'},
        'pins': {'start': 'a', 'end': 'b'}}
    comp, _ = build(cls, ws='9um', gs='5.5um', we='3um', ge='2.5um')
    assert comp.pins['a']['width'] == pytest.approx(9 * UM) and comp.pins['a']['gap'] == pytest.approx(5.5 * UM)
    assert comp.pins['b']['width'] == pytest.approx(3 * UM) and comp.pins['b']['gap'] == pytest.approx(2.5 * UM)
    # not a taper: no flag, and the pins' gaps are Metal's own
    plain = _builder_taper()
    plain.pop('taper')
    plain['name'] = 'MyPiece'
    cls, src = load(plain)
    assert 'QUDES_TAPER' not in src and engine_metal.taper_spec(cls) is None


@pytest.mark.parametrize('change, words', [
    ({'length': ''}, 'choose the parameter that holds the length'),
    ({'trace_gap_end': 'nope'}, 'the gap at the end must be an exposed parameter'),
    ({'trace_gap_end': 'gs'}, 'each of the widths, gaps and the length needs a parameter of its own'),
    ({'pin_end': 'a'}, 'the start and the end need a pin each'),
    ({'pin_start': 'zz'}, '"zz" is not a pin'),
])
def test_a_route_taper_needs_every_size_and_both_pins(change, words):
    with pytest.raises(model.SketchError, match='Route taper') as err:
        codegen_metal.generate(_builder_taper(**change))
    assert words in str(err.value)


def test_a_route_taper_is_a_qiskit_metal_component():
    d = _builder_taper()
    d['target'] = 'gdsfactory'
    with pytest.raises(model.SketchError, match='a taper is a Qiskit Metal component'):
        model.normalize(d)
