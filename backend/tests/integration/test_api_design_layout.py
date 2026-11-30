"""Loading gdswell / gdsfactory scripts through /api/design/load.

The script runs in the Python 3.13 layout environment (tools/layout_env) and
must come back as the same design payload as a Qiskit Metal script: shapes in
mm, one component per instance with pins, ground computed from the etch
layers. Skipped when that environment is not set up.
"""
from pathlib import Path

import pytest

from backend.services import script_kind

pytestmark = pytest.mark.skipif(script_kind.layout_python() is None, reason='layout environment not set up')

FIXTURES = Path(__file__).resolve().parents[1] / 'fixtures'


def _load(client, name, tmp_path):
    script = tmp_path / name
    script.write_text((FIXTURES / name).read_text(encoding='utf-8'), encoding='utf-8')
    body = client.post('/api/design/load', json={'path': str(script)}).json()
    assert body['ok'] is True, (body['error'], body['traceback'], body['log'])
    return body


def test_gdswell_script_loads_like_a_metal_design(client, tmp_path):
    body = _load(client, 'gdswell_chip.py', tmp_path)
    assert body['script_kind'] == 'layout'
    d = body['design']
    assert d['units'] == 'mm' and d['design_class'] == 'GdswellDesign'
    assert [c['name'] for c in d['components']] == ['pads_0', 'stub_0']
    # chip from QUDES_CHIP (2 x 1 mm), centered on the geometry
    x0, y0, x1, y1 = d['chips'][0]['bounds']
    assert (round(x1 - x0, 6), round(y1 - y0, 6)) == (2.0, 1.0)
    # DRAW is metal, ETCH is a ground cut-out on the same layer
    kinds = {(s['component'], s['element']): s['subtract'] for s in d['shapes']}
    assert kinds[('pads_0', '1/0')] is False and kinds[('pads_0', '1/1')] is True
    assert d['layers'] == [1]
    assert len(d['ground']) == 1  # a ground plane exists because there is subtract geometry


def test_gdswell_pins_and_connection_geometry(client, tmp_path):
    d = _load(client, 'gdswell_chip.py', tmp_path)['design']
    comps = {c['name']: c for c in d['components']}
    feed = comps['pads_0']['pins'][0]
    a = next(p for p in comps['stub_0']['pins'] if p['name'] == 'a')
    # add_ref_connected put the stub's pin 'a' exactly on the pads' 'feed' pin
    assert feed['middle'] == a['middle']
    assert feed['normal'] == [1.0, 0.0] and a['normal'] == [-1.0, 0.0]
    assert feed['width'] == pytest.approx(0.01) and feed['gap'] == pytest.approx(0.01)


def test_gdsfactory_script_loads(client, tmp_path):
    d = _load(client, 'gdsfactory_chip.py', tmp_path)['design']
    assert d['design_class'] == 'GdsfactoryDesign'
    assert [c['name'] for c in d['components']] == ['A', 'B']
    comps = {c['name']: c for c in d['components']}
    a_o1 = next(p for p in comps['A']['pins'] if p['name'] == 'o1')
    b_o2 = next(p for p in comps['B']['pins'] if p['name'] == 'o2')
    assert a_o1['middle'] == b_o2['middle']  # B.connect('o2', A.o1)
    assert d['chips'][0]['bounds'] == [-0.5, -0.25, 0.5, 0.25]


def test_layout_script_without_a_cell_reports_it(client, tmp_path):
    script = tmp_path / 'empty.py'
    script.write_text('import gdswell as gw\nx = 1\n', encoding='utf-8')
    body = client.post('/api/design/load', json={'path': str(script)}).json()
    assert body['ok'] is False and 'no gdswell Cell' in body['error']


def test_layout_script_error_reports_traceback(client, tmp_path):
    script = tmp_path / 'boom.py'
    script.write_text('import gdswell as gw\nraise RuntimeError("layout boom")\n', encoding='utf-8')
    body = client.post('/api/design/load', json={'path': str(script)}).json()
    assert body['ok'] is False and 'layout boom' in body['error']


def test_layout_design_supports_the_same_edits(client, tmp_path):
    """Downstream features work on a layout design: unite two shapes."""
    d = _load(client, 'gdswell_chip.py', tmp_path)['design']
    metal = [s['id'] for s in d['shapes'] if not s['subtract']][:2]
    res = client.post('/api/design/boolean', json={'op': 'unite', 'ids': metal})
    assert res.status_code == 200, res.text


def test_layout_design_exports_gds_like_a_metal_design(client, tmp_path):
    import gdstk

    from backend.services import gds_export

    d = _load(client, 'gdswell_chip.py', tmp_path)['design']
    out = gds_export.write_gds(d, {'top_cell': 'CHIP', 'ground_as_metal': True, 'junction_layer': 14}, tmp_path / 'x.gds')
    cell = gdstk.read_gds(out['path']).top_level()[0]
    assert cell.name == 'CHIP' and any(p.layer == 1 for p in cell.polygons)
