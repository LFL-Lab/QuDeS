"""Driven-modal ports drawn on the design: lumped (line / edge) and wave."""
import pytest
from shapely.geometry import Polygon

from backend.services import ports, region
from backend.services.geometry_export import compute_ground


def _sq(x0, y0, x1, y1):
    return [[[x0, y0], [x1, y0], [x1, y1], [x0, y1], [x0, y0]]]


def _shape(i, comp, el, poly, subtract=False):
    return {'id': i, 'component': comp, 'element': el, 'kind': 'poly', 'layer': 1, 'chip': 'main',
            'subtract': subtract, 'helper': False, 'polygons': [poly], 'lines': []}


def _design():
    # A 10 um / 6 um CPW from the chip's left edge (x = -0.5 mm) to a
    # 100 x 100 um pad at x = 0, the pad in a cutout with 20 um to ground.
    shapes = [_shape(0, 'cpw', 'trace', _sq(-0.5, -0.005, -0.05, 0.005)),
              _shape(1, 'cpw', 'cut', _sq(-0.5, -0.011, -0.05, 0.011), subtract=True),
              _shape(2, 'lp', 'pad', _sq(-0.05, -0.05, 0.05, 0.05)),
              _shape(3, 'lp', 'cut', _sq(-0.07, -0.07, 0.07, 0.07), subtract=True)]
    chips = [{'name': 'main', 'bounds': [-0.5, -0.5, 0.5, 0.5]}]
    return {'units': 'mm', 'bounds': [-0.5, -0.5, 0.5, 0.5], 'chips': chips, 'layers': [1], 'shapes': shapes,
            'ground': compute_ground(chips, shapes), 'components': [{'name': 'cpw'}, {'name': 'lp'}],
            'variables': {}}


def test_lumped_from_edge_reaches_the_ground_plane():
    d = _design()
    prop = ports.propose(d, 'edge', [[0.05, -0.05], [0.05, 0.05]])  # the pad's right edge
    assert prop['kind'] == 'lumped' and prop['method'] == 'edge'
    assert prop['normal'] == pytest.approx([1, 0])  # out of the pad
    assert prop['length_um'] == pytest.approx(20, abs=1e-3)  # across the 20 um gap to ground
    (p,) = ports.normalize([{**prop, 'name': 'P1'}], d)
    assert Polygon(p['polygon'][0]).bounds == pytest.approx((0.05, -0.05, 0.07, 0.05))
    assert p['line'] == [[0.05, 0.0], [0.07, 0.0]]
    # Defaults: renormalized to 50 ohm, de-embedded.
    assert p['impedance_ohm'] == 50 and p['renormalize'] and p['deembed']
    with pytest.raises(ports.PortError):  # an edge facing no ground
        ports.propose({**d, 'ground': []}, 'edge', [[0.05, -0.05], [0.05, 0.05]])


def test_lumped_line_is_a_rectangle_around_the_line():
    d = _design()
    (p,) = ports.normalize([{'kind': 'lumped', 'method': 'line', 'name': 'P1', 'a': [0.05, 0], 'b': [0.07, 0],
                             'width_um': 30}], d)
    assert Polygon(p['polygon'][0]).bounds == pytest.approx((0.05, -0.015, 0.07, 0.015))
    assert p['line'] == [[0.05, 0], [0.07, 0]]
    assert ports.validate([p], d)[0]['error'] is None


def test_wave_port_on_a_cpw_at_the_chip_edge():
    d = _design()
    # Picking the trace's end edge on the chip boundary.
    prop = ports.propose(d, 'wave', [[-0.5, -0.005], [-0.5, 0.005]])
    assert prop['center'] == pytest.approx([-0.5, 0], abs=1e-6)
    assert prop['normal'] == pytest.approx([1, 0])  # into the chip
    assert prop['trace_um'] == pytest.approx(10, abs=1e-3) and prop['gap_um'] == pytest.approx(6, abs=1e-3)
    assert prop['width_um'] == pytest.approx(8 * 22)  # 8 x (trace + 2 gaps)
    # The chip outline clicked beside the trace: centered where clicked.
    side = ports.propose(d, 'wave', [[-0.5, -0.5], [-0.5, 0.5]], at=[-0.5, 0.3], source='chip')
    assert side['center'] == pytest.approx([-0.5, 0.3]) and side['trace_um'] is None
    (p,) = ports.normalize([{**prop, 'name': 'W1'}], d)
    assert p['deembed'] and p['deembed_um'] == 0 and p['impedance_ohm'] == 50
    # Default line: seen from outside (from -x, looking +x, z up) the right-hand
    # gap is at -y; from the trace's edge (-5 um) to the ground's (-11 um).
    assert p['line'] == [[-0.5, -0.005], [-0.5, -0.011]]
    assert ports.validate([p], d)[0]['error'] is None


