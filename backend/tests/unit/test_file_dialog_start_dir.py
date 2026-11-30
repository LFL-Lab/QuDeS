"""The start folder the results and Touchstone pickers hand the native dialog: the asked-for folder only when it exists."""
from fastapi.testclient import TestClient

from backend.main import app
from backend.services import file_dialog


def test_existing_dir(tmp_path):
    assert file_dialog.existing_dir(str(tmp_path)) == str(tmp_path)
    assert file_dialog.existing_dir(str(tmp_path / 'missing')) is None
    (tmp_path / 'f.txt').write_text('x')
    assert file_dialog.existing_dir(str(tmp_path / 'f.txt')) is None
    assert file_dialog.existing_dir('') is None
    assert file_dialog.existing_dir(None) is None


def test_picker_endpoints_pass_only_existing_folders(tmp_path, monkeypatch):
    seen = []
    monkeypatch.setattr(file_dialog, 'pick_file', lambda title, types, start=None, *a, **k: seen.append(start))
    client = TestClient(app)
    for url in ('/api/results/pick-file', '/api/schematic/skrf/pick-touchstone'):
        for asked in (str(tmp_path), str(tmp_path / 'missing'), None):
            seen.clear()
            r = client.post(url, json={'initial_dir': asked})
            assert r.status_code == 200, (url, r.text)
            assert seen == [asked if asked == str(tmp_path) else None], url
