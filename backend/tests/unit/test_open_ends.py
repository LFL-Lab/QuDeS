"""Open ends: a CPW cut by a simulation region is shorted by the region's
extra ground; an open end at the cut edge makes the trace its own net."""
import pytest
from shapely.geometry import Point

from backend.services import open_ends, region
from backend.services.gds_export import build_library
from backend.services.geometry_export import compute_ground, geom_from_polygons


def _sq(x0, y0, x1, y1):
    return [[[x0, y0], [x1, y0], [x1, y1], [x0, y1], [x0, y0]]]


def _shape(i, comp, el, poly, subtract=False):
    return {'id': i, 'component': comp, 'element': el, 'kind': 'poly', 'layer': 1, 'chip': 'main',
            'subtract': subtract, 'helper': False, 'polygons': [poly], 'lines': []}


def _cpw_design():
    # A 10 um trace with 6 um gaps running along x from -0.4 to 0.4 mm.
    shapes = [_shape(0, 'cpw', 'trace', _sq(-0.4, -0.005, 0.4, 0.005)),
              _shape(1, 'cpw', 'cut', _sq(-0.4, -0.011, 0.4, 0.011), subtract=True)]
    chips = [{'name': 'main', 'bounds': [-0.5, -0.5, 0.5, 0.5]}]
    return {'units': 'mm', 'bounds': [-0.5, -0.5, 0.5, 0.5], 'chips': chips, 'layers': [1], 'shapes': shapes,
            'ground': compute_ground(chips, shapes), 'components': [{'name': 'cpw'}], 'variables': {}}


def _is_ground(design):
    _, summary = build_library(design, {'ground_as_metal': True})
    return [b['is_ground'] for b in summary['bodies'][1]]


def test_region_cut_shorts_the_trace_and_an_open_end_opens_it():
    d = _cpw_design()
    spec = region.normalize({'method': 'cut', 'rect': [-0.3, -0.3, 0.1, 0.3], 'cuts': {'x': [0.1], 'y': []},
                             'extend': {'left': 0, 'right': 100, 'top': 0, 'bottom': 0}})
    cut = region.apply_region(d, spec)
    assert _is_ground(cut) == [True]  # the trace end at x = 0.1 touches the extra ground

    # Pick the trace's end edge at the cut line: outward is +x, margin = the 6 um gap.
    prop = open_ends.propose(cut, [[0.1, -0.005], [0.1, 0.005]])
    assert prop['normal'] == pytest.approx([1.0, 0.0])
    assert prop['margin_um'] == pytest.approx(6.0, abs=0.01)
    assert prop['length_um'] == pytest.approx(6.0, abs=0.01)

    ends = open_ends.normalize([{**prop, 'name': 'open1'}], d)
    opened = region.apply_region({**d, 'open_ends': ends}, spec)
    assert sorted(_is_ground(opened)) == [False, True]  # trace is its own net now
    plane = geom_from_polygons(opened['ground'][0]['polygons'])
    assert not plane.contains(Point(0.103, 0.0))  # the cutout: 6 um beyond the end
    assert plane.contains(Point(0.108, 0.0))  # ground again past it
    assert not plane.contains(Point(0.103, 0.0095))  # spans trace + gaps (5 + 6 um each side)
    assert plane.contains(Point(0.103, 0.0125))


def test_normalize_validates():
    d = _cpw_design()
    with pytest.raises(open_ends.OpenEndError):
        open_ends.normalize([{'edge': [[0, 0], [0, 0]], 'normal': [1, 0]}], d)
    with pytest.raises(open_ends.OpenEndError):
        open_ends.normalize([{'edge': [[0, 0], [0, 1]], 'normal': [1, 0], 'length_um': -1}], d)
    (e,) = open_ends.normalize([{'edge': [[0, 0], [0, 0.01]], 'normal': [2, 0], 'length_um': 5, 'margin_um': 3}], d)
    assert e['normal'] == [1.0, 0.0] and len(e['polygon'][0]) == 5
