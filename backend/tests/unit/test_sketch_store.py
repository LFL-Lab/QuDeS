"""Where Component Builder components are kept, and how their code is written (services/sketch/store.py).

A component made in the builder is saved as two files under the custom-components root (``QUDES_SKETCH_DIR``, a temp
folder here):

    designs/<Name>.sketch.json        the definition the builder edits
    <target>/<snake_name>.py          the code generated from it, in the folder of the tool it is made for
                                      (metal, gdsfactory or gdswell), which the Design tab scans as its Custom library

Rules this file specifies:

- A generated file starts with the builder's MARKER line. Save may replace such a file, never one without it (a file
  the user wrote) - and never one whose first line says it was *edited by hand* in the Code tab (EDITED).
- Saving for another tool than before removes the copy generated for the old tool; renaming removes the old files.
- ``code(name, target)`` reads the saved code back ({source, path, exists, edited}); ``write_code`` writes code edited
  by hand (first line replaced by the EDITED line, after a syntax check) or, with no source, the generated code again.
- A component name whose module name would shadow the standard library or an installed package is refused.
- ``list_sketches`` lists saved definitions, newest first, skipping files that are not valid JSON.
- ``save`` returns warnings: Metal defaults do nothing in a cell, gdswell turns pins to quarter turns, no shapes, no pins.
"""
import json
import os
import sys

import pytest

from backend.services.sketch import codegen_metal, model, store
from backend.tests import sketch_cases as cases


@pytest.fixture(autouse=True)
def root(tmp_path, monkeypatch):
    monkeypatch.setenv('QUDES_SKETCH_DIR', str(tmp_path / 'components'))
    return tmp_path / 'components'


def pad(name='TestPad', target='metal'):
    d = cases.launchpad()
    d['name'], d['target'] = name, target
    return d


# --- folders ---------------------------------------------------------------------------------------------------------

def test_the_folders_follow_the_sketch_root(root):
    assert store.sketch_root() == root
    assert store.designs_dir() == root / 'designs'
    assert store.metal_dir() == root / 'metal'
    assert store.tool_dir('gdswell') == root / 'gdswell'


# --- generate --------------------------------------------------------------------------------------------------------

def test_generate_writes_a_metal_class_or_a_cell_function_by_target():
    metal = store.generate(pad())
    assert metal.startswith(codegen_metal.MARKER) and 'class TestPad(QComponent)' in metal
    cell = store.generate(pad(target='gdsfactory'))
    assert cell.startswith(codegen_metal.MARKER) and 'def test_pad(' in cell and 'import gdsfactory as _gf' in cell
    assert 'import gdswell as _gw' in store.generate(pad(target='gdswell'))


# --- save ------------------------------------------------------------------------------------------------------------

def test_saving_for_a_cell_tool_writes_into_that_tools_folder_and_names_the_function(root):
    res = store.save(pad(target='gdsfactory'))
    assert res['library_name'] == 'test_pad' and res['target'] == 'gdsfactory'
    assert res['module_path'] == str(root / 'gdsfactory' / 'test_pad.py')
    assert json.loads((root / 'designs' / 'TestPad.sketch.json').read_text())['target'] == 'gdsfactory'


def test_a_metal_component_is_in_the_library_under_its_class_name(root):
    assert store.save(pad())['library_name'] == 'TestPad'


def test_metal_defaults_are_said_to_do_nothing_in_a_cell():
    warnings = store.save(pad(target='gdsfactory'))['warnings']
    assert any('Metal defaults' in w for w in warnings)
    assert not any('Metal defaults' in w for w in store.save(pad())['warnings'])


def test_gdswell_names_the_pins_it_turns_to_a_quarter_turn():
    d = cases.claw_cross()
    d['target'] = 'gdswell'
    warnings = store.save(d)['warnings']
    # only the 'far' side of the claw attachment is turned 30 degrees; 'a' and 'tip' face along x or y
    assert warnings == ['gdswell ports face along x or y only: far turned to the nearest quarter turn.']


def test_a_gdswell_pin_at_an_odd_angle_is_named_too():
    d = cases.circle_and_path()
    d['target'] = 'gdswell'
    d['pins'][0]['angle'] = '45'
    assert any('out turned to the nearest quarter turn' in w for w in store.save(d)['warnings'])


def test_a_component_with_no_shapes_and_no_pins_is_warned_about():
    d = pad()
    d['shapes'], d['pins'] = [], []
    warnings = store.save(d)['warnings']
    assert 'The component has no shapes yet.' in warnings
    assert any('has no pins' in w for w in warnings)


