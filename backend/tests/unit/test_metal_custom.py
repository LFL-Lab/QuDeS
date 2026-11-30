"""Custom components for the Design tab's libraries: your own Qiskit Metal classes (services/layout/metal_custom.py) and
your own gdsfactory / gdswell cells (services/layout/sketch_cells.py), picked up from folders.

Qiskit Metal (``metal_custom``):
- folders, in order, duplicates and missing ones dropped: ``<app>/custom_components/metal``, the folders in
  ``QUDES_METAL_COMPONENTS`` (separated like PATH), and the Component Builder's ``$QUDES_SKETCH_DIR/metal``;
- every ``*.py`` (not ``_*.py``) is imported by its file name (the folder goes on sys.path, as in the saved script) and
  each public ``QComponent`` subclass *defined in it* is offered - routes (``QRoute``) are not components;
- a file that fails to import, or defines no component, is a warning instead of a silent gap; an edited file (new
  mtime) is reloaded.

gdsfactory / gdswell (``sketch_cells``):
- the folder is ``<custom_components>/<tool>``; a file lists its cells in ``QUDES_CELLS`` (and side choices in
  ``QUDES_CHOICES``); a missing list, a listed name it does not define, a name the PDK already has (``taken``) or that
  another file already gave is a warning, and that cell is left out;
- modules are cached by path and mtime, files that disappeared are forgotten;
- ``script_block`` writes the lines of a design script that import the custom cells it uses and add them to the cells
  table.
"""
from __future__ import annotations

import os
import sys
import textwrap
from pathlib import Path

import pytest

from backend.services.layout import metal_custom, sketch_cells

COMPONENT = '''
from qiskit_metal.qlibrary.core import QComponent, QRoute
from qiskit_metal.qlibrary.terminations.open_to_ground import OpenToGround  # imported, not defined here


class {name}(QComponent):
    """{doc}"""
    default_options = dict(width='10um')

    def make(self):
        pass


class _Hidden(QComponent):
    def make(self):
        pass


class MyRoute(QRoute):
    def make(self):
        pass
'''


@pytest.fixture
def clean_imports():
    """sys.path and sys.modules as they were: the loaders add the folders and import the files by name."""
    path = list(sys.path)
    yield
    sys.path[:] = path
    for name in [n for n in sys.modules if n.startswith(('qudes_t_', 'qudes_custom_'))]:  # only the test's own files
        sys.modules.pop(name, None)


def write(folder: Path, name: str, text: str) -> Path:
    folder.mkdir(parents=True, exist_ok=True)
    p = folder / name
    p.write_text(textwrap.dedent(text), encoding='utf-8')
    return p


# --- Qiskit Metal ----------------------------------------------------------------------------------------------------------

def test_the_folders_are_the_apps_own_parts_then_yours_then_the_environments_then_the_component_builders(tmp_path, monkeypatch):
    app = tmp_path / 'app'
    (app / 'custom_components' / 'metal').mkdir(parents=True)
    extra1, extra2 = tmp_path / 'extra1', tmp_path / 'extra2'
    extra1.mkdir()
    sketch = tmp_path / 'sketch'
    (sketch / 'metal').mkdir(parents=True)
    monkeypatch.setattr(metal_custom, 'ROOT', app)
    monkeypatch.setenv('QUDES_METAL_COMPONENTS', os.pathsep.join([str(extra1), str(extra2), '', str(extra1)]))
    monkeypatch.setenv('QUDES_SKETCH_DIR', str(sketch))
    assert metal_custom.custom_dirs() == [metal_custom.INTERNAL_DIR, app / 'custom_components' / 'metal', extra1, sketch / 'metal']  # extra2 does not exist


def test_the_component_builder_folder_is_not_listed_twice_when_it_is_the_apps(tmp_path, monkeypatch):
    app = tmp_path / 'app'
    (app / 'custom_components' / 'metal').mkdir(parents=True)
    monkeypatch.setattr(metal_custom, 'ROOT', app)
    monkeypatch.delenv('QUDES_METAL_COMPONENTS', raising=False)
    monkeypatch.setenv('QUDES_SKETCH_DIR', str(app / 'custom_components'))
    assert metal_custom.custom_dirs() == [metal_custom.INTERNAL_DIR, app / 'custom_components' / 'metal']


