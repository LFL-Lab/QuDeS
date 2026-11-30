"""The 2D cross-section along a line (services/cross_section.py) - the stack-of-chips paths and small rules
test_cross_section.py does not reach.

- The line's end points are read from the model settings as numbers in mm; a blank or non-numeric one means the line
  has not been drawn.
- Where the line runs through one body more than once in touching pieces, the pieces are merged into one interval.
- In a stack, the other chips' designs come from their scripts (run once per version of the file and cached); a missing
  script or one that fails is explained. A chip the line does not pass over is left out of the section (no substrate,
  no metal); a layer of a chip with nothing on the line is left out too. A line over no chip, over no metal, or over
  ground only, is refused with what to change.

Design used: a 1 x 1 mm chip with a CPW along y (trace x -5..5 um in a cutout x -11..11 um) on layer 1.
"""
import os

import pytest
from shapely.geometry import LineString, MultiPolygon, box

from backend.services import cross_section as xs
from backend.services import design_loader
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


def stack(dx2=0.0, active='chip1'):
    return {'active': active, 'chips': [
        {'id': 'chip1', 'label': 'Level 1', 'size': [1, 1], 'thickness': 0.43, 'material': 'silicon', 'flipped': False,
         'dx': 0, 'dy': 0, 'z_bottom': -0.43, 'z_top': 0.0, 'z_face': 0.0, 'script': 'chip1.py'},
        {'id': 'chip2', 'label': 'Level 2', 'size': [0.8, 0.8], 'thickness': 0.43, 'material': 'sapphire', 'flipped': True,
         'dx': dx2, 'dy': 0, 'z_bottom': 0.01, 'z_top': 0.44, 'z_face': 0.01, 'script': 'chip2.py'}]}


# --- the line ---------------------------------------------------------------------------------------------------------

@pytest.mark.parametrize('bad', ['abc', [1], None, ''])
def test_an_end_point_that_is_not_a_number_means_no_line(bad):
    with pytest.raises(CrossSectionError, match='Draw the cross-section line first'):
        xs.line_from_model(model(xsec_x2=bad))


def test_numbers_typed_as_text_are_read():
    assert xs.line_from_model(model(xsec_x1='-0.05', xsec_x2='0.05')) == ((-50.0, 0.0), (50.0, 0.0))


def test_touching_pieces_of_one_body_along_the_line_are_one_interval():
    two = MultiPolygon([box(0, -1, 10, 1), box(10, -1, 20, 1), box(30, -1, 40, 1)])  # the first two touch at x = 10
    assert xs._intervals(two, LineString([(0, 0), (50, 0)])) == [[0.0, 20.0], [30.0, 40.0]]


def test_a_grazing_touch_is_not_metal():
    assert xs._intervals(box(0, 0, 10, 10), LineString([(10, 0), (10.0005, 20)])) == []


# --- the other chips' scripts -----------------------------------------------------------------------------------------

def test_a_chip_without_its_script_is_explained(tmp_path):
    with pytest.raises(CrossSectionError, match='has no script at .*save the design in the Design tab again'):
        xs._chip_design(str(tmp_path / 'gone.py'))


def test_a_chips_script_is_run_once_per_version_of_the_file(tmp_path, monkeypatch):
    script = tmp_path / 'chip2.py'
    script.write_text('# chip 2\n', encoding='utf-8')
    runs = []

    def run_script(path):
        runs.append(path)
        return {'ok': True, 'design': {'units': 'mm', 'n': len(runs)}}

    monkeypatch.setattr(design_loader, 'run_script', run_script)
    monkeypatch.setattr(xs, '_STACK_DESIGNS', {})
    assert xs._chip_design(str(script)) == {'units': 'mm', 'n': 1}
    assert xs._chip_design(str(script)) == {'units': 'mm', 'n': 1} and len(runs) == 1  # cached
    st = script.stat()
    os.utime(script, (st.st_atime, st.st_mtime + 10))  # the file changed: run again
    assert xs._chip_design(str(script))['n'] == 2


def test_a_chips_script_that_fails_is_explained(tmp_path, monkeypatch):
    script = tmp_path / 'chip2.py'
    script.write_text('raise SystemExit\n', encoding='utf-8')
    monkeypatch.setattr(design_loader, 'run_script', lambda path: {'ok': False, 'error': 'NameError: x'})
    monkeypatch.setattr(xs, '_STACK_DESIGNS', {})
    with pytest.raises(CrossSectionError, match=r'The script of a chip of the stack \(chip2.py\) did not run: NameError: x'):
        xs._chip_design(str(script))


# --- stacks -----------------------------------------------------------------------------------------------------------

def test_a_chip_the_line_does_not_pass_over_is_left_out(monkeypatch):
    def never(path):
        raise AssertionError('the chip off the line is not needed')

    monkeypatch.setattr(xs, '_chip_design', never)
    r = xs.build({**design(), 'stack': stack(dx2=5.0)}, model())  # chip 2 sits 5 mm away
    assert [s['chip'] for s in r['substrates']] == ['chip1'] and r['nets']['signals'] == ['L1_cpw']
    assert r['substrate']['thickness_um'] == pytest.approx(430)


def test_a_layer_with_nothing_on_the_line_is_left_out_of_a_stack(monkeypatch):
    monkeypatch.setattr(xs, '_chip_design', lambda path: design())
    far_pad = _shape(2, 'pad', 'pad', _sq(0.3, 0.3, 0.35, 0.35), layer=2)
    m = model(layers=[*model()['layers'], {'layer': 2, 'name': 'Top', 'include': True, 'thickness': 100, 'model': 'solid',
                                           'elevation': 0, 'material': 'aluminum'}])
    r = xs.build({**design([far_pad]), 'stack': stack()}, m)
    assert [row['name'] for row in r['layers']] == ['L1_Metal', 'L2_Metal']  # no L1_Top: the pad is off the line


def test_a_line_over_no_chip_of_the_stack_is_refused(monkeypatch):
    monkeypatch.setattr(xs, '_chip_design', lambda path: design())
    with pytest.raises(CrossSectionError, match='not over any chip of the stack'):
        xs.build({**design(), 'stack': stack()}, model(xsec_x1=5.0, xsec_x2=6.0))


def test_a_stack_line_over_no_metal_is_refused(monkeypatch):
    monkeypatch.setattr(xs, '_chip_design', lambda path: design())
    # without the ground plane as metal, a line beside the CPW crosses nothing on either chip
    with pytest.raises(CrossSectionError, match='crosses no metal on any chip'):
        xs.build({**design(), 'stack': stack()}, model(ground_as_metal=False, xsec_x1=0.1, xsec_x2=0.2))


def test_a_stack_line_over_ground_only_is_refused(monkeypatch):
    monkeypatch.setattr(xs, '_chip_design', lambda path: design())
    with pytest.raises(CrossSectionError, match='crosses no signal conductor on any chip, only ground'):
        xs.build({**design(), 'stack': stack()}, model(xsec_x1=0.1, xsec_x2=0.2))
