"""The child processes that run layout scripts: services/layout_worker.py (Simulate loads a gdswell / gdsfactory script)
and services/script_import_worker.py (the Design tab imports a script to edit it).

layout_worker.py ``<script> <out.json>``:
- runs the script as ``__main__`` from its own folder, with ``.show()`` made a no-op and gdsfactory's generic PDK
  activated when a gdsfactory script picks none;
- the design is the layout object the script leaves in a variable - one named like a design (design, chip, top, device,
  layout, component, cell, c, in that order) wins, otherwise the last one defined;
- writes ``{ok, error, warning, traceback, design, timings}``: the design JSON (layout_export.export_layout, honoring
  QUDES_CHIP / QUDES_LAYER_MAP / QUDES_NAMES / QUDES_ETCH_BIAS); ``warning`` and ``timings`` are present on success
  only; a script that fails after making its design still gives it, with the failure as a warning; no design is
  ``{ok: false, error, traceback, design}`` with the script's error or a hint.

script_import_worker.py ``<tool> <script> <out.json>``:
- runs the script the same way; for gdswell / gdsfactory it lists every instance of the top cell - function and
  settings (gdswell keeps each argument as its repr: plain literals are read back), position (mm), rotation, mirror,
  magnification, whether it is an array, and its own geometry in micrometers (every copy of an array) - plus ``loose``,
  what the top cell draws itself, and the chip (the top cell's bounding box);
- option values become plain JSON (``_plain``).

Both run in a separate interpreter; here they run with this one (klayout is in both environments) and stand-ins
for the layout objects.
"""
from __future__ import annotations

import json
import subprocess
import sys
import textwrap
import types
from pathlib import Path

import klayout.db as kdb
import pytest

from backend.services import layout_worker as lw
from backend.services import script_import_worker as siw

ROOT = Path(__file__).resolve().parents[3]


# --- layout_worker: which object is the design ----------------------------------------------------------------------------

class FakeComponent:  # what export_layout takes for a gdsfactory Component
    def __init__(self, label):
        self.label, self.kdb_cell, self.insts = label, None, []


def test_a_variable_named_like_a_design_wins_otherwise_the_last_layout_object():
    a, b, c = FakeComponent('a'), FakeComponent('b'), FakeComponent('c')
    assert lw.find_design({'pad': a, 'chip': b, 'other': c}) is b
    assert lw.find_design({'top': a, 'design': b}) is b  # 'design' comes before 'top'
    assert lw.find_design({'pad': a, 'bar': c}) is c  # no preferred name: the last one
    assert lw.find_design({'_private': a, 'x': 1}) is None


def test_gdsfactorys_generic_pdk_is_activated_only_for_gdsfactory_scripts_that_pick_none(monkeypatch):
    activated = []
    gf = types.ModuleType('gdsfactory')
    gf.gpdk = types.SimpleNamespace(PDK=types.SimpleNamespace(activate=lambda: activated.append(1)))
    monkeypatch.setitem(sys.modules, 'gdsfactory', gf)
    lw._activate_gdsfactory_pdk('import gdswell as gw')
    lw._activate_gdsfactory_pdk('import gdsfactory as gf\nfrom qpdk import PDK\nPDK.activate()')
    assert activated == []
    lw._activate_gdsfactory_pdk('import gdsfactory as gf\nc = gf.Component()')
    assert activated == [1]
    gf.gpdk = None  # a broken PDK must not stop the script
    lw._activate_gdsfactory_pdk('import gdsfactory as gf')


def test_show_becomes_a_no_op_for_both_libraries(monkeypatch):
    gw, gf = types.ModuleType('gdswell'), types.ModuleType('gdsfactory')
    gw.Cell = type('Cell', (), {'show': lambda self: 1 / 0})
    gf.Component = type('Component', (), {'show': lambda self: 1 / 0})
    monkeypatch.setitem(sys.modules, 'gdswell', gw)
    monkeypatch.setitem(sys.modules, 'gdsfactory', gf)
    lw._stub_show()
    assert gw.Cell().show() is None and gf.Component().show(show_ports=True) is None


# --- layout_worker: the whole run ------------------------------------------------------------------------------------------

MAKE_GDS = '''
import klayout.db as kdb
from backend.services.layout_export import load_gds

layout = kdb.Layout()
layout.dbu = 0.001
top = layout.create_cell('TOP')
pad = layout.create_cell('PAD')
pad.shapes(layout.layer(1, 0)).insert(kdb.DBox(0, 0, 100, 100))
top.insert(kdb.DCellInstArray(pad.cell_index(), kdb.DTrans()))
layout.write('chip.gds')
'''


def run_layout_worker(tmp_path, body):
    script = tmp_path / 'design_script.py'
    script.write_text(textwrap.dedent(MAKE_GDS) + textwrap.dedent(body), encoding='utf-8')
    out = tmp_path / 'out.json'
    proc = subprocess.run([sys.executable, str(ROOT / 'backend' / 'services' / 'layout_worker.py'), str(script), str(out)],
                          capture_output=True, text=True, timeout=120, cwd=str(ROOT))
    assert proc.returncode == 0, proc.stderr
    return json.loads(out.read_text(encoding='utf-8'))


