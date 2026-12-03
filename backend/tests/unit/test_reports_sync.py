"""Bug reports / feature requests (services/reports.py): the GitHub client, the settings, the sync queue and the developer's
`fetch`, with every HTTP call replaced (no network) and no background threads.

How a report travels: create() saves <reports dir>/<id>/report.json + report.md, copies the chosen files into files/ (in a
thread, status 'preparing' -> 'review') and cleans them of credentials. Nothing is sent until the user approves the preview
(send(), status 'pending' with an approval); then sync_pending() sends it: the attachments (report.md and files/, zipped,
split under GitHub's 2 GB asset limit) are uploaded as assets of the `user-reports` release of a private repository, and
an Issue is opened that says where they are. The progress is saved after every upload, so an interrupted sync resumes
without duplicates. A report that cannot be sent stays 'pending' with its last error; one whose destination or files
changed since the approval goes back to 'review'.

Rules specified here:
- GitHub HTTP errors: 401 / 403 / 404 are 'auth' (token or access), any other status is 'http', no connection is 'offline'.
  Every request carries the token as a Bearer header and GitHub's API version; dict bodies are sent as JSON.
- The release is looked up by its tag and created (as a prerelease) only when GitHub answers 'not found' (auth kind);
  being offline is not a reason to create it.
- An upload GitHub rejects with 422 (an asset of that name is left over from an interrupted attempt) deletes that asset
  and uploads again; any other error is raised.
- Asset downloads follow GitHub's redirect to the signed URL without sending the token there.
- Settings: the repository comes from site.json (the example 'owner/name' or a malformed name counts as none); the token
  from $QUDES_REPORT_TOKEN, else the credential store (a plain report_token file is moved into it and deleted), else
  `gh auth token` only when site.json opts in (use_gh true). Sync is configured only with both, and the status says
  which is missing.
- sync_pending: without settings every pending report records the reason; offline / auth errors stop the round (every
  other report would fail the same way), an 'http' error or any other exception affects only that report; reports still
  'preparing', already 'synced' or unreadable are not sent; the result counts what was sent and what is still waiting.
- sync_one: a description longer than an Issue body holds is cut, and the full text travels in the attached report.md -
  so even a report without files then gets an attachment; the Issue explains how to fetch and join the parts.
- If copying the attached files fails, the report is kept with status 'failed' and the reason, and no sync round sends it.
- fetch (developer side): downloads every part of a report's zip in name order, joins and unzips them.
"""
import io
import json
import os
import subprocess
import zipfile
from types import SimpleNamespace
from urllib import error as urlerror

import pytest

from backend.services import reports


@pytest.fixture(autouse=True)
def isolated(tmp_path, monkeypatch):
    monkeypatch.setenv('QUDES_REPORTS_DIR', str(tmp_path / 'reports'))
    monkeypatch.delenv('QUDES_REPORT_TOKEN', raising=False)
    monkeypatch.setattr(reports.app_paths, 'settings_dir', lambda: tmp_path / 'settings')
    from backend.services.assistant import secrets_store
    monkeypatch.setattr(secrets_store, '_file', lambda: tmp_path / 'secrets.json')
    monkeypatch.setattr(reports, 'attachments_repo', lambda repo: repo)
    (tmp_path / 'settings').mkdir()


def record(rid, status='pending', items=(), description='Something broke', kind='bug', **sync):
    """A report as create() leaves it, written straight to the queue (no copying thread). A 'pending' one carries an
    approval whose fingerprint matches nothing until approve() sets it."""
    d = reports.reports_dir() / rid
    d.mkdir(parents=True)
    items = [{'name': 'x', 'path': 'x', 'is_dir': False, 'files': 1, 'bytes': 0, **it} for it in items]
    rec = {'id': rid, 'kind': kind, 'name': 'Ann', 'project': 'chip_a', 'description': description, 'created': '2026-01-01 10:00:00',
           'app_version': '1.0', 'os': 'Windows', 'machine': 'pc', 'page': '', 'items': list(items), 'status': status,
           'sync': {'assets': [], 'issue_number': None, 'issue_url': None, 'last_error': None, 'attempts': 0, **sync}}
    if status == 'pending':
        rec['approval'] = {'fingerprint': 'not approved yet'}
    reports._write(rec)
    (d / 'report.md').write_text(reports._markdown(rec), encoding='utf-8')
    return rec


# ------------------------------------------------------------------------------------------------- GitHub client

class Response(io.BytesIO):
    pass


def http_error(code, body=b'nope', headers=None):
    return urlerror.HTTPError('https://api.github.com/x', code, 'err', headers or {}, io.BytesIO(body))


