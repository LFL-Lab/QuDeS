"""Bug reports and feature requests.

A report is what the user typed (name, related project, description) plus the files and folders they chose to attach.
It is first saved as a complete local folder, ``<reports dir>/<id>/`` with report.json, report.md and files/ (the
copies), so nothing is ever lost.

Credentials in the description and in the copied text files (logs, scripts, captures) are replaced by [REDACTED]
(``services/redact.py``), and links inside attached folders are left out, so nothing from outside them is taken.

Nothing is sent until the user has seen the report's preview (:func:`preview`): the Issue's title and text exactly as
they will be sent, the repository and whether it is private, and every file of the upload. Sending approves exactly
that (:func:`send`). If the repository, its privacy or the files change before the report goes out, it is not sent
and waits for a new review.

The attachments are zipped, split into parts under GitHub's 2 GB asset limit, and uploaded as assets of a
``user-reports`` release, but only to a private repository: the Issues' one, or ``attachments_repo`` when site.json
names a separate private one. Otherwise they stay on this computer and the Issue says so. An approved report that
cannot be sent yet (offline, no access) stays in the local queue with its last error; a background thread retries it,
and so does "Sync now". Nothing leaves the computer until a repository is named and the user sends the report.

The settings are read like the other site settings (services/site_config.py)::

    repo       the repository site.json names: {"reports": {"repo": "owner/name"}}; none by default (DEFAULT_REPO)
    attachments_repo
               optional, a private repository for the files when the Issues' repository is public:
               {"reports": {"attachments_repo": "owner/private-name"}}
    token      $QUDES_REPORT_TOKEN, else the token saved in the app's credential store, else `gh auth token`, but
               only when site.json opts in with {"reports": {"use_gh": true}} and names a repository

The token needs only Issues and Contents (read and write) access on that one repository. It is saved with
``python -m backend.services.reports set-token`` (asks for it without echoing) and removed with ``forget-token``.
The store is the assistant's (``assistant/secrets_store.py``): encrypted for the Windows user with DPAPI, an
owner-only file elsewhere. A token left in the plain file ``user_data/settings/report_token`` (by an older version, or
put there by hand) is moved into the store the next time the settings are read, and the file is deleted.

On the developer side, on another machine, ``python -m backend.services.reports fetch <report-id> [dest]`` downloads
the attachment parts of a report, joins them and unzips them.
"""
from __future__ import annotations

import hashlib
import json
import os
import platform
import re
import shutil
import subprocess
import sys
import threading
import time
import uuid
import zipfile
from pathlib import Path
from typing import Callable
from urllib import error as urlerror
from urllib import parse as urlparse
from urllib import request as urlrequest

from backend.services import app_paths, redact, site_config

LARGE_BYTES = 1 << 30  # an item over this asks the user before it is included
PART_BYTES = 1900 * 1024 * 1024  # GitHub release assets are limited to 2 GiB each
BODY_LIMIT = 60000  # an Issue body holds 65536 characters
RELEASE_TAG = 'user-reports'
DEFAULT_REPO = None  # where reports go when site.json names no repository: nowhere, they stay in the local queue
RETRY_SECONDS = 300
# Report kind -> (heading, GitHub label).
KINDS = {'bug': ('Bug', 'bug'), 'feature': ('Feature request', 'enhancement')}
SKIP_NAMES = {'__pycache__'}
SKIP_SUFFIXES = {'.lock'}  # such as *.aedt.lock
_COPY_CHUNK_BYTES = 1 << 20  # 1 MiB
_TITLE_MAX_CHARS = 70  # longest first line of the description used in an Issue title


class ReportError(ValueError):
    """A report cannot be created or fetched. The message is shown to the user."""


class GitHubError(Exception):
    """A GitHub request failed.

    Attributes
    ----------
    kind : str
        'offline' for no connection, 'auth' for a refused token or access, 'http' for anything else.
    """

    def __init__(self, kind: str, message: str):
        super().__init__(message)
        self.kind = kind


# --- places ---------------------------------------------------------------------------------------------------

def reports_dir() -> Path:
    """Return the local report queue folder (``QUDES_REPORTS_DIR``), creating it if needed."""
    env = os.environ.get('QUDES_REPORTS_DIR')
    folder = Path(env) if env else app_paths.settings_dir() / 'reports'
    folder.mkdir(parents=True, exist_ok=True)
    return folder


def _report_dir(report_id: str) -> Path:
    """Return the folder of a report, refusing ids that are not plain names."""
    if not re.fullmatch(r'[0-9A-Za-z_-]{1,80}', report_id or ''):
        raise ReportError('Bad report id.')
    return reports_dir() / report_id


def _retry_locked(fn, tries: int = 100):
    """Call `fn`, trying again while it raises PermissionError.

    On Windows report.json cannot be replaced while another thread has it open (the list the Reports dialog polls, or
    a sync round), nor opened while it is being replaced. Both last only a moment. A refusal that lasts about 2 s is
    raised.
    """
    for _ in range(tries - 1):
        try:
            return fn()
        except PermissionError:
            time.sleep(0.02)
    return fn()


def _load(path: Path) -> dict:
    """Read a report.json file."""
    return json.loads(_retry_locked(lambda: path.read_text(encoding='utf-8')))


def _read(report_id: str) -> dict:
    """Read the record of a report."""
    return _load(_report_dir(report_id) / 'report.json')


