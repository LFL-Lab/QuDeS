"""Which toolchain a design script belongs to (services/script_kind.py).

Rules: a first-lines `# qudes: ...` directive wins; otherwise imports decide -
qiskit_metal -> metal, gdswell / gdsfactory (also via a sibling module next to
the script) -> layout; a script with neither, or both, is treated as
Metal.
"""
import sys

from backend.services import script_kind


def _w(tmp_path, name, text):
    p = tmp_path / name
    p.write_text(text, encoding='utf-8')
    return p


def test_metal_script(tmp_path):
    assert script_kind.detect(_w(tmp_path, 'a.py', 'from qiskit_metal import designs\n')) == 'metal'


def test_gdswell_script(tmp_path):
    assert script_kind.detect(_w(tmp_path, 'a.py', 'import gdswell as gw\n')) == 'layout'


def test_gdsfactory_script(tmp_path):
    assert script_kind.detect(_w(tmp_path, 'a.py', 'import gdsfactory as gf\n')) == 'layout'


def test_pdk_import_counts_as_layout(tmp_path):
    assert script_kind.detect(_w(tmp_path, 'a.py', 'from qpdk import PDK\n')) == 'layout'


def test_neither_defaults_to_metal(tmp_path):
    assert script_kind.detect(_w(tmp_path, 'a.py', 'print(1)\n')) == 'metal'


def test_both_defaults_to_metal(tmp_path):
    assert script_kind.detect(_w(tmp_path, 'a.py', 'import qiskit_metal\nimport gdswell\n')) == 'metal'


def test_directive_wins(tmp_path):
    p = _w(tmp_path, 'a.py', '# qudes: gdswell\nimport qiskit_metal\n')
    assert script_kind.detect(p) == 'layout'
    p = _w(tmp_path, 'b.py', '# QuDeS: metal\nimport gdswell\n')
    assert script_kind.detect(p) == 'metal'


def test_sibling_module_is_scanned(tmp_path):
    _w(tmp_path, 'parts.py', 'import gdswell as gw\n')
    assert script_kind.detect(_w(tmp_path, 'main.py', 'import parts\n')) == 'layout'


def test_sibling_import_cycle_terminates(tmp_path):
    _w(tmp_path, 'x.py', 'import y\n')
    _w(tmp_path, 'y.py', 'import x\n')
    assert script_kind.detect(_w(tmp_path, 'main.py', 'import x\n')) == 'metal'


def test_syntax_error_script_defaults_to_metal(tmp_path):
    assert script_kind.detect(_w(tmp_path, 'a.py', 'def (:\n')) == 'metal'


def test_interpreter_for_metal_is_this_python():
    assert script_kind.interpreter_for('metal') == (sys.executable, None)


def test_missing_layout_env_gives_setup_hint(monkeypatch, tmp_path):
    monkeypatch.setattr(script_kind, 'LAYOUT_ENV_DIR', tmp_path)
    monkeypatch.delenv('QUDES_LAYOUT_PYTHON', raising=False)
    py, problem = script_kind.interpreter_for('layout')
    assert py is None and 'layout_setup.py --tool layout-env' in problem