def test_a_layout_script_gives_its_design_with_the_scripts_chip_and_names(tmp_path):
    data = run_layout_worker(tmp_path, '''
        design = load_gds('chip.gds')  # relative: the script runs in its own folder
        QUDES_CHIP = (2, 1)
        QUDES_NAMES = {'PAD': 'launch'}
        QUDES_ETCH_BIAS = 1.0
    ''')
    assert data['ok'] is True and data['error'] is None and data['warning'] is None
    design = data['design']
    assert [c['name'] for c in design['components']] == ['launch']
    assert design['chips'][0]['bounds'] == [-0.95, -0.45, 1.05, 0.55]  # 2 x 1 mm round the pad's center
    xs = [p[0] for p in design['shapes'][0]['polygons'][0][0]]
    assert max(xs) - min(xs) == pytest.approx(0.098)  # 1 um taken off each edge
    assert set(data['timings']) == {'metal_import_s', 'script_s', 'export_s'}


def test_a_script_that_fails_after_making_its_design_still_gives_it_with_a_warning(tmp_path):
    data = run_layout_worker(tmp_path, '''
        design = load_gds('chip.gds')
        raise RuntimeError('plotting failed')
    ''')
    assert data['ok'] is True and data['warning'] == 'RuntimeError: plotting failed' and 'Traceback' in data['traceback']


@pytest.mark.parametrize('body, error', [
    ('x = 1\n', 'The script finished but no gdswell Cell or gdsfactory Component was found'),
    ('raise ValueError("bad width")\n', 'ValueError: bad width'),
    ('import sys\nsys.exit(3)\n', 'Script called sys.exit(3)'),
])
def test_no_design_is_a_failure_with_the_scripts_error_or_a_hint(tmp_path, body, error):
    data = run_layout_worker(tmp_path, body)
    assert data['ok'] is False and data['design'] is None and data['error'].startswith(error)


def test_a_clean_sys_exit_is_not_an_error_and_a_bad_layer_map_fails_the_export(tmp_path):
    ok = run_layout_worker(tmp_path, "design = load_gds('chip.gds')\nimport sys\nsys.exit(0)\n")
    assert ok['ok'] is True and ok['warning'] is None
    bad = run_layout_worker(tmp_path, "design = load_gds('chip.gds')\nQUDES_LAYER_MAP = {(1, 0): 'metal please'}\n")
    assert bad['ok'] is False and bad['error'].startswith('Failed to export design geometry: AttributeError')


# --- script_import_worker: values and geometry ----------------------------------------------------------------------------

def test_option_values_become_plain_json():
    import numpy as np

    assert siw._plain({'a': (1, np.int64(2)), 3: [np.float32(0.5), None, True], 'o': Path('x')}) == {
        'a': [1, 2], '3': [0.5, None, True], 'o': str(Path('x'))}
    assert type(siw._plain(np.int64(2))) is int and isinstance(siw._plain(np.float64(2.5)), float)


def test_gdswell_settings_kept_as_reprs_are_read_back_when_they_are_plain_literals():
    assert siw._literal('False') is False and siw._literal('(4.0, 2.0)') == [4.0, 2.0] and siw._literal('12.5') == 12.5
    assert siw._literal('cpw') == 'cpw' and siw._literal('a + ') == 'a + '  # not a literal: the text
    assert siw._literal(7) == 7


def test_a_script_run_reports_its_failure_but_a_clean_exit_is_none(tmp_path):
    for body, error in (('x = 1', None), ('import sys; sys.exit(0)', None), ('import sys; sys.exit("no")', "Script called sys.exit('no')"),
                        ('1/0', 'ZeroDivisionError: division by zero')):
        script = tmp_path / 's.py'
        script.write_text(body, encoding='utf-8')
        namespace, err = siw._run(script)
        assert err == error and namespace['__name__'] == '__main__'


def test_an_instances_geometry_is_every_copy_in_micrometers_by_layer():
    layout = kdb.Layout()
    layout.dbu = 0.001
    top = layout.create_cell('TOP')
    cell = layout.create_cell('pad')
    sq = kdb.DPolygon(kdb.DBox(0, 0, 10, 10))
    sq.insert_hole(kdb.DBox(2, 2, 4, 4))
    cell.shapes(layout.layer(2, 1)).insert(sq)
    inst = top.insert(kdb.DCellInstArray(cell.cell_index(), kdb.DTrans(kdb.DVector(100, 0)), kdb.DVector(50, 0), kdb.DVector(0, 0), 2, 1))
    parts = siw._instance_polygons(layout, inst)
    assert len(parts) == 1 and (parts[0]['layer'], parts[0]['datatype']) == (2, 1)
    polys = parts[0]['polygons']
    assert len(polys) == 2 and all(len(p) == 2 for p in polys)  # two copies, each with its hole
    assert sorted(min(pt[0] for pt in p[0]) for p in polys) == [100.0, 150.0]
    assert siw._json_parts(layout, {layout.layer(3, 0): kdb.Region()}) == []  # empty layers are left out