def _write(rec: dict) -> None:
    """Save the record of a report, through a temp file so a crash never leaves it half-written."""
    folder = _report_dir(rec['id'])
    tmp_path = folder / 'report.json.tmp'
    tmp_path.write_text(json.dumps(rec, indent=2), encoding='utf-8')
    _retry_locked(lambda: tmp_path.replace(folder / 'report.json'))


# --- what the user wants to attach ------------------------------------------------------------------------------

def _skip(name: str) -> bool:
    """Whether a file or folder name is left out of attachments."""
    return name in SKIP_NAMES or Path(name).suffix in SKIP_SUFFIXES


def _is_link(path: str | Path) -> bool:
    """Whether `path` is a symbolic link or a Windows junction, which could point anywhere on the computer."""
    return os.path.islink(path) or bool(getattr(os.path, 'isjunction', lambda _p: False)(path))


def _walk_files(folder: Path):
    """Yield ``(path, relative path)`` of the regular files a folder attachment takes.

    Links and junctions are left out, files and folders alike, and so is anything whose real path is not inside the
    folder, so an attachment never carries a file from elsewhere on the computer. Skipped names are left out too.
    """
    real_root = Path(os.path.realpath(folder))
    for root, dirs, names in os.walk(folder, followlinks=False):
        dirs[:] = [d for d in dirs if not _skip(d) and not _is_link(os.path.join(root, d))]
        for file_name in names:
            path = Path(root) / file_name
            if _skip(file_name) or _is_link(path) or not path.is_file():
                continue
            if not Path(os.path.realpath(path)).is_relative_to(real_root):
                continue
            yield path, path.relative_to(folder)


def _skipped_links(folder: Path) -> int:
    """Count the links and junctions inside a folder that an attachment leaves out."""
    count = 0
    for root, dirs, names in os.walk(folder, followlinks=False):
        for name in dirs + names:
            if _is_link(os.path.join(root, name)):
                count += 1
        dirs[:] = [d for d in dirs if not _skip(d) and not _is_link(os.path.join(root, d))]
    return count


def _tree_size(path: Path) -> tuple[int, int]:
    """Return ``(bytes, files)`` of a file or folder, as an attachment takes it (see :func:`_walk_files`)."""
    if path.is_file():
        return path.stat().st_size, 1
    size = files = 0
    for file_path, _rel in _walk_files(path):
        try:
            size += file_path.stat().st_size
            files += 1
        except OSError:
            pass
    return size, files


def inspect_paths(paths: list[str]) -> list[dict]:
    """Describe the paths the user wants to attach.

    For each path this gives whether it exists, its size, and for a folder over 1 GB, which of its top-level entries
    are over 1 GB. The user can then decide knowingly; an aedtresults folder is often exactly what a developer needs.
    """
    entries = []
    for raw in paths:
        path = Path(raw)
        if not path.exists() or _is_link(path):
            # A link itself is not attached: the user picks the file or folder it points to, knowingly.
            entries.append({'path': raw, 'name': path.name, 'exists': path.exists(), 'is_dir': False, 'bytes': 0,
                            'files': 0, 'large': False, 'big_children': [], 'link': _is_link(path),
                            'skipped_links': 0})
            continue
        size, files = _tree_size(path)
        big = []
        if path.is_dir() and size > LARGE_BYTES:
            for child in sorted(path.iterdir()):
                if _skip(child.name) or _is_link(child):
                    continue
                child_size, _ = _tree_size(child)
                if child_size > LARGE_BYTES:
                    big.append({'name': child.name, 'bytes': child_size})
        entries.append({'path': str(path), 'name': path.name, 'exists': True, 'is_dir': path.is_dir(), 'bytes': size,
                        'files': files, 'large': size > LARGE_BYTES, 'big_children': big, 'link': False,
                        'skipped_links': _skipped_links(path) if path.is_dir() else 0})
    return entries


def _copy_item(src: Path, dest_root: Path, index: int) -> str:
    """Copy a file or folder into ``files/<index>_<name>`` and return that relative path."""
    rel = f'{index:02d}_{src.name}'
    dest = dest_root / rel
    if _is_link(src):
        raise ReportError(f'{src} is a link: attach the file or folder it points to instead.')
    if src.is_dir():
        dest.mkdir(parents=True, exist_ok=True)
        for path, inner in _walk_files(src):
            target = dest / inner
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(path, target, follow_symlinks=False)
    else:
        dest_root.mkdir(parents=True, exist_ok=True)
        shutil.copy2(src, dest, follow_symlinks=False)
    return rel


# --- creating a report ----------------------------------------------------------------------------------------

def _markdown(rec: dict, truncated: bool = False) -> str:
    """Write a report as Markdown, for report.md and the Issue body.

    With `truncated` the description is cut at ``BODY_LIMIT`` characters and points to the attached report.md.
    """
    kind = KINDS[rec['kind']][0]
    desc = rec['description']
    if truncated:
        desc = desc[:BODY_LIMIT] + '\n\n*(the description continues in the attached report.md)*'
    lines = [
        f"**Reporter:** {rec['name']}",
        f"**Related project:** {rec['project'] or '-'}",
        f"**App version:** {rec['app_version']} · **OS:** {rec['os']}"
        + (f" · **Page:** {rec['page']}" if rec.get('page') else ''),
        f"**Created:** {rec['created']} · **Report ID:** `{rec['id']}`",
        '',
        f'## {kind}',
        '',
        desc,
    ]
    if rec['items']:
        lines += ['', '## Attached files and folders', '']
        for it in rec['items']:
            what = f"folder, {it['files']} files" if it['is_dir'] else 'file'
            lines.append(f"- `{it['name']}` ({what}, {_human(it['bytes'])})")
    return '\n'.join(lines)


