"""Check the locked Python packages of the app's three environments against the known-vulnerability databases.

Every package version in ``uv.lock``, ``tools/layout_env/uv.lock`` and ``tools/mesh_env/uv.lock`` is checked with
pip-audit (the PyPI and OSV advisory databases), for every platform the locks cover, not only this computer's. Run it
from the repository root::

    uv run --no-project python packaging/audit_dependencies.py

It needs internet access and uv; pip-audit is fetched by ``uvx``. The exit code is 0 when no advisory matches, 1 when
one does (each is listed with the version that fixes it) and 2 when the check itself failed. The Security checks
workflow (.github/workflows/security.yml) runs it on every pull request and once a week. To fix a match, upgrade the
package in its lock (``uv lock --upgrade-package NAME``, ``--project tools/...`` for the tool environments), export the
requirements files again (packaging/export_requirements.py) and run the tests.

Git dependencies (Quantum Metal, pyEPR, SQuADDS) and the local numpy wheels have no PyPI version to look up and are
left out; so are Julia packages and the libraries inside wheels, which packaging/audit_bundled.py checks.
"""
from __future__ import annotations

import re
import subprocess
import sys
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
PIP_AUDIT = 'pip-audit==2.10.1'

# (name shown, uv project folder relative to ROOT)
LOCKS = (
    ('app', '.'),
    ('layout environment', 'tools/layout_env'),
    ('mesh environment', 'tools/mesh_env'),
)

_PINNED = re.compile(r'^([A-Za-z0-9][A-Za-z0-9._-]*)==([^\s;]+)')


def pinned_versions(project: str) -> list[str]:
    """Return ``name==version`` for every package in the lock of `project` that comes from an index.

    The markers are dropped, so the packages of every platform are checked. A package locked twice (a different
    build for one platform, such as torch's CPU wheel for Linux) is listed once, with its local version label removed.
    """
    cmd = ['uv', 'export', '--frozen', '--no-hashes', '--no-emit-project', '--format', 'requirements-txt',
           '--no-header', '--project', str(ROOT / project)]
    text = subprocess.run(cmd, cwd=ROOT, check=True, capture_output=True, text=True, encoding='utf-8').stdout
    seen: dict[str, str] = {}
    for line in text.splitlines():
        match = _PINNED.match(line.strip())
        if match:
            name, version = match.group(1).lower(), match.group(2).split('+')[0]
            seen.setdefault(name, f'{name}=={version}')
    return sorted(seen.values())


def audit(label: str, project: str) -> int:
    """Run pip-audit on the locked versions of `project` and return its exit code (0 clean, 1 matches)."""
    lines = pinned_versions(project)
    print(f'\n{label} ({project}/uv.lock): {len(lines)} packages', flush=True)
    with tempfile.TemporaryDirectory() as tmp:
        reqs = Path(tmp) / 'requirements.txt'
        reqs.write_text('\n'.join(lines) + '\n', encoding='utf-8')
        cmd = ['uvx', '--from', PIP_AUDIT, 'pip-audit', '--no-deps', '--disable-pip', '--progress-spinner', 'off',
               '--cache-dir', str(Path(tmp) / 'cache'), '--desc', 'off', '-r', str(reqs)]
        return subprocess.run(cmd, cwd=ROOT).returncode


def main() -> int:
    """Audit every lock; return 0 when all are clean, 1 when any has a match, 2 when a check could not run."""
    worst = 0
    for label, project in LOCKS:
        try:
            code = audit(label, project)
        except (OSError, subprocess.CalledProcessError) as exc:
            print(f'Could not check {label}: {exc}', file=sys.stderr)
            code = 2
        worst = max(worst, 2 if code not in (0, 1) else code)
    print('\nNo known vulnerabilities.' if worst == 0 else '\nSee the advisories above.')
    return worst


if __name__ == '__main__':
    sys.exit(main())
