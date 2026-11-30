"""/api/reports: who may file a report, the file / folder pickers, what the create endpoint passes on, and the listing.

The sidebar's Report Bug / Request Feature dialog talks to these endpoints (services/reports.py does the work):
- GET  /api/reports              the local queue (newest first) plus the sync status (configured, repo, reason).
- POST /api/reports/pick-files   a native "open files" dialog -> {'paths': [...]}; 500 with the reason when no dialog can open.
- POST /api/reports/pick-folder  a native folder dialog -> {'path': ... | None}; 500 likewise.
- POST /api/reports/inspect      size / existence of each path (the 1 GB confirmation).
- POST /api/reports              files the report; the app version is added by the server, the page by the dialog.
- POST /api/reports/sync         "Sync now": tries every unsynced report and says what happened.
Everything except the listing opens dialogs or reads files on this computer, so it answers only requests from this computer
(loopback, also behind a proxy: every X-Forwarded-For hop must be local too) - anything else is 403.
"""
import pytest

from backend.api import reports as api
from backend.services import file_dialog, reports


@pytest.fixture(autouse=True)
def isolated(tmp_path, monkeypatch):
    monkeypatch.setenv('QUDES_REPORTS_DIR', str(tmp_path / 'reports'))
    monkeypatch.setattr(reports, 'github', lambda: None)
    monkeypatch.setattr(reports, 'sync_status', lambda: {'configured': False, 'repo': None, 'reason': 'No repository set'})


@pytest.mark.parametrize('url,body', [
    ('/api/reports/pick-files', {}),
    ('/api/reports/pick-folder', {}),
    ('/api/reports/inspect', {'paths': []}),
    ('/api/reports', {'kind': 'bug', 'name': 'A', 'description': 'x'}),
    ('/api/reports/sync', None),
])
def test_requests_forwarded_from_another_computer_are_refused(client, url, body):
    res = client.post(url, json=body, headers={'X-Forwarded-For': '203.0.113.9'})
    # refused by the app-wide guard (services/local_guard.py) or, with QUDES_LAN on, by the reports router's own check
    assert res.status_code == 403 and 'this computer' in res.json()['detail']


def test_requests_from_this_computer_are_allowed_also_through_a_local_proxy(client):
    assert client.post('/api/reports/inspect', json={'paths': []}).json() == {'items': []}
    res = client.post('/api/reports/inspect', json={'paths': []}, headers={'X-Forwarded-For': '127.0.0.1, ::1'})
    assert res.status_code == 200


def test_the_listing_is_open_and_carries_the_sync_status(client):
    res = client.get('/api/reports')  # (from another computer it is refused, as every request: services/local_guard.py)
    assert res.status_code == 200
    assert res.json() == {'reports': [], 'sync': {'configured': False, 'repo': None, 'reason': 'No repository set'}}


def test_pick_files_returns_the_chosen_paths_and_starts_where_asked(client, monkeypatch):
    seen = []
    monkeypatch.setattr(file_dialog, 'pick_files', lambda title, initial_dir=None: seen.append((title, initial_dir)) or ['C:/a.txt', 'C:/b.py'])
    res = client.post('/api/reports/pick-files', json={'initial_dir': 'C:/work'})
    assert res.json() == {'paths': ['C:/a.txt', 'C:/b.py']}
    assert seen == [('Choose files to attach to the report', 'C:/work')]


def test_pick_folder_returns_the_folder_or_none_when_canceled(client, monkeypatch):
    monkeypatch.setattr(file_dialog, 'pick_folder', lambda title, initial_dir=None: 'C:/proj')
    assert client.post('/api/reports/pick-folder', json={}).json() == {'path': 'C:/proj'}
    monkeypatch.setattr(file_dialog, 'pick_folder', lambda title, initial_dir=None: None)
    assert client.post('/api/reports/pick-folder', json={}).json() == {'path': None}


@pytest.mark.parametrize('url,attr,message', [
    ('/api/reports/pick-files', 'pick_files', 'Could not open a file dialog: no display'),
    ('/api/reports/pick-folder', 'pick_folder', 'Could not open a folder dialog: no display'),
])
def test_a_dialog_that_cannot_open_is_a_500_with_the_reason(client, monkeypatch, url, attr, message):
    def broken(*a, **k):
        raise RuntimeError('no display')

    monkeypatch.setattr(file_dialog, attr, broken)
    res = client.post(url, json={})
    assert res.status_code == 500 and res.json()['detail'] == message


def test_create_passes_the_items_the_page_and_the_servers_app_version(client, monkeypatch):
    got = {}

    def fake_create(kind, name, project, description, items, app_version='', page=''):
        got.update(kind=kind, name=name, project=project, description=description, items=items, app_version=app_version, page=page)
        return {'id': 'r1', 'title': '[Bug] x'}

    monkeypatch.setattr(reports, 'create', fake_create)
    monkeypatch.setattr(api, 'app_version', lambda: '9.9.9+test')
    res = client.post('/api/reports', json={'kind': 'bug', 'name': 'Ann', 'description': 'x', 'page': '/mesh',
                                            'items': [{'path': 'C:/a'}, {'path': 'C:/big', 'include_large': True}]})
    assert res.json() == {'id': 'r1', 'title': '[Bug] x'}
    assert got == {'kind': 'bug', 'name': 'Ann', 'project': '', 'description': 'x', 'page': '/mesh', 'app_version': '9.9.9+test',
                   'items': [{'path': 'C:/a', 'include_large': False}, {'path': 'C:/big', 'include_large': True}]}


def test_an_unknown_kind_is_a_400_with_the_message(client):
    res = client.post('/api/reports', json={'kind': 'question', 'name': 'Ann', 'description': 'x'})
    assert res.status_code == 400 and res.json()['detail'] == 'kind must be "bug" or "feature".'


def test_sync_now_returns_what_the_queue_did(client, monkeypatch):
    monkeypatch.setattr(reports, 'sync_pending', lambda wait=True: {'synced': 2, 'pending': 1, 'error': 'GitHub error 502'})
    assert client.post('/api/reports/sync').json() == {'synced': 2, 'pending': 1, 'error': 'GitHub error 502'}
