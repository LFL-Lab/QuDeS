"""GDS writer and result parsers (no AEDT needed)."""
import gdstk
import pytest

from backend.services import gds_export
from backend.services.ansys_build import parse_cap_matrix, parse_eigenmodes
from backend.services.geometry_export import compute_ground
from backend.services.sim_jobs import SettingsError, resolve_paths


def _sq(x0, y0, s):
    return [[[x0, y0], [x0 + s, y0], [x0 + s, y0 + s], [x0, y0 + s], [x0, y0]]]


def _shape(i, comp, el, polys, kind='poly', subtract=False, layer=1):
    return {'id': i, 'component': comp, 'element': el, 'kind': kind, 'layer': layer, 'chip': 'main',
            'subtract': subtract, 'helper': False, 'polygons': polys, 'lines': []}


@pytest.fixture
def design():
    shapes = [
        _shape(0, 'Q1', 'pad', [_sq(-0.3, -0.1, 0.2)]),
        _shape(1, 'Q1', 'pad2', [_sq(0.1, -0.1, 0.2)]),
        _shape(2, 'Q1', 'pocket', [_sq(-0.4, -0.2, 0.8)], subtract=True),
        _shape(3, 'Q1', 'rect_jj', [_sq(-0.1, -0.01, 0.2)], kind='junction'),
    ]
    chips = [{'name': 'main', 'bounds': [-1.0, -1.0, 1.0, 1.0]}]
    return {'units': 'mm', 'bounds': [-1, -1, 1, 1], 'chips': chips, 'layers': [1], 'shapes': shapes,
            'ground': compute_ground(chips, shapes), 'components': []}


def test_write_gds_positive_mask_and_junction_layer(design, tmp_path):
    out = gds_export.write_gds(design, {'top_cell': 'CHIP', 'ground_as_metal': True, 'junction_layer': 14},
                               tmp_path / 'x.gds')
    lib = gdstk.read_gds(out['path'])
    cell = lib.top_level()[0]
    assert cell.name == 'CHIP'
    metal = [p for p in cell.polygons if p.layer == 1]
    jj = [p for p in cell.polygons if p.layer == 14]
    # Ground (2x2 mm minus the 0.8x0.8 pocket) + two pads, in um.
    assert sum(p.area() for p in metal) == pytest.approx(4e6 - 0.64e6 + 2 * 0.04e6)
    # Qiskit Metal's junction shape (rect_jj) is not simulated: only drawn
    # junctions are (Junction tool).
    assert jj == [] and out['junctions'] == []


def test_bodies_name_components_and_ground(design, tmp_path):
    out = gds_export.write_gds(design, {'junction_layer': 14}, tmp_path / 'x.gds')
    bodies = out['bodies'][1]
    assert len(bodies) == 3
    assert sum(b['is_ground'] for b in bodies) == 1
    pads = [b for b in bodies if not b['is_ground']]
    assert all(b['components'] == ['Q1'] for b in pads)


def test_no_fracturing_of_large_polygons(tmp_path):
    # A 1000-vertex circle must stay one polygon (gdstk's default would split
    # anything above 199 points).
    import math
    ring = [[math.cos(t) * 0.5, math.sin(t) * 0.5] for t in (2 * math.pi * k / 1000 for k in range(1000))]
    ring.append(ring[0])
    d = {'units': 'mm', 'bounds': [-1, -1, 1, 1], 'chips': [], 'layers': [1], 'ground': [], 'components': [],
         'shapes': [_shape(0, 'C', 'disk', [[ring]])]}
    out = gds_export.write_gds(d, {'junction_layer': 14}, tmp_path / 'c.gds')
    polys = [p for p in gdstk.read_gds(out['path']).top_level()[0].polygons if p.layer == 1]
    assert len(polys) == 1


def test_negative_ground_option_leaves_ground_out(design, tmp_path):
    out = gds_export.write_gds(design, {'ground_as_metal': False, 'junction_layer': 14}, tmp_path / 'x.gds')
    metal = [p for p in gdstk.read_gds(out['path']).top_level()[0].polygons if p.layer == 1]
    assert sum(p.area() for p in metal) == pytest.approx(2 * 0.04e6)


def test_junction_layer_clash_is_rejected(design, tmp_path):
    with pytest.raises(gds_export.GdsExportError, match='already used'):
        gds_export.write_gds(design, {'junction_layer': 1}, tmp_path / 'x.gds')


def test_resolve_paths_defaults_to_the_simulations_folder(tmp_path):
    script = tmp_path / 'designs' / 'chip.py'
    p = resolve_paths({'project_name': 'chipA', 'project_dir': '', 'gds_file': ''}, str(script))
    sims = tmp_path / 'designs' / 'simulations'
    assert p['aedt'] == str(sims / 'chipA.aedt')
    assert p['gds'] == str(sims / 'chipA.gds')
    assert p['results_dir'] == str(sims / 'chipA_results')