@pytest.fixture
def urlopen(monkeypatch):
    """Replaces urlopen: answers come from `answers` (a value, or an exception to raise); requests are recorded."""
    seen, answers = [], []

    def fake(req, timeout=None):
        seen.append((req, timeout))
        a = answers.pop(0)
        if isinstance(a, BaseException):
            raise a
        return Response(a)

    monkeypatch.setattr(reports.urlrequest, 'urlopen', fake)
    return SimpleNamespace(seen=seen, answers=answers)


def test_a_call_sends_the_token_and_json_and_decodes_the_answer(urlopen):
    urlopen.answers.append(b'{"number": 7}')
    gh = reports.GitHub('me/app', 'tok')
    assert gh.create_issue('T', 'B', ['user-report', 'bug']) == {'number': 7}
    req, timeout = urlopen.seen[0]
    assert req.full_url == 'https://api.github.com/repos/me/app/issues' and req.get_method() == 'POST'
    assert req.get_header('Authorization') == 'Bearer tok'
    assert req.get_header('X-github-api-version') == '2022-11-28'
    assert req.get_header('Content-type') == 'application/json'
    assert json.loads(req.data) == {'title': 'T', 'body': 'B', 'labels': ['user-report', 'bug']}
    assert timeout == 30


def test_an_empty_answer_is_none_and_raw_answers_stay_bytes(urlopen):
    urlopen.answers += [b'', b'\x00\x01']
    gh = reports.GitHub('me/app', 'tok')
    assert gh._call('DELETE', 'https://x') is None
    assert gh._call('GET', 'https://x', raw=True) == b'\x00\x01'


@pytest.mark.parametrize('code,kind', [(401, 'auth'), (403, 'auth'), (404, 'auth'), (500, 'http'), (422, 'http')])
def test_http_errors_are_classified_as_auth_or_http(urlopen, code, kind):
    urlopen.answers.append(http_error(code, b'details here'))
    with pytest.raises(reports.GitHubError) as err:
        reports.GitHub('me/app', 'tok').check()
    assert err.value.kind == kind and 'details here' in str(err.value)
    if kind == 'auth':
        assert f'GitHub refused ({code})' in str(err.value) and 'me/app' in str(err.value)
    else:
        assert str(err.value).startswith(f'GitHub error {code}')


@pytest.mark.parametrize('exc', [urlerror.URLError('no route'), TimeoutError('slow'), OSError('net down')])
def test_no_connection_is_offline(urlopen, exc):
    urlopen.answers.append(exc)
    with pytest.raises(reports.GitHubError) as err:
        reports.GitHub('me/app', 'tok').check()
    assert err.value.kind == 'offline' and str(err.value).startswith('Cannot reach GitHub')


def test_the_release_is_found_by_its_tag(urlopen):
    urlopen.answers.append(b'{"id": 3}')
    assert reports.GitHub('me/app', 'tok').ensure_release() == {'id': 3}
    assert urlopen.seen[0][0].full_url.endswith('/repos/me/app/releases/tags/user-reports')


def test_a_missing_release_is_created_as_a_prerelease(urlopen):
    urlopen.answers += [http_error(404), b'{"id": 9}']
    assert reports.GitHub('me/app', 'tok').ensure_release() == {'id': 9}
    req = urlopen.seen[1][0]
    assert req.get_method() == 'POST' and req.full_url.endswith('/repos/me/app/releases')
    body = json.loads(req.data)
    assert body['tag_name'] == 'user-reports' and body['prerelease'] is True


def test_finding_the_release_never_creates_it(urlopen):
    urlopen.answers.append(http_error(404))
    assert reports.GitHub('me/app', 'tok').find_release() is None
    assert len(urlopen.seen) == 1


def test_fetch_of_a_report_without_a_release_says_so_and_creates_nothing(monkeypatch, tmp_path, urlopen):
    urlopen.answers.append(http_error(404))
    monkeypatch.setattr(reports, 'github', lambda: reports.GitHub('me/app', 'tok'))
    with pytest.raises(reports.ReportError, match='No attachments found for r1'):
        reports.fetch('r1', tmp_path / 'x')
    assert len(urlopen.seen) == 1 and urlopen.seen[0][0].get_method() == 'GET'


def test_being_offline_does_not_create_a_release(urlopen):
    urlopen.answers.append(urlerror.URLError('down'))
    with pytest.raises(reports.GitHubError):
        reports.GitHub('me/app', 'tok').ensure_release()
    assert len(urlopen.seen) == 1