def test_wave_port_off_the_region_edge_is_an_error():
    d = _design()
    (p,) = ports.normalize([{**ports.propose(d, 'wave', [[-0.5, -0.005], [-0.5, 0.005]]), 'name': 'W1'}], d)
    # A cut at x = -0.3 mm: the region's left edge moves in; the port is left inside.
    spec = region.normalize({'method': 'cut', 'rect': [-0.3, -0.3, 0.3, 0.3], 'cuts': {'x': [-0.3], 'y': []},
                             'extend': {'left': 0, 'right': 0, 'top': 0, 'bottom': 0}})
    cut = region.apply_region({**d, 'ports': [p]}, spec)
    (bad,) = ports.validate(cut['ports'], cut)
    assert 'Not on the edge of the chip region' in bad['error']
    # Too wide for the side it is on.
    (wide,) = ports.validate(ports.normalize([{**p, 'width_um': 2000}], d), d)
    assert 'wider' in wide['error']


def test_ports_are_kept_and_checked_by_the_loader(monkeypatch, tmp_path):
    from backend.services import design_loader

    d = _design()
    monkeypatch.setattr(design_loader, '_current', {'ok': True, 'design': d, 'script_path': str(tmp_path / 'x.py')})
    monkeypatch.setattr(design_loader, '_save_cache', lambda: None)
    prop = design_loader.propose_port('wave', [[-0.5, -0.005], [-0.5, 0.005]])
    res = design_loader.set_ports([{**prop, 'id': 'p1', 'name': 'W1'}])
    (p,) = res['design']['ports']
    assert p['name'] == 'W1' and p['error'] is None
    with pytest.raises(ports.PortError):
        design_loader.set_ports([{**prop, 'name': 'W1'}, {**prop, 'name': 'W1'}])  # duplicate names


def test_wave_port_drawn_integration_line_and_mesh():
    d = _design()
    prop = ports.propose(d, 'wave', [[-0.5, -0.005], [-0.5, 0.005]])
    (auto,) = ports.normalize([{**prop, 'name': 'W1'}], d)
    # Automatic line: trace edge to ground (one 6 um gap) -> the fine mesh rule proposes half of it, 3 um.
    assert auto['line_user'] is None and ports.auto_mesh_um(auto, 1000.0) == pytest.approx(3)
    assert not any(k.startswith('mesh_') for k in auto)  # a port has no mesh settings: that is a rule (port_mesh.py)
    # Drawn in the x-y plane, a little inside the chip: used along the edge.
    drawn = {**prop, 'name': 'W1', 'line_user': [[-0.49, 0.0], [-0.48, 0.03]]}
    (p,) = ports.normalize([drawn], d)
    (ax, ay), (bx, by) = p['line']
    assert (ax, bx) == pytest.approx((-0.5, -0.5)) and (ay, by) == pytest.approx((0.0, 0.03))
    assert ports.auto_mesh_um(p, 1000.0) == pytest.approx(15)  # half of 30 um
    assert ports.validate([p], d)[0]['error'] is None
    # Across the edge (nothing along it), or past the port: errors.
    (across,) = ports.validate(ports.normalize([{**prop, 'name': 'W1', 'line_user': [[-0.49, 0], [-0.4, 0]]}], d), d)
    assert 'along' in across['error']
    (past,) = ports.validate(ports.normalize([{**prop, 'name': 'W1', 'line_user': [[-0.49, 0], [-0.49, 0.2]]}], d), d)
    assert 'past the port' in past['error']


def test_zero_thickness_metal_is_a_sheet():
    from backend.services.ansys_build import Builder

    assert Builder.layer_solid({'model': 'solid', 'thickness': 150})
    assert not Builder.layer_solid({'model': 'solid', 'thickness': 0})
    assert Builder.layer_thickness_um({'thickness': 0}) == 0
    assert Builder.layer_thickness_um({'model': 'sheet'}) == 0  # a sheet needs none
    assert not Builder.layer_solid({'model': 'sheet', 'thickness': 150})


def test_wave_ports_without_a_drawn_line_get_the_automatic_one():
    d = _design()
    (p,) = ports.normalize([{**ports.propose(d, 'wave', [[-0.5, -0.005], [-0.5, 0.005]]), 'name': 'W1'}], d)
    without_line_user = {k: v for k, v in p.items() if k != 'line_user'}
    (v,) = ports.validate([without_line_user], d)
    assert v['line_user'] is None and v['error'] is None



def _top_design():
    # A CPW running into the chip's top edge (y = 0.5 mm) at x = 0.2 mm.
    shapes = [_shape(0, 'cpw', 'trace', _sq(0.195, 0.1, 0.205, 0.5)),
              _shape(1, 'cpw', 'cut', _sq(0.189, 0.1, 0.211, 0.5), subtract=True)]
    chips = [{'name': 'main', 'bounds': [-0.5, -0.5, 0.5, 0.5]}]
    return {'units': 'mm', 'bounds': chips[0]['bounds'], 'chips': chips, 'layers': [1], 'shapes': shapes,
            'ground': compute_ground(chips, shapes), 'components': [{'name': 'cpw'}], 'variables': {}}


