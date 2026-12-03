"""Stages the files the installed app needs (the project definition, the
backend and the built web app - no environments, caches, tests or design
files) into dist/payload/app, with a VERSION file and FILES.sha256. Used by the
Windows, macOS and Linux builders (each passes its target: the DRC service's
scripts differ per OS); run from anywhere:

    uv run python packaging/build_payload.py [--target windows|macos|linux] [--release]

Only files git tracks are staged, from the lists below (the reviewed file list): an untracked file in a shipped folder
(a local design, a deck, a token) never reaches an installer. FILES.sha256 lists the SHA-256 of every staged file;
dist/payload-<target>-files.sha256 is a copy for the release page.

The web app is built into the payload's frontend/dist (``npm ci``, then ``vite build``), so building a payload needs
Node.js and npm, and an installed app does not: it serves that build with backend/web_server.py. Of the web app's
source only the Knowledge docs are staged, which the assistant searches (backend/services/assistant/knowledge.py).

The tutorials' pictures and clips and the tutorial search model are not in the payload: they go into the tutorial pack,
dist/QuDeS-tutorials-<version>.zip, an optional download the app installs into tools/tutorials
(backend/services/tutorial_pack.py). The payload keeps the getting-started tutorial's media (KEEP_MEDIA) and
frontend/dist/tutorials/pack.json, which names the pack and its SHA-256. The pack is stored, not compressed (the media
are compressed already), with fixed dates and a sorted order, so every platform's build makes the same file.

A release build (``--release``, or QUDES_RELEASE=1 for the platform builders) also refuses to build when a shipped
tracked file has uncommitted changes, stamps the version with the commit's time instead of the clock (so the same
commit gives the same payload), and requires the DRC code to be signed by the release key for this version
(packaging/drc_verify.py). Its payload carries packaging/release.json, which makes the DRC setup refuse unsigned code
instead of asking (``DRC_RELEASE_MARKER``).
"""
from __future__ import annotations

import hashlib
import json
import os
import shutil
import subprocess
import sys
import time
import tomllib
import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
DIST = ROOT / 'dist'
PAYLOAD = DIST / 'payload' / 'app'

TOP_FILES = ['pyproject.toml', 'uv.lock', 'LICENSE', 'NOTICE', 'THIRD_PARTY_NOTICES.md']  # LICENSE and NOTICE are also named by pyproject's license-files
# What the app runs from.
INCLUDE = ['LICENSES', 'backend', 'launcher', 'custom_components', 'design_templates',
           # the web app is built into frontend/dist (build_web_app); the assistant searches the Knowledge docs
           'frontend/src/knowledge/content',
           'tools/layout_env/pyproject.toml', 'tools/layout_env/uv.lock',
           'tools/layout_env/julia/Project.toml', 'tools/layout_env/julia/Manifest.toml',
           'tools/mesh_env/pyproject.toml', 'tools/mesh_env/uv.lock',  # the Mesh subtab's Meshwell / Gmsh environment
           # JosephsonCircuits.jl (Schematic tab)
           'tools/schematic_env/julia/Project.toml', 'tools/schematic_env/julia/Manifest.toml',
           'config/site.example.json',  # never config/site.json (site specific)
           'docs/install-linux-macos.md',  # the Linux and macOS install guide (README.txt of the tarball points to it)
           'packaging/wheels',  # wheels pyproject's [tool.uv.sources] installs from (numpy with OpenBLAS)
           # the pinned uv the setups install when it is missing, checked against its SHA-256
           'packaging/uv-pin.txt', 'packaging/uv-bootstrap.sh',
           # the Assistant panel: Claude Code's instructions, skills and subagents, and the pinned Claude Code package
           # (installed by the setup with npm ci, like the web app)
           'assistant', 'tools/claude_code/package.json', 'tools/claude_code/package-lock.json',
           *(f'tools/agents/{a}/{f}' for a in ('codex', 'gemini', 'grok', 'copilot') for f in ('package.json', 'package-lock.json'))]
