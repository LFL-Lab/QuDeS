"""/api/reports: filing a report, the 1 GB confirmation, the queue listing, and the review the user approves before
a report is sent (the GitHub side is faked)."""
import time

import pytest

from backend.api import reports as api
from backend.services import reports


@pytest.fixture(autouse=True)
def isolated(tmp_path, monkeypatch):
    monkeypatch.setenv('QUDES_REPORTS_DIR', str(tmp_path / 'reports'))
    monkeypatch.setattr(reports.app_paths, 'settings_dir', lambda: tmp_path / 'settings')
    from backend.services.assistant import secrets_store
    monkeypatch.setattr(secrets_store, '_file', lambda: tmp_path / 'secrets.json')
    monkeypatch.setattr(reports, 'github', lambda: None)
    monkeypatch.setattr(reports, 'sync_status', lambda: {'configured': False, 'repo': None, 'reason': 'No repository set'})
    monkeypatch.setattr(reports, 'attachments_repo', lambda repo: repo)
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


def wait_for_review(client, rid):
    # Also until no background sync holds the reports (a delete meanwhile is refused with "try again in a moment")
    for _ in range(250):
        if client.get(f'/api/reports/{rid}/preview').json()['status'] != 'preparing' and not reports._sync_lock.locked():
            return
        time.sleep(0.02)
    raise AssertionError('still preparing')


def test_the_preview_says_why_a_report_cannot_be_sent_yet(client):
    rid = client.post('/api/reports', json={'kind': 'feature', 'name': 'Ann', 'description': 'x'}).json()['id']
    wait_for_review(client, rid)
    p = client.get(f'/api/reports/{rid}/preview').json()
    assert p == {'ready': False, 'status': 'review', 'reason': 'No repository set'}
    res = client.post(f'/api/reports/{rid}/send', json={'fingerprint': 'x'})
    assert res.status_code == 400 and res.json()['detail'] == 'No repository set'
    assert client.post('/api/reports/sync').json()['synced'] == 0  # a report in review is not sent by a sync


class FakeGitHub:
    repo = 'o/r'
    token = 't'

    def __init__(self):
        self.issues = []

    def is_private(self):
        return True

    def ensure_release(self):
        return {'id': 1}

    def upload(self, release, name, path):
        pass

    def create_issue(self, title, body, labels):
        self.issues.append((title, body))
        return {'number': 1, 'html_url': 'https://github.com/o/r/issues/1'}


def test_a_report_is_sent_only_as_previewed(client, monkeypatch):
    gh = FakeGitHub()
    monkeypatch.setattr(reports, 'github', lambda: gh)
    monkeypatch.setattr(reports, 'sync_status', lambda: {'configured': True, 'repo': 'o/r', 'reason': None})
    rid = client.post('/api/reports', json={'kind': 'bug', 'name': 'Ann', 'description': 'Crash'}).json()['id']
    wait_for_review(client, rid)
    p = client.get(f'/api/reports/{rid}/preview').json()
    assert p['ready'] and p['issues_repo'] == 'o/r' and p['title'] == '[Bug] Crash' and '_clients' not in p
    res = client.post(f'/api/reports/{rid}/send', json={'fingerprint': 'stale'})
    assert res.status_code == 409 and gh.issues == []
    res = client.post(f'/api/reports/{rid}/send', json={'fingerprint': p['fingerprint']})
    assert res.status_code == 200
    for _ in range(250):
        if gh.issues:
            break
        time.sleep(0.02)
    assert gh.issues == [(p['title'], p['body'])]


def test_a_report_can_be_deleted_and_unknown_ids_are_refused(client):
    rid = client.post('/api/reports', json={'kind': 'bug', 'name': 'Ann', 'description': 'x'}).json()['id']
    wait_for_review(client, rid)
    assert client.delete(f'/api/reports/{rid}').json() == {'ok': True}
    assert client.get('/api/reports').json()['reports'] == []
    assert client.delete(f'/api/reports/{rid}').status_code == 400
    assert client.get('/api/reports/../x/preview').status_code in (400, 404)