def test_default_line_is_the_right_gap_seen_from_outside():
    d = _top_design()
    # Clicking the chip outline 40 um beside the CPW: centered on the trace.
    prop = ports.propose(d, 'wave', [[-0.5, 0.5], [0.5, 0.5]], at=[0.24, 0.5], source='chip')
    assert prop['center'] == pytest.approx([0.2, 0.5], abs=1e-9)
    assert prop['trace_um'] == pytest.approx(10) and prop['gap_um'] == pytest.approx(6)
    (p,) = ports.normalize([{**prop, 'name': 'W1'}], d)
    # From above the top edge looking in (-y), z up: right is -x. Trace edge
    # (x = 0.195) -> ground edge (x = 0.189).
    assert p['line'] == [[0.195, 0.5], [0.189, 0.5]]
    assert ports.auto_mesh_um(p, 1000.0) == pytest.approx(3)
    # Found again from the geometry: a port placed off-center still gets it.
    (q,) = ports.normalize([{**prop, 'name': 'W1', 'center': [0.23, 0.5], 'trace_um': None, 'gap_um': None}], d)
    assert q['line'] == [[0.195, 0.5], [0.189, 0.5]] and q['trace_um'] == pytest.approx(10)
    # No CPW under the port: no default line (and no mesh).
    (r,) = ports.normalize([{**prop, 'name': 'W1', 'center': [-0.3, 0.5], 'width_um': 50}], d)
    assert r['line'] is None and ports.auto_mesh_um(r, 1000.0) is None


def test_wave_port_local_mesh_window_around_the_cpw():
    """mesh_window(design, port + window settings) - what a wave port's fine-mesh rule (port_mesh.py)
    restricts the mesh to. The settings live on the rule, not on the port."""
    d = _design()
    prop = ports.propose(d, 'wave', [[-0.5, -0.005], [-0.5, 0.005]])
    (p,) = ports.normalize([{**prop, 'name': 'W1'}], d)
    on = {**p, 'mesh_local': True, **ports.MESH_WINDOW_DEFAULTS}
    # Defaults: 6 um past each ground edge (+-11 um), 2 um above / below.
    assert ports.MESH_WINDOW_DEFAULTS == {'mesh_left_um': 6.0, 'mesh_right_um': 6.0, 'mesh_above_um': 2.0, 'mesh_below_um': 2.0}
    # Left to right seen from outside (right = -y here).
    assert sum(ports.mesh_window(d, on), []) == pytest.approx([-0.5, 0.017, -0.5, -0.017])
    assert sum(ports.mesh_window(d, {**on, 'mesh_left_um': 1, 'mesh_right_um': 20}), []) == pytest.approx(
        [-0.5, 0.012, -0.5, -0.031])
    assert ports.mesh_window(d, {**on, 'mesh_local': False}) is None
    # No CPW at the port: no window (the whole port is meshed).
    side = ports.propose(d, 'wave', [[-0.5, -0.5], [-0.5, 0.5]], at=[-0.5, 0.3], source='chip')
    (w,) = ports.normalize([{**side, 'name': 'W2'}], d)
    assert ports.mesh_window(d, {**w, 'mesh_local': True, **ports.MESH_WINDOW_DEFAULTS}) is None


def test_wave_port_bottom_z_is_kept_blank_centers_it():
    d = _design()
    prop = ports.propose(d, 'wave', [[-0.5, -0.005], [-0.5, 0.005]])
    assert prop.get('z0_um') is None
    (centered,) = ports.normalize([{**prop, 'name': 'W1'}], d)
    assert centered['z0_um'] is None  # centered on the metal
    (low,) = ports.normalize([{**prop, 'name': 'W1', 'z0_um': -350}], d)
    assert low['z0_um'] == -350.0
    (blank,) = ports.normalize([{**prop, 'name': 'W1', 'z0_um': ''}], d)
    assert blank['z0_um'] is None
    with pytest.raises(ports.PortError, match='bottom z must be a number'):
        ports.normalize([{**prop, 'name': 'W1', 'z0_um': 'low'}], d)


@pytest.mark.parametrize('field, words', [('width_um', 'the width'), ('height_um', 'the height'),
                                          ('deembed_um', 'the de-embedding length'), ('trace_um', 'the trace width'),
                                          ('gap_um', 'the gap'), ('impedance_ohm', 'the impedance')])
def test_a_wave_port_value_that_is_not_a_number_is_a_port_error_naming_it(field, words):
    d = _design()
    prop = ports.propose(d, 'wave', [[-0.5, -0.005], [-0.5, 0.005]])
    with pytest.raises(ports.PortError, match=f'W1: {words} .* must be a number'):
        ports.normalize([{**prop, 'name': 'W1', field: 'wide'}], d)
