"""Bug reports / feature requests (services/reports.py): the local queue, the 1 GB confirmation, the review the user
approves before anything is sent, sending to GitHub (faked here), resuming an interrupted send, credential redaction,
and the offline / no-token queue."""
import time
import zipfile

import pytest

from backend.services import reports

CONFIGURED = {'configured': True, 'repo': 'o/r', 'reason': None}


class FakeGitHub:
    repo = 'o/r'
    token = 't'

    def __init__(self, error=None, private=True):
        self.uploaded, self.issues, self.error, self.private = [], [], error, private

    def check(self):
        if self.error:
            raise self.error

    def is_private(self):
        self.check()
        return self.private

    def ensure_release(self):
        return {'id': 1}

    def upload(self, release, name, path):
        self.uploaded.append((name, path.stat().st_size))

    def create_issue(self, title, body, labels):
        self.issues.append((title, body, labels))
        return {'number': len(self.issues), 'html_url': f'https://github.com/o/r/issues/{len(self.issues)}'}


@pytest.fixture(autouse=True)
def isolated(tmp_path, monkeypatch):
    monkeypatch.setenv('QUDES_REPORTS_DIR', str(tmp_path / 'reports'))
    monkeypatch.setattr(reports.app_paths, 'settings_dir', lambda: tmp_path / 'settings')
    from backend.services.assistant import secrets_store
    monkeypatch.setattr(secrets_store, '_file', lambda: tmp_path / 'secrets.json')
    monkeypatch.setattr(reports, 'github', lambda: None)
    monkeypatch.setattr(reports, 'sync_status', lambda: {'configured': False, 'repo': None, 'reason': 'No repository set'})
    monkeypatch.setattr(reports, 'attachments_repo', lambda repo: repo)


def online(monkeypatch, gh):
    monkeypatch.setattr(reports, 'github', lambda: gh)
    monkeypatch.setattr(reports, 'sync_status', lambda: CONFIGURED)


def no_background_send(monkeypatch):
    """send() then only records the approval; the test calls the real sync_pending itself. Returns it."""
    real = reports.sync_pending
    monkeypatch.setattr(reports, 'sync_pending', lambda *a, **k: None)
    return real


def wait_prepared(rid, timeout=10):
    end = time.time() + timeout
    while time.time() < end:
        rec = reports._read(rid)
        if rec['status'] != 'preparing' and not reports._sync_lock.locked():
            return rec
        time.sleep(0.02)
    raise AssertionError('still preparing')


def send_and_wait(rid, timeout=10):
    """Approve the report as previewed, and wait for the send that follows."""
    p = reports.preview(rid)
    assert p['ready'], p
    reports.send(rid, p['fingerprint'])
    end = time.time() + timeout
    while time.time() < end:
        rec = reports._read(rid)
        if (rec['status'] != 'pending' or rec['sync']['attempts']) and not reports._sync_lock.locked():
            return rec
        time.sleep(0.02)
    raise AssertionError('still sending')


def make_files(tmp_path):
    (tmp_path / 'proj' / 'sub').mkdir(parents=True)
    (tmp_path / 'proj' / 'a.txt').write_text('A')
    (tmp_path / 'proj' / 'sub' / 'b.txt').write_text('BB')
    (tmp_path / 'proj' / 'x.aedt.lock').write_text('lock')
    (tmp_path / 'solo.py').write_text('print(1)')
    return [{'path': str(tmp_path / 'proj')}, {'path': str(tmp_path / 'solo.py')}]


def test_create_validates_fields():
    with pytest.raises(reports.ReportError, match='Describe'):
        reports.create('bug', 'Ann', '', '  ', [])
    with pytest.raises(reports.ReportError, match='name'):
        reports.create('bug', ' ', '', 'x', [])
    with pytest.raises(reports.ReportError, match='kind'):
        reports.create('other', 'Ann', '', 'x', [])
    with pytest.raises(reports.ReportError, match='Not found'):
        reports.create('bug', 'Ann', '', 'x', [{'path': 'Z:/nope'}])


def test_report_is_saved_locally_with_copies_and_waits_for_review(tmp_path):
    out = reports.create('bug', 'Ann', 'chip_a', 'The viewer crashes\nwith details', make_files(tmp_path), app_version='1.0.0+x')
    rec = wait_prepared(out['id'])
    assert rec['status'] == 'review'
    d = reports._report_dir(rec['id'])
    assert (d / 'files' / '01_proj' / 'sub' / 'b.txt').read_text() == 'BB'
    assert (d / 'files' / '02_solo.py').exists()
    assert not (d / 'files' / '01_proj' / 'x.aedt.lock').exists()  # lock files are skipped
    md = (d / 'report.md').read_text()
    assert 'Ann' in md and 'chip_a' in md and 'The viewer crashes' in md
    assert reports.list_reports()[0]['status'] == 'review'
    p = reports.preview(rec['id'])  # nothing is set up: the review says why it cannot be sent
    assert p['ready'] is False and p['reason'] == 'No repository set'
    with pytest.raises(reports.ReportError, match='No repository set'):
        reports.send(rec['id'], 'anything')


