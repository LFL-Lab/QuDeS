"""/api/reports: filing a report, the 1 GB confirmation and the queue listing (the GitHub side is faked)."""
import time

import pytest

from backend.api import reports as api
from backend.services import reports


@pytest.fixture(autouse=True)
def isolated(tmp_path, monkeypatch):
    monkeypatch.setenv('QUDES_REPORTS_DIR', str(tmp_path / 'reports'))
    monkeypatch.setattr(reports, 'github', lambda: None)
    monkeypatch.setattr(reports, 'sync_status', lambda: {'configured': False, 'repo': None, 'reason': 'No repository set'})
    from backend.main import app
    app.dependency_overrides[api.local_only] = lambda: None
    yield
    app.dependency_overrides.pop(api.local_only, None)


def test_create_inspect_and_list(client, tmp_path, monkeypatch):
    f = tmp_path / 'a.txt'
    f.write_text('hello')
    res = client.post('/api/reports/inspect', json={'paths': [str(f), str(tmp_path / 'missing')]})
    items = res.json()['items']
    assert items[0]['exists'] and items[0]['bytes'] == 5 and not items[0]['large'] and not items[1]['exists']

    res = client.post('/api/reports', json={'kind': 'bug', 'name': 'Ann', 'project': 'chip_a',
                                            'description': 'Viewer crashes', 'items': [{'path': str(f)}], 'page': '/results'})
    assert res.status_code == 200 and res.json()['title'] == '[Bug] Viewer crashes'
    time.sleep(0.5)
    listing = client.get('/api/reports').json()
    assert listing['reports'][0]['name'] == 'Ann' and listing['sync']['configured'] is False


def test_validation_errors_are_400(client, tmp_path, monkeypatch):
    assert client.post('/api/reports', json={'kind': 'bug', 'name': 'Ann', 'description': ' '}).status_code == 400
    monkeypatch.setattr(reports, 'LARGE_BYTES', 2)
    f = tmp_path / 'big.bin'
    f.write_bytes(b'12345')
    res = client.post('/api/reports', json={'kind': 'bug', 'name': 'Ann', 'description': 'x', 'items': [{'path': str(f)}]})
    assert res.status_code == 400 and 'over 1 GB' in res.json()['detail']
    ok = client.post('/api/reports', json={'kind': 'bug', 'name': 'Ann', 'description': 'x',
                                           'items': [{'path': str(f), 'include_large': True}]})
    assert ok.status_code == 200
    time.sleep(0.5)


def test_sync_endpoint_reports_the_reason_when_not_configured(client):
    client.post('/api/reports', json={'kind': 'feature', 'name': 'Ann', 'description': 'x'})
    time.sleep(0.5)
    assert client.post('/api/reports/sync').json()['error'] == 'No repository set'
