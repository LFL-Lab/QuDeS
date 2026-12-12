"""The junction connection (layout/engine_metal._junction, layout/metal_junction.py): a junction class of the design tool drawn
between two pins that face each other across a gap.

- The junction classes are the library's own (jj_manhattan, jj_dolan, SQUID_LOOP, SNAIL, BridgeFreeJunction) and custom
  components that say QUDES_JUNCTION; a custom component that says QUDES_CUTOUT is offered as a cut-out.
- The junction is drawn in the middle of the gap (or offset along it), its axis pin to pin (a quarter turn when asked), its
  metal as junction metal; a straight lead of the width the user set runs from each pin to it. Without a lead width the
  connection says so and draws no leads.
- A cut-out of the user's own goes at each pin (pointing into the metal) and cuts the metal it sits on; the leads start at its
  pin.
- Leads can also be paths drawn by hand with the junctions placed on them.
- The script draws the same, and Simulate gets the junction as a lumped junction where it was drawn.

Sizes are plain illustrative ones.
"""
import textwrap

import pytest

pytest.importorskip('qiskit_metal')

from shapely.geometry import Polygon  # noqa: E402
from shapely.ops import unary_union  # noqa: E402

from backend.services.layout import engine_metal, metal_custom  # noqa: E402

PAD = '''
from qiskit_metal import draw
from qiskit_metal.toolbox_python.attr_dict import Dict
from qiskit_metal.qlibrary.core import QComponent


class QtPad(QComponent):
    """A metal pad to the left of its origin, its pin on the origin pointing +x (out of the metal)."""
    default_options = Dict(size='30um')

    def make(self):
        p = self.p
        pad = draw.box(-p.size, -p.size / 2, 0, p.size / 2)
        pin = draw.LineString([(0, p.size / 4), (0, -p.size / 4)])
        pad, pin = draw.translate(draw.rotate([pad, pin], p.orientation, origin=(0, 0)), p.pos_x, p.pos_y)
        self.add_qgeometry('poly', {'pad': pad}, layer=p.layer)
        self.add_pin('tip', pin.coords, p.size / 2, input_as_norm=False)
'''

CUT = '''
from qiskit_metal import draw
from qiskit_metal.toolbox_python.attr_dict import Dict
from qiskit_metal.qlibrary.core import QComponent


class {name}(QComponent):
    """A cut-out: a box behind its pin (in the metal), the pin on the origin pointing +x (out of the metal)."""
    default_options = Dict(depth='3um', height='4um')
    QUDES_CUTOUT = True
    QUDES_CUTS_METAL = {cuts}

    def make(self):
        p = self.p
        box = draw.box(-p.depth, -p.height / 2, 0, p.height / 2)
        pin = draw.LineString([(0, p.height / 4), (0, -p.height / 4)])
        box, pin = draw.translate(draw.rotate([box, pin], p.orientation, origin=(0, 0)), p.pos_x, p.pos_y)
        self.add_qgeometry('poly', {{'cut': box}}, subtract=True, layer=p.layer)
        self.add_pin('lead', pin.coords, p.height / 2, input_as_norm=False)
'''

OWN_JJ = '''
from qiskit_metal import draw
from qiskit_metal.toolbox_python.attr_dict import Dict
from qiskit_metal.qlibrary.core import QComponent


class QtBar(QComponent):
    """A junction of my own: two bars along y with a gap between (its axis y)."""
    default_options = Dict(bar='3um', gap='1um')
    QUDES_JUNCTION = True
    QUDES_JUNCTION_AXIS = 'y'

    def make(self):
        p = self.p
        lo = draw.box(-0.5e-3, -p.bar - p.gap / 2, 0.5e-3, -p.gap / 2)
        hi = draw.box(-0.5e-3, p.gap / 2, 0.5e-3, p.gap / 2 + p.bar)
        self.add_qgeometry('poly', {'lo': lo, 'hi': hi}, layer=p.layer)
'''


@pytest.fixture
def custom(tmp_path, monkeypatch):
    """Custom components for the test (a pad with a pin, two cut-outs, a junction of one's own) in a folder of their own."""
    import sys

    folder = tmp_path / 'metal'
    folder.mkdir()
    (folder / 'qudes_t_jpad.py').write_text(textwrap.dedent(PAD), encoding='utf-8')
    (folder / 'qudes_t_jcut.py').write_text(textwrap.dedent(CUT.format(name='QtCut', cuts=True)), encoding='utf-8')
    (folder / 'qudes_t_jplain.py').write_text(textwrap.dedent(CUT.format(name='QtPlainCut', cuts=False)), encoding='utf-8')
    (folder / 'qudes_t_jbar.py').write_text(textwrap.dedent(OWN_JJ), encoding='utf-8')
    monkeypatch.setattr(metal_custom, 'custom_dirs', lambda: [metal_custom.INTERNAL_DIR, folder])
    path = list(sys.path)
    yield folder
    sys.path[:] = path
    for name in [n for n in sys.modules if n.startswith('qudes_t_')]:
        sys.modules.pop(name, None)