# The DRC service's setup, per OS: Start DRC service in the Design tab runs it when a rule deck is copied into
# user_data/drc_vault (services/drc_service_ctl.py).
# Every OS ships every signed file (packaging/drc_verify.py SIGNED_FILES: the manifest covers the Windows and the POSIX
# scripts, and an install checks them all), and the signed manifest, its signature and the release's public key once a
# release is signed (packaging/sign_drc.py).
_SIGNED = ['packaging/drc_service_install.py', 'packaging/drc_verify.py', 'packaging/windows/drc-service-install.ps1',
           'packaging/windows/drc-service-uninstall.ps1', 'packaging/windows/drc-edit.ps1']
_SIGNATURE = ['packaging/drc_manifest.json', 'packaging/drc_manifest.sig', 'packaging/drc_signing_key.pub']
_POSIX_DRC = _SIGNED + _SIGNATURE
DRC_SCRIPTS = {
    'windows': _SIGNED + _SIGNATURE + ['packaging/windows/drc-service-setup.ps1', 'packaging/windows/drc-unlock.ps1'],
    'linux': _POSIX_DRC + [f'packaging/linux/{n}' for n in ('drc-common.sh', 'drc-service-setup.sh', 'drc-service-install.sh',
                                                            'drc-service-uninstall.sh', 'drc-unlock.sh', 'drc-edit.sh')],
    'macos': _POSIX_DRC + [f'packaging/macos/{n}' for n in ('drc-common.sh', 'drc-service-setup.sh', 'drc-service-install.sh',
                                                            'drc-service-uninstall.sh', 'drc-unlock.sh', 'drc-edit.sh')],
}
# Linux: the installer, the uninstaller and the menu entry stay in the app folder too (a repair, an uninstall, and
# install.sh writes the menu entry from the copy there)
DRC_SCRIPTS['linux'] += ['packaging/linux/install.sh', 'packaging/linux/uninstall.sh', 'packaging/linux/qudes.desktop']
# Where the web app's build goes in the payload (build_web_app).
WEB_BUILD = 'frontend/dist'
# The tutorial pack (make_tutorial_pack): these folders of the build's tutorials/ go into it, and of the media only the
# getting-started tutorials' stay in the payload.
PACK_PARTS = ('media', 'search-model')
KEEP_MEDIA = ('app-tour',)
PACK_DATE = (2020, 1, 1, 0, 0, 0)
# Missing is fine for these: the Design tab's templates exist once one is saved, and the signature files once a
# release is signed.
OPTIONAL = {'design_templates', *_SIGNATURE}
SKIP_DIRS = {'node_modules', '__pycache__', '.claude', '.pytest_cache', 'dist', 'dist-demo', 'tests', 'e2e', 'test-results',
             'playwright-report', '.vite', 'coverage'}
SKIP_SUFFIXES = {'.pyc', '.log'}
# A release payload carries this file; the DRC setup then installs only signed code (no UNSIGNED override).
DRC_RELEASE_MARKER = 'packaging/release.json'
FILE_LIST = 'FILES.sha256'


class BuildError(RuntimeError):
    """The payload cannot be built as asked; the message says why."""


def _git(*args: str) -> str:
    return subprocess.run(['git', *args], cwd=ROOT, capture_output=True, text=True, check=True).stdout


def tracked_files() -> set[str]:
    """The files git tracks in this checkout (posix paths relative to the repository)."""
    try:
        out = _git('ls-files', '-z')
    except (OSError, subprocess.CalledProcessError) as exc:
        raise BuildError(f'the payload is built from the files git tracks, and git cannot list them: {exc}') from exc
    return {p for p in out.split('\0') if p}


def _skipped(rel: str) -> bool:
    """Whether a tracked file is left out anyway: tests, caches and the other SKIP_DIRS, logs and bytecode."""
    parts = rel.split('/')
    for i, part in enumerate(parts[:-1]):
        if part in SKIP_DIRS and not (part == '.claude' and i > 0 and parts[i - 1] == 'assistant'):
            return True  # assistant/.claude holds the skills, not tooling
    return Path(rel).suffix in SKIP_SUFFIXES


