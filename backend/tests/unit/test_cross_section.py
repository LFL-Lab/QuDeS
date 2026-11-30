"""The 2D cross-section along a line (services/cross_section.py), the geometry both Q2D and Palace's mode analysis solve:
the line from the model settings, which metal it crosses (per layer, with elevation / thickness), ground against signal,
net names, and the errors that tell the user what to change.

Design used: 1 x 1 mm chip, a CPW along y (trace x -5..5 um in a cutout x -11..11 um) on layer 1 and a pad on layer 2."""
import pytest

from backend.services import cross_section as xs
from backend.services.cross_section import CrossSectionError
from backend.services.geometry_export import compute_ground


def _sq(x0, y0, x1, y1):
    return [[[x0, y0], [x1, y0], [x1, y1], [x0, y1], [x0, y0]]]


def _shape(i, comp, el, poly, subtract=False, layer=1):
    return {'id': i, 'component': comp, 'element': el, 'kind': 'poly', 'layer': layer, 'chip': 'main',
            'subtract': subtract, 'helper': False, 'polygons': [poly], 'lines': []}


def design(extra=()):
    shapes = [_shape(0, 'cpw', 'trace', _sq(-0.005, -0.38, 0.005, 0.38)),
              _shape(1, 'cpw', 'cut', _sq(-0.011, -0.4, 0.011, 0.4), True), *extra]
    chips = [{'name': 'main', 'bounds': [-0.5, -0.5, 0.5, 0.5]}]
    return {'units': 'mm', 'bounds': chips[0]['bounds'], 'chips': chips, 'layers': sorted({s['layer'] for s in shapes}),
            'shapes': shapes, 'ground': compute_ground(chips, shapes)}


def model(**over):
    m = {'substrate_thickness': 430, 'substrate_material': 'silicon', 'ground_as_metal': True,
         'layers': [{'layer': 1, 'name': 'Metal', 'include': True, 'thickness': 150, 'model': 'solid', 'elevation': 0,
                     'material': 'aluminum'}],
         'xsec_x1': -0.05, 'xsec_y1': 0.0, 'xsec_x2': 0.05, 'xsec_y2': 0.0}
    m.update(over)
    return m


def conductors(result, layer=0):
    return result['layers'][layer]['conductors']


# ---------------------------------------------------------------- the line

def test_the_line_is_read_in_mm_and_returned_in_um():
    assert xs.line_from_model(model()) == ((-50.0, 0.0), (50.0, 0.0))


@pytest.mark.parametrize('missing', ['xsec_x1', 'xsec_y1', 'xsec_x2', 'xsec_y2'])
def test_a_missing_end_point_says_to_draw_the_line(missing):
    with pytest.raises(CrossSectionError, match='Draw the cross-section line'):
        xs.line_from_model(model(**{missing: None}))
    with pytest.raises(CrossSectionError, match='Draw the cross-section line'):
        xs.line_from_model(model(**{missing: ''}))


def test_a_line_shorter_than_a_micrometer_is_refused():
    with pytest.raises(CrossSectionError, match='shorter than 1 um'):
        xs.line_from_model(model(xsec_x2=-0.0499))


# ---------------------------------------------------------------- what it crosses

def test_a_line_across_a_cpw_gives_ground_signal_ground_with_the_gaps_between():
    r = xs.build(design(), model())
    assert r['length_um'] == pytest.approx(100) and r['width_um'] == pytest.approx(100)
    ground = [c for c in conductors(r) if c['ground']]
    signal = [c for c in conductors(r) if not c['ground']]
    assert len(ground) == 1 and ground[0]['net'] == 'ground'
    # the one ground body is crossed twice: the plane left and right of the cutout (x -50..-11 and 11..50)
    assert ground[0]['intervals'] == [pytest.approx([0, 39], abs=0.01), pytest.approx([61, 100], abs=0.01)]
    assert [c['net'] for c in signal] == ['cpw'] and signal[0]['intervals'] == [pytest.approx([45, 55], abs=0.01)]
    assert r['nets'] == {'signals': ['cpw'], 'ground': True}


def test_reversing_the_line_mirrors_the_cross_section():
    r = xs.build(design(), model(xsec_x1=0.05, xsec_x2=-0.05))
    sig = [c for c in conductors(r) if not c['ground']][0]
    assert sig['intervals'] == [pytest.approx([45, 55], abs=0.01)]  # symmetric: the same here
    r = xs.build(design(), model(xsec_x1=-0.02, xsec_x2=0.05))  # starts 15 um left of the trace's edge
    sig = [c for c in conductors(r) if not c['ground']][0]
    assert sig['intervals'] == [pytest.approx([15, 25], abs=0.01)]


def test_a_slanted_line_gives_distances_along_the_line():
    # 45 degrees: the trace (10 um wide) is crossed over 10 / sin(45) um
    r = xs.build(design(), model(xsec_x1=-0.05, xsec_y1=-0.05, xsec_x2=0.05, xsec_y2=0.05))
    sig = [c for c in conductors(r) if not c['ground']][0]
    (a, b), = sig['intervals']
    assert b - a == pytest.approx(10 * 2 ** 0.5, abs=0.02) and r['length_um'] == pytest.approx(100 * 2 ** 0.5)