def test_saving_for_another_tool_removes_the_copy_made_for_the_old_one(root):
    store.save(pad())
    assert (root / 'metal' / 'test_pad.py').is_file()
    store.save(pad(target='gdswell'))
    assert not (root / 'metal' / 'test_pad.py').exists()
    assert (root / 'gdswell' / 'test_pad.py').is_file()


def test_saving_for_another_tool_leaves_a_hand_written_file_of_the_old_tool_alone(root):
    store.save(pad(target='gdswell'))
    (root / 'metal').mkdir(parents=True, exist_ok=True)
    mine = root / 'metal' / 'test_pad.py'
    mine.write_text('# mine\n', encoding='utf-8')
    store.save(pad(target='gdswell'))
    assert mine.read_text() == '# mine\n'


def test_save_refuses_to_replace_code_edited_by_hand(root):
    store.save(pad())
    store.write_code('TestPad', 'metal', 'x = 1\n')
    with pytest.raises(model.SketchError, match='edited by hand in the Code tab'):
        store.save(pad())


def test_save_reports_the_first_formula_error():
    d = pad()
    d['shapes'][0]['points'][0]['x'] = 'ghost'
    with pytest.raises(model.SketchError, match='ghost'):
        store.save(d)


@pytest.mark.parametrize('name', ['Json', 'Numpy', 'Shapely'])
def test_names_that_would_shadow_a_package_are_refused(name):
    with pytest.raises(model.SketchError, match='clashes with an installed package'):
        store.save(pad(name))


def test_files_are_written_whole_with_a_fresh_modification_time(root):
    store.save(pad())
    left = [p.name for p in (root / 'metal').iterdir()]
    assert left == ['test_pad.py']  # the temporary file is renamed into place, nothing else stays behind
    path = root / 'metal' / 'test_pad.py'
    os.utime(path, (0, 0))
    store.save(pad())
    assert path.stat().st_mtime > 1


# --- list / load / delete ---------------------------------------------------------------------------------------------

def test_an_empty_root_lists_nothing():
    assert store.list_sketches() == []


def test_the_list_is_newest_first_with_counts_and_skips_broken_files(root):
    store.save(pad('Older'))
    os.utime(root / 'designs' / 'Older.sketch.json', (1000, 1000))
    d = cases.claw_cross()
    d['target'] = 'gdswell'
    store.save(d)
    (root / 'designs' / 'Broken.sketch.json').write_text('{not json', encoding='utf-8')
    rows = store.list_sketches()
    assert [r['name'] for r in rows] == ['ClawCross', 'Older']
    claw = rows[0]
    assert (claw['target'], claw['params'], claw['shapes'], claw['pins']) == ('gdswell', 3, 4, 2)


def test_a_listed_definition_without_name_or_target_uses_its_file_name_and_metal(root):
    (root / 'designs').mkdir(parents=True)
    (root / 'designs' / 'Bare.sketch.json').write_text('{}', encoding='utf-8')
    assert store.list_sketches()[0] | {'modified': 0, 'path': ''} == {
        'name': 'Bare', 'description': '', 'target': 'metal', 'params': 0, 'shapes': 0, 'pins': 0, 'modified': 0, 'path': ''}


def test_load_reads_the_saved_definition_or_says_it_is_missing():
    store.save(pad())
    assert store.load('TestPad')['name'] == 'TestPad'
    with pytest.raises(FileNotFoundError, match='No component named Ghost'):
        store.load('Ghost')
    with pytest.raises(model.SketchError):
        store.load('../escape')


def test_delete_removes_the_definition_and_generated_code_and_says_whether_anything_went(root):
    store.save(pad(target='gdsfactory'))
    assert store.delete('TestPad') is True
    assert not (root / 'designs' / 'TestPad.sketch.json').exists()
    assert not (root / 'gdsfactory' / 'test_pad.py').exists()
    assert store.delete('TestPad') is False


def test_deleting_forgets_the_imported_module(root):
    store.save(pad())
    sys.modules['test_pad'] = object()
    store.delete('TestPad')
    assert 'test_pad' not in sys.modules


# --- code / write_code ------------------------------------------------------------------------------------------------

def test_code_of_a_component_not_written_for_that_tool_does_not_exist(root):
    store.save(pad())
    got = store.code('TestPad', 'gdswell')
    assert got == {'source': '', 'path': str(root / 'gdswell' / 'test_pad.py'), 'exists': False, 'edited': False}


def test_code_returns_the_generated_source():
    store.save(pad())
    got = store.code('TestPad', 'metal')
    assert got['exists'] and not got['edited'] and got['source'].startswith(codegen_metal.MARKER)