# Each wheel in packaging/wheels installs on one platform (pyproject's [tool.uv.sources]), and `uv sync --frozen` reads
# only the wheel it installs: a payload carries only its own target's.
WHEEL_TAGS = {'windows': ('-win_',), 'linux': ('-manylinux', '-linux_'), 'macos': ('-macosx_',)}


def _other_platform_wheel(rel: str, target: str) -> bool:
    return (rel.startswith('packaging/wheels/') and rel.endswith('.whl')
            and not any(tag in rel.rsplit('/', 1)[-1] for tag in WHEEL_TAGS[target]))


def select(target: str, tracked: set[str]) -> list[str]:
    """The reviewed file list: every tracked file named by TOP_FILES, INCLUDE and the target's DRC_SCRIPTS (a folder
    stands for the tracked files under it), minus what _skipped leaves out and the wheels of other platforms."""
    if target not in DRC_SCRIPTS:
        raise ValueError(f'unknown target {target!r}: windows, macos or linux')
    chosen: set[str] = set()
    for name in TOP_FILES + INCLUDE + DRC_SCRIPTS[target]:
        under = {p for p in tracked if p.startswith(name + '/')}
        if name in tracked:
            chosen.add(name)
        elif under:
            chosen.update(p for p in under if not _skipped(p) and not _other_platform_wheel(p, target))
        elif name not in OPTIONAL:
            raise BuildError(f'{name} is not tracked by git: commit it, or take it off the list in build_payload.py')
    return sorted(chosen)


def uncommitted(files: list[str]) -> list[str]:
    """The files of `files` whose working copy differs from the commit (staged or not)."""
    out = _git('status', '--porcelain', '--untracked-files=no', '-z', '--', *files) if files else ''
    return sorted({entry[3:] for entry in out.split('\0') if len(entry) > 3})


def version(release: bool = False) -> str:
    v = tomllib.loads((ROOT / 'pyproject.toml').read_text(encoding='utf-8'))['project']['version']
    if release:  # the commit's time (UTC): the same commit gives the same version
        stamp = time.strftime('%Y%m%d.%H%M', time.gmtime(int(_git('log', '-1', '--format=%ct').strip())))
        return f'{v}+{stamp}'
    return f"{v}+{time.strftime('%Y%m%d.%H%M')}"


def check_drc_signature(folder: Path) -> dict:
    """The DRC code in `folder` must be signed by the repository's release key for this version (packaging/drc_verify.py).

    Raises
    ------
    BuildError
        When it is not signed, changed since, or signed for another version.
    """
    sys.path.insert(0, str(ROOT / 'packaging'))
    try:
        import drc_verify as dv
    finally:
        sys.path.pop(0)
    key = dv.read_public_key(ROOT / dv.PUBLIC_KEY)
    result = dv.check(folder, key)
    want = tomllib.loads((ROOT / 'pyproject.toml').read_text(encoding='utf-8'))['project']['version']
    if not result['ok']:
        changed = ', '.join(result['changed'][:6])
        raise BuildError(f'the DRC code is not signed for this release: {result["why"]} ({changed}). '
                         'Run packaging/sign_drc.py sign with the release key and commit the manifest.')
    if result['version'] != want:
        raise BuildError(f'the DRC manifest is signed for {result["version"]}, not {want}: sign it again for this release.')
    return result


def file_list(folder: Path) -> str:
    """``<sha256>  <path>`` for every file under `folder`, sorted by path (the format of sha256sum)."""
    lines = []
    files = {p.relative_to(folder).as_posix(): p for p in folder.rglob('*') if p.is_file()}
    for rel in sorted(files):  # by the POSIX name: the same order on every platform
        if rel != FILE_LIST:
            lines.append(f'{hashlib.sha256(files[rel].read_bytes()).hexdigest()}  {rel}')
    return '\n'.join(lines) + '\n'