def test_large_items_need_confirmation(tmp_path, monkeypatch):
    monkeypatch.setattr(reports, 'LARGE_BYTES', 10)
    big = tmp_path / 'aedtresults'
    big.mkdir()
    (big / 'huge.bin').write_bytes(b'x' * 50)
    (big / 'small.txt').write_text('s')
    info = reports.inspect_paths([str(big)])[0]
    assert info['large'] and info['big_children'] == [{'name': 'huge.bin', 'bytes': 50}]
    with pytest.raises(reports.ReportError, match='over 1 GB'):
        reports.create('bug', 'Ann', '', 'x', [{'path': str(big)}])
    out = reports.create('bug', 'Ann', '', 'x', [{'path': str(big), 'include_large': True}])  # confirmed
    rec = wait_prepared(out['id'])
    assert (reports._report_dir(rec['id']) / 'files' / '01_aedtresults' / 'huge.bin').exists()


def test_nothing_is_sent_before_the_user_sends_it(tmp_path, monkeypatch):
    gh = FakeGitHub()
    online(monkeypatch, gh)
    rec = wait_prepared(reports.create('feature', 'Ann', 'chip_a', 'Add a thing', make_files(tmp_path))['id'])
    assert reports.sync_pending()['synced'] == 0  # the background retry does not send it either
    assert reports._read(rec['id'])['status'] == 'review' and gh.issues == [] and gh.uploaded == []


def test_the_preview_is_exactly_what_is_sent(tmp_path, monkeypatch):
    gh = FakeGitHub()
    online(monkeypatch, gh)
    rec = wait_prepared(reports.create('feature', 'Ann', 'chip_a', 'Add a thing', make_files(tmp_path))['id'])
    p = reports.preview(rec['id'])
    assert p['ready'] and p['upload'] and p['issues_repo'] == 'o/r' and p['issues_private'] is True
    assert [name for name, _ in p['files']] == ['report.md', 'files/01_proj/a.txt', 'files/01_proj/sub/b.txt',
                                                'files/02_solo.py']  # report.json, with local paths, stays here
    rec = send_and_wait(rec['id'])
    assert rec['status'] == 'synced' and rec['sync']['issue_url'].endswith('/issues/1')
    assert rec['approval']['fingerprint'] == p['fingerprint'] and rec['approval']['issues_repo'] == 'o/r'
    title, body, labels = gh.issues[0]
    assert (title, body) == (p['title'], p['body'])
    assert title == '[Feature request] Add a thing' and labels == ['user-report', 'enhancement']
    assert f"{rec['id']}-attachments.zip" in body and 'Ann' in body
    assert [n for n, _ in gh.uploaded] == [f"{rec['id']}-attachments.zip"]
    assert not (reports._report_dir(rec['id']) / '_upload').exists()  # the temporary zip is removed
    assert (reports._report_dir(rec['id']) / 'files').exists()  # the local copy stays


def test_report_without_files_needs_no_upload(monkeypatch):
    gh = FakeGitHub()
    online(monkeypatch, gh)
    rec = wait_prepared(reports.create('bug', 'Ann', '', 'Plain text only', [])['id'])
    assert reports.preview(rec['id'])['files'] == []
    rec = send_and_wait(rec['id'])
    assert rec['status'] == 'synced' and gh.uploaded == [] and '## Attachments' not in gh.issues[0][1]


def test_a_public_repository_gets_the_text_and_no_files(tmp_path, monkeypatch):
    gh = FakeGitHub(private=False)
    online(monkeypatch, gh)
    rec = wait_prepared(reports.create('bug', 'Ann', '', 'Crash', make_files(tmp_path))['id'])
    p = reports.preview(rec['id'])
    assert p['upload'] is False and p['files'] == [] and 'were not uploaded, because o/r is not private' in p['body']
    rec = send_and_wait(rec['id'])
    assert rec['status'] == 'synced' and gh.uploaded == [] and len(gh.issues) == 1


def test_files_go_to_a_separate_private_repository(tmp_path, monkeypatch):
    issues, files = FakeGitHub(private=False), FakeGitHub(private=True)
    files.repo = 'o/private'
    online(monkeypatch, issues)
    monkeypatch.setattr(reports, 'attachments_repo', lambda repo: 'o/private')
    monkeypatch.setattr(reports, 'GitHub', lambda repo, token: files)
    rec = wait_prepared(reports.create('bug', 'Ann', '', 'Crash', make_files(tmp_path))['id'])
    p = reports.preview(rec['id'])
    assert p['upload'] and p['attachments_repo'] == 'o/private' and 'private repository o/private' in p['body']
    send_and_wait(rec['id'])
    assert len(files.uploaded) == 1 and issues.uploaded == [] and len(issues.issues) == 1 and files.issues == []


