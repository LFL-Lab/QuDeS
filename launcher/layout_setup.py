"""Sets up the optional tools on a machine: the environment for gdswell / gdsfactory (tools/layout_env), the mesh
environment for the Simulate page's Mesh subtab (tools/mesh_env: Meshwell, Gmsh) and Julia + DeviceLayout.jl
(tools/julia, tools/layout_env/julia), plus the JosephsonCircuits.jl project for the Schematic tab
(tools/schematic_env/julia). All Python 3.13, like the app.

    python launcher/layout_setup.py [--root <app folder>] [--uv <path to uv>]

Stdlib only, so the installers can run it with the app's Python 3.13 before the app's own environment exists. Every step is
skipped when it is already done (stamps next to what it made), failures are reported but never fatal - Qiskit
Metal designs, the Metal tool in the Design tab and the Ansys builds work without any of this - and the exit code
is 0 when everything is set up and 1 when anything could not be set up (so an installer can say so). Without uv the
same pinned versions are installed with pip.

Julia is downloaded from julialang.org, pinned to one release and verified against its published SHA-256 before
anything is unpacked. DeviceLayout and FileIO come from the committed tools/layout_env/julia/Manifest.toml, so every
machine gets the same versions.
"""
from __future__ import annotations

import argparse
import hashlib
import os
import platform
import shutil
import subprocess
import sys
import tarfile
import tempfile
import urllib.request
import zipfile
from pathlib import Path
from typing import Callable

ROOT = Path(__file__).resolve().parents[1]
JULIA_VERSION = '1.10.10'
_BASE = 'https://julialang-s3.julialang.org/bin'
# (system, machine) -> (url, sha256 of the archive, archive kind).
# Checksums: julialang-s3/bin/checksums/julia-1.10.10.sha256
JULIA_BUILDS = {
    ('Windows', 'AMD64'): (f'{_BASE}/winnt/x64/1.10/julia-{JULIA_VERSION}-win64.zip',
                           '035c084d69046722a0b2ceda31e00065f7512380ffd0f03b33ef4429eec92a7c', 'zip'),
    ('Darwin', 'arm64'): (f'{_BASE}/mac/aarch64/1.10/julia-{JULIA_VERSION}-macaarch64.tar.gz',
                          '52d3f82c50d9402e42298b52edc3d36e0f73e59f81fc8609d22fa094fbad18be', 'tar'),
    ('Darwin', 'x86_64'): (f'{_BASE}/mac/x64/1.10/julia-{JULIA_VERSION}-mac64.tar.gz',
                           '942b0d4accc9704861c7781558829b1d521df21226ad97bd01e1e43b1518d3e6', 'tar'),
    ('Linux', 'x86_64'): (f'{_BASE}/linux/x64/1.10/julia-{JULIA_VERSION}-linux-x86_64.tar.gz',
                          '6a78a03a71c7ab792e8673dc5cedb918e037f081ceb58b50971dfb7c64c5bf81', 'tar'),
    ('Linux', 'arm64'): (f'{_BASE}/linux/aarch64/1.10/julia-{JULIA_VERSION}-linux-aarch64.tar.gz',
                         'a4b157ed68da10471ea86acc05a0ab61c1a6931ee592a9b236be227d72da50ff', 'tar'),
}

Log = Callable[[str], None]


class SetupError(RuntimeError):
    pass


def build_for(system: str, machine: str) -> tuple[str, str, str] | None:
    m = machine.lower()
    if system == 'Windows':
        key = 'AMD64'
    elif m in ('arm64', 'aarch64'):
        key = 'arm64'
    elif m in ('x86_64', 'amd64'):
        key = 'x86_64'
    else:
        key = machine
    return JULIA_BUILDS.get((system, key))


def julia_exe(root: Path) -> Path:
    return root / 'tools' / 'julia' / 'bin' / ('julia.exe' if sys.platform == 'win32' else 'julia')


def file_hash(path: Path) -> str:
    try:
        return hashlib.sha256(path.read_bytes()).hexdigest()[:16]
    except OSError:
        return ''


def download(url: str, dest: Path, sha256: str, log: Log) -> None:
    """Streams `url` to `dest` and checks the SHA-256; a mismatch deletes the file and raises."""
    digest = hashlib.sha256()
    with urllib.request.urlopen(url, timeout=60) as resp, open(dest, 'wb') as out:
        total = int(resp.headers.get('Content-Length') or 0)
        got, next_report = 0, 10
        while chunk := resp.read(1 << 20):
            out.write(chunk)
            digest.update(chunk)
            got += len(chunk)
            if total and got * 100 // total >= next_report:
                log(f'  {got * 100 // total}% of {total >> 20} MB')
                next_report += 10
    if digest.hexdigest() != sha256:
        dest.unlink(missing_ok=True)
        raise SetupError(f'The download of {url} is corrupt (SHA-256 {digest.hexdigest()[:12]}..., expected {sha256[:12]}...).')


