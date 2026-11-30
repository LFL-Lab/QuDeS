"""The child-process entry point (services/design_worker.py), run in-process.

main(script, out_json) runs a design script like `python script.py` would
(cwd and sys.path[0] = the script's folder, __name__ == '__main__',
MetalGUI stubbed), then writes ONE JSON result:
  {ok, error, warning, traceback, design, timings}
- ok=True whenever a design was built - a script failing *after* building
  it still gets drawn, with its error as `warning`;
- ok=False when no design was found or the geometry export failed.
It always returns 0: failures are data for the UI, not crashes.

Process-wide state main() touches (sys.path, cwd, sys.argv, the qiskit_metal
GUI attributes) is restored by the fixtures. Export is faked except in one
test, to keep these fast.
"""
import json
import sys
import textwrap

import pytest

from backend.services import design_worker, geometry_export
from backend.services import metal_capture as mc


@pytest.fixture
def sandbox(tmp_path, monkeypatch):
    import qiskit_metal
    import qiskit_metal.viewer as viewer

    for mod, names in ((qiskit_metal, ('MetalGUI', 'MetalGUIHeadless', 'gui')), (viewer, ('MetalGUIHeadless', 'gui'))):
        for n in names:
            monkeypatch.setitem(mod.__dict__, n, mod.__dict__.get(n, mc.CaptureGUI))
    key = 'qiskit_metal._gui.main_window'
    monkeypatch.setitem(sys.modules, key, sys.modules.get(key))
    monkeypatch.setattr(mc.CaptureGUI, 'instances', [])
    monkeypatch.setattr(sys, 'path', list(sys.path))
    monkeypatch.setattr(sys, 'argv', list(sys.argv))
    monkeypatch.chdir(tmp_path)
    return tmp_path


@pytest.fixture
def fake_export(monkeypatch):
    seen = []

    def export(design):
        seen.append(design)
        return {'design_class': type(design).__name__, 'shapes': []}

    monkeypatch.setattr(geometry_export, 'export_design', export)
    return seen


def _run(folder, body, name='script.py'):
    d = folder / 'proj'
    d.mkdir(exist_ok=True)
    script = d / name
    script.write_text(textwrap.dedent(body), encoding='utf-8')
    out = folder / 'out.json'
    rc = design_worker.main(str(script), str(out))
    assert rc == 0
    return json.loads(out.read_text(encoding='utf-8')), script


BUILD = '''
from qiskit_metal import designs, MetalGUI
design = designs.DesignPlanar()
'''


def test_script_environment_and_gui_capture(sandbox, fake_export):
    """The script runs as __main__ from its own folder (sibling imports work,
    sys.argv[0] is the script), MetalGUI(design) is captured, and the result
    is ok with timings and no warning."""
    (sandbox / 'proj').mkdir()
    (sandbox / 'proj' / 'helper.py').write_text('VALUE = 7\n')
    res, script = _run(sandbox, BUILD + '''
import os, sys
import helper
assert __name__ == '__main__' and helper.VALUE == 7
assert os.getcwd() == os.path.dirname(__file__) and sys.argv == [__file__]
gui = MetalGUI(design)
gui.rebuild(); gui.autoscale(); gui.main_window.show()
''')
    assert res['ok'] and res['error'] is None and res['warning'] is None and res['traceback'] is None
    assert res['design'] == {'design_class': 'DesignPlanar', 'shapes': []}
    assert set(res['timings']) == {'metal_import_s', 'script_s', 'export_s'}
    assert sys.path[0] == str(script.parent)


def test_design_found_without_gui_and_clean_exit(sandbox, fake_export):
    """Without a MetalGUI call the last QDesign variable is used; sys.exit(0)
    (or sys.exit()) is a normal end, not a warning."""
    res, _ = _run(sandbox, BUILD + 'import sys\nsys.exit(0)\n')
    assert res['ok'] and res['warning'] is None and len(fake_export) == 1