def test_an_upload_streams_the_file_to_the_uploads_host(urlopen, tmp_path):
    f = tmp_path / 'r-attachments.zip'
    f.write_bytes(b'PK123')
    urlopen.answers.append(b'{}')
    reports.GitHub('me/app', 'tok').upload({'id': 4}, 'r attachments.zip', f)
    req, timeout = urlopen.seen[0]
    assert req.full_url == 'https://uploads.github.com/repos/me/app/releases/4/assets?name=r%20attachments.zip'
    assert req.get_header('Content-type') == 'application/octet-stream' and req.get_header('Content-length') == '5'
    assert timeout == 1800


def test_an_upload_refused_as_a_duplicate_replaces_the_half_uploaded_asset(urlopen, tmp_path):
    f = tmp_path / 'a.zip'
    f.write_bytes(b'PK')
    urlopen.answers += [http_error(422, b'already_exists'), json.dumps([{'name': 'a.zip', 'id': 11}, {'name': 'b.zip', 'id': 12}]).encode(),
                        b'', b'{}']
    reports.GitHub('me/app', 'tok').upload({'id': 4}, 'a.zip', f)
    methods = [(r.get_method(), r.full_url) for r, _ in urlopen.seen]
    assert methods[1] == ('GET', 'https://api.github.com/repos/me/app/releases/4/assets?per_page=100')
    assert methods[2] == ('DELETE', 'https://api.github.com/repos/me/app/releases/assets/11')  # only the asset of that name
    assert methods[3][0] == 'POST' and len(methods) == 4


def test_other_upload_errors_are_raised_without_a_retry(urlopen, tmp_path):
    f = tmp_path / 'a.zip'
    f.write_bytes(b'PK')
    urlopen.answers.append(http_error(500))
    with pytest.raises(reports.GitHubError, match='500'):
        reports.GitHub('me/app', 'tok').upload({'id': 4}, 'a.zip', f)
    assert len(urlopen.seen) == 1


def test_a_release_without_assets_lists_none(urlopen):
    urlopen.answers.append(b'')
    assert reports.GitHub('me/app', 'tok').assets({'id': 1}) == []


def test_a_download_follows_the_redirect_without_the_token(monkeypatch, tmp_path):
    first, then = [], []

    class Opener:
        def open(self, req, timeout=None):
            first.append(req)
            raise http_error(302, headers={'Location': 'https://objects.githubusercontent.com/blob'})

    monkeypatch.setattr(reports.urlrequest, 'build_opener', lambda *h: Opener())
    monkeypatch.setattr(reports.urlrequest, 'urlopen', lambda url, timeout=None: then.append(url) or Response(b'DATA'))
    dest = tmp_path / 'part'
    reports.GitHub('me/app', 'tok').download_asset({'id': 5}, dest)
    assert first[0].full_url == 'https://api.github.com/repos/me/app/releases/assets/5'
    assert first[0].get_header('Authorization') == 'Bearer tok' and first[0].get_header('Accept') == 'application/octet-stream'
    assert then == ['https://objects.githubusercontent.com/blob']  # a plain URL: no token goes to the signed host
    assert dest.read_bytes() == b'DATA'


def test_a_download_without_a_redirect_is_read_directly_and_errors_are_http(monkeypatch, tmp_path):
    class Direct:
        def open(self, req, timeout=None):
            return Response(b'PUBLIC')

    monkeypatch.setattr(reports.urlrequest, 'build_opener', lambda *h: Direct())
    reports.GitHub('me/app', 'tok').download_asset({'id': 5}, tmp_path / 'p')
    assert (tmp_path / 'p').read_bytes() == b'PUBLIC'

    class Denied:
        def open(self, req, timeout=None):
            raise http_error(403)

    monkeypatch.setattr(reports.urlrequest, 'build_opener', lambda *h: Denied())
    with pytest.raises(reports.GitHubError) as err:
        reports.GitHub('me/app', 'tok').download_asset({'id': 5}, tmp_path / 'q')
    assert err.value.kind == 'http' and str(err.value) == 'GitHub error 403'


# ------------------------------------------------------------------------------------------------------ settings

@pytest.fixture
def no_gh(monkeypatch):
    monkeypatch.setattr(reports.shutil, 'which', lambda name: None)


@pytest.fixture
def no_default(monkeypatch):
    monkeypatch.setattr(reports, 'DEFAULT_REPO', None)


def test_reports_go_nowhere_unless_site_json_names_a_repository(monkeypatch, no_gh):
    monkeypatch.setattr(reports.site_config, 'load', lambda: {})
    assert reports.settings()[0] is None
    monkeypatch.setattr(reports.site_config, 'load', lambda: {'reports': {'repo': 'owner/name'}})  # the example value
    assert reports.settings()[0] is None
    monkeypatch.setattr(reports.site_config, 'load', lambda: {'reports': {'repo': 'me/app'}})
    assert reports.settings()[0] == 'me/app'


