"""Schematic tab: where each engine keeps its documents (services/schematic/files.py).

``<name>.skrf.schematic.json``, ``<name>.jc.schematic.json`` and ``<name>.scq.schematic.json`` in one folder; each engine
lists and opens only its own.
"""
import json
import os

import pytest

from backend.services.schematic import files
from backend.services.schematic.jc import document as jc_document
from backend.services.schematic.skrf import document as skrf_document


def test_each_engine_writes_its_own_suffix_and_lists_only_its_own(tmp_path):
    a = files.save('skrf', {'name': 'one'}, skrf_document.normalize, str(tmp_path))
    b = files.save('jc', {'engine': 'jc', 'name': 'one'}, jc_document.normalize, str(tmp_path))
    assert a['path'].endswith('one.skrf.schematic.json') and b['path'].endswith('one.jc.schematic.json')
    assert [d['name'] for d in files.list_documents('skrf', str(tmp_path))] == ['one']
    assert [d['name'] for d in files.list_documents('jc', str(tmp_path))] == ['one']
    assert json.loads((tmp_path / 'one.jc.schematic.json').read_text(encoding='utf-8'))['engine'] == 'jc'
    assert files.load_document('jc', b['path'], jc_document.normalize) == b['doc']
    with pytest.raises(ValueError, match='Not a jc schematic file'):
        files.load_document('jc', a['path'], jc_document.normalize)
    with pytest.raises(ValueError, match='Not a skrf schematic file'):
        files.load_document('skrf', b['path'], skrf_document.normalize)


def test_the_list_is_newest_first_and_a_file_without_an_engine_is_no_ones(tmp_path):
    older = files.save('skrf', {'name': 'older'}, skrf_document.normalize, str(tmp_path))
    newer = files.save('skrf', {'name': 'newer'}, skrf_document.normalize, str(tmp_path))
    os.utime(older['path'], (1, 1))
    (tmp_path / 'ckt.schematic.json').write_text(json.dumps({'name': 'ckt', 'components': []}), encoding='utf-8')
    listing = files.list_documents('skrf', str(tmp_path))
    assert [(d['name'], d['path']) for d in listing] == [('newer', newer['path']), ('older', older['path'])]
    assert files.list_documents('jc', str(tmp_path)) == []


def test_a_file_the_engine_cannot_read_is_an_error_the_page_can_show(tmp_path):
    bad = tmp_path / 'broken.jc.schematic.json'
    bad.write_text('{not json', encoding='utf-8')
    with pytest.raises(ValueError):
        files.load_document('jc', str(bad), jc_document.normalize)
    wrong = tmp_path / 'mixed.jc.schematic.json'
    wrong.write_text(json.dumps({'engine': 'skrf', 'name': 'mixed'}), encoding='utf-8')
    with pytest.raises(ValueError, match='scikit-rf schematic'):
        files.load_document('jc', str(wrong), jc_document.normalize)
    with pytest.raises(ValueError, match='absolute'):
        files.list_documents('jc', 'relative')
