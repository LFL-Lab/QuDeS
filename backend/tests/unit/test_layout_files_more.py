"""Where the Design tab keeps its designs (services/layout/files.py).

A saved design is a document and its scripts side by side in one folder (``<app>/user_data/layouts`` unless QUDES_LAYOUT_DIR or the
request says otherwise; a folder given by the request must be absolute):

- ``<name>.design.json`` - the normalized document, to reopen and edit;
- ``<name>.py`` - the generated script the Simulate tab loads; a stack of chips has one script per chip,
  ``<name>_<chip>.py``, each ending with the stack header (the assembly it is part of), the first chip's script is
  reported as ``script_path``, and the script of the whole stack is ``<name>.py`` (reported as ``stack_script``).

``list_documents`` lists the ``*.design.json`` of a folder, newest first, skipping unreadable ones; ``load_document``
opens one (absolute path, right suffix, existing file) and normalizes it; ``delete_document`` removes the document and
the scripts saved with it, and nothing else in the folder.
"""
from __future__ import annotations

import json
import os

import pytest

from backend.services.layout import files, stack
from backend.services.layout.document import LayoutDocError

DOC = {'tool': 'metal', 'name': 'chip', 'instances': [{'id': 'Q1', 'component': 'TransmonPocket'}]}
STACKED = {'tool': 'metal', 'name': 'flip', 'stack': [{'id': 'bottom', 'thickness': 0.5}, {'id': 'top', 'thickness': 0.45, 'flipped': True, 'gap': 0.012}],
           'instances': [{'id': 'Q1', 'component': 'TransmonPocket', 'chip': 'bottom'}]}


def test_the_default_folder_follows_qudes_layout_dir(tmp_path, monkeypatch):
    monkeypatch.setenv('QUDES_LAYOUT_DIR', str(tmp_path / 'mine'))
    assert files.layouts_dir() == tmp_path / 'mine'


def test_saving_writes_the_normalized_document_and_the_script(tmp_path):
    out = files.save(DOC, '# script\n', str(tmp_path / 'new'))
    assert out == {'script_path': str(tmp_path / 'new' / 'chip.py'), 'document_path': str(tmp_path / 'new' / 'chip.design.json')}
    assert (tmp_path / 'new' / 'chip.py').read_text(encoding='utf-8') == '# script\n'
    saved = json.loads((tmp_path / 'new' / 'chip.design.json').read_text(encoding='utf-8'))
    assert saved['chip'] == {'size_x': 5.0, 'size_y': 3.0} and saved['instances'][0]['rotation'] == 0.0  # defaults filled in


def test_saving_into_the_default_folder(tmp_path, monkeypatch):
    monkeypatch.setenv('QUDES_LAYOUT_DIR', str(tmp_path / 'layouts'))
    out = files.save(DOC, '# s\n')
    assert out['script_path'] == str(tmp_path / 'layouts' / 'chip.py')


def test_a_stack_gets_one_script_per_chip_each_with_the_stack_header(tmp_path):
    out = files.save(STACKED, {'bottom': '# bottom\n', 'top': '# top\n'}, str(tmp_path))
    assert out['chip_scripts'] == {'bottom': str(tmp_path / 'flip_bottom.py'), 'top': str(tmp_path / 'flip_top.py')}
    assert out['script_path'] == str(tmp_path / 'flip_bottom.py')  # the first (bottom) chip's
    text = (tmp_path / 'flip_top.py').read_text(encoding='utf-8')
    assert text.startswith('# top\n\n')
    header = stack.read_stack_header(text)
    assert header['active'] == 'top' and [c['id'] for c in header['chips']] == ['bottom', 'top']


def test_saving_needs_an_absolute_folder_and_a_valid_document(tmp_path):
    with pytest.raises(ValueError, match='Folder must be an absolute path: relative/dir'):
        files.save(DOC, '', 'relative/dir')
    with pytest.raises(LayoutDocError):
        files.save({'name': 'bad name'}, '', str(tmp_path))


def test_the_documents_of_a_folder_are_listed_newest_first_and_unreadable_ones_skipped(tmp_path):
    files.save(DOC, '', str(tmp_path))
    files.save({**DOC, 'name': 'later', 'tool': 'gdsfactory'}, '', str(tmp_path))
    os.utime(tmp_path / 'chip.design.json', (1, 1_000_000))
    (tmp_path / 'broken.design.json').write_text('{not json', encoding='utf-8')
    (tmp_path / 'other.json').write_text('{}', encoding='utf-8')
    listed = files.list_documents(str(tmp_path))
    assert [(d['name'], d['tool']) for d in listed] == [('later', 'gdsfactory'), ('chip', 'metal')]
    assert listed[1]['path'] == str(tmp_path / 'chip.design.json') and listed[1]['modified'] == 1_000_000
    assert files.list_documents(str(tmp_path / 'missing')) == []


