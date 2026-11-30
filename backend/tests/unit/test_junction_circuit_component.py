"""JunctionCircuit (backend/services/layout/metal_internal/junction_circuit.py): the app's own Design-tab part for a junction
circuit, drawn from backend/services/jj_circuit.py. No size is built in: a template with its settings empty does not build,
and says which settings to set; the tests use jj_sizes' illustrative sizes.

Built through engine_metal.build for each template and the hand-drawn spec, at two orientations, it draws what
jj_circuit.fab draws for the circuit placed there: the junction metal on layer 11 and the device shapes on layer 12 (both in
Metal's junction table), the cut-outs subtracted from layer 1. Each pad has a pin pad_<id> on its edge point, pointing into the
gap, so it snaps onto a metal edge as an edge pin does.
"""
import math

import pytest

pytest.importorskip('qiskit_metal')

from shapely.geometry import Polygon  # noqa: E402
from shapely.ops import unary_union  # noqa: E402

from backend.services import jj_circuit  # noqa: E402
from backend.services.layout import engine_metal, metal_custom  # noqa: E402
from backend.tests.unit import jj_sizes as sz  # noqa: E402

BASE = {'tool': 'metal', 'name': 't', 'chip': {'size_x': 1, 'size_y': 1}, 'connections': []}
AT = (0.1, 0.2)  # mm
NM_AREA = 0.01  # um2: the 1 nm grid


def _doc(params, rotation=0.0, mirror=False):
    return {**BASE, 'instances': [{'id': 'J1', 'component': 'JunctionCircuit', 'x': AT[0], 'y': AT[1], 'rotation': rotation,
                                   'mirror': mirror, 'params': params}]}


def _shape(s):  # a drawn shape in um
    return unary_union([Polygon([(x * 1000, y * 1000) for x, y in poly[0]], [[(x * 1000, y * 1000) for x, y in r] for r in poly[1:]])
                        for poly in s['polygons']])


def _built(params, rotation=0.0):
    out = engine_metal.build(_doc(params, rotation))
    assert out['errors'] == {}
    shapes = [s for s in out['design']['shapes'] if s['component'] == 'J1']
    layer = lambda n, sub: unary_union([_shape(s) for s in shapes if s['layer'] == n and s['subtract'] == sub])  # noqa: E731
    return out, shapes, layer


def _hand_spec():
    """A circuit drawn by hand: two pads facing each other across a 24 um gap (one with the user's cut-out and a triangle, one
    with neither), a wire bent through a corner, a junction on it."""
    return {'pads': [{'id': 'a', 'at': [-12, 0], 'dir': 0, **sz.PAD, 'cutout': sz.RING, 'triangle': sz.TRIANGLE},
                     {'id': 'b', 'at': [12, 0], 'dir': 180, **sz.PAD, 'cutout': None, 'triangle': None}],
            'wires': [{'id': 'w1', 'points': [[-11.5, 0], [0, 0], [0, 5], [11.5, 5]], 'width': 1.5},
                      {'id': 'w2', 'points': [[11.5, 5], [11.5, 0]], 'width': 3}],
            'junctions': [{'id': 'jj', 'wire': 'w1', 'at': [4, 5], 'angle': 0, **sz.JUNCTION}]}


CASES = [('single', {'template': 'single', 'settings': sz.single()}, ('single', sz.single(), None)),
         ('squid', {'template': 'squid', 'settings': {**sz.squid(), 'loop_width': 12, 'junction_width_b': '0.3um'}},
          ('squid', {**sz.squid(), 'loop_width': 12, 'junction_width_b': 0.3}, None)),
         ('custom', {'template': 'custom', 'spec': _hand_spec()}, ('custom', None, _hand_spec()))]


@pytest.mark.parametrize('rotation', [0.0, 137.0])
@pytest.mark.parametrize('name, params, circuit', CASES, ids=[c[0] for c in CASES])
def test_it_draws_what_the_junction_circuit_draws_placed_there(name, params, circuit, rotation):
    out, shapes, layer = _built(params, rotation)
    spec = jj_circuit.placed(*circuit, at_um=(AT[0] * 1000, AT[1] * 1000), deg=rotation)
    want = jj_circuit.fab(spec)
    # the junction metal and the device shapes: in Metal's junction table, on their layers
    assert {s['kind'] for s in shapes if not s['subtract']} == {'junction'}
    for got, ref in ((layer(11, False), unary_union(list(want['metal'].values()))),
                     (layer(12, False), unary_union(list(want['device'].values())))):
        assert got.symmetric_difference(ref).area < NM_AREA and ref.area > 0.5
    # the cut-outs (the user's polygons): subtracted from the base metal, layer 1, through other components' metal too
    cuts = [s for s in shapes if s['subtract']]
    assert len(cuts) == len([p for p in spec['pads'] if p['cutout']]) and all(s['kind'] == 'poly' and s['layer'] == 1 and s.get('cuts_metal') for s in cuts)
    assert layer(1, True).symmetric_difference(unary_union(want['cut'])).area < NM_AREA
    # a pin on each pad's edge point, pointing out of the metal into the gap
    pins = {p['name']: p for p in out['instances']['J1']['ports']}
    assert set(pins) == {f'pad_{p["id"]}' for p in spec['pads']}
    for p in spec['pads']:
        pin = pins[f'pad_{p["id"]}']
        assert (pin['x'] * 1000, pin['y'] * 1000) == pytest.approx(tuple(p['at']), abs=1e-3)
        assert math.cos(math.radians(pin['angle'] - p['dir'])) == pytest.approx(1)
    # what the build tells the Design tab: the spec, in the component's own frame
    own = jj_circuit.resolve(*circuit)
    assert out['instances']['J1']['info']['spec'] == own


