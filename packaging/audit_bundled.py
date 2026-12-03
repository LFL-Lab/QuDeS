"""Check what audit_dependencies.py cannot see against the OSV advisory database: the Julia packages of the optional
Julia tooling and the prebuilt wheels in packaging/wheels with the native libraries inside them.

Run it from the repository root::

    uv run --no-project python packaging/audit_bundled.py

It needs internet access (https://api.osv.dev) and Python 3.11 or newer, nothing else. What it checks:

* every package with a version in each tracked ``Manifest.toml`` (the Julia environments under tools/), in OSV's
  Julia ecosystem (the advisories of JuliaLang/SecurityAdvisories.jl, which also cover the binary ``_jll`` packages),
  and the Julia release the manifest was resolved with, against the Julia repository;
* every tracked wheel in packaging/wheels by its own name and version (PyPI ecosystem), and each native library the
  wheel bundles (``*.libs/``, ``.dylibs/``) by the upstream project and version listed in ``BUNDLED`` below.

A bundled library that ``BUNDLED`` does not list, or whose embedded version string disagrees with it, stops the check
(exit 2), so a rebuilt wheel cannot slip through unchecked: update ``BUNDLED`` together with packaging/wheels/README.md.
The exit code is 0 when no advisory matches, 1 when one does (each is listed) and 2 when the check itself failed. The
Security checks workflow (.github/workflows/security.yml) runs it once a week and when started by hand. A GIT query
finds only advisories that list the release tag, so a release that OSV has not indexed yet reads as clean.
"""
from __future__ import annotations

import json
import re
import subprocess
import sys
import time
import tomllib
import urllib.error
import urllib.request
import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
OSV = 'https://api.osv.dev/v1'
JULIA_REPO = 'https://github.com/JuliaLang/julia'

# Native libraries bundled inside the wheels: file name prefix -> (project shown, OSV GIT repository, version). The
# version is the upstream release the wheels were built with (packaging/wheels/README.md).
BUNDLED = {
    'libscipy_openblas': ('OpenBLAS', 'https://github.com/OpenMathLib/OpenBLAS', '0.3.34'),
}
# An embedded version string, where the library carries one in plain text (the Linux build of OpenBLAS does)
_EMBEDDED = {'libscipy_openblas': re.compile(rb'OpenBLAS (\d+\.\d+\.\d+)')}
_LIB_DIR = re.compile(r'^[^/]+\.libs/|/\.dylibs/')
_WHEEL = re.compile(r'^([A-Za-z0-9_.]+)-([0-9][^-]*)-')


class CheckError(Exception):
    """The check could not be completed (network, a file it cannot read, a library it does not know)."""


def _post(path: str, body: dict) -> dict:
    """POST `body` to the OSV API and return the JSON answer; three tries, since a slow answer is not a finding."""
    data = json.dumps(body).encode()
    for attempt in range(3):
        try:
            req = urllib.request.Request(f'{OSV}/{path}', data=data, headers={'Content-Type': 'application/json'})
            with urllib.request.urlopen(req, timeout=60) as resp:
                return json.load(resp)
        except (urllib.error.URLError, TimeoutError, json.JSONDecodeError) as exc:
            if attempt == 2:
                raise CheckError(f'OSV API ({path}): {exc}') from exc
            time.sleep(5 * (attempt + 1))
    raise AssertionError('unreachable')


def _git(label: str, repo: str, version: str) -> list[tuple[str, dict]]:
    """Queries for the release tag of `version` in a GIT repository. OSV matches the repository URL case-sensitively
    and its advisories spell it either way (github.com/julialang/julia, github.com/OpenMathLib/OpenBLAS), so both
    spellings are asked for."""
    return [(label, {'package': {'name': url, 'ecosystem': 'GIT'}, 'version': f'v{version}'})
            for url in dict.fromkeys((repo, repo.lower()))]


def tracked(pattern: str) -> list[Path]:
    """The files git tracks under ROOT that match the pathspec `pattern` (build outputs are not tracked)."""
    out = subprocess.run(['git', 'ls-files', '-z', '--', pattern], cwd=ROOT, check=True, capture_output=True).stdout
    return [ROOT / p for p in out.decode('utf-8').split('\0') if p]


