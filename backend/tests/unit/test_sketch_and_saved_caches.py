"""Sketch parse errors, the saved-entry cache and the Modules source scan: a message that names the line, and work
that is redone only when a file changed."""
import json

import pytest

from backend.services.quantum import sources
from backend.services.sketch import model as sketch_model
from backend.services.sketch import store as sketch_store
from backend.services.tracker import saved


def test_a_sketch_file_broken_by_hand_is_a_message_naming_the_line(tmp_path, monkeypatch):
    monkeypatch.setattr(sketch_store, 'designs_dir', lambda: tmp_path)
    (tmp_path / f'Broken{sketch_store.SUFFIX}').write_text('{"name": "Broken",\n  "shapes": [', encoding='utf-8')
    with pytest.raises(sketch_model.SketchError, match=r'not valid JSON \(line 2\)'):
        sketch_store.load('Broken')


def test_saved_entries_are_parsed_again_only_when_they_change(tmp_path, monkeypatch):
    monkeypatch.setattr(saved, 'saved_dir', lambda: tmp_path)
    saved._ENTRIES.clear()
    e = tmp_path / 'chipA' / 's1' / 'entry.json'
    e.parent.mkdir(parents=True)
    e.write_text(json.dumps({'id': 's1', 'design': 'chipA', 'saved_at': 1, 'state': 'done'}), encoding='utf-8')
    parsed = []
    real = saved.json.loads
    monkeypatch.setattr(saved.json, 'loads', lambda s, *a, **k: parsed.append(1) or real(s, *a, **k))
    assert [x['id'] for x in saved.entries()] == ['s1']
    assert [x['id'] for x in saved.entries()] == ['s1']
    assert len(parsed) == 1  # the second listing reused it
    e.write_text(json.dumps({'id': 's1', 'design': 'chipA', 'saved_at': 2, 'state': 'done', 'note': 'x'}), encoding='utf-8')
    assert saved.entries()[0]['saved_at'] == 2 and len(parsed) == 2


def test_the_modules_source_list_reads_only_results_that_changed(tmp_path, monkeypatch):
    sources._SUMMARIES.clear()
    run = tmp_path / 'run1'
    run.mkdir()
    (run / 'results.json').write_text(json.dumps({'kind': 'eigenmode', 'modes': [1, 2], 'junctions': [1]}), encoding='utf-8')
    reads = []
    real = sources._json
    monkeypatch.setattr(sources, '_json', lambda p: reads.append(p) or real(p))
    first = sources.scan(str(tmp_path), 'eigenmode')
    second = sources.scan(str(tmp_path), 'eigenmode')
    assert first['items'] == second['items'] and first['items']
    assert len([p for p in reads if p.name == 'results.json']) == 1