def test_error_after_the_design_is_a_warning(sandbox, fake_export):
    """A script that fails after building its design (a later Ansys cell,
    sys.exit(2)) is still drawn; the failure comes back as warning+traceback."""
    res, _ = _run(sandbox, BUILD + 'raise RuntimeError("no Ansys here")\n')
    assert res['ok'] and res['warning'] == 'RuntimeError: no Ansys here'
    assert 'Traceback' in res['traceback']
    res, _ = _run(sandbox, BUILD + 'import sys\nsys.exit(2)\n')
    assert res['ok'] and res['warning'] == 'Script called sys.exit(2)'


def test_no_design_found(sandbox, fake_export):
    """No design at all: ok=False, with the script's own error if it raised
    one, else an explanation of what was looked for."""
    res, _ = _run(sandbox, 'x = 1\n')
    assert not res['ok'] and 'no Qiskit Metal design was found' in res['error'] and res['traceback'] is None
    res, _ = _run(sandbox, 'import nothing_here_module\n')
    assert not res['ok'] and res['error'].startswith('ModuleNotFoundError') and 'Traceback' in res['traceback']
    assert fake_export == []


def test_export_failure_is_reported(sandbox, monkeypatch):
    """If turning the design into JSON fails, the result says so (ok=False,
    'Failed to export design geometry', traceback) instead of crashing."""
    def broken(design):
        raise ValueError('bad geometry')

    monkeypatch.setattr(geometry_export, 'export_design', broken)
    res, _ = _run(sandbox, BUILD)
    assert not res['ok'] and res['error'] == 'Failed to export design geometry: ValueError: bad geometry'
    assert res['design'] is None and 'Traceback' in res['traceback']


def test_real_export_of_a_small_design(sandbox):
    """End to end in-process (no fake): a transmon pocket exported to the
    JSON payload the viewer draws - shapes, chips, a ground plane with the
    pocket cut out, and components with their pins."""
    res, _ = _run(sandbox, BUILD + '''
from qiskit_metal.qlibrary.qubits.transmon_pocket import TransmonPocket
design.overwrite_enabled = True
TransmonPocket(design, 'Q1', options=dict(connection_pads=dict(a=dict(loc_W=+1, loc_H=+1))))
MetalGUI(design)
''')
    assert res['ok'], res['error']
    d = res['design']
    assert d['design_class'] == 'DesignPlanar' and d['units'] == 'mm'
    assert {s['component'] for s in d['shapes']} == {'Q1'}
    assert d['chips'][0]['name'] == 'main' and d['ground'] and d['layers'] == [1]
    (q1,) = d['components']
    assert q1['name'] == 'Q1' and q1['class_name'] == 'TransmonPocket' and q1['pins'][0]['name'] == 'a'


def test_project_root_is_made_importable_without_shadowing_the_script(sandbox, fake_export, monkeypatch):
    """`backend` must be importable inside the worker child (which starts with
    only the worker's own folder on sys.path), but appended LAST so it never
    shadows a module the script itself imports."""
    root = str(design_worker._ROOT_DIR)
    monkeypatch.setattr(sys, 'path', [p for p in sys.path if p != root])
    res, script = _run(sandbox, BUILD)
    assert res['ok']
    assert sys.path[0] == str(script.parent) and sys.path[-1] == root


def test_run_as_a_process_entry_point(sandbox, fake_export, monkeypatch):
    """`python design_worker.py <script> <out.json>` exits with status 0 and
    writes the result file - the way design_loader starts it."""
    import runpy

    script = sandbox / 'proj' / 'script.py'
    script.parent.mkdir()
    script.write_text(textwrap.dedent(BUILD), encoding='utf-8')
    out = sandbox / 'out.json'
    monkeypatch.setattr(sys, 'argv', ['design_worker.py', str(script), str(out)])
    with pytest.raises(SystemExit) as exit_info:
        runpy.run_path(design_worker.__file__, run_name='__main__')
    assert exit_info.value.code == 0
    assert json.loads(out.read_text(encoding='utf-8'))['ok'] is True