def julia_queries(manifest: Path) -> list[tuple[str, dict]]:
    """(label, OSV query) for every versioned package in a Julia manifest and for the Julia release it names.

    The binary standard libraries (LibCURL_jll, MbedTLS_jll, ...) carry the version Julia ships and are checked like
    any package; the other standard libraries have no version in a manifest and only the Julia query covers them.
    """
    data = tomllib.loads(manifest.read_text(encoding='utf-8'))
    deps = data.get('deps', {})  # manifest_format 2.0
    if not deps and 'manifest_format' not in data:
        deps = {k: v for k, v in data.items() if isinstance(v, list)}  # format 1.0: entries at the top level
    queries = []
    for name, entries in sorted(deps.items()):
        for entry in entries:
            if 'version' in entry:
                queries.append((f'{name} {entry["version"]}',
                                {'package': {'name': name, 'ecosystem': 'Julia'}, 'version': entry['version']}))
    if 'julia_version' in data:
        queries += _git(f'Julia {data["julia_version"]}', JULIA_REPO, data['julia_version'])
    return queries


def wheel_queries(wheel: Path) -> list[tuple[str, dict]]:
    """(label, OSV query) for a wheel's own package and for every native library it bundles."""
    match = _WHEEL.match(wheel.name)
    if not match:
        raise CheckError(f'{wheel.name}: not a wheel file name')
    name, version = match.group(1).replace('_', '-').lower(), match.group(2)
    queries = [(f'{name} {version}', {'package': {'name': name, 'ecosystem': 'PyPI'}, 'version': version})]
    with zipfile.ZipFile(wheel) as zf:
        for member in zf.namelist():
            if not _LIB_DIR.search(member) or member.endswith('/'):
                continue
            base = member.rsplit('/', 1)[-1]
            prefix = next((p for p in BUNDLED if base.startswith(p)), None)
            if prefix is None:
                raise CheckError(f'{wheel.name}: bundled library {base} is not in BUNDLED (packaging/audit_bundled.py)')
            project, repo, lib_version = BUNDLED[prefix]
            pattern = _EMBEDDED.get(prefix)
            found = pattern.search(zf.read(member)) if pattern else None
            if found and found.group(1).decode() != lib_version:
                raise CheckError(f'{wheel.name}: {base} says {project} {found.group(1).decode()}, BUNDLED says '
                                 f'{lib_version}')
            queries += _git(f'{project} {lib_version} ({base})', repo, lib_version)
    return queries


def audit(label: str, queries: list[tuple[str, dict]]) -> int:
    """Ask OSV about every query of one source and print the matches; 0 when none match, 1 when some do."""
    print(f'\n{label}: {len(dict.fromkeys(what for what, _ in queries))} to check', flush=True)
    matches: dict[str, set[str]] = {}
    for start in range(0, len(queries), 500):  # querybatch takes up to 1000 queries
        chunk = queries[start:start + 500]
        results = _post('querybatch', {'queries': [q for _, q in chunk]}).get('results', [])
        if len(results) != len(chunk):
            raise CheckError(f'OSV answered {len(results)} of {len(chunk)} queries')
        for (what, _), result in zip(chunk, results):
            ids = {v['id'] for v in result.get('vulns', [])}
            if ids:
                matches.setdefault(what, set()).update(ids)
    for what, found_ids in matches.items():
        ids = sorted(found_ids)
        more = f' and {len(ids) - 8} more' if len(ids) > 8 else ''
        print(f'  {what}: {len(ids)} advisories: {", ".join(ids[:8])}{more}')
    found = 1 if matches else 0
    print('  No known vulnerabilities found' if not found else '  (details: https://osv.dev/vulnerability/<id>)')
    return found


def main() -> int:
    """Audit the Julia manifests and the wheels; 0 when all are clean, 1 when any has a match, 2 when a check failed."""
    try:
        sources = [(f'Julia environment ({m.relative_to(ROOT).as_posix()})', julia_queries(m))
                   for m in tracked('*Manifest.toml')]
        sources += [(f'wheel ({w.relative_to(ROOT).as_posix()})', wheel_queries(w))
                    for w in tracked('packaging/wheels/*.whl')]
        if not sources:
            raise CheckError('no Manifest.toml or wheel found: run it from a git checkout')
        worst = max(audit(label, queries) for label, queries in sources)
    except (CheckError, OSError, subprocess.CalledProcessError, tomllib.TOMLDecodeError, zipfile.BadZipFile) as exc:
        print(f'Could not complete the check: {exc}', file=sys.stderr)
        return 2
    print('\nNo known vulnerabilities.' if worst == 0 else '\nSee the advisories above.')
    return worst


if __name__ == '__main__':
    sys.exit(main())