def test_each_public_component_class_defined_in_a_file_is_offered(tmp_path, monkeypatch, clean_imports):
    folder = tmp_path / 'metal'
    write(folder, 'qudes_t_pad.py', COMPONENT.format(name='MyPad', doc='A pad.'))
    write(folder, '_private_helpers.py', 'raise RuntimeError("never imported")\n')
    monkeypatch.setattr(metal_custom, 'custom_dirs', lambda: [folder])
    classes, folders, warnings = metal_custom.load()
    assert list(classes) == ['MyPad']  # not _Hidden, not the route, not the imported OpenToGround
    assert classes['MyPad'].__module__ == 'qudes_t_pad' and folders == {'MyPad': folder}
    assert warnings == []
    assert str(folder) in sys.path  # the saved script imports it the same way


def test_a_broken_file_or_one_without_a_component_is_a_warning(tmp_path, monkeypatch, clean_imports):
    folder = tmp_path / 'metal'
    write(folder, 'qudes_t_broken.py', 'def oops(:\n')
    write(folder, 'qudes_t_empty.py', 'X = 1\n')
    write(folder, 'qudes_t_raises.py', 'raise SystemExit(3)\n')  # even SystemExit must not take the library down
    monkeypatch.setattr(metal_custom, 'custom_dirs', lambda: [folder])
    classes, _folders, warnings = metal_custom.load()
    assert classes == {}
    assert warnings[0].startswith('qudes_t_broken.py: SyntaxError:')
    assert warnings[1] == 'qudes_t_empty.py: defines no QComponent subclass'
    assert warnings[2] == 'qudes_t_raises.py: SystemExit: 3'
    assert 'qudes_t_broken' not in sys.modules and 'qudes_t_raises' not in sys.modules


def test_an_edited_file_is_reloaded_and_an_unchanged_one_is_not(tmp_path, monkeypatch, clean_imports):
    folder = tmp_path / 'metal'
    path = write(folder, 'qudes_t_edit.py', COMPONENT.format(name='Edited', doc='First.'))
    monkeypatch.setattr(metal_custom, 'custom_dirs', lambda: [folder])
    first = metal_custom.load()[0]['Edited']
    assert metal_custom.load()[0]['Edited'] is first  # same mtime: the module as it was
    path.write_text(COMPONENT.format(name='Edited', doc='Second.'), encoding='utf-8')
    st = path.stat()
    os.utime(path, (st.st_atime, st.st_mtime + 10))
    second = metal_custom.load()[0]['Edited']
    assert second is not first and second.__doc__ == 'Second.'


def test_a_later_folder_replaces_a_class_of_the_same_name(tmp_path, monkeypatch, clean_imports):
    a, b = tmp_path / 'a', tmp_path / 'b'
    write(a, 'qudes_t_first.py', COMPONENT.format(name='Same', doc='From a.'))
    write(b, 'qudes_t_second.py', COMPONENT.format(name='Same', doc='From b.'))
    monkeypatch.setattr(metal_custom, 'custom_dirs', lambda: [a, b])
    classes, folders, _warnings = metal_custom.load()
    assert classes['Same'].__doc__ == 'From b.' and folders['Same'] == b


# --- gdsfactory / gdswell cells ----------------------------------------------------------------------------------------------

CELLS = '''
def pad(width: float = 100.0):
    """A pad."""
    return ('pad', width)


def bar(length: float = 5.0):
    return ('bar', length)


QUDES_CELLS = ['pad', 'bar']
QUDES_CHOICES = {'pad': {'sides': ['east', 'west']}}
'''


@pytest.fixture
def cells_dir(tmp_path, monkeypatch, clean_imports):
    root = tmp_path / 'components'
    monkeypatch.setenv('QUDES_SKETCH_DIR', str(root))
    return root / 'gdsfactory'


