"""A report's report.json is read (the queue the Reports dialog lists, a sync round) while the sync thread replaces it
(services/reports.py). On Windows a file cannot be replaced while it is open, nor opened while it is being replaced,
for a moment; neither the reader nor the writer may fail - nor a report drop out of the list - because of that."""
import threading
import time

import pytest

from backend.services import reports


@pytest.fixture(autouse=True)
def isolated(tmp_path, monkeypatch):
    monkeypatch.setenv('QUDES_REPORTS_DIR', str(tmp_path / 'reports'))


def _report(rid='20260101-000000-abcdef'):
    reports._report_dir(rid).mkdir(parents=True)
    rec = {'id': rid, 'kind': 'bug', 'name': 'Ann', 'project': '', 'description': 'x', 'created': '2026-01-01 00:00:00',
           'items': [], 'status': 'pending', 'sync': {'assets': [], 'issue_number': None, 'issue_url': None,
                                                      'last_error': None, 'attempts': 0}}
    reports._write(rec)
    return rec


def test_reading_while_the_report_is_replaced_never_fails():
    rec = _report()
    errors, listed, stop = [], [], threading.Event()

    def read():
        while not stop.is_set():
            try:
                reports._read(rec['id'])
                listed.append(len(reports.list_reports()))
            except Exception as exc:  # noqa: BLE001 - any failure is the bug
                errors.append(f'read: {exc!r}')

    readers = [threading.Thread(target=read) for _ in range(3)]
    for t in readers:
        t.start()
    try:
        end = time.time() + 2.0
        n = 0
        while time.time() < end:
            rec['sync']['attempts'] = n
            try:
                reports._write(rec)
            except Exception as exc:  # noqa: BLE001
                errors.append(f'write: {exc!r}')
            n += 1
    finally:
        stop.set()
        for t in readers:
            t.join()
    assert errors == []
    assert listed and set(listed) == {1}  # the report never drops out of the list
    assert reports._read(rec['id'])['sync']['attempts'] == n - 1


def test_a_permission_error_that_lasts_is_still_raised(monkeypatch):
    calls = []

    def refuse():
        calls.append(1)
        raise PermissionError('locked')

    monkeypatch.setattr(reports.time, 'sleep', lambda s: None)
    with pytest.raises(PermissionError):
        reports._retry_locked(refuse)
    assert len(calls) > 1