def extract(archive: Path, kind: str, dest: Path) -> None:
    """Unpacks a Julia archive (one top-level folder, julia-<version>) so that `dest` holds bin/, lib/, share/."""
    with tempfile.TemporaryDirectory(prefix='julia_unpack_', dir=dest.parent) as tmp:
        if kind == 'zip':
            with zipfile.ZipFile(archive) as z:
                z.extractall(tmp)
        else:
            with tarfile.open(archive) as t:
                t.extractall(tmp, filter='data')  # the archive was verified against a pinned SHA-256
        inner = [p for p in Path(tmp).iterdir() if p.is_dir()]
        if len(inner) != 1:
            raise SetupError('Unexpected layout in the Julia archive.')
        if dest.exists():
            shutil.rmtree(dest)
        shutil.move(str(inner[0]), str(dest))


def install_julia(root: Path, log: Log) -> bool:
    """True if Julia was installed by this call, False if it was already there."""
    exe = julia_exe(root)
    if exe.is_file():
        return False
    build = build_for(platform.system(), platform.machine())
    if build is None:
        raise SetupError(f'No Julia {JULIA_VERSION} download is known for {platform.system()} {platform.machine()}; '
                         'install Julia 1.10+ yourself and set QUDES_JULIA to it.')
    url, sha256, kind = build
    dest = root / 'tools' / 'julia'
    dest.parent.mkdir(parents=True, exist_ok=True)
    log(f'Downloading Julia {JULIA_VERSION} (about 180 MB) ...')
    archive = dest.parent / f'julia-{JULIA_VERSION}.download'
    try:
        download(url, archive, sha256, log)
        log('Unpacking Julia ...')
        extract(archive, kind, dest)
    finally:
        archive.unlink(missing_ok=True)
    if not exe.is_file():
        raise SetupError(f'Julia was unpacked but {exe} is missing.')
    return True


def run(cmd: list[str], cwd: Path, log: Log, what: str) -> None:
    log(f'{what} ...')
    env = dict(os.environ, VIRTUAL_ENV='')
    proc = subprocess.run([str(c) for c in cmd], cwd=str(cwd), env=env, stdin=subprocess.DEVNULL,
                          stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, encoding='utf-8', errors='replace')
    if proc.returncode != 0:
        tail = '\n'.join(proc.stdout.strip().splitlines()[-8:])
        raise SetupError(f'{what} failed (exit {proc.returncode}):\n{tail}')


def _uv_sync(root: Path, project: Path, uv: str, what: str, log: Log) -> bool:
    """uv sync of a Python project of the app, once per uv.lock."""
    if not (project / 'pyproject.toml').is_file():
        return False
    stamp = project / '.venv' / '.lock-hash'
    want = file_hash(project / 'uv.lock')
    if stamp.is_file() and stamp.read_text().strip() == want:
        return False
    run([uv, 'sync', '--frozen', '--project', project], root, log, what)
    stamp.write_text(want)
    return True


def _venv_python(project: Path) -> Path:
    """Return the interpreter of the project's .venv."""
    if sys.platform == 'win32':
        return project / '.venv' / 'Scripts' / 'python.exe'
    return project / '.venv' / 'bin' / 'python'


def pip_env(root: Path, project: Path, requirements: str, python: str, what: str, log: Log) -> bool:
    """Make the project's .venv with `python` and pip, once per requirements file, for a machine without uv.

    The requirements file (requirements/<name>.txt, exported from the project's uv.lock by
    packaging/export_requirements.py) pins the same versions uv would install. pip runs from `root` because the file
    names the app's local numpy wheels by paths relative to it.
    """
    req = root / 'requirements' / requirements
    if not req.is_file():
        return False
    stamp = project / '.venv' / '.requirements-hash'
    want = file_hash(req)
    if stamp.is_file() and stamp.read_text().strip() == want:
        return False
    if not _venv_python(project).is_file():
        run([python, '-m', 'venv', project / '.venv'], root, log, f'{what}: making the environment')
    # The file is the whole locked set, installed as it is (--no-deps) like uv does; a few pinned packages declare an
    # older Python or a narrower range than the lock settles on.
    run([_venv_python(project), '-m', 'pip', 'install', '--no-deps', '--ignore-requires-python', '-r', req], root, log,
        f'{what} (pip)')
    stamp.write_text(want)
    return True


def setup_python_env(root: Path, uv: str, log: Log) -> bool:
    """uv sync of tools/layout_env (gdswell, gdsfactory and qpdk)."""
    return _uv_sync(root, root / 'tools' / 'layout_env', uv,
                    'Setting up the gdswell / gdsfactory environment (uv sync)', log)