def _human(n: float) -> str:
    """Format a byte count with a binary unit, such as '1.5 MB'."""
    for unit in ('B', 'KB', 'MB'):
        if n < 1024:
            return f'{n:.0f} {unit}' if unit == 'B' else f'{n:.1f} {unit}'
        n /= 1024
    return f'{n:.1f} GB'  # GB is the largest unit


def create(kind: str, name: str, project: str, description: str, items: list[dict], app_version: str = '',
           page: str = '') -> dict:
    """Save a new report locally and return its summary.

    The attachments are copied in a background thread, which then starts a sync.

    Parameters
    ----------
    kind : str
        'bug' or 'feature'.
    name, project, description : str
        What the user typed. The name and description must not be blank.
    items : list of dict
        ``[{'path', 'include_large': bool}]``. An item over 1 GB needs ``include_large``.
    app_version, page : str
        The running version and the page the report was made on.

    Raises
    ------
    ReportError
        For a bad kind, a blank field, a missing path or an unconfirmed large item.
    """
    if kind not in KINDS:
        raise ReportError('kind must be "bug" or "feature".')
    if not description.strip():
        raise ReportError('Describe the problem or the feature first.')
    if not name.strip():
        raise ReportError('Enter your name.')
    paths = [i['path'] for i in items]
    info = inspect_paths(paths)
    chosen = []
    for it, meta in zip(items, info):
        if meta.get('link'):
            raise ReportError(f"{it['path']} is a link: attach the file or folder it points to instead.")
        if not meta['exists']:
            raise ReportError(f"Not found: {it['path']}")
        if meta['large'] and not it.get('include_large'):
            raise ReportError(f"{meta['name']} is over 1 GB; confirm that it should be included.")
        chosen.append(meta)

    rid = time.strftime('%Y%m%d-%H%M%S') + '-' + uuid.uuid4().hex[:6]
    d = _report_dir(rid)
    d.mkdir(parents=True)
    description, hidden = redact.text(description, _known_secrets())
    rec = {
        'id': rid, 'kind': kind, 'name': name.strip(), 'project': project.strip(), 'description': description,
        'created': time.strftime('%Y-%m-%d %H:%M:%S'), 'app_version': app_version, 'os': platform.platform(),
        'page': page, 'items': chosen, 'status': 'preparing', 'redactions': {'description': hidden} if hidden else {},
        'sync': {'assets': [], 'issue_number': None, 'issue_url': None, 'last_error': None, 'attempts': 0},
    }
    _write(rec)
    (d / 'report.md').write_text(_markdown(rec), encoding='utf-8')
    _start_prepare(rid)
    return summary(rec)


# The reports whose files are being copied now. A report left 'preparing' that is not in here, because the backend
# restarted while it copied, is prepared again by the next sync.
_preparing: set[str] = set()
_preparing_lock = threading.Lock()


def _start_prepare(rid: str) -> None:
    """Copy a report's files in a background thread, unless that is already running."""
    with _preparing_lock:
        if rid in _preparing:
            return
        _preparing.add(rid)
    threading.Thread(target=_prepare_and_sync, args=(rid,), daemon=True, name=f'report-{rid}').start()


def _prepare_and_sync(rid: str) -> None:
    """Copy a report's files. A failed copy keeps the report with the reason. Nothing is sent until the user reviews
    and approves the report (:func:`send`)."""
    try:
        _prepare(rid)
    finally:
        with _preparing_lock:
            _preparing.discard(rid)


def _known_secrets() -> list[str]:
    """The secret values redaction looks for, the reports' own token among them."""
    try:
        token = settings()[1]
    except Exception:  # no settings: the other values still count
        token = None
    return redact.known_secrets([token])


def _prepare(rid: str) -> bool:
    """Copy a report's attachments into its folder, clean their text of credentials, and wait for review.

    Returns False when copying failed.
    """
    try:
        rec = _read(rid)
        files_dir = _report_dir(rid) / 'files'
        for i, it in enumerate(rec['items'], 1):
            it['copy'] = _copy_item(Path(it['path']), files_dir, i)
        known = _known_secrets()
        hidden = rec.setdefault('redactions', {})
        for path in sorted(files_dir.rglob('*')) if files_dir.exists() else []:
            if path.is_file() and not _is_link(path):
                count = redact.file(path, known)
                if count:
                    hidden[path.relative_to(files_dir).as_posix()] = count
        rec['status'] = 'review'
        _write(rec)
        return True
    except Exception as exc:  # disk full, a file vanished and so on: keep the report and say why
        rec = _read(rid)
        rec['status'] = 'failed'
        rec['sync']['last_error'] = f'Copying the files failed: {exc}'
        _write(rec)
        return False


# --- listing --------------------------------------------------------------------------------------------------

def summary(rec: dict) -> dict:
    """Return the list entry of a report record."""
    return {
        'id': rec['id'], 'kind': rec['kind'], 'name': rec['name'], 'project': rec['project'],
        'created': rec['created'], 'status': rec['status'], 'items': len(rec['items']),
        'bytes': sum(i['bytes'] for i in rec['items']), 'issue_url': rec['sync'].get('issue_url'),
        'error': rec['sync'].get('last_error'), 'title': _title(rec),
    }


def list_reports() -> list[dict]:
    """List the summaries of the local reports, newest first. Unreadable reports are skipped."""
    summaries = []
    for folder in sorted(reports_dir().iterdir(), reverse=True):
        try:
            summaries.append(summary(_load(folder / 'report.json')))
        except (OSError, ValueError, KeyError):
            continue
    return summaries


