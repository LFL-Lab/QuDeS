"""Stages the files the installed app needs (the project definition and the
web app's source - no environments, caches, tests or design files) into
dist/payload/app, with a VERSION file. Used by the Windows, macOS and Linux
builders (each passes its target: the DRC service's scripts differ per OS);
run from anywhere:

    uv run python packaging/build_payload.py [--target windows|macos|linux]
"""
from __future__ import annotations

import shutil
import sys
import time
import tomllib
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
DIST = ROOT / 'dist'
PAYLOAD = DIST / 'payload' / 'app'

TOP_FILES = ['pyproject.toml', 'uv.lock', 'LICENSE', 'NOTICE', 'THIRD_PARTY_NOTICES.md']  # LICENSE and NOTICE are also named by pyproject's license-files
# What the app runs from.
INCLUDE = ['LICENSES', 'backend', 'frontend', 'launcher', 'custom_components', 'design_templates',
           'tools/layout_env/pyproject.toml', 'tools/layout_env/uv.lock',
           'tools/layout_env/julia/Project.toml', 'tools/layout_env/julia/Manifest.toml',
           'tools/mesh_env/pyproject.toml', 'tools/mesh_env/uv.lock',  # the Mesh subtab's Meshwell / Gmsh environment
           # JosephsonCircuits.jl (Schematic tab)
           'tools/schematic_env/julia/Project.toml', 'tools/schematic_env/julia/Manifest.toml',
           'config/site.example.json',  # never config/site.json (site specific)
           'docs/install-linux-macos.md',  # the Linux and macOS install guide (README.txt of the tarball points to it)
           'packaging/wheels',  # wheels pyproject's [tool.uv.sources] installs from (numpy with OpenBLAS)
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
# Missing is fine for these: the Design tab's templates exist once one is saved, and the signature files once a
# release is signed.
OPTIONAL = {'design_templates', *_SIGNATURE}
SKIP_DIRS = {'node_modules', '__pycache__', '.claude', '.pytest_cache', 'dist', 'dist-demo', 'tests', 'e2e', 'test-results',
             'playwright-report', '.vite', 'coverage'}
SKIP_SUFFIXES = {'.pyc', '.log'}


def version() -> str:
    v = tomllib.loads((ROOT / 'pyproject.toml').read_text(encoding='utf-8'))['project']['version']
    return f"{v}+{time.strftime('%Y%m%d.%H%M')}"


def _ignore(_dir, names):
    keep = {'.claude'} if Path(_dir).name == 'assistant' else set()  # assistant/.claude: the skills, not tooling
    return [n for n in names if (n in SKIP_DIRS and n not in keep) or Path(n).suffix in SKIP_SUFFIXES]


def make_zip(path: Path) -> Path:
    """dist/payload/app.zip: the payload under app/ (forward slashes)."""
    import zipfile

    out = path.parent / 'app.zip'
    with zipfile.ZipFile(out, 'w', zipfile.ZIP_DEFLATED) as z:
        for f in sorted(path.rglob('*')):
            if f.is_file():
                z.write(f, 'app/' + f.relative_to(path).as_posix())
    return out


def host_target() -> str:
    return {'win32': 'windows', 'darwin': 'macos'}.get(sys.platform, 'linux')


def build(target: str | None = None) -> tuple[Path, str]:
    """The payload for `target` ('windows', 'macos', 'linux'; default: this computer's OS). Every prebuilt wheel goes
    along (uv.lock names them all)."""
    target = target or host_target()
    if target not in DRC_SCRIPTS:
        raise ValueError(f'unknown target {target!r}: windows, macos or linux')
    if PAYLOAD.exists():
        shutil.rmtree(PAYLOAD)
    PAYLOAD.mkdir(parents=True)
    for f in TOP_FILES:
        shutil.copy2(ROOT / f, PAYLOAD / f)
    for name in INCLUDE + DRC_SCRIPTS[target]:
        src = ROOT / name
        dst = PAYLOAD / name
        if not src.exists() and name in OPTIONAL:
            continue
        if src.is_dir():
            shutil.copytree(src, dst, ignore=_ignore)
        else:
            dst.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(src, dst)
    # The icons must exist (make_icons.py writes them).
    if not (PAYLOAD / 'launcher' / 'icons' / 'qudes.ico').is_file():
        sys.exit('launcher/icons is missing - run launcher/make_icons.py first.')
    ver = version()
    (PAYLOAD / 'VERSION').write_text(ver + '\n', encoding='utf-8')
    return PAYLOAD, ver


if __name__ == '__main__':
    import argparse

    ap = argparse.ArgumentParser(description='Stage the app payload into dist/payload/app.')
    ap.add_argument('--target', choices=sorted(DRC_SCRIPTS), default=None, help='default: this computer\'s OS')
    path, ver = build(ap.parse_args().target)
    make_zip(path)
    n = sum(1 for p in path.rglob('*') if p.is_file())
    size = sum(p.stat().st_size for p in path.rglob('*') if p.is_file())
    print(f'payload {ver}: {n} files, {size / 1e6:.1f} MB in {path}')