def make_zip(path: Path) -> Path:
    """dist/payload/app.zip: the payload under app/ (forward slashes)."""
    import zipfile

    out = path.parent / 'app.zip'
    with zipfile.ZipFile(out, 'w', zipfile.ZIP_DEFLATED) as z:
        for f in sorted(path.rglob('*')):
            if f.is_file():
                z.write(f, 'app/' + f.relative_to(path).as_posix())
    return out


def build_web_app(dest: Path) -> None:
    """Build the web app into `dest` with the locked packages: ``npm ci`` and ``vite build`` in frontend/.

    Raises
    ------
    BuildError
        When npm is not found or the build fails.
    """
    npm = shutil.which('npm')
    if not npm:
        raise BuildError('the payload carries the built web app, and building it needs Node.js and npm '
                         '(packaging/README.md says which version)')
    frontend = ROOT / 'frontend'
    try:
        subprocess.run([npm, 'ci', '--no-audit', '--no-fund'], cwd=frontend, check=True)
        subprocess.run([npm, 'run', 'build', '--', '--outDir', str(dest), '--emptyOutDir'], cwd=frontend, check=True)
    except (OSError, subprocess.CalledProcessError) as exc:
        raise BuildError(f'the web app did not build: {exc}') from exc
    shutil.rmtree(dest / '.vite', ignore_errors=True)  # the build manifest is for the bundle report, not the app
    if not (dest / 'index.html').is_file():
        raise BuildError(f'the web app build wrote no index.html into {dest}')


def tutorial_pack_name(ver: str) -> str:
    return f'QuDeS-tutorials-{ver}.zip'


def make_tutorial_pack(tutorials: Path, out: Path, ver: str, repository: str | None = None) -> dict:
    """Move the tutorial media and the search model of a web app build (`tutorials`, its tutorials/ folder) into the
    tutorial pack `out`, keep the KEEP_MEDIA media with a manifest of only them, and write tutorials/pack.json.

    `ver` is the app version the pack belongs to (the release tag is v<ver>), and `repository` ('owner/name') the
    GitHub repository whose release carries the pack, for the app's Download button; without it the app installs the
    pack from a file only.

    Returns
    -------
    dict
        What pack.json says: file, version, bytes, sha256, files, url.

    Raises
    ------
    BuildError
        When the build has no tutorial media (a checkout without its Git LFS files, say).
    """
    files = sorted((p for part in PACK_PARTS if (tutorials / part).is_dir() for p in (tutorials / part).rglob('*')
                    if p.is_file()), key=lambda p: p.relative_to(tutorials).as_posix())
    media = tutorials / 'media' / 'manifest.json'
    if not media.is_file():
        raise BuildError(f'{media} is missing: the web app build has no tutorial media')
    lfs = b'version https://git-lfs.github.com/spec/v1'
    if any(p.suffix in ('.webp', '.webm') and p.read_bytes()[:len(lfs)] == lfs for p in files):
        raise BuildError('the tutorial media are Git LFS pointers, not the files: run `git lfs pull` first')
    out.parent.mkdir(parents=True, exist_ok=True)
    with zipfile.ZipFile(out, 'w', zipfile.ZIP_STORED) as z:
        for p in files:
            info = zipfile.ZipInfo(p.relative_to(tutorials).as_posix(), date_time=PACK_DATE)
            info.external_attr = 0o644 << 16
            info.create_system = 3  # the same header on every OS
            z.writestr(info, p.read_bytes())
    manifest = json.loads(media.read_text(encoding='utf-8'))
    kept = {key: value for key, value in manifest.items() if key.split('/')[0] in KEEP_MEDIA}
    for part in PACK_PARTS:
        for p in sorted((tutorials / part).iterdir()) if (tutorials / part).is_dir() else []:
            if not (part == 'media' and p.name in KEEP_MEDIA):
                shutil.rmtree(p) if p.is_dir() else p.unlink()
    media.write_text(json.dumps(kept, sort_keys=True, separators=(',', ':')), encoding='utf-8')
    if (tutorials / 'search-model').is_dir() and not any((tutorials / 'search-model').iterdir()):
        (tutorials / 'search-model').rmdir()
    digest = hashlib.sha256(out.read_bytes()).hexdigest()
    url = f'https://github.com/{repository}/releases/download/v{ver}/{out.name}' if repository else None
    info = {'file': out.name, 'version': ver, 'bytes': out.stat().st_size, 'sha256': digest, 'files': len(files),
            'url': url}
    (tutorials / 'pack.json').write_text(json.dumps(info, indent=1) + '\n', encoding='utf-8')
    return info