def test_gdswell_cells_give_their_function_and_settings_from_the_meta_info():
    layout = kdb.Layout()
    top = layout.create_cell('TOP')
    cell = layout.create_cell('straight_x')
    cell.add_meta_info(kdb.LayoutMetaInfo('function_name', 'straight'))
    cell.add_meta_info(kdb.LayoutMetaInfo('params', json.dumps({'length': '300.0', 'xs': 'cpw', 'size': '(1, 2)'})))
    odd = layout.create_cell('odd')
    odd.add_meta_info(kdb.LayoutMetaInfo('params', 'not json'))
    obj = types.SimpleNamespace(kdb=top)
    got_layout, kcell, meta = siw._klayout_of(obj, 'gdswell')
    assert kcell is top and got_layout is layout
    assert meta(cell.cell_index()) == ('straight', {'length': 300.0, 'xs': 'cpw', 'size': [1, 2]})
    assert meta(odd.cell_index()) == (None, {})


def test_the_import_worker_lists_the_instances_and_the_loose_drawing_of_a_layout_script(tmp_path):
    script = tmp_path / 'chip.py'
    script.write_text(textwrap.dedent('''
        import json
        import klayout.db as kdb

        layout = kdb.Layout()
        layout.dbu = 0.001
        top = layout.create_cell('TOP')
        pad = layout.create_cell('pad_1')
        pad.add_meta_info(kdb.LayoutMetaInfo('function_name', 'pad'))
        pad.add_meta_info(kdb.LayoutMetaInfo('params', json.dumps({'width': '120.0'})))
        pad.shapes(layout.layer(1, 0)).insert(kdb.DBox(0, 0, 100, 100))
        top.insert(kdb.DCellInstArray(pad.cell_index(), kdb.DCplxTrans(1.0, 90, True, 500, -250)))
        top.shapes(layout.layer(1, 1)).insert(kdb.DBox(-1000, -1000, -900, -900))

        Cell = type('Cell', (), {'__module__': 'gdswell.cell'})  # stands in for a gdswell Cell
        design = Cell()
        design.kdb, design.instances = top, []
    '''), encoding='utf-8')
    out = tmp_path / 'out.json'
    proc = subprocess.run([sys.executable, str(ROOT / 'backend' / 'services' / 'script_import_worker.py'), 'gdswell', str(script), str(out)],
                          capture_output=True, text=True, timeout=120, cwd=str(ROOT))
    assert proc.returncode == 0, proc.stderr
    data = json.loads(out.read_text(encoding='utf-8'))
    assert data['ok'] is True and data['tool'] == 'gdswell' and data['warning'] is None
    [comp] = data['components']
    assert {k: comp[k] for k in ('name', 'function', 'params', 'cell', 'x', 'y', 'rotation', 'mirror', 'magnification', 'array')} == {
        'name': 'pad_1', 'function': 'pad', 'params': {'width': 120.0}, 'cell': 'pad_1', 'x': 0.5, 'y': -0.25,
        'rotation': 90.0, 'mirror': True, 'magnification': 1.0, 'array': False}
    assert comp['polygons'][0]['layer'] == 1 and comp['polygons'][0]['datatype'] == 0
    assert data['loose'] == [{'layer': 1, 'datatype': 1, 'polygons': [[[[-1000.0, -1000.0], [-1000.0, -900.0], [-900.0, -900.0], [-900.0, -1000.0]]]]}]
    assert data['chip'] == pytest.approx({'size_x': 1.6, 'size_y': 0.85})  # the top cell's bounding box


def test_the_import_worker_says_so_when_a_script_leaves_no_design(tmp_path):
    script = tmp_path / 'empty.py'
    script.write_text('x = 1\n', encoding='utf-8')
    out = tmp_path / 'out.json'
    subprocess.run([sys.executable, str(ROOT / 'backend' / 'services' / 'script_import_worker.py'), 'gdsfactory', str(script), str(out)],
                   capture_output=True, text=True, timeout=120, cwd=str(ROOT))
    assert json.loads(out.read_text(encoding='utf-8')) == {
        'ok': False, 'error': 'The script finished but no gdswell / gdsfactory cell was found.'}


def test_a_gdswell_layer_kept_as_its_repr_becomes_the_layer_and_datatype_numbers():
    assert siw._layer_args({'layer': 'L(1,0)', 'width': 5}) == {'layer': 1, 'datatype': 0, 'width': 5}
    assert siw._layer_args({'layer': 'L(10, 2)'}) == {'layer': 10, 'datatype': 2}
    assert siw._layer_args({'layer': 'L(3,4)', 'datatype': 7}) == {'layer': 3, 'datatype': 7}  # kept
    assert siw._layer_args({'layer': 5}) == {'layer': 5} and siw._layer_args({'layer': 'metal'}) == {'layer': 'metal'}
    assert siw._layer_args({}) == {}