MANHATTAN = {'JJ_pad_lower_width': '4um', 'JJ_pad_lower_height': '2um', 'finger_lower_width': '0.5um',
             'finger_lower_height': '6um', 'extension': '0.5um'}


def _doc(params, along='x', gap_um=40.0):
    """Two pads facing each other across a gap of `gap_um`, along x (or y), with a junction connection between their pins."""
    h = gap_um / 2 / 1000
    if along == 'x':
        pads = [('P1', -h, 0.0, 0), ('P2', h, 0.0, 180)]
    else:
        pads = [('P1', 0.0, -h, 90), ('P2', 0.0, h, 270)]
    return {'tool': 'metal', 'name': 't', 'chip': {'size_x': 1, 'size_y': 1},
            'instances': [{'id': i, 'component': 'QtPad', 'x': x, 'y': y, 'rotation': r, 'params': {}} for i, x, y, r in pads],
            'connections': [{'id': 'c1', 'kind': 'junction', 'a': {'instance': 'P1', 'port': 'tip'}, 'b': {'instance': 'P2', 'port': 'tip'},
                             'params': params}]}


def _geom(shapes, keep):
    """The union of the shapes `keep` picks, um."""
    polys = [Polygon([(x * 1000, y * 1000) for x, y in poly[0]], [[(x * 1000, y * 1000) for x, y in r] for r in poly[1:]])
             for s in shapes if keep(s) for poly in s['polygons']]
    return unary_union(polys)


def _parts(res):
    shapes = res['design']['shapes']
    junction = _geom(shapes, lambda s: s['component'] == 'c1_jj' and not s['element'].startswith('qudes_lead'))
    leads = [s for s in shapes if s['component'] == 'c1_jj' and s['element'].startswith('qudes_lead')]
    return junction, leads


def test_the_junction_classes_and_the_users_cutouts_are_marked_in_the_library(custom):
    lib = {e['name']: e for e in engine_metal.library()}
    for name in ('jj_manhattan', 'jj_dolan', 'SQUID_LOOP', 'BridgeFreeJunction', 'QtBar'):
        assert lib[name].get('junction') is True, name
    assert not lib['TransmonPocket'].get('junction') and not lib['QtPad'].get('junction')
    assert lib['QtCut'].get('cutout') is True and not lib['QtPad'].get('cutout')
    # the library's own sizes are the defaults (the user sets the rest)
    assert {p['name']: p['default'] for p in lib['jj_manhattan']['params']}['finger_lower_width'] == '1um'


def test_a_manhattan_junction_sits_in_the_middle_with_a_lead_of_the_width_set_from_each_pin(custom):
    res = engine_metal.build(_doc({'junction_class': 'jj_manhattan', 'junction': MANHATTAN, 'lead_width': '1.5um'}))
    assert res['errors'] == {}
    (st,) = res['connections']
    assert st['ok'], st['error']
    assert st['metal_gap_um'] == pytest.approx(40) and st['junctions'] == ['c1_jj']
    junction, leads = _parts(res)
    x0, y0, x1, y1 = junction.bounds
    assert ((x0 + x1) / 2, (y0 + y1) / 2) == pytest.approx((0, 0), abs=1e-6)  # its outline's middle on the gap's middle
    assert {s['kind'] for s in res['design']['shapes'] if s['component'] == 'c1_jj'} == {'junction'}  # all junction metal
    assert len(leads) == 2
    for lead, pin_x in zip(sorted(leads, key=lambda s: s['polygons'][0][0][0][0]), (-20, 20)):
        g = _geom([lead], lambda s: True)
        lx0, ly0, lx1, ly1 = g.bounds
        assert ly1 - ly0 == pytest.approx(1.5)  # the lead width set
        assert pin_x in (pytest.approx(lx0), pytest.approx(lx1))  # from the pin
        assert g.distance(junction) < 1e-6  # to the junction's metal
        assert x0 - 1e-6 <= (lx1 if pin_x < 0 else lx0) <= x1 + 1e-6  # ending where the junction is