def test_the_token_comes_from_the_environment_first(monkeypatch, tmp_path, no_gh):
    monkeypatch.setattr(reports.site_config, 'load', lambda: {'reports': {'repo': 'me/app'}})
    reports.save_token('from-store')
    monkeypatch.setenv('QUDES_REPORT_TOKEN', 'from-env')
    assert reports.settings() == ('me/app', 'from-env')
    monkeypatch.delenv('QUDES_REPORT_TOKEN')
    assert reports.settings() == ('me/app', 'from-store')


def test_a_plain_token_file_is_moved_into_the_store_and_deleted(monkeypatch, tmp_path, no_gh):
    monkeypatch.setattr(reports.site_config, 'load', lambda: {'reports': {'repo': 'me/app'}})
    plain = tmp_path / 'settings' / 'report_token'
    plain.write_text('from-file\n')
    assert reports.settings() == ('me/app', 'from-file')  # one line, stripped
    assert not plain.exists()
    store = tmp_path / 'secrets.json'
    if os.name == 'nt':
        assert 'from-file' not in store.read_text()  # encrypted for the Windows user
    else:
        assert store.stat().st_mode & 0o077 == 0  # readable by its owner only
    assert reports.settings() == ('me/app', 'from-file')  # now from the store
    reports.save_token(None)
    assert reports.settings() == ('me/app', None)


def test_a_token_file_stays_in_use_when_the_store_cannot_be_written(monkeypatch, tmp_path, no_gh):
    from backend.services.assistant import secrets_store

    def refused(key, value):
        raise OSError('DPAPI failed (5)')

    monkeypatch.setattr(secrets_store, 'put', refused)
    monkeypatch.setattr(reports.site_config, 'load', lambda: {'reports': {'repo': 'me/app'}})
    plain = tmp_path / 'settings' / 'report_token'
    plain.write_text('from-file')
    assert reports.settings() == ('me/app', 'from-file') and plain.exists()


def test_the_token_is_saved_from_the_command_line_without_echo(monkeypatch, capsys):
    import getpass
    monkeypatch.setattr(getpass, 'getpass', lambda prompt: ' typed-token \n')
    assert reports._main(['set-token']) == 0 and reports.saved_token() == 'typed-token'
    monkeypatch.setattr(getpass, 'getpass', lambda prompt: '')
    assert reports._main(['set-token']) == 1 and reports.saved_token() == 'typed-token'  # empty: unchanged
    assert reports._main(['forget-token']) == 0 and reports.saved_token() is None
    assert reports._main([]) == 2
    assert 'typed-token' not in capsys.readouterr().out


def test_the_github_cli_token_is_opt_in_the_last_resort_and_only_for_a_named_repository(monkeypatch, no_default):
    reports._GH.clear()
    monkeypatch.setattr(reports.shutil, 'which', lambda name: 'C:/gh.exe' if name == 'gh' else None)
    ran = []
    monkeypatch.setattr(reports.subprocess, 'run', lambda cmd, **kw: ran.append(cmd) or SimpleNamespace(stdout='gho_x\n'))
    monkeypatch.setattr(reports.site_config, 'load', lambda: {})
    assert reports.settings() == (None, None) and ran == []  # no repository named: the CLI is never asked
    monkeypatch.setattr(reports.site_config, 'load', lambda: {'reports': {'repo': 'me/app'}})
    assert reports.settings() == ('me/app', None) and ran == []  # off unless the user opts in
    monkeypatch.setattr(reports.site_config, 'load', lambda: {'reports': {'repo': 'me/app', 'use_gh': 'yes'}})
    assert reports.settings() == ('me/app', None) and ran == []  # only a real true opts in
    monkeypatch.setattr(reports.site_config, 'load', lambda: {'reports': {'repo': 'me/app', 'use_gh': True}})
    assert reports.settings() == ('me/app', 'gho_x')
    assert ran == [['gh', 'auth', 'token']]

    def broken(cmd, **kw):
        raise subprocess.TimeoutExpired(cmd, 15)

    assert reports.settings() == ('me/app', 'gho_x') and len(ran) == 1  # asked once a minute, not on every poll
    reports._GH.clear()
    monkeypatch.setattr(reports.subprocess, 'run', broken)
    assert reports.settings() == ('me/app', None)
    reports._GH.clear()
    monkeypatch.setattr(reports.subprocess, 'run', lambda cmd, **kw: SimpleNamespace(stdout=''))  # not logged in
    assert reports.settings() == ('me/app', None)