def host_target() -> str:
    return {'win32': 'windows', 'darwin': 'macos'}.get(sys.platform, 'linux')


def build(target: str | None = None, release: bool | None = None) -> tuple[Path, str]:
    """The payload for `target` ('windows', 'macos', 'linux'; default: this computer's OS), with the target's own
    prebuilt wheels, and the tutorial pack next to it in dist/. `release` defaults to QUDES_RELEASE=1 in the
    environment."""
    target = target or host_target()
    if release is None:
        release = os.environ.get('QUDES_RELEASE') == '1'
    files = select(target, tracked_files())
    if release:
        dirty = uncommitted(files)
        if dirty:
            raise BuildError('a release is built from committed files only; these have changes: ' + ', '.join(dirty[:10]))
    if PAYLOAD.exists():
        shutil.rmtree(PAYLOAD)
    PAYLOAD.mkdir(parents=True)
    for rel in files:
        dst = PAYLOAD / rel
        dst.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(ROOT / rel, dst)
    # The icons must exist (make_icons.py writes them).
    if not (PAYLOAD / 'launcher' / 'icons' / 'qudes.ico').is_file():
        raise BuildError('launcher/icons is missing - run launcher/make_icons.py first.')
    build_web_app(PAYLOAD / WEB_BUILD)
    base = tomllib.loads((ROOT / 'pyproject.toml').read_text(encoding='utf-8'))['project']['version']
    pack = make_tutorial_pack(PAYLOAD / WEB_BUILD / 'tutorials', DIST / tutorial_pack_name(base), base,
                              os.environ.get('GITHUB_REPOSITORY'))
    # The release attaches one platform's pack; this line lets it check that every payload wants that same file.
    (DIST / f'tutorial-pack-{target}.sha256').write_text(f"{pack['sha256']}  {pack['file']}\n", encoding='utf-8')
    ver = version(release)
    (PAYLOAD / 'VERSION').write_text(ver + '\n', encoding='utf-8')
    if release:
        signed = check_drc_signature(PAYLOAD)
        (PAYLOAD / DRC_RELEASE_MARKER).parent.mkdir(parents=True, exist_ok=True)
        (PAYLOAD / DRC_RELEASE_MARKER).write_text(
            json.dumps({'version': ver, 'drc_key': signed['key']}, indent=1) + '\n', encoding='utf-8')
    listing = file_list(PAYLOAD)
    (PAYLOAD / FILE_LIST).write_text(listing, encoding='utf-8')
    (DIST / f'payload-{target}-files.sha256').write_text(listing, encoding='utf-8')
    return PAYLOAD, ver


if __name__ == '__main__':
    import argparse

    ap = argparse.ArgumentParser(description='Stage the app payload into dist/payload/app.')
    ap.add_argument('--target', choices=sorted(DRC_SCRIPTS), default=None, help='default: this computer\'s OS')
    ap.add_argument('--release', action='store_true', help='committed files only, signed DRC code, commit-time version')
    args = ap.parse_args()
    try:
        path, ver = build(args.target, release=True if args.release else None)
    except BuildError as exc:
        sys.exit(f'build_payload: {exc}')
    make_zip(path)
    n = sum(1 for p in path.rglob('*') if p.is_file())
    size = sum(p.stat().st_size for p in path.rglob('*') if p.is_file())
    print(f'payload {ver}: {n} files, {size / 1e6:.1f} MB in {path}')