def test_layers_carry_their_elevation_thickness_and_material():
    m = model(layers=[{'layer': 1, 'name': 'Base Metal', 'include': True, 'thickness': 300, 'model': 'solid',
                       'elevation': 0.1, 'material': 'niobium'}])
    r = xs.build(design(), m)
    row = r['layers'][0]
    assert (row['layer'], row['name'], row['material'], row['sheet']) == (1, 'Base_Metal', 'niobium', False)
    assert (row['z0_um'], row['z1_um'], row['thickness_um']) == (0.1, pytest.approx(0.4), pytest.approx(0.3))
    assert r['z_range_um'] == [0.0, pytest.approx(0.4)]
    assert r['substrate']['thickness_um'] == 430 and r['substrate']['permittivity'] == pytest.approx(11.45)


def test_a_zero_thickness_or_sheet_layer_is_a_sheet():
    r = xs.build(design(), model(layers=[{'layer': 1, 'name': 'M', 'include': True, 'thickness': 0, 'model': 'solid',
                                           'elevation': 0, 'material': 'pec'}]))
    assert r['layers'][0]['sheet'] is True and r['layers'][0]['thickness_um'] == 0
    r = xs.build(design(), model(layers=[{'layer': 1, 'name': 'M', 'include': True, 'thickness': 150, 'model': 'sheet',
                                           'elevation': 0, 'material': 'pec'}]))
    assert r['layers'][0]['sheet'] is True


def test_each_layer_has_its_own_conductors():
    pad = _shape(2, 'pad', 'p', _sq(-0.03, -0.01, 0.03, 0.01), layer=2)
    m = model(layers=[
        {'layer': 1, 'name': 'M1', 'include': True, 'thickness': 150, 'model': 'solid', 'elevation': 0, 'material': 'pec'},
        {'layer': 2, 'name': 'M2', 'include': True, 'thickness': 200, 'model': 'solid', 'elevation': 1.0, 'material': 'pec'}])
    r = xs.build(design([pad]), m)
    assert [row['layer'] for row in r['layers']] == [1, 2]
    l2 = r['layers'][1]
    # layer 2 has no ground plane here: its pad is a signal conductor, 60 um wide, centered on the line
    assert [c['net'] for c in l2['conductors']] == ['pad'] and l2['conductors'][0]['intervals'] == [pytest.approx([20, 80], abs=0.01)]
    assert r['nets']['signals'] == ['cpw', 'pad'] and r['z_range_um'] == [0.0, pytest.approx(1.2)]


def test_a_layer_that_is_not_imported_is_left_out():
    pad = _shape(2, 'pad', 'p', _sq(-0.03, -0.01, 0.03, 0.01), layer=2)
    m = model(layers=[
        {'layer': 1, 'name': 'M1', 'include': True, 'thickness': 150, 'model': 'solid', 'elevation': 0, 'material': 'pec'},
        {'layer': 2, 'name': 'M2', 'include': False, 'thickness': 200, 'model': 'solid', 'elevation': 1.0, 'material': 'pec'}])
    r = xs.build(design([pad]), m)
    assert [row['layer'] for row in r['layers']] == [1] and r['nets']['signals'] == ['cpw']


def test_two_signal_bodies_with_the_same_components_get_distinct_names():
    two = [_shape(2, 'cpw', 'island', _sq(0.02, -0.28, 0.03, 0.28)), _shape(3, 'cpw', 'cut2', _sq(0.015, -0.3, 0.035, 0.3), True)]
    r = xs.build(design(two), model())
    assert len(r['nets']['signals']) == 2 and len(set(r['nets']['signals'])) == 2
    assert r['nets']['signals'][0] == 'cpw' and r['nets']['signals'][1].startswith('cpw_')


def test_the_ground_plane_can_be_left_out_of_the_metal():
    r = xs.build(design(), model(ground_as_metal=False))
    assert r['nets']['ground'] is False and [c['net'] for c in conductors(r)] == ['cpw']


def test_drawn_junction_wires_and_mesh_rules_do_not_enter_the_section():
    d = design()
    d['mesh_rules'] = [{'kind': 'metal', 'name': 'm', 'shapes': [['cpw', 'trace']], 'length_um': 3, 'band': True,
                        'band_um': 10, 'band_steps': [{'width_um': 10, 'mesh_um': 5, 'mesh_edited': False}]}]
    xs.build(d, model())
    assert d['mesh_rules'][0]['name'] == 'm' and '_mesh_regions' not in d  # the design is not touched


# ---------------------------------------------------------------- errors

def test_a_line_that_crosses_no_signal_conductor_is_refused():
    # along y = 0.45 mm: only the plane
    with pytest.raises(CrossSectionError, match='no signal conductor'):
        xs.build(design(), model(xsec_y1=0.45, xsec_y2=0.45))