def test_an_unreadable_site_file_means_no_repository(monkeypatch, no_gh, no_default):
    def bad():
        raise ValueError('site.json is not JSON')

    monkeypatch.setattr(reports.site_config, 'load', bad)
    monkeypatch.setenv('QUDES_REPORT_TOKEN', 't')
    assert reports.settings() == (None, 't')


def test_sync_status_names_what_is_missing_and_github_needs_both(monkeypatch, no_gh, no_default):
    monkeypatch.setattr(reports.site_config, 'load', lambda: {})
    st = reports.sync_status()
    assert st['configured'] is False and st['repo'] is None and 'No repository set' in st['reason']
    assert reports.github() is None
    monkeypatch.setattr(reports.site_config, 'load', lambda: {'reports': {'repo': 'me/app'}})
    st = reports.sync_status()
    assert st == {'configured': False, 'repo': 'me/app', 'reason': st['reason']} and 'No GitHub token' in st['reason']
    assert reports.github() is None
    monkeypatch.setenv('QUDES_REPORT_TOKEN', 't')
    assert reports.sync_status() == {'configured': True, 'repo': 'me/app', 'reason': None}
    gh = reports.github()
    assert (gh.repo, gh.token) == ('me/app', 't')


# --------------------------------------------------------------------------------------------------------- queue

class FakeGitHub:
    repo = 'o/r'
    token = 't'

    def __init__(self, check_errors=(), private=True):
        self.check_errors = list(check_errors)
        self.uploaded, self.issues, self.checks, self.private = [], [], 0, private

    def check(self):
        self.checks += 1
        if self.check_errors:
            e = self.check_errors.pop(0)
            if e:
                raise e

    def is_private(self):
        self.check()
        return self.private

    def ensure_release(self):
        return {'id': 1}

    def upload(self, release, name, path):
        self.uploaded.append(name)

    def create_issue(self, title, body, labels):
        self.issues.append({'title': title, 'body': body, 'labels': labels})
        return {'number': 40 + len(self.issues), 'html_url': f'https://github.com/o/r/issues/{40 + len(self.issues)}'}


def online(monkeypatch, gh):
    monkeypatch.setattr(reports, 'github', lambda: gh)
    monkeypatch.setattr(reports, 'sync_status', lambda: {'configured': True, 'repo': 'o/r', 'reason': None})


def approve(*ids):
    """Record the user's approval of each report as it would be sent now (a private o/r)."""
    saved = reports.github, reports.sync_status
    reports.github = FakeGitHub
    reports.sync_status = lambda: {'configured': True, 'repo': 'o/r', 'reason': None}
    try:
        for rid in ids:
            rec = reports._read(rid)
            rec['approval'] = {'fingerprint': reports.plan(rec)['fingerprint']}
            reports._write(rec)
    finally:
        reports.github, reports.sync_status = saved


def test_without_settings_every_pending_report_records_why_it_waits(monkeypatch):
    monkeypatch.setattr(reports, 'sync_status', lambda: {'configured': False, 'repo': None, 'reason': 'No GitHub token'})
    monkeypatch.setattr(reports, '_start_prepare', lambda rid: None)  # a3 stays 'preparing' during the round
    record('a1')
    record('a2')
    record('a3', status='preparing')
    assert reports.sync_pending() == {'synced': 0, 'pending': 3, 'error': 'No GitHub token'}
    assert reports._read('a1')['sync']['last_error'] == 'No GitHub token'
    assert reports._read('a3')['sync']['last_error'] is None  # still being prepared: not in the queue yet


def test_an_offline_or_refused_github_stops_the_round(monkeypatch):
    gh = FakeGitHub([reports.GitHubError('auth', 'GitHub refused (401)')])
    online(monkeypatch, gh)
    record('b1')
    record('b2')
    assert reports.sync_pending() == {'synced': 0, 'pending': 2, 'error': 'GitHub refused (401)'}
    assert gh.checks == 1  # b2 was not tried
    b1, b2 = reports._read('b1'), reports._read('b2')
    assert b1['sync']['attempts'] == 1 and b1['sync']['last_error'] == 'GitHub refused (401)'
    assert b2['sync']['attempts'] == 0


def test_an_http_error_affects_only_that_report(monkeypatch):
    gh = FakeGitHub([reports.GitHubError('http', 'GitHub error 502'), None])
    online(monkeypatch, gh)
    record('c1')
    record('c2')
    approve('c1', 'c2')
    assert reports.sync_pending() == {'synced': 1, 'pending': 1, 'error': 'GitHub error 502'}
    assert reports._read('c1')['status'] == 'pending' and reports._read('c2')['status'] == 'synced'