def _title(rec: dict) -> str:
    """Return the Issue title: the kind and the first line of the description."""
    first = rec['description'].strip().splitlines()[0][:_TITLE_MAX_CHARS]
    return f"[{KINDS[rec['kind']][0]}] {first}"


# --- GitHub ---------------------------------------------------------------------------------------------------

def is_repo(value) -> bool:
    """Whether a site.json repo setting names a repository: owner/name, but not the example file's 'owner/name'."""
    return bool(value) and value != 'owner/name' and re.fullmatch(r'[\w.-]+/[\w.-]+', str(value)) is not None


class _NoRedirect(urlrequest.HTTPRedirectHandler):
    """Turn redirects into HTTPErrors, so the token is never sent on to the redirect target."""

    def redirect_request(self, *a, **k):
        return None


def open_asset(url: str, token: str, agent: str, signed_timeout: float,
               http_error: Callable[[urlerror.HTTPError], Exception]):
    """Open the download of a release asset.

    Parameters
    ----------
    url : str
        The asset's API address.
    token : str
        The GitHub token.
    agent : str
        The User-Agent header.
    signed_timeout : float
        Timeout in seconds for the signed URL.
    http_error : callable
        Makes the exception to raise for any HTTP error other than a redirect.

    Notes
    -----
    Private-repo assets redirect to a signed URL that must be fetched without the token. Only an https redirect to
    github.com or githubusercontent.com is followed; anything else raises RuntimeError.
    """
    req = urlrequest.Request(url, headers={
        'Authorization': f'Bearer {token}', 'Accept': 'application/octet-stream', 'User-Agent': agent})
    try:
        return urlrequest.build_opener(_NoRedirect).open(req, timeout=60)
    except urlerror.HTTPError as exc:
        if exc.code not in (301, 302, 303, 307, 308):
            raise http_error(exc) from exc
        where = exc.headers.get('Location') or ''
        host = (urlparse.urlparse(where).hostname or '').lower()
        is_github_host = (host == 'github.com' or host.endswith('.github.com')
                          or host.endswith('.githubusercontent.com'))
        if urlparse.urlparse(where).scheme != 'https' or not is_github_host:
            raise RuntimeError(f'the release asset redirected somewhere unexpected: {where[:80]}') from exc
        return urlrequest.urlopen(where, timeout=signed_timeout)


