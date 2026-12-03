"""Scans what an installer actually ships for files and text that must never be in it.

    uv run python packaging/scan_payload.py <folder | .zip | .tar.gz> [...]   -> exit 0 clean, 1 findings, 2 usage

It reads a staged payload folder, an installed app folder, or a built archive member by member, and reports:

- files that hold local or secret data by their name: config/site.json, user_data/, rule decks (.qdeck, drc_vault/),
  private keys and certificates, SSH keys, .env, the credential store, a report token, git metadata, AEDT projects;
- text with a credential in it: the token shapes and private key blocks of backend/services/redact.py;
- Git LFS pointer files where the file itself belongs (the tutorial media need a checkout with LFS).

The release workflow runs it on every payload and archive before anything is uploaded.
"""
from __future__ import annotations

import re
import sys
import tarfile
import zipfile
from collections.abc import Iterator
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
from backend.services import redact  # noqa: E402  # pylint: disable=import-error  (found through ROOT above)

FORBIDDEN = [
    (re.compile(r'(^|/)config/site\.json$'), 'site settings of one computer'),
    (re.compile(r'(^|/)user_data(/|$)'), 'user data'),
    (re.compile(r'(^|/)drc_vault(/|$)|\.qdeck$'), 'a DRC rule deck'),
    (re.compile(r'\.(pem|key|pfx|p12|keystore|jks|ppk)$', re.I), 'a private key or certificate store'),
    (re.compile(r'(^|/)id_(rsa|dsa|ecdsa|ed25519)(\.pub)?$'), 'an SSH key'),
    (re.compile(r'(^|/)\.env(\.[^/]*)?$'), 'an environment file'),
    (re.compile(r'(^|/)secrets\.json$|(^|/)report_token$'), 'saved credentials'),
    (re.compile(r'(^|/)\.git(/|$)'), 'git metadata'),
    (re.compile(r'\.aedt$|\.aedtresults(/|$)', re.I), 'an AEDT project'),
]
MAX_TEXT_BYTES = 5 * 1024 * 1024
_LFS_POINTER = b'version https://git-lfs.github.com/spec/'
_PATTERNS = [*redact._SHAPES, redact._PRIVATE_KEY]


def _members(path: Path) -> Iterator[tuple[str, callable]]:
    """(posix name, read()) for every file in a folder or archive."""
    if path.is_dir():
        for f in sorted(p for p in path.rglob('*') if p.is_file()):
            yield f.relative_to(path).as_posix(), f.read_bytes
    elif path.suffix == '.zip':
        z = zipfile.ZipFile(path)
        for info in z.infolist():
            if not info.is_dir():
                yield info.filename, (lambda i=info: z.read(i))
    elif path.name.endswith(('.tar.gz', '.tgz', '.tar')):
        t = tarfile.open(path)
        for m in t.getmembers():
            if m.isfile():
                yield m.name, (lambda m=m: t.extractfile(m).read())
    else:
        raise ValueError(f'{path}: not a folder, .zip or .tar.gz')


def scan(path: Path) -> list[str]:
    """The findings in one folder or archive, as ``<name>: <why>`` lines."""
    found = []
    for name, read in _members(Path(path)):
        for pattern, why in FORBIDDEN:
            if pattern.search(name):
                found.append(f'{name}: {why}')
                break
        data = read()
        if data.startswith(_LFS_POINTER):
            found.append(f'{name}: a Git LFS pointer, not the file (check the repository out with LFS)')
            continue
        if len(data) > MAX_TEXT_BYTES or b'\0' in data[:8192]:
            continue  # binary or too large to be a text file with a pasted credential
        try:
            text = data.decode('utf-8')
        except UnicodeDecodeError:
            continue
        for pattern in _PATTERNS:
            m = pattern.search(text)
            if m:
                line = text.count('\n', 0, m.start()) + 1
                found.append(f'{name}:{line}: text shaped like a credential')
                break
    return found


def main(argv: list[str]) -> int:
    if not argv:
        print(__doc__, file=sys.stderr)
        return 2
    bad = 0
    for arg in argv:
        findings = scan(Path(arg))
        for f in findings:
            print(f'{arg}: {f}')
        bad += len(findings)
        print(f'{arg}: {"clean" if not findings else f"{len(findings)} finding(s)"}', file=sys.stderr)
    return 1 if bad else 0


if __name__ == '__main__':
    sys.exit(main(sys.argv[1:]))