def test_any_other_failure_is_recorded_on_that_report_only(monkeypatch):
    gh = FakeGitHub()
    online(monkeypatch, gh)
    record('d1')
    record('d2')
    approve('d1', 'd2')

    def boom(title, body, labels):
        if not gh.issues:
            gh.issues.append(None)
            raise OSError('disk full')
        return {'number': 1, 'html_url': 'u'}

    gh.create_issue = boom
    out = reports.sync_pending()
    assert out == {'synced': 1, 'pending': 1, 'error': 'OSError: disk full'}
    assert reports._read('d1')['sync']['last_error'] == 'OSError: disk full'


def test_synced_and_unreadable_reports_are_not_sent_again(monkeypatch):
    gh = FakeGitHub()
    online(monkeypatch, gh)
    record('e1', status='synced')
    (reports.reports_dir() / 'e2').mkdir()
    (reports.reports_dir() / 'e2' / 'report.json').write_text('{broken')
    assert reports.sync_pending() == {'synced': 0, 'pending': 0, 'error': None}
    assert gh.checks == 0


def test_a_synced_report_stores_its_issue_and_clears_the_error(monkeypatch):
    gh = FakeGitHub()
    online(monkeypatch, gh)
    record('f1', kind='feature', last_error='offline earlier')
    approve('f1')
    reports.sync_pending()
    rec = reports._read('f1')
    assert rec['status'] == 'synced' and rec['sync']['issue_number'] == 41
    assert rec['sync']['issue_url'] == 'https://github.com/o/r/issues/41' and rec['sync']['last_error'] is None
    assert gh.issues[0]['title'] == '[Feature request] Something broke'
    assert gh.issues[0]['labels'] == ['user-report', 'enhancement'] and gh.uploaded == []
    assert '## Attachments' not in gh.issues[0]['body']


def test_a_report_whose_issue_exists_is_only_marked_synced(monkeypatch):
    gh = FakeGitHub()
    online(monkeypatch, gh)
    record('g1', items=[{'name': 'x'}], issue_number=5, issue_url='u5')
    reports.sync_one(reports._read('g1'), gh)
    assert gh.issues == [] and gh.uploaded == [] and reports._read('g1')['status'] == 'synced'


def test_a_description_too_long_for_an_issue_travels_in_the_attachment(monkeypatch):
    gh = FakeGitHub()
    online(monkeypatch, gh)
    long_text = 'x' * (reports.BODY_LIMIT + 10)
    record('h1', description=long_text)
    approve('h1')
    reports.sync_one(reports._read('h1'))
    assert gh.uploaded == ['h1-attachments.zip']  # no files, but the full report.md must go somewhere
    body = gh.issues[0]['body']
    assert '*(the description continues in the attached report.md)*' in body
    assert 'x' * (reports.BODY_LIMIT + 1) not in body
    assert 'release `user-reports` of the private repository o/r' in body
    assert '`python -m backend.services.reports fetch h1`' in body


def test_a_long_description_for_a_public_repository_says_where_the_rest_is(monkeypatch):
    gh = FakeGitHub(private=False)
    online(monkeypatch, gh)
    record('h2', description='x' * (reports.BODY_LIMIT + 10))
    approve_public = reports.plan(reports._read('h2'))
    rec = reports._read('h2')
    rec['approval'] = {'fingerprint': approve_public['fingerprint']}
    reports._write(rec)
    reports.sync_one(reports._read('h2'))
    body = gh.issues[0]['body']
    assert gh.uploaded == [] and "continues in report.md on the reporter's computer" in body
    assert 'were not uploaded, because o/r is not private' in body


def test_a_split_zip_issue_explains_how_to_join_the_parts(monkeypatch, tmp_path):
    monkeypatch.setattr(reports, 'PART_BYTES', 120)
    gh = FakeGitHub()
    online(monkeypatch, gh)
    record('i1', items=[{'name': 'blob.bin', 'path': 'C:/blob.bin', 'is_dir': False, 'files': 1, 'bytes': 2048}])
    files = reports.reports_dir() / 'i1' / 'files'
    files.mkdir()
    (files / '01_blob.bin').write_bytes(os.urandom(2048))  # does not compress: several parts
    approve('i1')
    reports.sync_one(reports._read('i1'))
    assert len(gh.uploaded) > 1 and gh.uploaded[0] == 'i1-attachments.zip.001'
    body = gh.issues[0]['body']
    assert '`cat i1-attachments.zip.* > attachments.zip`' in body
    assert reports._read('i1')['sync']['assets'] == gh.uploaded  # each upload was saved as it finished


