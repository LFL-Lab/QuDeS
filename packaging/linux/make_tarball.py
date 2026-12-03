"""Builds the Linux release, dist/QuDeS-linux-<version>.tar.gz, with the executable bits set, so it can be built on
any OS:

    uv run python packaging/linux/make_tarball.py [--release]

Inside, under QuDeS-linux-<version>/: install.sh and uninstall.sh (packaging/linux), README.txt, and app/ (the payload
of packaging/build_payload.py for Linux). The user unpacks it and runs ./install.sh, which copies app/ to
~/.local/share/QuDeS and sets up the environments there (uv sync, the design tools, Claude Code when Node.js is there).
"""
from __future__ import annotations

import io
import os
import sys
import tarfile
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from build_payload import DIST, build  # noqa: E402

HERE = Path(__file__).resolve().parent
README = """QuDeS for Linux ({version})

Install:   ./install.sh            (into ~/.local/share/QuDeS; --prefix DIR for another folder)
Start:     the app menu (QuDeS), or run: qudes
Remove:    ~/.local/share/QuDeS/packaging/linux/uninstall.sh

Needs uv (offered by install.sh) and git. Node.js 22 or newer is needed only for the Assistant panel. Everything the app downloads stays in its folder.
Requirements, the DRC service and Palace: app/docs/install-linux-macos.md.
"""
EXECUTABLE_SUFFIXES = ('.sh',)
EXECUTABLE_NAMES = {'drc_service_install.py'}


def _mode(rel: str, is_dir: bool) -> int:
    if is_dir:
        return 0o755
    name = rel.rsplit('/', 1)[-1]
    return 0o755 if name.endswith(EXECUTABLE_SUFFIXES) or name in EXECUTABLE_NAMES else 0o644


def make() -> Path:
    payload, version = build('linux')
    safe = version.replace('+', '.')
    top = f'QuDeS-linux-{safe}'
    out = DIST / f'{top}.tar.gz'

    def add_bytes(tar: tarfile.TarFile, arc: str, data: bytes, mode: int) -> None:
        info = tarfile.TarInfo(arc)
        info.size, info.mode, info.mtime = len(data), mode, int(payload.stat().st_mtime)
        info.type = tarfile.REGTYPE
        tar.addfile(info, io.BytesIO(data))

    with tarfile.open(out, 'w:gz') as tar:
        for name in ('install.sh', 'uninstall.sh'):
            add_bytes(tar, f'{top}/{name}', (HERE / name).read_bytes().replace(b'\r\n', b'\n'), 0o755)
        add_bytes(tar, f'{top}/README.txt', README.format(version=version).encode('utf-8'), 0o644)
        for f in sorted(payload.rglob('*')):
            rel = f.relative_to(payload).as_posix()
            arc = f'{top}/app/{rel}'
            if f.is_dir():
                info = tarfile.TarInfo(arc)
                info.type, info.mode, info.mtime = tarfile.DIRTYPE, 0o755, int(f.stat().st_mtime)
                tar.addfile(info)
                continue
            data = f.read_bytes()
            if f.suffix in ('.sh', '.py', '.desktop') and b'\r\n' in data:
                data = data.replace(b'\r\n', b'\n')  # a Windows checkout: scripts must run on Linux
            add_bytes(tar, arc, data, _mode(rel, False))
    return out


if __name__ == '__main__':
    from build_payload import BuildError

    if '--release' in sys.argv[1:]:  # committed files only, signed DRC code (packaging/build_payload.py)
        os.environ['QUDES_RELEASE'] = '1'
    try:
        p = make()
    except BuildError as exc:
        sys.exit(f'make_tarball: {exc}')
    print(f'Built {p} ({p.stat().st_size / 1e6:.1f} MB)')
