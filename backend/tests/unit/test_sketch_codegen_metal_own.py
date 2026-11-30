"""The Qiskit Metal class of a Component Builder component whose attachment has values of its own per side
(services/sketch/codegen_metal.py), and attachments with no pin or several pins - beyond test_sketch_codegen.py.

When a parameter is one of an attachment's *own* (attach['own']), every side has its own value of it: the class gets one
option per side, ``<parameter>_<side>`` (the first side's default is the parameter's value, the others their own value
or the parameter's), and the drawing is made once as drawn and again for each other chosen side with that side's
values, whose copy of the attachment is kept. Pins of an attachment are named after the side (one pin) or
``<pin>_<side>`` (several pins); an attachment without pins adds none.
"""
import importlib
import sys

import pytest
from shapely.affinity import affine_transform
from shapely.geometry import Polygon

from backend.services.sketch import codegen_metal, model
from backend.tests import sketch_cases as cases

UM = 1e-3


@pytest.fixture
def load(tmp_path, monkeypatch):
    monkeypatch.syspath_prepend(str(tmp_path))

    def _load(defn):
        defn = model.normalize(defn)
        source = codegen_metal.generate(defn)
        stem = codegen_metal.snake(defn['name'])
        (tmp_path / f'{stem}.py').write_text(source, encoding='utf-8')
        sys.modules.pop(stem, None)
        return getattr(importlib.import_module(stem), defn['name']), source

    return _load


def build(cls, **options):
    from qiskit_metal import designs

    design = designs.DesignPlanar()
    design.overwrite_enabled = True
    comp = cls(design, 'X', options=options)
    rows = {r['name']: r['geometry'] for _, r in design.qgeometry.tables['poly'].iterrows()}
    return comp, rows


def claw_of(defn, side):
    """The claw the builder evaluates for `side`, placed there (micrometers -> mm)."""
    ev = model.evaluate(model.normalize(defn))
    attach = next(s for s in ev['shapes'] if s['kind'] == 'attach')
    site = next(s for s in attach['sites'] if s['name'] == side)
    pts = (site['shapes'][0] if 'shapes' in site else next(s for s in ev['shapes'] if s['name'] == 'claw'))['polygon']
    placed = affine_transform(Polygon(pts), site['matrix'])
    return Polygon([(x * UM, y * UM) for x, y in placed.exterior.coords])


def test_each_side_has_an_option_for_its_own_value(load):
    cls, src = load(cases.claw_cross_own())
    opts = cls.default_options
    assert (opts['claw_w_east'], opts['claw_w_north'], opts['claw_w_west'], opts['claw_w_far']) == ('60um', '40um', '60um', '60um')
    assert 'claw_w' not in opts  # the parameter itself is replaced by the per-side options
    assert 'def _draw(_v, _flat=False):' in src and "* claw_w_north: '40um' -- claw_w on the side north" in src
    assert "_vals_s4 = {'north': {'claw_w': p.claw_w_north / U}" in src  # the other sides' values come from the options


def test_each_side_is_drawn_with_its_own_value(load):
    d = cases.claw_cross_own()
    cls, _ = load(d)
    _, rows = build(cls, claw_sides='east,north')
    assert sorted(n for n in rows if n.startswith('claw')) == ['claw_east', 'claw_north']
    for side in ('east', 'north'):
        assert claw_of(d, side).symmetric_difference(rows[f'claw_{side}']).area == pytest.approx(0, abs=1e-9)
    # the north claw is 40 um wide (across x, as it points up), the east one 60 um (across y)
    assert rows['claw_north'].bounds[2] - rows['claw_north'].bounds[0] == pytest.approx(40 * UM)
    assert rows['claw_east'].bounds[3] - rows['claw_east'].bounds[1] == pytest.approx(60 * UM)


def test_a_sides_option_changes_only_that_side(load):
    cls, _ = load(cases.claw_cross_own())
    _, rows = build(cls, claw_sides='east,north,west', claw_w_west='20um')
    width = {s: rows[f'claw_{s}'].bounds[3] - rows[f'claw_{s}'].bounds[1] for s in ('east', 'west')}
    assert width == {'east': pytest.approx(60 * UM), 'west': pytest.approx(20 * UM)}
    assert rows['claw_north'].bounds[2] - rows['claw_north'].bounds[0] == pytest.approx(40 * UM)


def test_the_pins_of_an_attachment_with_own_values_are_on_their_sides(load):
    cls, _ = load(cases.claw_cross_own())
    comp, _ = build(cls, claw_sides='east,north')
    assert sorted(comp.pins) == ['east', 'north', 'tip']
    assert comp.pins['north']['middle'] == pytest.approx([0, (200 + 15 + 40) * UM])
    assert comp.pins['north']['normal'] == pytest.approx([0, 1])


def test_an_attachment_with_two_pins_names_them_pin_side(load):
    d = cases.claw_cross()
    d['name'] = 'TwoPinClaw'
    d['pins'].append({'name': 'b', 'x': 'arm + gap', 'y': '0', 'angle': '180', 'width': '6'})
    d['shapes'][3]['pins'] = ['a', 'b']
    cls, src = load(d)
    assert "_base = {'a_east': 'a', 'b_east': 'b'}" in src  # each pin as drawn on the first side -> its own name
    comp, _ = build(cls, claw_sides='east,west')
    assert sorted(comp.pins) == ['a_east', 'a_west', 'b_east', 'b_west', 'tip']
    assert comp.pins['a_west']['middle'] == pytest.approx([-(200 + 15 + 40) * UM, 0])


def test_an_attachment_without_pins_adds_none(load):
    d = cases.claw_cross()
    d['name'] = 'NoPinClaw'
    d['shapes'][3]['pins'] = []
    cls, _ = load(d)
    comp, rows = build(cls, claw_sides='all')
    assert sorted(comp.pins) == ['a', 'tip']  # pin a stays as drawn, once
    assert sum(1 for n in rows if n.startswith('claw')) == 5


def test_node_names_of_the_generated_code():
    assert codegen_metal._var('pin:out:x') == '_pin_out_x'
    assert codegen_metal._var('width:s2') == '_s2_width'
    with pytest.raises(model.SketchError, match='Unknown node bogus:1'):
        codegen_metal._var('bogus:1')