def setup_mesh_env(root: Path, uv: str, log: Log) -> bool:
    """uv sync of tools/mesh_env (Meshwell, Gmsh, meshio): the Mesh subtab makes the initial mesh with it."""
    return _uv_sync(root, root / 'tools' / 'mesh_env', uv, 'Setting up the mesh environment (Meshwell / Gmsh, uv sync)',
                    log)


def _instantiate(root: Path, project: Path, what: str, log: Log) -> bool:
    """Pkg.instantiate + precompile of a Julia project from its committed Manifest, once per Manifest."""
    if not (project / 'Manifest.toml').is_file():
        return False
    stamp = project / '.manifest-hash'
    want = file_hash(project / 'Manifest.toml')
    if stamp.is_file() and stamp.read_text().strip() == want:
        return False
    run([julia_exe(root), f'--project={project}', '-e', 'using Pkg; Pkg.instantiate(); Pkg.precompile()'], root, log,
        f'Installing {what} (Julia packages, a few minutes the first time)')
    stamp.write_text(want)
    return True


def setup_julia_project(root: Path, log: Log) -> bool:
    """Pkg.instantiate of tools/layout_env/julia (DeviceLayout.jl, FileIO) from the committed Manifest."""
    return _instantiate(root, root / 'tools' / 'layout_env' / 'julia', 'DeviceLayout.jl', log)


def setup_josephson_project(root: Path, log: Log) -> bool:
    """Pkg.instantiate of tools/schematic_env/julia (JosephsonCircuits.jl, JSON3) for the Schematic tab."""
    return _instantiate(root, root / 'tools' / 'schematic_env' / 'julia', 'JosephsonCircuits.jl', log)


def find_uv() -> str | None:
    on_path = shutil.which('uv')
    if on_path:
        return on_path
    home = Path.home()
    candidates = (home / '.local' / 'bin' / 'uv.exe', home / '.local' / 'bin' / 'uv',
                  home / '.cargo' / 'bin' / 'uv.exe', home / '.cargo' / 'bin' / 'uv')
    for candidate in candidates:
        if candidate.is_file():
            return str(candidate)
    return None


def ensure_all(root: Path = ROOT, uv: str | None = None, log: Log = print) -> list[str]:
    """Runs every step that is not already done; returns what went wrong (empty = all fine)."""
    problems: list[str] = []
    uv = uv or find_uv()
    steps: list[tuple[str, Callable[[], object]]] = []
    if uv:
        steps.append(('gdswell / gdsfactory environment', lambda: setup_python_env(root, uv, log)))
        steps.append(('mesh environment', lambda: setup_mesh_env(root, uv, log)))
    else:
        # No uv (a conda or pip install): the same pinned versions with pip, in a venv of the Python running this.
        python = os.environ.get('QUDES_APP_PYTHON') or sys.executable
        steps.append(('gdswell / gdsfactory environment',
                      lambda: pip_env(root, root / 'tools' / 'layout_env', 'layout.txt', python,
                                      'Setting up the gdswell / gdsfactory environment', log)))
        steps.append(('mesh environment',
                      lambda: pip_env(root, root / 'tools' / 'mesh_env', 'mesh.txt', python,
                                      'Setting up the mesh environment (Meshwell / Gmsh)', log)))
    steps.append(('Julia', lambda: install_julia(root, log)))
    steps.append(('DeviceLayout.jl', lambda: setup_julia_project(root, log)))
    steps.append(('JosephsonCircuits.jl', lambda: setup_josephson_project(root, log)))
    julia_ok = True
    for name, step in steps:
        if name in ('DeviceLayout.jl', 'JosephsonCircuits.jl') and not julia_ok:
            continue
        try:
            step()
        except (SetupError, OSError) as exc:
            problems.append(f'{name}: {exc}')
            log(f'Could not set up {name}: {exc}')
            if name == 'Julia':
                julia_ok = False
    return problems


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description='Set up the optional design, mesh and schematic tools (Python environments and Julia) for QuDeS.')
    ap.add_argument('--root', type=Path, default=ROOT)
    ap.add_argument('--uv', default=None)
    args = ap.parse_args(argv)
    problems = ensure_all(args.root.resolve(), args.uv)
    for p in problems:
        print(f'WARNING: {p}', file=sys.stderr)
    if problems:
        print('The Design tab\'s gdswell / gdsfactory / DeviceLayout.jl tools, the Mesh subtab or the Schematic tab\'s '
              'JosephsonCircuits engine may be unavailable; Qiskit Metal and the Ansys builds are unaffected. Run this again later to retry.', file=sys.stderr)
    return 1 if problems else 0


if __name__ == '__main__':
    sys.exit(main())