@pytest.mark.parametrize('text', ['[]', '"x"', '3', 'null'])
def test_a_design_file_whose_json_is_not_an_object_is_left_out(tmp_path, text):
    files.save(DOC, '', str(tmp_path))
    bad = tmp_path / 'bad.design.json'
    bad.write_text(text, encoding='utf-8')
    assert [d['name'] for d in files.list_documents(str(tmp_path))] == ['chip']
    assert str(bad) not in files._TOOL_OF


@pytest.mark.parametrize('text', ['[]', '"x"', '3', 'null'])
def test_a_template_file_whose_json_is_not_an_object_is_left_out(tmp_path, monkeypatch, text):
    monkeypatch.setattr(files.app_paths, 'templates_dir', lambda: tmp_path)
    (tmp_path / 'good.design.json').write_text(json.dumps(DOC), encoding='utf-8')
    (tmp_path / 'bad.design.json').write_text(text, encoding='utf-8')
    assert [t['name'] for t in files.list_templates()] == ['good']


def test_the_documents_in_subfolders_are_listed_with_their_subfolder(tmp_path):
    files.save(DOC, '', str(tmp_path))
    files.save({**DOC, 'name': 'deep'}, '', str(tmp_path / 'proj' / 'v1'))
    listed = {d['name']: d for d in files.list_documents(str(tmp_path))}
    assert listed['chip']['folder'] == ''
    assert listed['deep']['folder'] == 'proj/v1'
    assert listed['deep']['path'] == str(tmp_path / 'proj' / 'v1' / 'deep.design.json')


def test_a_document_is_opened_only_from_an_absolute_path_to_a_design_file(tmp_path):
    files.save(DOC, '', str(tmp_path))
    assert files.load_document(str(tmp_path / 'chip.design.json'))['instances'][0]['id'] == 'Q1'
    for bad in ('chip.design.json', str(tmp_path / 'chip.py'), str(tmp_path / 'gone.design.json')):
        with pytest.raises(ValueError, match='Not a design file'):
            files.load_document(bad)
    (tmp_path / 'invalid.design.json').write_text(json.dumps({'tool': 'klayout'}), encoding='utf-8')
    with pytest.raises(LayoutDocError, match='Unknown tool'):
        files.load_document(str(tmp_path / 'invalid.design.json'))


def test_deleting_a_design_removes_its_document_and_scripts_and_nothing_else(tmp_path):
    files.save(STACKED, {'bottom': '#', 'top': '#'}, str(tmp_path))
    (tmp_path / 'flip.gds').write_text('gds', encoding='utf-8')
    (tmp_path / 'flip_results.csv').write_text('r', encoding='utf-8')
    gone = files.delete_document('flip', str(tmp_path))
    # the stack script flip.py (the whole stack for Simulate) goes with the chips' scripts
    assert sorted(gone) == sorted(str(tmp_path / n) for n in ('flip.design.json', 'flip.py', 'flip_bottom.py', 'flip_top.py'))
    assert sorted(p.name for p in tmp_path.iterdir()) == ['flip.gds', 'flip_results.csv']


def test_deleting_a_single_chip_design_and_one_with_an_unreadable_document(tmp_path):
    files.save(DOC, '#', str(tmp_path))
    assert sorted(files.delete_document('chip', str(tmp_path))) == sorted(
        [str(tmp_path / 'chip.design.json'), str(tmp_path / 'chip.py')])
    (tmp_path / 'odd.design.json').write_text('{oops', encoding='utf-8')
    (tmp_path / 'odd.py').write_text('#', encoding='utf-8')
    assert len(files.delete_document('odd', str(tmp_path))) == 2  # its own script still goes


def test_deleting_refuses_bad_names_relative_folders_and_missing_designs(tmp_path):
    for bad in ('../x', 'a b', '', '1abc'):
        with pytest.raises(ValueError, match='Not a design name'):
            files.delete_document(bad, str(tmp_path))
    with pytest.raises(ValueError, match='absolute'):
        files.delete_document('chip', 'relative')
    with pytest.raises(FileNotFoundError, match='There is no saved design chip in'):
        files.delete_document('chip', str(tmp_path))
