"""Which Design-tab tool a script is written for, and which Python runs it (services/script_kind.py) - the parts
test_script_kind.py leaves open.

Two questions are answered from a script file:

- ``detect(script)`` -> 'metal' or 'layout': where the script runs. Metal scripts run in the app's own interpreter
  (design_worker.py); gdswell / gdsfactory scripts run in the Python 3.13 sidecar environment (tools/layout_env).
- ``tool_of(script)`` -> 'metal', 'gdswell', 'gdsfactory' or 'devicelayout': the Design tab's tool. A ``# qudes: <tool>`` line among the
  first ten lines decides; otherwise a Metal script is 'metal' and a layout script is 'gdswell' when it (or a sibling
  module it imports) imports gdswell, else 'gdsfactory'.

Imports are read with ``ast`` (never executed); sibling modules next to the script are followed up to three levels
deep, cycles are cut, and relative imports (``from . import parts``) count as the sibling they name.
``layout_python()`` finds the sidecar's interpreter (QUDES_LAYOUT_PYTHON overrides it) and ``interpreter_for(kind)``
returns (python, None) or (None, a message that says how to set the environment up).
"""
import sys

from backend.services import script_kind


def _w(folder, name, text):
    p = folder / name
    p.write_text(text, encoding='utf-8')
    return p


# --- detect ---------------------------------------------------------------------------------------------------------

def test_a_relative_import_follows_the_sibling_it_names(tmp_path):
    _w(tmp_path, 'cells.py', 'import gdsfactory as gf\n')
    assert script_kind.detect(_w(tmp_path, 'main.py', 'from . import cells\n')) == 'layout'


def test_a_relative_from_import_of_a_sibling_module_follows_that_module(tmp_path):
    _w(tmp_path, 'cells.py', 'import gdsfactory as gf\n')
    assert script_kind.detect(_w(tmp_path, 'main.py', 'from .cells import foo\n')) == 'layout'


def test_a_script_that_cannot_be_read_is_metal(tmp_path):
    assert script_kind.detect(tmp_path / 'missing.py') == 'metal'


def test_a_directive_naming_an_unknown_tool_is_ignored_and_imports_decide(tmp_path):
    p = _w(tmp_path, 'a.py', '# qudes: klayout\nimport gdswell\n')
    assert script_kind.detect(p) == 'layout'


def test_a_directive_after_the_tenth_line_does_not_count(tmp_path):
    p = _w(tmp_path, 'a.py', '\n' * 10 + '# qudes: gdswell\nimport qiskit_metal\n')
    assert script_kind.detect(p) == 'metal'


def test_siblings_are_followed_only_three_levels_deep(tmp_path):
    _w(tmp_path, 'l1.py', 'import l2\n')
    _w(tmp_path, 'l2.py', 'import l3\n')
    _w(tmp_path, 'l3.py', 'import l4\n')
    _w(tmp_path, 'l4.py', 'import gdswell\n')
    assert script_kind.detect(_w(tmp_path, 'main.py', 'import l1\n')) == 'metal'  # gdswell is four levels down
    _w(tmp_path, 'l3.py', 'import gdswell\n')
    assert script_kind.detect(tmp_path / 'main.py') == 'layout'  # three levels down is still seen


def test_a_sibling_that_cannot_be_read_counts_as_importing_nothing(tmp_path, monkeypatch):
    main = _w(tmp_path, 'main.py', 'import parts\n')
    _w(tmp_path, 'parts.py', 'import gdswell\n')
    real = type(main).read_text

    def read_text(self, *a, **kw):
        if self.name == 'parts.py':
            raise OSError('locked')
        return real(self, *a, **kw)

    monkeypatch.setattr(type(main), 'read_text', read_text)
    assert script_kind.detect(main) == 'metal'
    assert script_kind.tool_of(main) == 'metal'


# --- tool_of -----------------------------------------------------------------------------------------------------------

def test_tool_of_a_metal_script_is_metal(tmp_path):
    assert script_kind.tool_of(_w(tmp_path, 'a.py', 'from qiskit_metal import designs\n')) == 'metal'


def test_tool_of_names_gdswell_or_gdsfactory_from_the_imports(tmp_path):
    assert script_kind.tool_of(_w(tmp_path, 'a.py', 'import gdswell as gw\n')) == 'gdswell'
    assert script_kind.tool_of(_w(tmp_path, 'b.py', 'import gdsfactory as gf\n')) == 'gdsfactory'
    assert script_kind.tool_of(_w(tmp_path, 'c.py', 'import kfactory\n')) == 'gdsfactory'


