"""How big an installer is, and what makes it big.

    uv run python packaging/size_report.py <folder | .zip | .tar.gz | .exe | .dmg> [...] [--json out.json]

For a payload folder, an installed app folder or an archive it adds up the files under the app folder by part: the
tutorial media, the tutorial search model, the bundled numpy wheels, the rest of the web app, the backend, the tools
(the pinned agent and layout environments), and everything else. A setup program or disk image is reported by its
size only. The report is Markdown on stdout (and in $GITHUB_STEP_SUMMARY when set), and JSON with --json. It measures
and never fails: the release workflow runs it on every package so a change in size shows up release to release.
"""
from __future__ import annotations

import json
import os
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from scan_payload import _members  # noqa: E402  # pylint: disable=import-error  (packaging/ is on the path above)

# Each part by the folders it is in: the media and the search model are in frontend/dist in a package (the built web
# app), and in frontend/public in a source folder and in older packages.
PARTS = [
    ('tutorial media', ('frontend/dist/tutorials/media/', 'frontend/public/tutorials/media/')),
    ('tutorial search model', ('frontend/dist/tutorials/search-model/', 'frontend/public/tutorials/search-model/')),
    ('numpy wheels', ('packaging/wheels/',)),
    ('web app (rest)', ('frontend/',)),
    ('backend', ('backend/',)),
    ('tools', ('tools/',)),
]
OTHER = 'everything else'


def app_relative(name: str) -> str:
    """The path below the app folder: archives wrap it (QuDeS-linux-<v>/app/..., QuDeS.app/Contents/Resources/app/...)."""
    parts = name.split('/')
    return '/'.join(parts[parts.index('app') + 1:]) if 'app' in parts[:-1] else name


def part_of(rel: str) -> str:
    return next((label for label, prefixes in PARTS if rel.startswith(prefixes)), OTHER)


def measure(path: Path) -> dict:
    path = Path(path)
    out = {'path': str(path), 'bytes': path.stat().st_size if path.is_file() else None}
    if path.is_file() and path.suffix.lower() in ('.exe', '.dmg'):
        return out
    parts = {label: {'files': 0, 'bytes': 0} for label, _ in PARTS}
    parts[OTHER] = {'files': 0, 'bytes': 0}
    for name, read in _members(path):
        p = parts[part_of(app_relative(name))]
        p['files'] += 1
        p['bytes'] += len(read())
    out['parts'] = parts
    out['unpacked_bytes'] = sum(p['bytes'] for p in parts.values())
    out['files'] = sum(p['files'] for p in parts.values())
    if out['bytes'] is None:
        out['bytes'] = out['unpacked_bytes']
    return out


def mb(n: int | None) -> str:
    return '-' if n is None else f'{n / 1e6:.1f} MB'


def markdown(results: list[dict]) -> str:
    lines = ['### Package sizes', '']
    for r in results:
        lines.append(f'**{Path(r["path"]).name}**: {mb(r["bytes"])}'
                     + (f', {mb(r["unpacked_bytes"])} unpacked in {r["files"]} files' if 'parts' in r else ''))
        if 'parts' in r:
            lines += ['', '| Part | Files | Unpacked |', '|---|---:|---:|']
            for label, p in r['parts'].items():
                lines.append(f'| {label} | {p["files"]} | {mb(p["bytes"])} |')
        lines.append('')
    return '\n'.join(lines) + '\n'


def main(argv: list[str]) -> int:
    paths, out = [], None
    args = iter(argv)
    for a in args:
        if a == '--json':
            out = next(args, None)
        else:
            paths.append(a)
    if not paths:
        print(__doc__, file=sys.stderr)
        return 2
    results = [measure(Path(p)) for p in paths]
    md = markdown(results)
    sys.stdout.write(md)
    if os.environ.get('GITHUB_STEP_SUMMARY'):
        with open(os.environ['GITHUB_STEP_SUMMARY'], 'a', encoding='utf-8') as f:
            f.write(md + '\n')
    if out:
        Path(out).write_text(json.dumps(results, indent=1), encoding='utf-8')
    return 0


if __name__ == '__main__':
    sys.exit(main(sys.argv[1:]))
