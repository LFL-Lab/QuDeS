"""The connectivity check (services/connectivity.py) on small hand-made layouts: one finding of each kind, and none on a
clean layout - for a ground given as the plane alone (Qiskit Metal) and as all the layer's metal (gdsfactory, gdswell)."""
import copy

from shapely.geometry import box
from shapely.ops import unary_union

from backend.services import connectivity as cn

CHIP = box(-1.0, -0.5, 1.0, 0.5)


def _poly(g):
    return [[[list(map(float, p)) for p in g.exterior.coords]] + [[list(map(float, p)) for p in r.coords] for r in g.interiors]]


def _polys(g):
    return [q for p in (g.geoms if hasattr(g, 'geoms') else [g]) for q in _poly(p)]


def _shape(comp, g, subtract=False, kind='poly', layer=1, element=None):
    s = {'component': comp, 'kind': kind, 'subtract': subtract, 'layer': layer, 'polygons': _polys(g)}
    if element:
        s['element'] = element
    return s


def _pin(name, x, y, angle):
    return {'name': name, 'x': x, 'y': y, 'angle': angle, 'width': 0.01, 'gap': 0.006}


def layout(trace_end_gap=True, trace_x0=0.2, ground_with_traces=False):
    """P (a pad, pin o) snapped to T (a trace, pins i and o, open at its far end), and Q (two pads and a junction) - in mm."""
    shapes = [
        _shape('P', box(0.1, -0.05, 0.2, 0.05)), _shape('P', box(0.09, -0.06, 0.21, 0.06), subtract=True),
        _shape('T', box(trace_x0, -0.005, 0.8, 0.005)),
        _shape('T', box(0.2, -0.011, 0.806 if trace_end_gap else 0.8, 0.011), subtract=True),
        _shape('Q', box(0.4, 0.2, 0.45, 0.25)), _shape('Q', box(0.4, 0.27, 0.45, 0.32)),
        _shape('Q', box(0.42, 0.25, 0.43, 0.27), kind='junction'),
        _shape('Q', box(0.38, 0.18, 0.47, 0.34), subtract=True),
    ]
    netlist = {'instances': {'P': {'component': 'Pad', 'ports': [_pin('o', 0.2, 0.0, 0)]},
                             'T': {'component': 'Trace', 'ports': [_pin('i', 0.2, 0.0, 180), _pin('o', 0.8, 0.0, 0)]},
                             'Q': {'component': 'Qubit', 'ports': []}},
               'connections': [{'id': 'c1', 'kind': 'snap', 'a': {'instance': 'P', 'port': 'o'}, 'b': {'instance': 'T', 'port': 'i'}}]}
    return _finish({'units': 'mm', 'shapes': shapes, 'qudes_netlist': netlist}, ground_with_traces)


def _finish(design, ground_with_traces=False):
    cuts = unary_union([_g(s) for s in design['shapes'] if s['subtract']])
    plane = CHIP.difference(cuts)
    if ground_with_traces:  # gdsfactory / gdswell: the ground is all the layer's metal
        plane = unary_union([plane] + [_g(s) for s in design['shapes'] if not s['subtract'] and s['kind'] != 'junction'])
    design['ground'] = [{'layer': 1, 'polygons': _polys(plane)}]
    return design


def _g(s):
    from shapely.geometry import Polygon
    return unary_union([Polygon(p[0], p[1:]) for p in s['polygons']])


def rules(result):
    return {r['id']: r['count'] for r in result['rules'] if r['count']}


def test_a_clean_layout_has_no_findings():
    r = cn.check_design(layout())
    assert rules(r) == {} and r['counts'] == {'error': 0, 'warning': 0}
    assert r['deck'] == cn.LABEL and r['unit'] == 'mm'


def test_a_ground_given_with_the_traces_in_it_is_the_plane_alone():
    assert rules(cn.check_design(layout(ground_with_traces=True))) == {}


def test_an_open_end_without_its_gap_is_a_short_to_ground_marked_at_the_end():
    r = cn.check_design(layout(trace_end_gap=False))
    assert rules(r) == {'C1': 1}
    m = r['markers'][0]
    assert 'ground' in m['message'] and 'net P.o, T.i' in m['message']
    x0, y0, x1, y1 = m['bbox']
    assert 0.799 < x0 < 0.8 < x1 < 0.801 and y0 < 0 < y1


def test_a_short_to_ground_termination_is_meant():
    d = layout(trace_end_gap=True)
    d['shapes'].append(_shape('T', box(0.8, -0.005, 0.806, 0.005), element='t1_short'))
    d = _finish(d)
    assert rules(cn.check_design(d)) == {}


def test_a_trace_that_stops_short_of_its_pin_is_an_open():
    r = cn.check_design(layout(trace_x0=0.205))
    assert rules(r) == {'C2': 1}
    assert '5.00 um apart' in r['markers'][0]['message']


def test_metal_over_a_junction_shorts_it_and_a_missing_pad_leaves_it_without_metal():
    d = layout()
    d['shapes'].append(_shape('BR', box(0.41, 0.24, 0.44, 0.28)))
    r = cn.check_design(_finish(d))
    assert rules(r).get('C3') == 1 and 'junction Q' in next(m for m in r['markers'] if m['rule'] == 'C3')['message']
    d = layout()
    d['shapes'] = [s for s in d['shapes'] if not (s['component'] == 'Q' and s['kind'] == 'poly' and not s['subtract']
                                                  and _g(s).bounds[1] > 0.26)]
    assert rules(cn.check_design(_finish(d))) == {'C4': 1}


def test_metal_with_no_pin_junction_or_ground_floats():
    d = layout()
    d['shapes'] += [_shape('F', box(0.6, 0.3, 0.62, 0.32)), _shape('F', box(0.58, 0.28, 0.64, 0.34), subtract=True)]
    r = cn.check_design(_finish(d))
    assert rules(r) == {'C5': 1} and r['markers'][0]['message'].startswith('F:')


def test_a_ground_island_unless_an_airbridge_lands_on_both_sides():
    d = layout()
    ring = box(-0.5, -0.2, -0.3, 0.0).difference(box(-0.49, -0.19, -0.31, -0.01))
    d['shapes'].append(_shape('RING', ring, subtract=True))
    d = _finish(d)
    r = cn.check_design(d)
    assert rules(r) == {'C6': 1}
    bridged = copy.deepcopy(d)
    bridged['shapes'].append(_shape('AB1', box(-0.52, -0.1, -0.47, -0.09), layer=33))
    bridged['qudes_netlist']['instances']['AB1'] = {'component': 'Airbridge', 'ports': []}
    assert rules(cn.check_design(bridged)) == {}


def test_two_nets_joined_by_stray_metal_are_marked_where_it_is():
    d = layout()
    # a second pad R with its own pin, and a stray strip from it to P
    d['shapes'] += [_shape('R', box(0.1, 0.1, 0.2, 0.15)), _shape('R', box(0.09, 0.05, 0.21, 0.16), subtract=True),
                    _shape('S', box(0.14, 0.05, 0.16, 0.1))]
    d['qudes_netlist']['instances']['R'] = {'component': 'Pad', 'ports': [_pin('o', 0.2, 0.125, 0)]}
    r = cn.check_design(_finish(d))
    assert rules(r) == {'C1': 1}
    m = r['markers'][0]
    assert 'through S' in m['message'] and m['bbox'][0] >= 0.139 and m['bbox'][2] <= 0.161


def test_without_pins_only_floating_metal_and_ground_islands_are_checked():
    d = layout()
    d['qudes_netlist'] = {}
    r = cn.check_design(d)
    assert any('No pins' in n for n in r['notes'])