def test_resolve_paths_relative_and_explicit(tmp_path):
    script = tmp_path / 'chip.py'
    p = resolve_paths({'project_name': 'x', 'project_dir': 'sims', 'gds_file': 'out/x.gds'}, str(script))
    assert p['aedt'] == str(tmp_path / 'sims' / 'x.aedt')
    assert p['gds'] == str(tmp_path / 'sims' / 'out' / 'x.gds')
    with pytest.raises(SettingsError):
        resolve_paths({'project_name': 'a/b'}, str(script))


def test_parse_eigenmodes_hz_and_ghz():
    text = ('  1    5123456789.0   + 25617.28 i\n'
            '  2    7.5\n'
            '  3    6.0e9  1.5e4\n')
    modes = parse_eigenmodes(text)
    assert [m['mode'] for m in modes] == [1, 2, 3]
    assert modes[0]['freq_ghz'] == pytest.approx(5.123456789)
    assert modes[0]['q'] == pytest.approx(5123456789.0 / (2 * 25617.28))
    assert modes[1]['freq_ghz'] == pytest.approx(7.5) and 'q' not in modes[1]
    assert modes[2]['q'] == pytest.approx(6.0e9 / 3.0e4)


def test_parse_cap_matrix():
    text = ('Setup1:LastAdaptive\nProblem Type:C\n\nCapacitance Matrix\n'
            '\tground\tQ1\n'
            'ground\t120.5\t-10.25\n'
            'Q1\t-10.25\t80\n\nConductance Matrix\n')
    parsed = parse_cap_matrix(text)
    assert parsed['nets'] == ['ground', 'Q1']
    assert parsed['matrix'] == [[120.5, -10.25], [-10.25, 80.0]]


def test_gds_is_centered_on_the_exported_part(design, tmp_path):
    # Move the whole chip off-center: the GDS must still come out centered.
    def shift(polys):
        return [[[[x + 2, y + 3] for x, y in ring] for ring in poly] for poly in polys]

    moved = {**design, 'chips': [{'name': 'main', 'bounds': [1.0, 2.0, 3.0, 4.0]}],
             'shapes': [{**s, 'polygons': shift(s['polygons'])} for s in design['shapes']]}
    moved['ground'] = compute_ground(moved['chips'], moved['shapes'])
    out = gds_export.write_gds(moved, {'junction_layer': 14}, tmp_path / 'c.gds')
    assert out['offset_um'] == [-2000.0, -3000.0]
    pts = [pt for p in gdstk.read_gds(out['path']).top_level()[0].polygons if p.layer == 1 for pt in p.points]
    xs, ys = [p[0] for p in pts], [p[1] for p in pts]
    assert (min(xs), max(xs), min(ys), max(ys)) == pytest.approx((-1000, 1000, -1000, 1000))
    assert out['junctions'] == []  # Qiskit Metal's rect_jj is not simulated


# --- Ansys result-file parsers: tolerate junk instead of raising ---------------

def test_parse_eigenmodes_skips_header_and_unparsable_rows():
    """Only rows starting with a mode number and carrying a frequency count;
    headers, blank lines and one-number rows are ignored; an imaginary part
    written with a trailing i/j is understood; no rows at all gives []."""
    text = 'Mode  Freq\n\n  1\n  2   6.0e9   3.0e4i\n  3   2.5   0\nnotes: 9 9 9\n'
    modes = parse_eigenmodes(text)
    assert [m['mode'] for m in modes] == [2, 3]
    assert modes[0]['q'] == pytest.approx(6.0e9 / 6.0e4)
    assert 'q' not in modes[1]  # zero imaginary part: lossless, no Q
    assert parse_eigenmodes('') == []


@pytest.mark.parametrize('text', [
    'no matrix here',
    'Capacitance Matrix\n',                                  # header only
    'Capacitance Matrix\n\ta\tb\nnot\tnumbers\there\n',      # first row not numeric
    'Capacitance Matrix\n\ta\tb\na\t1.0\n',                  # row of the wrong length
])
def test_parse_cap_matrix_returns_none_without_a_valid_matrix(text):
    assert parse_cap_matrix(text) is None


def test_parse_cap_matrix_stops_at_the_first_bad_or_blank_row_after_data():
    text = 'Capacitance Matrix\n\n\ta\tb\na\t1\t-2\nb\t-2\t3\n\nc\t9\t9\n'
    assert parse_cap_matrix(text) == {'nets': ['a', 'b'], 'matrix': [[1.0, -2.0], [-2.0, 3.0]]}
    text = 'Capacitance Matrix\n\ta\tb\na\t1\t-2\nb\tx\ty\n'
    assert parse_cap_matrix(text)['matrix'] == [[1.0, -2.0]]
