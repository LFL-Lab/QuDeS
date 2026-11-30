"""Driven-modal ports (services/ports.py): the branches test_ports.py does
not reach - validation errors, CPW detection corner cases, the local mesh
window's fallbacks and clamps, ports without line_user and region checks.

Data model: design['ports'] = [{id, name, kind 'lumped' | 'wave', layer,
impedance_ohm, renormalize, deembed, ...}]. Lumped 'line' ports carry a/b and
width_um, lumped 'edge' ports edge/normal/length_um; wave ports edge,
center, normal (into the chip), width_um, height_um, deembed_um, trace_um,
gap_um, line_user (the mesh around a port is a rule: see
services/port_mesh.py). Derived: polygon, line, error.

Test design: a 10 um trace with 6 um gaps from the chip's left edge
(x = -0.5 mm) to a 100 um pad in a cutout with 20 um to ground.
"""
import pytest

from backend.services import ports
from backend.services.geometry_export import compute_ground


def _sq(x0, y0, x1, y1):
    return [[[x0, y0], [x1, y0], [x1, y1], [x0, y1], [x0, y0]]]


def _shape(i, comp, el, poly, subtract=False):
    return {'id': i, 'component': comp, 'element': el, 'kind': 'poly', 'layer': 1, 'chip': 'main',
            'subtract': subtract, 'helper': False, 'polygons': [poly], 'lines': []}


def _design(cpw_cut=(-0.011, 0.011)):
    shapes = [_shape(0, 'cpw', 'trace', _sq(-0.5, -0.005, -0.05, 0.005)),
              _shape(1, 'cpw', 'cut', _sq(-0.5, cpw_cut[0], -0.05, cpw_cut[1]), subtract=True),
              _shape(2, 'lp', 'pad', _sq(-0.05, -0.05, 0.05, 0.05)),
              _shape(3, 'lp', 'cut', _sq(-0.07, -0.07, 0.07, 0.07), subtract=True)]
    chips = [{'name': 'main', 'bounds': [-0.5, -0.5, 0.5, 0.5]}]
    return {'units': 'mm', 'bounds': [-0.5, -0.5, 0.5, 0.5], 'chips': chips, 'layers': [1], 'shapes': shapes,
            'ground': compute_ground(chips, shapes), 'components': [{'name': 'cpw'}, {'name': 'lp'}]}


EDGE = [[-0.5, -0.005], [-0.5, 0.005]]  # the trace's end on the chip's left edge


def _wave(d, **kw):
    return {**ports.propose(d, 'wave', EDGE), 'name': 'W1', **kw}


def test_unit_ray_and_unknown_kind():
    """Geometry helpers: a zero-length edge is a PortError; _ray finds the
    first hit along a direction (None for no geometry or no hit); an unknown
    port kind in propose() is rejected."""
    with pytest.raises(ports.PortError, match='no length'):
        ports._unit([0, 0], [0, 0])
    assert ports._unit([0, 0], [3, 4]) == (0.6, 0.8, 5.0)
    from shapely.geometry import box

    assert ports._ray(None, (0, 0), (1, 0), 10, 0.1) is None
    assert ports._ray(box(5, -1, 6, 1), (0, 0), (1, 0), 10, 0.1) == pytest.approx(5)
    assert ports._ray(box(5, -1, 6, 1), (0, 0), (-1, 0), 10, 0.1) is None
    with pytest.raises(ports.PortError, match='Unknown port kind'):
        ports.propose(_design(), 'magic', EDGE)


def test_layer_and_chip_helpers():
    """_layer picks the design's first layer unless one is given; _chip falls
    back to the design bounds without a chip entry."""
    d = _design()
    assert ports._layer(d, None) == 1 and ports._layer(d, '2') == 2
    assert ports._layer({'shapes': []}, None) == 1
    assert ports._chip({'bounds': [0, 0, 1, 1]}) == [0, 0, 1, 1]


def test_cpw_at_positions_and_misses():
    """cpw_at() measures along r = (ny, -nx) ("right" seen from outside): the
    trace's two edges (lo, hi), the ground edge beyond hi (gnd) and before lo
    (gnd_lo). No signal metal near the center, or no ground beyond it: None."""
    d = _design()
    c = ports.cpw_at(d, 1, (-0.5, 0.0), (1.0, 0.0), 0.1)
    assert (c['lo'], c['hi'], c['gnd'], c['gnd_lo']) == pytest.approx((-0.005, 0.005, 0.011, -0.011), abs=1e-9)
    assert ports.cpw_at(d, 1, (-0.5, 0.3), (1.0, 0.0), 0.05) is None  # nothing within reach
    assert ports.cpw_at({**d, 'ground': []}, 1, (-0.5, 0.0), (1.0, 0.0), 0.1) is None