def test_an_outdated_preview_cannot_be_sent(tmp_path, monkeypatch):
    gh = FakeGitHub()
    online(monkeypatch, gh)
    rec = wait_prepared(reports.create('bug', 'Ann', '', 'Crash', make_files(tmp_path))['id'])
    with pytest.raises(reports.ReportChanged):
        reports.send(rec['id'], 'not-the-preview')
    assert reports._read(rec['id'])['status'] == 'review' and gh.issues == []


def test_a_repository_made_public_after_the_approval_sends_nothing(tmp_path, monkeypatch):
    gh = FakeGitHub()
    online(monkeypatch, gh)
    sync = no_background_send(monkeypatch)
    rec = wait_prepared(reports.create('bug', 'Ann', '', 'Crash', make_files(tmp_path))['id'])
    reports.send(rec['id'], reports.preview(rec['id'])['fingerprint'])
    gh.private = False
    sync()
    rec = reports._read(rec['id'])
    assert rec['status'] == 'review' and 'changed since you approved' in rec['sync']['last_error']
    assert 'approval' not in rec and gh.issues == [] and gh.uploaded == []


def test_a_staged_file_changed_after_the_approval_sends_nothing(tmp_path, monkeypatch):
    gh = FakeGitHub()
    online(monkeypatch, gh)
    sync = no_background_send(monkeypatch)
    rec = wait_prepared(reports.create('bug', 'Ann', '', 'Crash', make_files(tmp_path))['id'])
    reports.send(rec['id'], reports.preview(rec['id'])['fingerprint'])
    (reports._report_dir(rec['id']) / 'files' / '02_solo.py').write_text('print(2)  # changed')
    sync()
    assert reports._read(rec['id'])['status'] == 'review' and gh.issues == [] and gh.uploaded == []


def test_failed_sync_keeps_the_report_queued_and_retries(tmp_path, monkeypatch):
    gh = FakeGitHub()
    online(monkeypatch, gh)
    sync = no_background_send(monkeypatch)
    rec = wait_prepared(reports.create('bug', 'Ann', '', 'x', make_files(tmp_path))['id'])
    reports.send(rec['id'], reports.preview(rec['id'])['fingerprint'])
    gh.error = reports.GitHubError('offline', 'Cannot reach GitHub')
    sync()
    rec = reports._read(rec['id'])
    assert rec['status'] == 'pending' and 'Cannot reach' in rec['sync']['last_error']
    gh.error = None  # back online
    assert sync() == {'synced': 1, 'pending': 0, 'error': None}
    assert reports._read(rec['id'])['status'] == 'synced'


def test_sync_resumes_after_a_failed_upload_without_a_duplicate(tmp_path, monkeypatch):
    monkeypatch.setattr(reports, 'PART_BYTES', 150)  # several parts
    gh = FakeGitHub()
    online(monkeypatch, gh)
    calls = {'n': 0}
    real = gh.upload

    def flaky(release, name, path):
        calls['n'] += 1
        if calls['n'] == 2:
            raise reports.GitHubError('http', 'GitHub error 500')
        real(release, name, path)

    gh.upload = flaky
    (tmp_path / 'blob.bin').write_bytes(bytes(range(256)) * 4)
    rec = wait_prepared(reports.create('bug', 'Ann', '', 'x', [{'path': str(tmp_path / 'blob.bin')}])['id'])
    rec = send_and_wait(rec['id'])
    assert rec['status'] == 'pending' and len(rec['sync']['assets']) == 1 and gh.issues == []
    assert reports.sync_pending()['synced'] == 1
    names = [n for n, _ in gh.uploaded]
    assert len(names) == len(set(names)) > 1 and len(gh.issues) == 1  # the first part is not uploaded twice
    assert names[0].endswith('.zip.001')


def test_a_report_queued_by_an_older_version_waits_for_review(monkeypatch):
    gh = FakeGitHub()
    online(monkeypatch, gh)
    rec = wait_prepared(reports.create('bug', 'Ann', '', 'x', [])['id'])
    rec['status'] = 'pending'  # as an older version queued it: no approval
    reports._write(rec)
    reports.sync_pending()
    assert reports._read(rec['id'])['status'] == 'review' and gh.issues == []