class GitHub:
    """A minimal GitHub REST client for one repository.

    Parameters
    ----------
    repo : str
        ``owner/name``.
    token : str
        A token with Issues and Contents access.
    """

    api = 'https://api.github.com'
    uploads = 'https://uploads.github.com'

    def __init__(self, repo: str, token: str):
        self.repo = repo
        self.token = token

    def _call(self, method: str, url: str, body=None, headers: dict | None = None, timeout: float = 30,
              raw: bool = False):
        """Make one API request and return the parsed JSON, the raw bytes with `raw`, or None for an empty body.

        A dict or list `body` is sent as JSON.

        Raises
        ------
        GitHubError
            'auth' for 401, 403 and 404, 'http' for other HTTP errors, 'offline' when GitHub cannot be reached.
        """
        h = {'Authorization': f'Bearer {self.token}', 'Accept': 'application/vnd.github+json',
             'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'QuDeS-reports', **(headers or {})}
        data = body
        if isinstance(body, (dict, list)):
            data = json.dumps(body).encode()
            h['Content-Type'] = 'application/json'
        req = urlrequest.Request(url, data=data, method=method, headers=h)
        try:
            with urlrequest.urlopen(req, timeout=timeout) as res:
                payload = res.read()
                return payload if raw else (json.loads(payload) if payload else None)
        except urlerror.HTTPError as exc:
            detail = exc.read().decode('utf-8', 'replace')[:300]
            if exc.code in (401, 403, 404):
                raise GitHubError('auth', f'GitHub refused ({exc.code}): check the token and that it can use {self.repo}. {detail}') from exc
            raise GitHubError('http', f'GitHub error {exc.code}: {detail}') from exc
        except (urlerror.URLError, OSError, TimeoutError) as exc:
            raise GitHubError('offline', f'Cannot reach GitHub: {exc}') from exc

    def check(self) -> None:
        """Check that the token can read the repository. Raises GitHubError."""
        self._call('GET', f'{self.api}/repos/{self.repo}')

    def is_private(self) -> bool:
        """Whether the repository is private (only its members can see its Issues and release files)."""
        info = self._call('GET', f'{self.api}/repos/{self.repo}') or {}
        return info.get('private') is True

    def find_release(self) -> dict | None:
        """Return the ``user-reports`` release, or None when it does not exist or the token cannot see it."""
        try:
            return self._call('GET', f'{self.api}/repos/{self.repo}/releases/tags/{RELEASE_TAG}')
        except GitHubError as exc:
            if exc.kind != 'auth':
                raise
        return None

    def ensure_release(self) -> dict:
        """Return the ``user-reports`` release, creating it when it does not exist."""
        release = self.find_release()
        if release is not None:
            return release
        return self._call('POST', f'{self.api}/repos/{self.repo}/releases', {
            'tag_name': RELEASE_TAG, 'name': 'User report attachments', 'prerelease': True,
            'body': 'Files attached to bug reports and feature requests (see the Issues). Do not delete.'})

    def assets(self, release: dict) -> list[dict]:
        """List the assets of a release (the first 100)."""
        return self._call('GET', f"{self.api}/repos/{self.repo}/releases/{release['id']}/assets?per_page=100") or []

    def upload(self, release: dict, name: str, path: Path) -> None:
        """Upload a file as a release asset.

        A 422 answer means a half-uploaded asset of the same name from an earlier attempt exists. It is deleted and
        the upload tried once more.
        """
        url = f"{self.uploads}/repos/{self.repo}/releases/{release['id']}/assets?name={urlparse.quote(name)}"

        def post():
            with open(path, 'rb') as f:
                self._call('POST', url, f, {'Content-Type': 'application/octet-stream',
                                            'Content-Length': str(path.stat().st_size)}, timeout=1800)

        try:
            post()
        except GitHubError as exc:
            if exc.kind != 'http' or '422' not in str(exc):
                raise
            for asset in self.assets(release):
                if asset['name'] == name:
                    self._call('DELETE', f"{self.api}/repos/{self.repo}/releases/assets/{asset['id']}")
            post()

    def create_issue(self, title: str, body: str, labels: list[str]) -> dict:
        """Open an Issue and return GitHub's answer."""
        return self._call('POST', f'{self.api}/repos/{self.repo}/issues',
                          {'title': title, 'body': body, 'labels': labels})

    def download_asset(self, asset: dict, dest: Path) -> None:
        """Download a release asset to `dest`."""
        res = open_asset(f"{self.api}/repos/{self.repo}/releases/assets/{asset['id']}", self.token, 'QuDeS-reports',
                         1800, lambda exc: GitHubError('http', f'GitHub error {exc.code}'))
        with res, open(dest, 'wb') as f:
            shutil.copyfileobj(res, f, _COPY_CHUNK_BYTES)


def settings() -> tuple[str | None, str | None]:
    """Return ``(repo, token)`` for syncing. Either may be None.

    The token comes from ``$QUDES_REPORT_TOKEN``, else the credential store (:func:`saved_token`), else
    ``gh auth token`` when site.json opts in (``use_gh``).
    """
    try:
        conf = site_config.load().get('reports') or {}
    except ValueError:
        conf = {}
    repo = conf.get('repo') if isinstance(conf, dict) else None
    if not (repo and is_repo(repo)):
        repo = DEFAULT_REPO
    token = os.environ.get('QUDES_REPORT_TOKEN') or saved_token()
    # GitHub's CLI login is broad (every repository of the account): used only when the user opts in, and only for
    # a repository they named.
    use_gh = isinstance(conf, dict) and conf.get('use_gh') is True
    if not token and repo and use_gh and shutil.which('gh'):
        try:
            token = _gh_token()
        except (OSError, subprocess.SubprocessError):
            token = None
    return (str(repo) if repo else None), (token or None)


TOKEN_KEY = 'reports:github_token'


def _token_file() -> Path:
    """The plain-text token file of older versions, taken into the credential store when found."""
    return app_paths.settings_dir() / 'report_token'


def saved_token() -> str | None:
    """Return the reports' token from the credential store, first moving a plain report_token file into it.

    When the store cannot be written (DPAPI refused, say), the file is left where it is and still used.
    """
    from backend.services.assistant import secrets_store
    path = _token_file()
    if path.is_file():
        try:
            value = path.read_text(encoding='utf-8').strip()
        except OSError:
            value = ''
        try:
            if value:
                secrets_store.put(TOKEN_KEY, value)
            path.unlink()
        except OSError:
            return value or secrets_store.get(TOKEN_KEY)
    return secrets_store.get(TOKEN_KEY)


def save_token(value: str | None) -> None:
    """Store the reports' token encrypted (or remove it with None or ''), and delete any plain report_token file."""
    from backend.services.assistant import secrets_store
    secrets_store.put(TOKEN_KEY, (value or '').strip() or None)
    _token_file().unlink(missing_ok=True)


# GitHub CLI's token and when it was asked for. settings() runs on polled requests (the Reports dialog, updates), so
# the answer is reused for GH_TTL_S seconds.
_GH: dict = {}
GH_TTL_S = 60.0


def _gh_token() -> str | None:
    """Return the GitHub CLI's token, cached for ``GH_TTL_S`` seconds."""
    hit = _GH.get('v')
    if hit and time.monotonic() - hit[0] < GH_TTL_S:
        return hit[1]
    proc = subprocess.run(['gh', 'auth', 'token'], capture_output=True, text=True, timeout=15,
                          creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0))
    token = proc.stdout.strip() or None
    _GH['v'] = (time.monotonic(), token)
    return token


def github() -> GitHub | None:
    """Return a GitHub client for the configured repository, or None when the repo or token is missing."""
    repo, token = settings()
    if repo and token:
        return GitHub(repo, token)
    return None


def attachments_repo(issues_repo: str | None) -> str | None:
    """The repository attachments go to: site.json's ``reports.attachments_repo``, else the Issues' repository.

    Files are uploaded only when that repository is private (see :func:`plan`).
    """
    try:
        conf = site_config.load().get('reports') or {}
    except ValueError:
        conf = {}
    other = conf.get('attachments_repo') if isinstance(conf, dict) else None
    return str(other) if other and is_repo(other) else issues_repo


def sync_status() -> dict:
    """Return ``{'configured', 'repo', 'reason'}``, where `reason` says what is missing for syncing."""
    repo, token = settings()
    if not repo:
        reason = 'No repository set: reports stay on this computer until site.json (config/site.json, or user_data/settings/site.json in an installed copy) names one ({"reports": {"repo": "owner/name"}}).'
    elif not token:
        reason = ('No GitHub token: save one with `python -m backend.services.reports set-token` (Issues + Contents '
                  'access to the repository only).')
    else:
        reason = None
    return {'configured': reason is None, 'repo': repo, 'reason': reason}