def test_a_tools_custom_cells_are_the_ones_its_files_list(cells_dir):
    path = write(cells_dir, 'mine.py', CELLS)
    write(cells_dir, '_skip.py', 'raise RuntimeError\n')
    assert sketch_cells.folder('gdsfactory') == cells_dir
    cells, warnings = sketch_cells.load('gdsfactory')
    assert sorted(cells) == ['bar', 'pad'] and warnings == []
    assert cells['pad']() == ('pad', 100.0)
    assert sketch_cells.file_of('gdsfactory', 'pad') == path
    assert sketch_cells.choices_of('gdsfactory', 'pad') == {'sides': ['east', 'west']}
    assert sketch_cells.choices_of('gdsfactory', 'bar') == {}
    assert 'qudes_custom_gdsfactory_mine' in sys.modules  # one module name per tool and file


def test_a_missing_folder_gives_no_cells_and_no_warnings(cells_dir):
    assert sketch_cells.load('gdsfactory') == ({}, [])


def test_files_that_do_not_list_or_define_their_cells_or_clash_are_warnings(cells_dir):
    write(cells_dir, 'a_first.py', CELLS)
    write(cells_dir, 'b_again.py', CELLS.replace("QUDES_CHOICES", "_X"))  # the same names again
    write(cells_dir, 'c_nolist.py', 'def x():\n    return 1\n')
    write(cells_dir, 'd_ghost.py', "QUDES_CELLS = ['ghost']\n")
    write(cells_dir, 'e_pdk.py', "def straight():\n    return 1\n\nQUDES_CELLS = ['straight']\n")
    write(cells_dir, 'f_broken.py', 'import no_such_module_anywhere\n')
    cells, warnings = sketch_cells.load('gdsfactory', taken={'straight'})
    assert sorted(cells) == ['bar', 'pad'] and sketch_cells.file_of('gdsfactory', 'pad').name == 'a_first.py'
    assert warnings == [
        "b_again.py: 'pad' is defined in another file too; this one is left out",
        "b_again.py: 'bar' is defined in another file too; this one is left out",
        'c_nolist.py: lists no cells in QUDES_CELLS',
        "d_ghost.py: QUDES_CELLS names 'ghost', which it does not define",
        "e_pdk.py: 'straight' is already a cell of the PDK; rename the component",
        "f_broken.py: ModuleNotFoundError: No module named 'no_such_module_anywhere'",
    ]


def test_cell_modules_are_cached_until_the_file_changes_and_forgotten_when_it_goes(cells_dir):
    path = write(cells_dir, 'mine.py', CELLS)
    first = sketch_cells.load('gdsfactory')[0]['pad']
    assert sketch_cells.load('gdsfactory')[0]['pad'] is first  # unchanged: not run again
    path.write_text(CELLS.replace('100.0', '250.0'), encoding='utf-8')
    st = path.stat()
    os.utime(path, (st.st_atime, st.st_mtime + 10))
    again = sketch_cells.load('gdsfactory')[0]['pad']
    assert again is not first and again() == ('pad', 250.0)
    path.unlink()
    assert sketch_cells.load('gdsfactory')[0] == {}
    assert str(path) not in sketch_cells._loaded['gdsfactory']


def test_the_script_block_imports_the_custom_cells_it_uses_and_adds_them_to_the_table(cells_dir):
    write(cells_dir, 'mine.py', CELLS)
    sketch_cells.load('gdsfactory')
    assert sketch_cells.script_block('gdsfactory', [], 'PDK.cells') == ['cells = PDK.cells']
    assert sketch_cells.script_block('gdsfactory', ['not_custom'], 'PDK.cells') == ['cells = PDK.cells']
    block = sketch_cells.script_block('gdsfactory', ['pad', 'bar'], '{**PDK.cells}')
    assert block == ['', 'import sys', '', '# custom cells (custom_components/gdsfactory): where their files are',
                     f'sys.path.insert(0, {str(cells_dir)!r})', 'from mine import bar', 'from mine import pad', '',
                     "cells = {**{**PDK.cells}, 'bar': bar, 'pad': pad}"]