def test_a_failed_copy_keeps_the_report_with_the_reason_and_sends_nothing(monkeypatch, tmp_path):
    sent = []
    monkeypatch.setattr(reports, 'sync_pending', lambda: sent.append(1))
    record('j1', status='preparing', items=[{'path': str(tmp_path / 'vanished.txt'), 'name': 'vanished.txt'}])
    reports._prepare_and_sync('j1')
    rec = reports._read('j1')
    assert rec['status'] == 'failed' and rec['sync']['last_error'].startswith('Copying the files failed:')
    assert sent == []


def test_a_failed_copy_is_not_sent_half_made_by_the_next_sync(monkeypatch, tmp_path):
    gh = FakeGitHub()
    online(monkeypatch, gh)

    def broken_copy(src, files_dir, index):
        raise OSError('disk full')

    monkeypatch.setattr(reports, '_copy_item', broken_copy)
    record('j2', status='preparing', items=[{'path': str(tmp_path / 'a.txt'), 'name': 'a.txt'}])
    reports._prepare('j2')
    assert reports.sync_pending() == {'synced': 0, 'pending': 0, 'error': None}
    rec = reports._read('j2')
    assert rec['status'] == 'failed' and rec['sync']['last_error'] == 'Copying the files failed: disk full'
    assert gh.uploaded == [] and gh.issues == []


def test_a_successful_copy_records_where_each_item_went_then_waits_for_review(monkeypatch, tmp_path):
    sent = []
    monkeypatch.setattr(reports, 'sync_pending', lambda: sent.append(1))
    (tmp_path / 'a.txt').write_text('A')
    record('k1', status='preparing', items=[{'path': str(tmp_path / 'a.txt'), 'name': 'a.txt'}])
    reports._prepare_and_sync('k1')
    rec = reports._read('k1')
    assert rec['status'] == 'review' and rec['items'][0]['copy'] == '01_a.txt' and sent == []


def test_create_starts_the_copy_in_a_named_background_thread(monkeypatch, tmp_path):
    started = []

    class Thread:
        def __init__(self, target, args, daemon, name):
            started.append((target, args, daemon, name))

        def start(self):
            pass

    monkeypatch.setattr(reports.threading, 'Thread', Thread)
    out = reports.create('bug', ' Ann ', ' chip_a ', 'First line\nmore', [], app_version='1.2', page='/results')
    (target, args, daemon, name) = started[0]
    assert target is reports._prepare_and_sync and args == (out['id'],) and daemon is True and name == f"report-{out['id']}"
    rec = reports._read(out['id'])
    assert rec['status'] == 'preparing' and rec['name'] == 'Ann' and rec['project'] == 'chip_a' and rec['page'] == '/results'
    assert out == {'id': rec['id'], 'kind': 'bug', 'name': 'Ann', 'project': 'chip_a', 'created': rec['created'],
                   'status': 'preparing', 'items': 0, 'bytes': 0, 'issue_url': None, 'error': None, 'title': '[Bug] First line'}


# -------------------------------------------------------------------------------------------- small pieces

def test_report_ids_cannot_reach_outside_the_reports_folder():
    for bad in ('../x', 'a/b', '', 'x' * 81, 'a b'):
        with pytest.raises(reports.ReportError, match='Bad report id'):
            reports._report_dir(bad)


def test_the_listing_is_newest_first_and_skips_broken_folders():
    record('20260101-a')
    record('20260301-b')
    (reports.reports_dir() / '20260401-junk').mkdir()
    assert [r['id'] for r in reports.list_reports()] == ['20260301-b', '20260101-a']


def test_sizes_are_written_for_people():
    assert reports._human(512) == '512 B'
    assert reports._human(2048) == '2.0 KB'
    assert reports._human(5 * 1024 ** 2) == '5.0 MB'
    assert reports._human(3 * 1024 ** 4) == '3072.0 GB'  # GB is the largest unit


def test_the_markdown_lists_folders_files_and_the_page():
    rec = record('m1', items=[{'name': 'proj', 'path': 'C:/proj', 'is_dir': True, 'files': 3, 'bytes': 3072},
                             {'name': 'a.py', 'path': 'C:/a.py', 'is_dir': False, 'files': 1, 'bytes': 10}])
    rec['page'], rec['project'] = '/mesh', ''
    md = reports._markdown(rec)
    assert '**Related project:** -' in md and ' · **Page:** /mesh' in md
    assert '## Bug' in md and '## Attached files and folders' in md
    assert '- `proj` (folder, 3 files, 3.0 KB)' in md
    assert 'C:/proj' not in md and 'C:/a.py' not in md  # a local path is not posted
    assert '- `a.py` (file, 10 B)' in md