def test_the_offset_and_a_quarter_turn_move_and_turn_the_junction_and_it_follows_the_pins(custom):
    # SQUID_LOOP bridges along its own x axis: 38 um plate to plate, 40 um tall
    res = engine_metal.build(_doc({'junction_class': 'SQUID_LOOP', 'lead_width': '2um', 'offset': '1um'}, gap_um=60))
    j, _ = _parts(res)
    x0, y0, x1, y1 = j.bounds
    assert (x1 - x0, y1 - y0) == pytest.approx((38, 40), abs=1e-3)
    assert (x0 + x1) / 2 == pytest.approx(1)  # 1 um towards the second pin
    turned = _parts(engine_metal.build(_doc({'junction_class': 'SQUID_LOOP', 'lead_width': '2um', 'turn': 90}, gap_um=60)))[0].bounds
    assert (turned[2] - turned[0], turned[3] - turned[1]) == pytest.approx((40, 38), abs=1e-3)
    upright = _parts(engine_metal.build(_doc({'junction_class': 'SQUID_LOOP', 'lead_width': '2um'}, along='y', gap_um=60)))[0].bounds
    assert (upright[2] - upright[0], upright[3] - upright[1]) == pytest.approx((40, 38), abs=1e-3)  # pin to pin is y now


def test_a_junction_class_of_ones_own_bridges_along_the_axis_it_names(custom):
    res = engine_metal.build(_doc({'junction_class': 'QtBar', 'junction': {'bar': '4um', 'gap': '2um'}, 'lead_width': '1um'}))
    j, leads = _parts(res)
    x0, y0, x1, y1 = j.bounds
    assert (x1 - x0, y1 - y0) == pytest.approx((10, 1), abs=1e-6)  # its y axis runs pin to pin (x)
    assert len(leads) == 2 and res['connections'][0]['ok']


def test_without_a_lead_width_the_connection_says_so_and_draws_no_leads(custom):
    res = engine_metal.build(_doc({'junction_class': 'jj_manhattan', 'junction': MANHATTAN}))
    (st,) = res['connections']
    assert not st['ok'] and 'Set the lead width' in st['error']
    junction, leads = _parts(res)
    assert not junction.is_empty and leads == []
    # no leads asked for: nothing to set
    (st,) = engine_metal.build(_doc({'junction_class': 'jj_manhattan', 'junction': MANHATTAN, 'leads': 'none'}))['connections']
    assert st['ok']


def test_a_cutout_of_ones_own_goes_at_each_pin_into_the_metal_and_cuts_it(custom):
    res = engine_metal.build(_doc({'junction_class': 'jj_manhattan', 'junction': MANHATTAN, 'lead_width': '1um',
                                   'cutout_class': 'QtCut', 'cutout': {'depth': '5um'}}))
    (st,) = res['connections']
    assert st['ok'], st['error']
    assert st['cutouts'] == ['c1_cut_a', 'c1_cut_b']
    shapes = res['design']['shapes']
    for name, (bx0, bx1) in (('c1_cut_a', (-25, -20)), ('c1_cut_b', (20, 25))):
        (cut,) = [s for s in shapes if s['component'] == name]
        assert cut['subtract'] and cut['cuts_metal']
        b = _geom([cut], lambda s: True).bounds
        assert (b[0], b[2], b[1], b[3]) == pytest.approx((bx0, bx1, -2, 2))  # behind the pin, in the pad's metal
    pad = _geom(shapes, lambda s: s['component'] == 'P1' and not s['subtract'])
    assert pad.area == pytest.approx(30 * 30 - 5 * 4)  # the cut-out goes through the pad's metal
    _junction, leads = _parts(res)
    assert any(abs(_geom([s], lambda s: True).bounds[0] + 20) < 1e-6 for s in leads)  # the lead starts on the cut-out's pin


def test_any_custom_component_can_be_the_cutout_and_the_script_draws_the_same(custom):
    from backend.services import metal_capture
    from backend.services.geometry_export import export_design

    res = engine_metal.build(_doc({'junction_class': 'jj_manhattan', 'junction': MANHATTAN, 'lead_width': '1um',
                                   'cutout_class': 'QtPlainCut'}))
    pad = _geom(res['design']['shapes'], lambda s: s['component'] == 'P1' and not s['subtract'])
    assert pad.area == pytest.approx(30 * 30 - 3 * 4)  # cut through the metal although it does not say QUDES_CUTS_METAL
    script = res['script']
    after = script.split('gui.rebuild()')[1]
    assert 'qudes_place_junction(design, c1_jj' in after and 'qudes_junction_leads(design, c1_jj' in after
    assert "also=['c1_cut_a', 'c1_cut_b']" in after
    metal_capture.install_gui_stub()
    ns = {}
    exec(compile(script, 'design.py', 'exec'), ns)
    again = export_design(ns['design'])
    for comp in ('c1_jj', 'P1', 'c1_cut_a'):
        a = _geom(res['design']['shapes'], lambda s, c=comp: s['component'] == c and not s['subtract'])
        b = _geom(again['shapes'], lambda s, c=comp: s['component'] == c and not s['subtract'])
        assert a.symmetric_difference(b).area < 1e-6, comp
    # Simulate: the junction as a lumped junction where it was drawn (the script's export carries it too)
    (circuit,) = again['jj_circuits']
    assert circuit['id'] == 'design:c1_jj' and circuit['simulate'] and [j['name'] for j in circuit['junctions']] == ['c1_jj']