def test_it_is_in_the_library_with_the_template_as_a_choice_and_each_templates_settings():
    entry = next(e for e in engine_metal.library() if e['name'] == 'JunctionCircuit')
    assert entry['category'] == 'Junctions'  # the app's own part, not a custom component
    assert metal_custom.load()[1]['JunctionCircuit'] == metal_custom.INTERNAL_DIR
    params = {p['name']: p for p in entry['params']}
    assert params['template']['type'] == 'choice' and params['template']['choices'] == ['single', 'squid', 'custom']
    assert params['settings']['type'] == 'json' and params['settings']['default'] == {}
    assert params['settings']['template_defaults']['squid'] == jj_circuit.defaults('squid')
    assert set(params['settings']['template_defaults']['single'].values()) == {None}  # no size filled in
    assert set(params['settings']['template_defaults']) == {'single', 'squid'}
    assert params['spec']['type'] == 'json'
    assert {'jj_layer', 'device_layer', 'layer'} <= set(params)


def test_a_template_with_its_settings_not_set_says_which_to_set():
    out = engine_metal.build(_doc({'template': 'squid', 'settings': {**sz.squid(), 'loop_width': None, 'pad_side': ''}}))
    assert 'Set these first: pad_side, loop_width.' in out['errors']['J1']
    out = engine_metal.build(_doc({'template': 'single'}))
    assert 'Set these first: metal_gap, junction_offset, junction_gap, junction_width' in out['errors']['J1']


def test_a_custom_circuit_with_nothing_drawn_yet_builds_empty_and_a_bad_one_says_why():
    out = engine_metal.build(_doc({'template': 'custom'}))
    assert out['errors'] == {} and out['instances']['J1']['info']['spec'] == {'pads': [], 'wires': [], 'junctions': []}
    assert not [s for s in out['design']['shapes'] if s['component'] == 'J1']
    bad = _hand_spec()
    bad['junctions'][0]['width'] = 2.0  # wider than its wire
    out = engine_metal.build(_doc({'template': 'custom', 'spec': bad}))
    assert 'wider than its wire' in out['errors']['J1']


def test_converted_to_custom_it_draws_the_same():
    out, _shapes, layer = _built({'template': 'squid', 'settings': sz.squid()}, 30)
    custom = engine_metal.build(_doc({'template': 'custom', 'spec': out['instances']['J1']['info']['spec']}, 30))
    shapes = [s for s in custom['design']['shapes'] if s['component'] == 'J1' and s['layer'] == 11]
    assert unary_union([_shape(s) for s in shapes]).symmetric_difference(layer(11, False)).area < NM_AREA


def test_a_pad_pin_snaps_onto_a_metal_edge_as_a_cutouts_does():
    # the end of a TransmonCross's bottom arm (y = -0.2 mm): the pad's cut-out goes into the arm, the pad points down into the gap
    edge = {'element': 'cross', 'angle': 270, 'level': 0, 'piece': 0, 'along': 0}
    doc = {**BASE, 'chip': {'size_x': 2, 'size_y': 2},
           'instances': [{'id': 'Q', 'component': 'TransmonCross', 'x': 0, 'y': 0, 'rotation': 0, 'params': {}},
                         {'id': 'J1', 'component': 'JunctionCircuit', 'x': 0.5, 'y': 0.5, 'rotation': 0,
                          'params': {'template': 'squid', 'settings': sz.squid()}}],
           'connections': [{'id': 'e1', 'kind': 'snap', 'a': {'instance': 'Q', 'port': 'edge:cross'},
                            'b': {'instance': 'J1', 'port': 'pad_island'}, 'params': {'edge': edge}}]}
    out = engine_metal.build(doc)
    assert out['errors'] == {}
    pin = next(p for p in out['instances']['J1']['ports'] if p['name'] == 'pad_island')
    assert (pin['x'], pin['y'], pin['angle']) == pytest.approx((0, -0.2, 270))


def test_the_script_builds_it_too_inside_the_app_and_on_its_own(tmp_path):
    import subprocess
    import sys

    from backend.services import metal_capture
    from backend.services.geometry_export import export_design

    out = engine_metal.build(_doc({'template': 'squid', 'settings': sz.squid()}, 30))
    assert 'from junction_circuit import JunctionCircuit' in out['script']
    assert 'metal_internal' in out['script']  # its folder (the app's own parts) on the script's path
    metal_capture.install_gui_stub()
    ns = {}
    exec(compile(out['script'], 'design.py', 'exec'), ns)
    drawn = [s for s in export_design(ns['design'])['shapes'] if s['component'] == 'J1' and s['layer'] == 11]
    assert len(drawn) == len([s for s in out['design']['shapes'] if s['component'] == 'J1' and s['layer'] == 11])
    # on its own, from another folder (the app's folder not on the path): the component finds backend/ itself
    body = out['script'].split('gui = MetalGUI(design)')[0]
    path = tmp_path / 'design.py'
    path.write_text(body + "\nprint(len(design.components['J1'].pins))\n", encoding='utf-8')
    run = subprocess.run([sys.executable, str(path)], cwd=tmp_path, capture_output=True, text=True, timeout=600)
    assert run.returncode == 0, run.stderr[-2000:]
    assert run.stdout.strip().splitlines()[-1] == '2'  # a pin per pad