# --- syncing --------------------------------------------------------------------------------------------------

_sync_lock = threading.Lock()


def _staged_files(rec: dict) -> list[tuple[str, int, int]]:
    """The files of a report's upload: ``(name in the zip, bytes, modified ns)``, report.md first.

    report.json stays on this computer: it holds the original local paths and the sync's bookkeeping.
    """
    base = _report_dir(rec['id'])
    out = []
    files_dir = base / 'files'
    paths = [(base / 'report.md', 'report.md')]
    if files_dir.exists():
        paths += [(f, 'files/' + f.relative_to(files_dir).as_posix()) for f in sorted(files_dir.rglob('*'))
                  if f.is_file() and not _is_link(f)]
    for path, name in paths:
        info = path.stat()
        out.append((name, info.st_size, info.st_mtime_ns))
    return out


def _issue_body(rec: dict, attach_repo: str | None, upload: bool, files: list, truncated: bool) -> str:
    """The Issue's text exactly as it is sent: the report, and where its attachments are (or that they stay here)."""
    body = _markdown(rec, truncated)
    attached = [f for f in files if f[0] != 'report.md']
    if not (attached or truncated):
        return body
    size = _human(sum(f[1] for f in files))
    if upload:
        body += (f"\n\n## Attachments\n\n{len(attached)} file(s), {size}, zipped as `{rec['id']}-attachments.zip` "
                 f"in the release `{RELEASE_TAG}` of the private repository {attach_repo}. Fetch them with "
                 f"`python -m backend.services.reports fetch {rec['id']}`. A zip over 1.9 GB is split in parts "
                 f"`.001`, `.002` and so on; fetch joins them, or join them by hand with "
                 f"`cat {rec['id']}-attachments.zip.* > attachments.zip`.")
    else:
        if truncated:
            body = body.replace('*(the description continues in the attached report.md)*',
                                '*(the description continues in report.md on the reporter\'s computer)*')
        body += (f"\n\n## Attachments\n\n{len(attached)} file(s) and the full report ({size}) were not uploaded, "
                 f"because {attach_repo} is not private. They stay on the reporter's computer (report `{rec['id']}`).")
    return body


def plan(rec: dict) -> dict:
    """What sending a report would do, as the preview shows it and the approval binds.

    Asks GitHub whether the repositories are private. Attachments (and the full report.md of a description too long
    for an Issue) are uploaded only to a private repository; otherwise they stay on this computer and the Issue says
    so.

    Returns
    -------
    dict
        ``{'issues_repo', 'issues_private', 'attachments_repo', 'upload', 'title', 'body', 'files', 'bytes',
        'redactions', 'fingerprint'}``, where `files` lists ``[name, bytes]`` of the upload.

    Raises
    ------
    GitHubError
        When GitHub cannot be asked (offline, no access).
    ReportError
        When no repository or token is set.
    """
    status = sync_status()
    gh = github() if status['configured'] else None
    if gh is None:
        raise ReportError(status['reason'] or 'Reports are not set up to be sent.')
    attach_repo = attachments_repo(gh.repo)
    attach_gh = gh if attach_repo == gh.repo else GitHub(attach_repo, gh.token)
    truncated = len(rec['description']) > BODY_LIMIT
    files = _staged_files(rec)
    has_upload = len(files) > 1 or truncated
    issues_private = gh.is_private()
    upload = has_upload and (issues_private if attach_gh is gh else attach_gh.is_private())
    body = _issue_body(rec, attach_repo, upload, files, truncated)
    title = _title(rec)
    sent_files = files if upload else []
    digest = hashlib.sha256(json.dumps({
        'issues_repo': gh.repo, 'attachments_repo': attach_repo, 'upload': upload, 'title': title, 'body': body,
        'files': sent_files}, sort_keys=True).encode('utf-8')).hexdigest()
    return {'issues_repo': gh.repo, 'issues_private': issues_private, 'attachments_repo': attach_repo,
            'upload': upload, 'title': title, 'body': body, 'files': [[f[0], f[1]] for f in sent_files],
            'bytes': sum(f[1] for f in sent_files), 'redactions': rec.get('redactions') or {}, 'fingerprint': digest,
            '_clients': (gh, attach_gh)}


def preview(report_id: str, max_files: int = 2000) -> dict:
    """The review of a report before it is sent: :func:`plan`, or why it cannot be sent yet.

    Returns
    -------
    dict
        The plan with ``'ready': True`` (its file list cut at `max_files`, ``'more_files'`` counting the rest), or
        ``{'ready': False, 'reason', 'status'}``.
    """
    rec = _read(report_id)
    if rec['status'] == 'preparing':
        return {'ready': False, 'status': rec['status'], 'reason': 'The files are still being copied.'}
    if rec['status'] in ('synced', 'failed'):
        return {'ready': False, 'status': rec['status'],
                'reason': rec['sync'].get('last_error') or f"This report is {rec['status']}."}
    try:
        result = plan(rec)
    except (ReportError, GitHubError) as exc:
        return {'ready': False, 'status': rec['status'], 'reason': str(exc)}
    result.pop('_clients')
    files = result['files']
    result.update(ready=True, status=rec['status'], files=files[:max_files], more_files=max(0, len(files) - max_files))
    return result


