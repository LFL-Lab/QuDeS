"""Shape of the exported geometry payload (the frontend/backend contract)."""
from shapely.geometry import Polygon


def _design(loaded_sample):
    assert loaded_sample['ok'], (loaded_sample['error'], loaded_sample['traceback'], loaded_sample['log'])
    return loaded_sample['design']


def test_top_level_keys(loaded_sample):
    d = _design(loaded_sample)
    assert {'units', 'bounds', 'chips', 'layers', 'components', 'shapes', 'ground', 'variables'} <= d.keys()
    assert d['units'] == 'mm'
    assert d['chips'][0]['name'] == 'main'
    # 3mm x 2mm chip centered on the origin.
    assert d['chips'][0]['bounds'] == [-1.5, -1.0, 1.5, 1.0]


def test_shape_records(loaded_sample):
    d = _design(loaded_sample)
    for s in d['shapes']:
        assert {'id', 'component', 'element', 'kind', 'layer', 'chip', 'subtract', 'helper', 'polygons', 'lines'} <= s.keys()
        assert s['kind'] in ('poly', 'path', 'junction')
        for poly in s['polygons']:
            for ring in poly:
                assert len(ring) >= 4 and ring[0] == ring[-1]
    assert [s['id'] for s in d['shapes']] == list(range(len(d['shapes'])))


def test_paths_are_buffered_to_polygons(loaded_sample):
    d = _design(loaded_sample)
    bus = [s for s in d['shapes'] if s['component'] == 'bus']
    assert {s['element'] for s in bus} == {'trace', 'cut'}
    trace = next(s for s in bus if s['element'] == 'trace')
    cut = next(s for s in bus if s['element'] == 'cut')
    assert trace['subtract'] is False and cut['subtract'] is True
    assert trace['polygons'] and not trace['lines']
    # The gap cut is wider than the center trace.
    area = lambda s: sum(Polygon(p[0], p[1:]).area for p in s['polygons'])  # noqa: E731
    assert area(cut) > area(trace) > 0


def test_ground_plane_has_cutouts(loaded_sample):
    d = _design(loaded_sample)
    assert d['ground'], 'expected a ground plane on the layer with subtract geometry'
    plane = d['ground'][0]
    total = sum(Polygon(p[0], p[1:]).area for p in plane['polygons'])
    assert 0 < total < 3.0 * 2.0  # chip area minus the cutouts


def test_components_carry_options(loaded_sample):
    d = _design(loaded_sample)
    q1 = next(c for c in d['components'] if c['name'] == 'Q1')
    assert q1['class_name'] == 'TransmonPocket'
    assert q1['options']['pos_x'] == '-0.8mm'
    assert q1['shape_count'] > 0


def test_chip_carries_substrate_info(loaded_sample):
    chip = _design(loaded_sample)['chips'][0]
    assert chip['material'] == 'silicon'
    assert chip['size_z'] == -0.75  # -750um in mm
    assert chip['sample_holder_top'] == 0.89


def test_components_carry_pin_locations(loaded_sample):
    d = _design(loaded_sample)
    q1 = next(c for c in d['components'] if c['name'] == 'Q1')
    pin = next(p for p in q1['pins'] if p['name'] == 'a')
    assert len(pin['middle']) == 2 and len(pin['normal']) == 2
    assert pin['width'] > 0 and pin['gap'] > 0


def test_metal_gui_never_started(loaded_sample):
    # The log would contain the Qt/MetalGUI startup banner if the real GUI ran;
    # CaptureGUI makes gui.main_window.show() a silent no-op.
    assert 'QApplication' not in loaded_sample['log']
    assert loaded_sample['ok']