def test_gnd_lo_missing_and_mesh_window_fallback_and_clamp():
    """With no ground on the left of the trace (cutout open to the chip top),
    gnd_lo is None and the mesh window mirrors the right-hand gap; the
    window is always clamped to the port's own width."""
    d = _design(cpw_cut=(-0.011, 0.5))
    c = ports.cpw_at(d, 1, (-0.5, 0.0), (1.0, 0.0), 0.1)
    assert c['gnd_lo'] is None and c['gnd'] == pytest.approx(0.011)
    win = {'mesh_local': True, **ports.MESH_WINDOW_DEFAULTS}
    (p,) = ports.normalize([_wave(d)], d)
    assert sum(ports.mesh_window(d, {**p, **win}), []) == pytest.approx([-0.5, 0.017, -0.5, -0.017])
    (narrow,) = ports.normalize([_wave(d, width_um=20)], d)
    assert sum(ports.mesh_window(d, {**narrow, **win}), []) == pytest.approx([-0.5, 0.01, -0.5, -0.01])


def test_propose_wave_normal_points_into_the_chip_either_way_round():
    """Whichever way the edge is drawn, a wave port's normal points into the
    chip; a click on the chip outline beyond the edge is clamped onto it; the
    port is never narrower than 10 um."""
    d = _design()
    a = ports.propose(d, 'wave', EDGE)
    b = ports.propose(d, 'wave', EDGE[::-1])
    assert a['normal'] == pytest.approx([1, 0]) and b['normal'] == pytest.approx([1, 0])
    clamped = ports.propose(d, 'wave', [[-0.5, -0.5], [-0.5, 0.5]], at=[-0.5, 3.0], source='chip')
    assert clamped['center'] == pytest.approx([-0.5, 0.5])
    assert clamped['width_um'] == ports.DEFAULT_WAVE_UM and clamped['gap_um'] is None
    tiny = _design()
    tiny['shapes'][0]['polygons'] = [_sq(-0.5, -0.0001, -0.05, 0.0001)]
    tiny['shapes'][1]['polygons'] = [_sq(-0.5, -0.0002, -0.05, 0.0002)]
    tiny['ground'] = compute_ground(tiny['chips'], tiny['shapes'])
    w = ports.propose(tiny, 'wave', [[-0.5, -0.0001], [-0.5, 0.0001]])
    assert w['width_um'] == 10.0  # 8 x 0.4 um would be 3.2 um


@pytest.mark.parametrize('spec, msg', [
    ({'kind': 'coax'}, 'kind must be lumped or wave'),
    ({'kind': 'lumped', 'name': '  '}, 'has no name'),
    ({'kind': 'lumped', 'impedance_ohm': -50, 'a': [0, 0], 'b': [1, 0]}, 'impedance must be positive'),
    ({'kind': 'lumped', 'a': None, 'b': [1, 0]}, 'the start point is required'),
    ({'kind': 'lumped', 'a': [0, 0], 'b': [0, 0]}, 'no length'),
    ({'kind': 'lumped', 'a': [0, 0], 'b': [0.01, 0], 'width_um': -1}, 'width must be positive'),
    ({'kind': 'lumped', 'method': 'edge', 'edge': [[0, 0], [0, 0.01]], 'normal': [0, 0]}, 'needs a direction'),
    ({'kind': 'lumped', 'method': 'edge', 'edge': [[0, 0], [0, 0.01]], 'normal': [1, 0]}, 'length must be positive'),
    ({'kind': 'lumped', 'method': 'edge'}, 'the edge is required'),
    ({'kind': 'lumped', 'method': 'via'}, 'unknown lumped port method'),
    ({'kind': 'wave', 'edge': EDGE, 'center': [-0.5, 0], 'normal': [0, 0]}, 'needs a direction'),
    ({'kind': 'wave', 'edge': EDGE, 'center': None, 'normal': [1, 0]}, 'the center is required'),
    ({'kind': 'wave', 'edge': EDGE, 'center': [-0.5, 0], 'normal': [1, 0], 'height_um': -1}, 'width and height'),
    ({'kind': 'wave', 'edge': EDGE, 'center': [-0.5, 0], 'normal': [1, 0],
      'line_user': [[-0.5, 0], [-0.5, 0.01], [-0.5, 0.02]]}, 'needs two points'),
])
def test_normalize_rejects_bad_ports(spec, msg):
    """normalize() turns every malformed port from the UI into a PortError
    with the port's name or number in the message."""
    with pytest.raises(ports.PortError, match=msg):
        ports.normalize([spec], _design())