class ReportChanged(ReportError):
    """The report or where it goes changed after the user saw it. The message is shown to the user."""


def send(report_id: str, fingerprint: str) -> dict:
    """Approve the report as previewed and send it in the background.

    Raises
    ------
    ReportError
        When it cannot be sent now (not set up, offline, still copying).
    ReportChanged
        When the preview the user approved (`fingerprint`) is no longer what would be sent.
    """
    rec = _read(report_id)
    if rec['status'] not in ('review', 'pending'):
        raise ReportError(f"This report is {rec['status']}; there is nothing to send.")
    try:
        p = plan(rec)
    except GitHubError as exc:
        raise ReportError(str(exc)) from exc
    if p['fingerprint'] != fingerprint:
        raise ReportChanged('The report or where it goes changed since the preview: look at it again before sending.')
    rec['approval'] = {'fingerprint': fingerprint, 'at': time.strftime('%Y-%m-%d %H:%M:%S'),
                       'issues_repo': p['issues_repo'], 'attachments_repo': p['attachments_repo'],
                       'upload': p['upload']}
    rec['status'] = 'pending'
    rec['sync']['last_error'] = None
    _write(rec)
    threading.Thread(target=sync_pending, daemon=True, name=f'report-send-{report_id}').start()
    return summary(rec)


def delete(report_id: str) -> None:
    """Remove a report's local folder (its copies too). An Issue already opened on GitHub stays there.

    Raises
    ------
    ReportError
        While its files are being copied or it is being sent.
    """
    folder = _report_dir(report_id)
    if not folder.is_dir():
        raise ReportError('No such report.')
    with _preparing_lock:
        if report_id in _preparing:
            raise ReportError('Its files are still being copied; try again in a moment.')
    if not _sync_lock.acquire(blocking=False):
        raise ReportError('Reports are being sent right now; try again in a moment.')
    try:
        shutil.rmtree(folder)
    finally:
        _sync_lock.release()


def _build_parts(rec: dict, out_dir: Path) -> list[Path]:
    """Zip report.md and files/, splitting the zip into parts of at most ``PART_BYTES``.

    Returns
    -------
    list of Path
        ``[<id>-attachments.zip]``, or the parts ``<id>-attachments.zip.001``, ``.002`` and so on.
    """
    out_dir.mkdir(exist_ok=True)
    base = _report_dir(rec['id'])
    zpath = out_dir / f"{rec['id']}-attachments.zip"
    with zipfile.ZipFile(zpath, 'w', zipfile.ZIP_DEFLATED, compresslevel=1) as z:
        z.write(base / 'report.md', 'report.md')
        files_dir = base / 'files'
        attached = sorted(files_dir.rglob('*')) if files_dir.exists() else []
        for f in attached:
            if f.is_file() and not _is_link(f):
                z.write(f, 'files/' + f.relative_to(files_dir).as_posix())
    if zpath.stat().st_size <= PART_BYTES:
        return [zpath]
    parts = []
    with open(zpath, 'rb') as src:
        n = 1
        while True:
            part = out_dir / f'{zpath.name}.{n:03d}'
            written = 0
            with open(part, 'wb') as dst:
                while written < PART_BYTES:
                    chunk = src.read(min(_COPY_CHUNK_BYTES, PART_BYTES - written))
                    if not chunk:
                        break
                    dst.write(chunk)
                    written += len(chunk)
            if written == 0:
                part.unlink()
                break
            parts.append(part)
            n += 1
    zpath.unlink()
    return parts


def sync_one(rec: dict, gh: GitHub | None = None) -> dict:
    """Send an approved report: upload its attachments that are not there yet, then open its Issue.

    What is sent is worked out again (:func:`plan`) and must match what the user approved. When the destination, its
    privacy or the files changed since (a site.json edit, a repository made public, a staged file changed), nothing is
    sent and the report goes back to review. Progress is saved after each step, so an interrupted sync resumes.

    Parameters
    ----------
    gh : GitHub, optional
        Not used; the clients come from :func:`plan`. Kept for callers that pass one.

    Raises
    ------
    GitHubError
        When a request fails.
    """
    s = rec['sync']
    if not s.get('issue_number'):
        try:
            p = plan(rec)
        except ReportError as exc:  # no longer set up: as if offline, the report waits
            raise GitHubError('auth', str(exc)) from exc
        if p['fingerprint'] != (rec.get('approval') or {}).get('fingerprint'):
            rec['status'] = 'review'
            s['last_error'] = ('The report or where it goes changed since you approved it (repository, its privacy or '
                               'the files): review it and send it again.')
            rec.pop('approval', None)
            _write(rec)
            return rec
        issues_gh, attach_gh = p['_clients']
        base = _report_dir(rec['id'])
        if p['upload']:
            release = attach_gh.ensure_release()
            parts = _build_parts(rec, base / '_upload')
            try:
                for part in parts:
                    if part.name not in s['assets']:
                        attach_gh.upload(release, part.name, part)
                        s['assets'].append(part.name)
                        _write(rec)
            finally:
                shutil.rmtree(base / '_upload', ignore_errors=True)
        issue = issues_gh.create_issue(p['title'], p['body'], ['user-report', KINDS[rec['kind']][1]])
        s['issue_number'] = issue['number']
        s['issue_url'] = issue['html_url']
        _write(rec)
    rec['status'] = 'synced'
    s['last_error'] = None
    _write(rec)
    return rec