def test_folder_sizes_skip_caches_and_lock_files(tmp_path):
    d = tmp_path / 'p'
    (d / '__pycache__').mkdir(parents=True)
    (d / '__pycache__' / 'm.pyc').write_bytes(b'x' * 100)
    (d / 'p.aedt.lock').write_bytes(b'x' * 100)
    (d / 'keep.txt').write_bytes(b'abc')
    assert reports._tree_size(d) == (3, 1)
    assert reports._tree_size(d / 'keep.txt') == (3, 1)


def test_background_sync_is_off_when_asked_and_starts_only_once(monkeypatch):
    started = []
    monkeypatch.setattr(reports.threading, 'Thread', lambda **kw: SimpleNamespace(start=lambda: started.append(kw['name'])))
    monkeypatch.setattr(reports, '_started', False)
    monkeypatch.setenv('QUDES_NO_REPORT_SYNC', '1')
    reports.start_background()
    assert started == [] and reports._started is False
    monkeypatch.delenv('QUDES_NO_REPORT_SYNC')
    reports.start_background()
    reports.start_background()
    assert started == ['report-sync']


# ------------------------------------------------------------------------------------------------- fetch

def test_fetch_needs_the_settings(monkeypatch):
    monkeypatch.setattr(reports, 'github', lambda: None)
    monkeypatch.setattr(reports, 'sync_status', lambda: {'configured': False, 'repo': None, 'reason': 'No repository set'})
    with pytest.raises(reports.ReportError, match='No repository set'):
        reports.fetch('r1')


def test_fetch_joins_the_parts_in_order_and_unzips_them(monkeypatch, tmp_path):
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, 'w') as z:
        z.writestr('report.md', 'hello')
        z.writestr('files/01_a.txt', 'A')
    data = buf.getvalue()
    third = len(data) // 3
    blobs = {'r1-attachments.zip.001': data[:third], 'r1-attachments.zip.002': data[third:2 * third],
             'r1-attachments.zip.003': data[2 * third:]}

    class GH:
        repo = 'o/r'

        def find_release(self):
            return {'id': 1}

        def assets(self, release):  # out of order, with another report's asset
            return [{'name': 'r1-attachments.zip.003', 'id': 3}, {'name': 'r2-attachments.zip', 'id': 9},
                    {'name': 'r1-attachments.zip.001', 'id': 1}, {'name': 'r1-attachments.zip.002', 'id': 2}]

        def download_asset(self, asset, dest):
            dest.write_bytes(blobs[asset['name']])

    monkeypatch.setattr(reports, 'github', lambda: GH())
    out = reports.fetch('r1', tmp_path / 'got')
    assert out == tmp_path / 'got'
    assert (out / 'report.md').read_text() == 'hello' and (out / 'files' / '01_a.txt').read_text() == 'A'
    assert sorted(p.name for p in out.iterdir()) == ['files', 'report.md']  # the zip and the parts are removed


def test_fetch_without_attachments_says_so(monkeypatch, tmp_path):
    gh = SimpleNamespace(repo='o/r', find_release=lambda: {'id': 1}, assets=lambda r: [{'name': 'other-attachments.zip', 'id': 1}])
    monkeypatch.setattr(reports, 'github', lambda: gh)
    with pytest.raises(reports.ReportError, match='No attachments found for r1'):
        reports.fetch('r1', tmp_path / 'x')


def test_a_report_left_preparing_by_a_restart_is_prepared_again(monkeypatch):
    """The backend restarted while a report's files were being copied: it stayed 'preparing' and was never sent. The
    next sync starts its preparation again (once: not while it is already running)."""
    started = []
    monkeypatch.setattr(reports.threading, 'Thread', lambda target, args, **k: started.append(args) or
                        type('T', (), {'start': lambda self: None})())
    record('p1', status='preparing')
    reports.sync_pending()
    assert started == [('p1',)]
    reports.sync_pending()  # still marked as being prepared: not started twice
    assert started == [('p1',)]
    reports._preparing.discard('p1')


def test_sync_now_does_not_wait_for_a_sync_already_running():
    assert reports._sync_lock.acquire()
    try:
        out = reports.sync_pending(wait=False)
    finally:
        reports._sync_lock.release()
    assert out['running'] is True and out['synced'] == 0


def test_attachments_go_to_the_named_repository_or_the_issues_one(monkeypatch):
    monkeypatch.undo()  # the autouse stub hides the real function
    real = reports.attachments_repo
    monkeypatch.setattr(reports.site_config, 'load', lambda: {'reports': {'attachments_repo': 'lab/private'}})
    assert real('lab/public') == 'lab/private'
    monkeypatch.setattr(reports.site_config, 'load', lambda: {'reports': {'attachments_repo': 'not a repo!'}})
    assert real('lab/public') == 'lab/public'
    monkeypatch.setattr(reports.site_config, 'load', lambda: {})
    assert real('lab/public') == 'lab/public'