def test_a_qpdk_script_is_gdsfactory(tmp_path):
    assert script_kind.tool_of(_w(tmp_path, 'a.py', 'from qpdk import PDK\n')) == 'gdsfactory'


def test_tool_of_looks_into_sibling_modules_too(tmp_path):
    _w(tmp_path, 'parts.py', 'import gdswell\n')
    assert script_kind.tool_of(_w(tmp_path, 'main.py', 'import gdsfactory\nimport parts\n')) == 'gdswell'


def test_tool_of_takes_the_directive_first(tmp_path):
    assert script_kind.tool_of(_w(tmp_path, 'a.py', '# qudes: gdsfactory\nimport gdswell\n')) == 'gdsfactory'
    assert script_kind.tool_of(_w(tmp_path, 'b.py', '# qudes: gdswell\nimport gdsfactory\n')) == 'gdswell'
    assert script_kind.tool_of(_w(tmp_path, 'c.py', '# qudes: qiskit-metal\nimport gdswell\n')) == 'metal'


def test_a_layout_directive_leaves_the_tool_to_the_imports(tmp_path):
    # '# qudes: layout' says where it runs, not which of the two layout tools it is
    assert script_kind.tool_of(_w(tmp_path, 'a.py', '# qudes: layout\nimport gdswell\n')) == 'gdswell'
    assert script_kind.tool_of(_w(tmp_path, 'b.py', '# qudes: layout\nprint(1)\n')) == 'gdsfactory'


def test_tool_of_a_missing_file_is_metal(tmp_path):
    assert script_kind.tool_of(tmp_path / 'nope.py') == 'metal'


def test_tool_of_survives_a_sibling_import_cycle(tmp_path):
    _w(tmp_path, 'x.py', 'import y\nimport gdswell\n')
    _w(tmp_path, 'y.py', 'import x\n')
    assert script_kind.tool_of(_w(tmp_path, 'main.py', 'import x\n')) == 'gdswell'


# --- the layout environment's interpreter -----------------------------------------------------------------------------

def test_the_override_interpreter_is_used_when_it_exists(tmp_path, monkeypatch):
    py = _w(tmp_path, 'python.exe', '')
    monkeypatch.setenv('QUDES_LAYOUT_PYTHON', str(py))
    assert script_kind.layout_python() == py
    assert script_kind.interpreter_for('layout') == (str(py), None)


def test_an_override_that_does_not_exist_means_no_layout_environment(tmp_path, monkeypatch):
    monkeypatch.setenv('QUDES_LAYOUT_PYTHON', str(tmp_path / 'gone.exe'))
    # even when the sidecar folder has an interpreter: the override wins
    monkeypatch.setattr(script_kind, 'LAYOUT_ENV_DIR', tmp_path)
    (tmp_path / '.venv' / 'Scripts').mkdir(parents=True)
    _w(tmp_path / '.venv' / 'Scripts', 'python.exe', '')
    assert script_kind.layout_python() is None
    py, problem = script_kind.interpreter_for('layout')
    assert py is None and 'QUDES_LAYOUT_PYTHON' in problem


def test_the_sidecar_venv_is_found_on_windows_and_posix_layouts(tmp_path, monkeypatch):
    monkeypatch.delenv('QUDES_LAYOUT_PYTHON', raising=False)
    monkeypatch.setattr(script_kind, 'LAYOUT_ENV_DIR', tmp_path)
    (tmp_path / '.venv' / 'bin').mkdir(parents=True)
    posix = _w(tmp_path / '.venv' / 'bin', 'python', '')
    assert script_kind.layout_python() == posix
    (tmp_path / '.venv' / 'Scripts').mkdir()
    win = _w(tmp_path / '.venv' / 'Scripts', 'python.exe', '')
    assert script_kind.layout_python() == win  # the Windows layout is looked for first


def test_any_kind_but_layout_runs_in_this_python():
    assert script_kind.interpreter_for('something') == (sys.executable, None)


def test_a_devicelayout_script_runs_in_the_layout_environment_and_is_named_by_its_directive(tmp_path):
    """The Design tab's DeviceLayout.jl script is plain Python that calls Julia; only its directive names the tool."""
    p = _w(tmp_path, 'dl.py', '# qudes: devicelayout\nimport subprocess\n')
    assert script_kind.detect(p) == script_kind.LAYOUT
    assert script_kind.tool_of(p) == 'devicelayout'