def test_a_line_outside_the_chip_crosses_no_metal():
    with pytest.raises(CrossSectionError, match='crosses no metal'):
        xs.build(design(), model(xsec_y1=0.9, xsec_y2=0.9))


def test_no_imported_layer_is_an_error():
    with pytest.raises(CrossSectionError, match='No metal layer is imported'):
        xs.build(design(), model(layers=[{'layer': 1, 'name': 'M', 'include': False, 'thickness': 150}]))


def test_unknown_design_units_are_refused():
    d = design()
    d['units'] = 'parsec'
    with pytest.raises(CrossSectionError, match='Unsupported design units'):
        xs.build(d, model())


# ---------------------------------------------------------------- a stack of chips

def _top_chip_design():
    """The chip above (its own frame): a trace x 20..30 um in a cutout x 10..40 um."""
    shapes = [_shape(0, 'res', 'trace', _sq(0.02, -0.38, 0.03, 0.38)),
              _shape(1, 'res', 'cut', _sq(0.01, -0.4, 0.04, 0.4), True)]
    chips = [{'name': 'main', 'bounds': [-0.4, -0.4, 0.4, 0.4]}]
    return {'units': 'mm', 'bounds': chips[0]['bounds'], 'chips': chips, 'layers': [1], 'shapes': shapes,
            'ground': compute_ground(chips, shapes)}


def _stack(active='chip1'):
    """A 1 x 1 mm chip (level 1, face up at z 0, 0.43 mm thick) under a 0.8 x 0.8 mm chip face down 10 um above it."""
    return {'active': active, 'chips': [
        {'id': 'chip1', 'label': 'Level 1', 'size': [1, 1], 'thickness': 0.43, 'material': 'silicon', 'flipped': False,
         'dx': 0, 'dy': 0, 'z_bottom': -0.43, 'z_top': 0.0, 'z_face': 0.0, 'script': 'chip1.py'},
        {'id': 'chip2', 'label': 'Level 2', 'size': [0.8, 0.8], 'thickness': 0.43, 'material': 'sapphire', 'flipped': True,
         'dx': 0, 'dy': 0, 'z_bottom': 0.01, 'z_top': 0.44, 'z_face': 0.01, 'script': 'chip2.py'}]}


def test_a_chip_of_a_stack_is_cut_with_every_chip_at_its_height(monkeypatch):
    monkeypatch.setattr(xs, '_chip_design', lambda path: _top_chip_design())
    d = {**design(), 'stack': _stack()}
    r = xs.build(d, model(xsec_x1=-0.45, xsec_x2=0.45))  # across the bottom chip's CPW and the top chip's (mirrored) trace
    assert r['stacked'] and r['length_um'] == pytest.approx(900)
    subs = {s['chip']: s for s in r['substrates']}
    assert (subs['chip1']['z0_um'], subs['chip1']['z1_um']) == (pytest.approx(-430), pytest.approx(0))
    assert (subs['chip2']['z0_um'], subs['chip2']['z1_um'], subs['chip2']['material']) == (pytest.approx(10), pytest.approx(440), 'sapphire')
    assert subs['chip1']['intervals'] == [[pytest.approx(0), pytest.approx(900)]]
    assert subs['chip2']['intervals'] == [[pytest.approx(50), pytest.approx(850)]]  # the 0.8 mm chip covers the middle
    rows = {row['name']: row for row in r['layers']}
    bottom, top = rows['L1_Metal'], rows['L2_Metal']
    assert bottom['z0_um'] == pytest.approx(0) and not bottom.get('down')
    assert top['down'] and top['z0_um'] == pytest.approx(10) and top['z1_um'] == pytest.approx(9.85)  # hangs from its face (150 nm)
    sig = {c['net']: c for c in top['conductors'] if not c['ground']}
    # the top chip is face down: its trace at x 20..30 (own frame) is at x -30..-20 in the shared frame - s 420..430
    assert list(sig) == ['L2_res'] and sig['L2_res']['intervals'] == [[pytest.approx(420), pytest.approx(430)]]
    assert set(r['nets']['signals']) == {'L1_cpw', 'L2_res'} and r['nets']['ground']


def test_a_stacked_cut_from_the_flipped_chip_is_the_same_cut_seen_from_it(monkeypatch):
    # Simulate has the top chip: its line runs -0.45..0.45 in its own frame, i.e. 0.45..-0.45 in the shared one
    monkeypatch.setattr(xs, '_chip_design', lambda path: design())
    d = {**_top_chip_design(), 'stack': _stack('chip2')}
    r = xs.build(d, model(xsec_x1=-0.45, xsec_x2=0.45))
    sig = {c['net']: c for row in r['layers'] for c in row['conductors'] if not c['ground']}
    assert sig['L2_res']['intervals'] == [[pytest.approx(470), pytest.approx(480)]]  # x 20..30 own frame, s from A
    assert sig['L1_cpw']['intervals'] == [[pytest.approx(445), pytest.approx(455)]]
