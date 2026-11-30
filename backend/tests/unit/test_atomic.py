"""services/atomic.py: the new content replaces the old in one step; a failed write leaves the old file alone."""
import pytest

from backend.services import atomic


def test_replaces_and_leaves_no_temporary_file(tmp_path):
    p = tmp_path / 'sub' / 'jobs.json'
    atomic.write_text(p, '[1]')
    atomic.write_text(p, '[1, 2]')
    assert p.read_text() == '[1, 2]'
    assert [q.name for q in p.parent.iterdir()] == ['jobs.json']


def test_a_failed_write_keeps_the_old_file(tmp_path, monkeypatch):
    p = tmp_path / 'doc.json'
    p.write_text('old')

    def broken(*a, **k):
        raise OSError('disk full')

    monkeypatch.setattr(atomic.os, 'replace', broken)
    with pytest.raises(OSError):
        atomic.write_text(p, 'new')
    assert p.read_text() == 'old'
    assert [q.name for q in tmp_path.iterdir()] == ['doc.json']