def test_leads_drawn_by_hand_with_the_junctions_placed_on_them(custom):
    params = {'junction_class': 'QtBar', 'junction': {'bar': '2um', 'gap': '1um'}, 'lead_width': '1um', 'leads': 'drawn',
              'paths': [[[-20, 0], [20, 0]]], 'spots': [{'x': 5, 'y': 0, 'angle': 0}]}
    res = engine_metal.build(_doc(params))
    (st,) = res['connections']
    assert st['ok'], st['error']
    assert st['frame'] == {'x': 0.0, 'y': 0.0, 'rotation': 0.0}
    j, leads = _parts(res)
    assert ((j.bounds[0] + j.bounds[2]) / 2, (j.bounds[1] + j.bounds[3]) / 2) == pytest.approx((5, 0))
    pieces = sorted(_geom([s], lambda s: True).bounds for s in leads)
    assert len(pieces) == 2  # the path, cut where the junction is
    assert pieces[0][0] == pytest.approx(-20) and pieces[0][2] == pytest.approx(2.5)
    assert pieces[1][0] == pytest.approx(7.5) and pieces[1][2] == pytest.approx(20)
    (st,) = engine_metal.build(_doc({**params, 'spots': []}))['connections']
    assert not st['ok'] and 'Place the junctions' in st['error']


def test_a_junction_needs_a_class_and_pins_that_face_each_other(custom):
    (st,) = engine_metal.build(_doc({'lead_width': '1um'}))['connections']
    assert not st['ok'] and 'Choose the junction class' in st['error']
    doc = _doc({'junction_class': 'jj_manhattan', 'junction': MANHATTAN, 'lead_width': '1um'})
    doc['instances'][1]['rotation'] = 0  # the second pin points away
    (st,) = engine_metal.build(doc)['connections']
    assert not st['ok'] and 'do not face each other' in st['error']


def test_a_gds_for_fabrication_keeps_the_junction_and_its_leads_but_not_a_qubits_junction_line(custom, tmp_path):
    import gdstk

    from backend.services import gds_export

    doc = _doc({'junction_class': 'jj_manhattan', 'junction': MANHATTAN, 'lead_width': '1.5um'})
    doc['instances'].append({'id': 'Q1', 'component': 'TransmonPocket', 'x': 0.0, 'y': 0.3, 'rotation': 0,
                             'params': {'pocket_width': '300um', 'pocket_height': '200um'}})
    res = engine_metal.build(doc)
    assert res['errors'] == {}
    design = res['design']
    junction, leads = _parts(res)
    drawn = unary_union([junction, *[_geom([lead], lambda s: True) for lead in leads]])
    (rect_jj,) = [s for s in design['shapes'] if s['component'] == 'Q1' and s['kind'] == 'junction']
    assert not rect_jj.get('junction_metal')
    marker = _geom([rect_jj], lambda s: True)

    def metal(gds_layers):
        path = tmp_path / f'{gds_layers}.gds'
        # Without the ground plane, which the qubit's pocket turns on and which would cover the pads' gap.
        gds_export.write_gds(design, {'ground_as_metal': False}, path, gds_layers=gds_layers)
        cell = gdstk.read_gds(str(path)).top_level()[0]
        return unary_union([Polygon(p.points) for p in cell.polygons if p.layer == 1]).buffer(0)

    fab, sim = metal(True), metal(False)
    # Fabrication: the junction and both leads are metal on their layer, as drawn.
    assert fab.intersection(drawn).area == pytest.approx(drawn.area, rel=1e-3)
    # Simulation: the junction itself stays out, for the lumped junction Simulate puts there. Simulate draws the
    # leads itself.
    assert sim.intersection(junction).area < 0.05 * junction.area
    # The qubit's junction line only marks where its junction goes, in neither GDS.
    for gds in (fab, sim):
        assert gds.intersection(marker).area < 1e-3 * marker.area