def test_normalize_defaults_ids_names_and_flags():
    """Unnamed ports are Port<N> with id p<N>; renormalize / deembed default
    on and can be switched off; a lumped port's method defaults to 'line'
    with a 10 um width; an edge normal is normalized to unit length."""
    d = _design()
    a, b = ports.normalize([
        {'kind': 'lumped', 'a': [0.05, 0], 'b': [0.07, 0], 'renormalize': False, 'deembed': False},
        {'kind': 'lumped', 'method': 'edge', 'edge': [[0.05, -0.05], [0.05, 0.05]], 'normal': [3, 0],
         'length_um': 20},
    ], d)
    assert (a['id'], a['name'], a['method'], a['width_um']) == ('p1', 'Port1', 'line', ports.DEFAULT_LINE_WIDTH_UM)
    assert a['renormalize'] is False and a['deembed'] is False
    assert b['normal'] == [1.0, 0.0] and b['name'] == 'Port2'


def test_wave_geometry_and_auto_mesh():
    """geometry() of a wave port: a 2 um thin footprint along the boundary,
    width_um long, just inside the chip; its line comes from trace/gap when
    known (else None). auto_mesh_um is half the line (min 0.1 um), None
    without a line."""
    port = {'kind': 'wave', 'center': [0.0, 0.0], 'normal': [1.0, 0.0], 'width_um': 100.0,
            'trace_um': 10.0, 'gap_um': 6.0}
    g = ports.geometry(port, 1000.0)
    xs = [x for x, _ in g['polygon']]
    ys = [y for _, y in g['polygon']]
    assert (min(xs), max(xs)) == pytest.approx((0, 0.002)) and (min(ys), max(ys)) == pytest.approx((-0.05, 0.05))
    assert g['line'] == [[0.0, -0.005], [0.0, -0.011]]
    assert ports.geometry({**port, 'trace_um': None}, 1000.0)['line'] is None
    assert ports.auto_mesh_um({'line': None}, 1000.0) is None
    assert ports.auto_mesh_um({'line': [[0, 0], [0, 0.00001]]}, 1000.0) == 0.1


def test_validate_empty_lumped_region_check_and_a_port_without_line_user():
    """validate(): no ports -> []; a lumped port whose footprint leaves the
    simulated chip gets an 'Outside' error; a wave port without a
    line_user key gets line_user None."""
    d = _design()
    assert ports.validate([], d) == []
    inside, outside = ports.normalize([
        {'kind': 'lumped', 'name': 'in', 'a': [0.05, 0], 'b': [0.07, 0]},
        {'kind': 'lumped', 'name': 'out', 'a': [0.45, 0], 'b': [0.6, 0]},
    ], d)
    v_in, v_out = ports.validate([inside, outside], d)
    assert v_in['error'] is None and 'Outside the simulated region' in v_out['error']
    (w,) = ports.normalize([_wave(d)], d)
    without_line_user = {k: v for k, v in w.items() if k != 'line_user'}
    (v,) = ports.validate([without_line_user], d)
    assert v['line_user'] is None and v['error'] is None


def test_validate_wave_port_on_the_top_edge_and_too_wide():
    """A wave port on a horizontal chip edge is checked against the chip's
    width (x); wider than that side is an error."""
    d = _design()
    port = {'kind': 'wave', 'name': 'T', 'edge': [[-0.5, 0.5], [0.5, 0.5]], 'center': [0.0, 0.5],
            'normal': [0, -1], 'width_um': 200}
    (p,) = ports.normalize([port], d)
    (ok,) = ports.validate([p], d)
    assert ok['error'] is None
    (wide,) = ports.validate(ports.normalize([{**port, 'width_um': 1200}], d), d)
    assert 'wider than that side' in wide['error']