def sync_pending(wait: bool = True) -> dict:
    """Try to sync every unsynced report, oldest first.

    It stops at the first connection or access problem, which every other report would meet too.

    Parameters
    ----------
    wait : bool
        False for the Sync now button: when a sync is already running, say so at once (``'running': True``) instead
        of waiting for it.

    Returns
    -------
    dict
        ``{'synced': n, 'pending': n, 'error': str or None}``.
    """
    status = sync_status()
    if not _sync_lock.acquire(blocking=wait):
        pending = sum(1 for r in list_reports() if r['status'] in ('pending', 'preparing'))
        return {'synced': 0, 'pending': pending, 'error': None, 'running': True}
    try:
        return _sync_pending_locked(status)
    finally:
        _sync_lock.release()


def _sync_pending_locked(status: dict) -> dict:
    """Do the work of :func:`sync_pending` while holding the sync lock."""
    recs = []
    for folder in sorted(reports_dir().iterdir()):
        try:
            rec = _load(folder / 'report.json')
        except (OSError, ValueError):
            continue
        if rec.get('status') == 'pending' and not rec.get('approval') and not rec['sync'].get('issue_number'):
            # Queued before reports needed the user's approval: it waits for a review now, like a new one.
            rec['status'] = 'review'
            _write(rec)
        elif rec.get('status') == 'pending':
            recs.append(rec)
        elif rec.get('status') == 'preparing' and rec.get('id'):
            _start_prepare(rec['id'])  # a no-op while its copy is running
    gh = github() if status['configured'] else None
    synced, error = 0, None
    if recs and gh is None:
        error = status['reason']
        for rec in recs:  # the queue shows why a report has not been sent
            rec['sync']['last_error'] = error
            _write(rec)
    for rec in recs if gh else []:
        rec['sync']['attempts'] += 1
        try:
            if sync_one(rec, gh)['status'] == 'synced':
                synced += 1
        except GitHubError as exc:
            rec['sync']['last_error'] = str(exc)
            _write(rec)
            error = str(exc)
            if exc.kind in ('offline', 'auth'):
                break
        except Exception as exc:  # a disk or zip problem affects this report only
            rec['sync']['last_error'] = f'{type(exc).__name__}: {exc}'
            _write(rec)
            error = rec['sync']['last_error']
    pending = sum(1 for r in list_reports() if r['status'] in ('pending', 'preparing'))
    return {'synced': synced, 'pending': pending, 'error': error}


_started = False


def start_background() -> None:
    """Retry unsynced reports now and every ``RETRY_SECONDS`` while the app runs.

    Does nothing when QUDES_NO_REPORT_SYNC is set or the thread already runs.
    """
    global _started
    if _started or os.environ.get('QUDES_NO_REPORT_SYNC'):
        return
    _started = True

    def loop():
        """Sync forever, ignoring errors, which stay recorded on the reports."""
        while True:
            try:
                sync_pending()
            except Exception:
                pass
            time.sleep(RETRY_SECONDS)

    threading.Thread(target=loop, daemon=True, name='report-sync').start()


# --- developer side ---------------------------------------------------------------------------------------------

def fetch(report_id: str, dest: str | Path | None = None) -> Path:
    """Download a report's attachment parts from GitHub, join them and unzip them into `dest`.

    Parameters
    ----------
    report_id : str
        The report's id.
    dest : str or Path, optional
        The folder to unzip into, ``./report-<id>`` by default.

    Returns
    -------
    Path
        The folder.

    Raises
    ------
    ReportError
        When syncing is not configured or the report has no attachments.
    """
    gh = github()
    if gh is not None and attachments_repo(gh.repo) != gh.repo:  # the files are in their own repository
        gh = GitHub(attachments_repo(gh.repo), gh.token)
    if gh is None:
        raise ReportError(sync_status()['reason'])
    out = Path(dest or f'report-{report_id}')
    out.mkdir(parents=True, exist_ok=True)
    release = gh.find_release()
    if release is None:
        raise ReportError(f'No attachments found for {report_id}.')
    parts = sorted((a for a in gh.assets(release) if a['name'].startswith(f'{report_id}-attachments.zip')),
                   key=lambda a: a['name'])
    if not parts:
        raise ReportError(f'No attachments found for {report_id}.')
    zpath = out / f'{report_id}-attachments.zip'
    with open(zpath, 'wb') as joined:
        for asset in parts:
            tmp_path = out / (asset['name'] + '.part')
            gh.download_asset(asset, tmp_path)
            with open(tmp_path, 'rb') as f:
                shutil.copyfileobj(f, joined, _COPY_CHUNK_BYTES)
            tmp_path.unlink()
    with zipfile.ZipFile(zpath) as z:
        z.extractall(out)
    zpath.unlink()
    return out


def _main(argv: list[str]) -> int:
    """The command line: fetch a report's files, or save or remove the reports' GitHub token."""
    if len(argv) >= 2 and argv[0] == 'fetch':
        print(fetch(argv[1], argv[2] if len(argv) > 2 else None))
        return 0
    if argv == ['set-token']:
        import getpass
        value = getpass.getpass('GitHub token for reports (not shown): ').strip()
        if not value:
            print('Nothing entered; the saved token is unchanged.')
            return 1
        save_token(value)
        print('Saved in the credential store.')
        return 0
    if argv == ['forget-token']:
        save_token(None)
        print('The saved token is removed.')
        return 0
    print('usage: python -m backend.services.reports fetch <report-id> [dest]\n'
          '       python -m backend.services.reports set-token\n'
          '       python -m backend.services.reports forget-token')
    return 2


if __name__ == '__main__':
    sys.exit(_main(sys.argv[1:]))