def test_code_for_an_unknown_tool_is_refused():
    with pytest.raises(model.SketchError, match='Unknown tool klayout'):
        store.code('TestPad', 'klayout')


def test_code_edited_by_hand_gets_the_edited_line_in_place_of_the_marker():
    store.save(pad())
    generated = store.code('TestPad', 'metal')['source']
    got = store.write_code('TestPad', 'metal', generated)
    first, rest = got['source'].split('\n', 1)
    assert got['edited'] is True
    assert first == f'{store.EDITED} (TestPad.sketch.json) and edited by hand: Save in the builder no longer replaces this file.'
    assert rest == generated.split('\n', 1)[1]


def test_code_without_a_header_gets_the_edited_line_added_on_top():
    store.save(pad())
    got = store.write_code('TestPad', 'metal', 'x = 1')
    assert got['source'].splitlines()[1:] == ['x = 1'] and got['source'].endswith('\n')
    again = store.write_code('TestPad', 'metal', got['source'] + 'y = 2\n')  # edited once more: still one header line
    assert again['source'].splitlines()[1:] == ['x = 1', 'y = 2']


def test_code_with_a_syntax_error_is_refused_with_its_line():
    store.save(pad())
    with pytest.raises(model.SketchError, match='Python syntax error on line 2'):
        store.write_code('TestPad', 'metal', 'x = 1\ndef (:\n')


def test_no_source_writes_the_generated_code_again():
    store.save(pad())
    store.write_code('TestPad', 'metal', 'x = 1\n')
    got = store.write_code('TestPad', 'metal', None)
    assert got['edited'] is False and got['source'] == store.generate(pad())


def test_the_generated_code_is_only_for_the_tool_the_component_is_saved_for():
    store.save(pad())
    with pytest.raises(model.SketchError, match='saved for metal, not gdswell'):
        store.write_code('TestPad', 'gdswell', None)


def test_code_can_only_be_written_for_a_saved_component():
    with pytest.raises(model.SketchError, match='not saved yet'):
        store.write_code('Unsaved', 'metal', 'x = 1\n')


def test_writing_code_over_a_hand_written_file_is_refused(root):
    store.save(pad(target='gdswell'))
    (root / 'metal').mkdir(parents=True, exist_ok=True)
    (root / 'metal' / 'test_pad.py').write_text('# mine\n', encoding='utf-8')
    with pytest.raises(model.SketchError, match='was not made by the builder'):
        store.write_code('TestPad', 'metal', 'x = 1\n')


def test_a_file_that_cannot_be_read_counts_as_neither_generated_nor_edited(tmp_path):
    missing = tmp_path / 'gone.py'
    assert store._is_generated(missing) is False and store._is_edited(missing) is False


# --- sides that are not possible, and a sketch edited outside the app -------------------------------------------------

def test_a_side_marked_not_possible_has_no_options_and_is_listed_as_blocked():
    d = cases.claw_cross()
    d['shapes'][3]['sites'][2]['blocked'] = True  # west: something else is there
    src = codegen_metal.generate(d)
    assert "QUDES_CHOICES = {'claw_sides': ['east', 'north', 'south', 'far']}" in src
    assert "QUDES_BLOCKED = {'claw_sides': ['west']}" in src
    assert 'west' not in src.split('QUDES_BLOCKED')[0].split('default_options')[1]  # no option of it
    first = cases.claw_cross()
    first['shapes'][3]['sites'][0]['blocked'] = True
    with pytest.raises(model.SketchError, match='drawn at'):
        codegen_metal.generate(first)


def test_a_sketch_edited_outside_the_app_makes_its_code_again_hand_edited_code_is_left(root):
    store.save(pad())
    module = store.tool_dir('metal') / 'test_pad.py'
    sketch = store.designs_dir() / 'TestPad.sketch.json'
    defn = json.loads(sketch.read_text(encoding='utf-8'))
    defn['description'] = 'Changed by hand in the json'
    sketch.write_text(json.dumps(defn), encoding='utf-8')
    os.utime(module, (module.stat().st_atime, sketch.stat().st_mtime - 10))  # the code is older than the sketch
    assert store.sync_generated('metal') == []
    assert 'Changed by hand in the json' in module.read_text(encoding='utf-8')
    # code edited by hand stays as it is, whatever the sketch
    module.write_text(store.EDITED + ' (TestPad.sketch.json) and edited by hand\nX = 1\n', encoding='utf-8')
    os.utime(module, (module.stat().st_atime, sketch.stat().st_mtime - 10))
    store.sync_generated()
    assert module.read_text(encoding='utf-8').endswith('X = 1\n')