def test_credentials_are_redacted_in_the_text_and_the_copies(tmp_path, monkeypatch):
    monkeypatch.setenv('MY_SERVICE_TOKEN', 'tok-value-1234567')
    (tmp_path / 'run.log').write_text('auth ok\nAuthorization: Bearer abc.def.ghi\nkey tok-value-1234567\n')
    out = reports.create('bug', 'Ann', '', 'my token is ghp_' + 'a' * 36, [{'path': str(tmp_path / 'run.log')}])
    rec = wait_prepared(out['id'])
    assert 'ghp_' not in rec['description'] and '[REDACTED]' in rec['description']
    assert 'ghp_' not in (reports._report_dir(rec['id']) / 'report.md').read_text()
    copied = (reports._report_dir(rec['id']) / 'files' / '01_run.log').read_text()
    assert 'abc.def.ghi' not in copied and 'tok-value-1234567' not in copied and 'auth ok' in copied
    assert rec['redactions'] == {'description': 1, '01_run.log': 2}
    assert (tmp_path / 'run.log').read_text().count('tok-value-1234567') == 1  # the original is untouched


def test_a_local_report_can_be_deleted(tmp_path):
    rec = wait_prepared(reports.create('bug', 'Ann', '', 'x', make_files(tmp_path))['id'])
    reports.delete(rec['id'])
    assert not reports._report_dir(rec['id']).exists() and reports.list_reports() == []
    with pytest.raises(reports.ReportError):
        reports.delete(rec['id'])


def test_split_parts_join_back_into_a_valid_zip(tmp_path, monkeypatch):
    monkeypatch.setattr(reports, 'PART_BYTES', 200)
    (tmp_path / 'f.bin').write_bytes(bytes(range(256)) * 8)
    rec = wait_prepared(reports.create('bug', 'Ann', '', 'x', [{'path': str(tmp_path / 'f.bin')}])['id'])
    parts = reports._build_parts(rec, tmp_path / 'up')
    assert len(parts) > 1 and all(p.stat().st_size <= 200 for p in parts)
    joined = tmp_path / 'j.zip'
    joined.write_bytes(b''.join(p.read_bytes() for p in parts))
    with zipfile.ZipFile(joined) as z:
        assert z.read('files/01_f.bin') == bytes(range(256)) * 8
        assert 'report.md' in z.namelist() and 'report.json' not in z.namelist()


def test_settings_ignore_the_example_repo_and_use_the_default(monkeypatch):
    monkeypatch.undo()  # the autouse stubs would hide the real functions
    monkeypatch.setattr(reports.site_config, 'load', lambda: {'reports': {'repo': 'owner/name'}})
    monkeypatch.setenv('QUDES_REPORT_TOKEN', 'tok')
    assert reports.DEFAULT_REPO is None
    assert reports.settings() == (None, 'tok')
    monkeypatch.setattr(reports.site_config, 'load', lambda: {'reports': {'repo': 'me/app'}})
    assert reports.settings() == ('me/app', 'tok')
    assert reports.sync_status()['configured'] is True
    monkeypatch.setattr(reports.site_config, 'load', lambda: {'reports': {'repo': 'bad repo!'}})
    assert reports.settings()[0] == reports.DEFAULT_REPO


# --- what an attachment takes ------------------------------------------------------------------------------------

def _link(target, link, is_dir=False):
    import os
    try:
        os.symlink(target, link, target_is_directory=is_dir)
    except (OSError, NotImplementedError):
        pytest.skip('this system cannot make symbolic links')


def test_links_inside_a_folder_are_left_out(tmp_path):
    make_files(tmp_path)
    secret = tmp_path / 'elsewhere'
    secret.mkdir()
    (secret / 'id_rsa').write_text('PRIVATE')
    _link(secret / 'id_rsa', tmp_path / 'proj' / 'key')
    _link(secret, tmp_path / 'proj' / 'outside', is_dir=True)
    info = reports.inspect_paths([str(tmp_path / 'proj')])[0]
    assert info['files'] == 2 and info['skipped_links'] == 2
    rec = wait_prepared(reports.create('bug', 'Ann', '', 'Crash', [{'path': str(tmp_path / 'proj')}])['id'])
    copied = reports._report_dir(rec['id']) / 'files' / rec['items'][0]['copy']
    names = sorted(p.relative_to(copied).as_posix() for p in copied.rglob('*') if p.is_file())
    assert names == ['a.txt', 'sub/b.txt']
    assert not any('PRIVATE' in p.read_text() for p in copied.rglob('*') if p.is_file())


def test_a_picked_link_is_refused(tmp_path):
    make_files(tmp_path)
    _link(tmp_path / 'proj' / 'a.txt', tmp_path / 'a-link.txt')
    info = reports.inspect_paths([str(tmp_path / 'a-link.txt')])[0]
    assert info['link'] and info['bytes'] == 0
    with pytest.raises(reports.ReportError, match='is a link'):
        reports.create('bug', 'Ann', '', 'Crash', [{'path': str(tmp_path / 'a-link.txt')}])
