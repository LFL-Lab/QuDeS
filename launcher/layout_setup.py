"""Sets up the optional tools on a machine (TOOLS):

    layout-env    the environment for gdswell / gdsfactory (tools/layout_env), for the Design tab
    mesh-env      the mesh environment for the Simulate page's Mesh subtab (tools/mesh_env: Meshwell, Gmsh)
    devicelayout  Julia + DeviceLayout.jl (tools/julia, tools/layout_env/julia), for the Design tab
    josephson     Julia + JosephsonCircuits.jl (tools/schematic_env/julia), for the Schematic tab
    claude-code   Claude Code for the Assistant panel (tools/claude_code, npm ci; needs Node.js 22 or newer)

None of them is set up by a fresh install: the app offers each where it is first needed
(backend/services/optional_tools.py runs the same steps), and this script sets them up ahead of time, for a computer
that will be offline later:

    python launcher/layout_setup.py [--root <app folder>] [--uv <uv>] [--npm <npm>]   every tool
    python launcher/layout_setup.py --tool mesh-env [--tool ...]                      only these
    python launcher/layout_setup.py --update     only the tools already set up, brought to this version's pins
    python launcher/layout_setup.py --status     what is set up

The installers and the launcher run --update, so an upgrade keeps the tools that were there current.

Stdlib only, so the installers can run it with the app's Python 3.13 before the app's own environment exists. Every step is
skipped when it is already done (stamps next to what it made), and an interrupted step starts again where it can (the
Julia download continues where it stopped). Failures are reported but never fatal - Qiskit Metal designs, the Metal
tool in the Design tab and the Ansys builds work without any of this - and the exit code is 0 when everything asked
for is set up and 1 when anything could not be set up (so an installer can say so). Without uv the same pinned versions
are installed with pip.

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
import urllib.error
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


def _hash_into(digest, path: Path) -> None:
    with open(path, 'rb') as f:
        while block := f.read(1 << 20):
            digest.update(block)


def download(url: str, dest: Path, sha256: str, log: Log) -> None:
    """Streams `url` to `dest` and checks the SHA-256; a mismatch deletes the file and raises.

    A `dest` left by an interrupted download is continued with an HTTP range request; a server that sends the whole
    file instead starts it again.
    """
    digest = hashlib.sha256()
    have = dest.stat().st_size if dest.is_file() else 0
    request = urllib.request.Request(url, headers={'Range': f'bytes={have}-'} if have else {})
    try:
        resp = urllib.request.urlopen(request, timeout=60)
    except urllib.error.HTTPError as exc:
        if exc.code != 416 or not have:  # 416: nothing after `have`, the file is whole already
            raise
        resp = None
    if resp is None:
        _hash_into(digest, dest)
    else:
        with resp:
            resume = have > 0 and getattr(resp, 'status', 200) == 206
            if resume:
                _hash_into(digest, dest)
                log(f'  continuing the download after {have >> 20} MB')
            else:
                have = 0
            total = have + int(resp.headers.get('Content-Length') or 0)
            got, next_report = have, 10
            with open(dest, 'ab' if resume else 'wb') as out:
                while chunk := resp.read(1 << 20):
                    out.write(chunk)
                    digest.update(chunk)
                    got += len(chunk)
                    while total and got * 100 // total >= next_report:
                        log(f'  {next_report}% of {total >> 20} MB')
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
    download(url, archive, sha256, log)  # an interrupted download stays, and the next call continues it
    try:
        log('Unpacking Julia ...')
        extract(archive, kind, dest)
    finally:
        archive.unlink(missing_ok=True)
    if not exe.is_file():
        raise SetupError(f'Julia was unpacked but {exe} is missing.')
    return True


# Variables ensure() adds for the commands it runs (app_env).
_EXTRA_ENV: dict[str, str] = {}


def app_env(root: Path) -> dict[str, str]:
    """Where an installed app (a VERSION file) keeps what the tools download, for each variable not set already.

    The installers set the same (packaging/windows/setup-env.ps1, packaging/linux/install.sh): everything stays in the
    app folder, not in the user profile, which is often on a small drive. uv's and npm's download caches go to
    <app>/.setup and are deleted afterwards; the Python of the environments is <app>/python; Julia's packages go to
    <app>/tools/julia-depot, where the launcher points the app's Julia workers. A source folder keeps the defaults.
    """
    if not (root / 'VERSION').is_file():
        return {}
    want = {'UV_CACHE_DIR': root / '.setup' / 'uv-cache', 'npm_config_cache': root / '.setup' / 'npm-cache',
            'JULIA_DEPOT_PATH': root / 'tools' / 'julia-depot'}
    if (root / 'python').is_dir():
        want.update(UV_PYTHON_INSTALL_DIR=root / 'python', UV_PYTHON_PREFERENCE='only-managed')
    return {key: str(value) for key, value in want.items() if not os.environ.get(key)}


def run(cmd: list[str], cwd: Path, log: Log, what: str) -> None:
    log(f'{what} ...')
    env = dict(os.environ, VIRTUAL_ENV='', **_EXTRA_ENV)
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


NODE_MAJOR = 22  # Claude Code's engines field (tools/claude_code/package-lock.json)


def _node_major(node: str) -> int | None:
    try:
        out = subprocess.run([node, '--version'], capture_output=True, text=True, timeout=30, check=False).stdout
    except (OSError, subprocess.SubprocessError):
        return None
    head = out.strip().lstrip('v').split('.')[0]
    return int(head) if head.isdigit() else None


def setup_claude_code(root: Path, log: Log, npm: str | None = None) -> bool:
    """npm ci of tools/claude_code (Claude Code, unmodified, pinned by its package-lock.json), once per lock file.

    Raises
    ------
    SetupError
        Without npm, or with a Node.js older than NODE_MAJOR.
    """
    folder = root / 'tools' / 'claude_code'
    lock = folder / 'package-lock.json'
    if not lock.is_file():
        return False
    stamp = folder / 'node_modules' / '.lock-hash'
    want = file_hash(lock)
    if stamp.is_file() and stamp.read_text().strip() == want:
        return False
    npm = npm or shutil.which('npm')
    if not npm:
        raise SetupError(f'Claude Code needs Node.js {NODE_MAJOR} or newer, with npm: install the LTS from '
                         'https://nodejs.org and try again.')
    node = shutil.which('node', path=str(Path(npm).parent)) or shutil.which('node')
    major = _node_major(node) if node else None
    if major is not None and major < NODE_MAJOR:
        raise SetupError(f'Claude Code needs Node.js {NODE_MAJOR} or newer; this computer has Node.js {major}.')
    run([npm, 'ci', '--no-audit', '--no-fund'], folder, log, 'Installing Claude Code for the Assistant (npm ci, about 300 MB)')
    stamp.write_text(want)
    return True


# What each optional tool is for, in words for the app's pages and this script's --status. `size` is the disk use
# measured on a Windows install (2026-12); Julia's packages come on top of it.
TOOLS = {
    'layout-env': {'label': 'gdswell / gdsfactory environment', 'for': "the Design tab's gdswell and gdsfactory tools",
                   'size': 'about 0.5 GB'},
    'mesh-env': {'label': 'mesh environment (Meshwell, Gmsh)', 'for': "the Simulate page's Mesh subtab",
                 'size': 'about 1.3 GB'},
    'devicelayout': {'label': 'DeviceLayout.jl', 'for': "the Design tab's DeviceLayout.jl tool",
                     'size': 'the gdswell / gdsfactory environment, Julia (about 0.7 GB, shared) and its packages'},
    'josephson': {'label': 'JosephsonCircuits.jl', 'for': "the Schematic tab's harmonic balance",
                  'size': 'Julia (about 0.7 GB, shared) and its packages'},
    'claude-code': {'label': 'Claude Code', 'for': 'the Assistant panel (needs Node.js 22 or newer)',
                    'size': 'about 0.3 GB'},
}
_PY_ENVS = {'layout-env': ('layout_env', 'layout.txt'), 'mesh-env': ('mesh_env', 'mesh.txt')}
_JULIA_PROJECTS = {'devicelayout': ('layout_env', 'DeviceLayout.jl'), 'josephson': ('schematic_env', 'JosephsonCircuits.jl')}


def _matches(stamp: Path, source: Path) -> bool:
    try:
        return source.is_file() and stamp.read_text().strip() == file_hash(source)
    except OSError:
        return False


def state(root: Path, tool: str) -> str:
    """'ready' (set up for this version), 'outdated' (set up for another version) or 'missing'; on disk only."""
    if tool in _PY_ENVS:
        name, requirements = _PY_ENVS[tool]
        venv = root / 'tools' / name / '.venv'
        if (_matches(venv / '.lock-hash', root / 'tools' / name / 'uv.lock')
                or _matches(venv / '.requirements-hash', root / 'requirements' / requirements)):
            return 'ready'
        return 'outdated' if venv.is_dir() else 'missing'
    if tool in _JULIA_PROJECTS:
        project = root / 'tools' / _JULIA_PROJECTS[tool][0] / 'julia'
        if not (project / '.manifest-hash').is_file():
            return 'missing'
        ready = julia_exe(root).is_file() and _matches(project / '.manifest-hash', project / 'Manifest.toml')
        # DeviceLayout.jl's driver runs in the layout environment (backend/services/layout/manager.py ENGINE_HOST).
        if ready and (tool != 'devicelayout' or state(root, 'layout-env') == 'ready'):
            return 'ready'
        return 'outdated'
    if tool == 'claude-code':
        folder = root / 'tools' / 'claude_code'
        if _matches(folder / 'node_modules' / '.lock-hash', folder / 'package-lock.json'):
            return 'ready'
        return 'outdated' if (folder / 'node_modules').is_dir() else 'missing'
    raise ValueError(f'unknown tool {tool!r}')


def _steps(root: Path, tool: str, uv: str | None, log: Log, npm: str | None) -> list[tuple[str, Callable[[], object]]]:
    """The named steps that set up `tool`; Julia is a step of both Julia projects."""
    if tool in _PY_ENVS:
        name, requirements = _PY_ENVS[tool]
        label = TOOLS[tool]['label']
        if uv:
            setup = setup_python_env if tool == 'layout-env' else setup_mesh_env
            return [(label, lambda: setup(root, uv, log))]
        # No uv (a conda or pip install): the same pinned versions with pip, in a venv of the Python running this.
        python = os.environ.get('QUDES_APP_PYTHON') or sys.executable
        return [(label, lambda: pip_env(root, root / 'tools' / name, requirements, python, f'Setting up the {label}', log))]
    if tool in _JULIA_PROJECTS:
        setup = setup_julia_project if tool == 'devicelayout' else setup_josephson_project
        julia = [('Julia', lambda: install_julia(root, log)), (_JULIA_PROJECTS[tool][1], lambda: setup(root, log))]
        # DeviceLayout.jl's driver runs in the layout environment (backend/services/layout/manager.py ENGINE_HOST).
        return (_steps(root, 'layout-env', uv, log, npm) if tool == 'devicelayout' else []) + julia
    if tool == 'claude-code':
        return [('Claude Code', lambda: setup_claude_code(root, log, npm))]
    raise ValueError(f'unknown tool {tool!r}')


def ensure(root: Path = ROOT, tools: list[str] | None = None, uv: str | None = None, log: Log = print,
           only_present: bool = False, npm: str | None = None) -> list[str]:
    """Runs every step of `tools` (default: all of TOOLS) that is not already done; returns what went wrong.

    With `only_present`, only the tools already set up (state not 'missing') are brought to this version: what an
    upgrade runs. A failed Julia skips the Julia projects; nothing raises.
    """
    tools = list(TOOLS) if tools is None else list(tools)
    for tool in tools:
        if tool not in TOOLS:
            raise ValueError(f'unknown tool {tool!r}')
    if only_present:
        tools = [tool for tool in tools if state(root, tool) != 'missing']
    uv = uv or find_uv()
    problems: list[str] = []
    done: set[str] = set()
    julia_ok = True
    extra = app_env(root) if tools else {}
    _EXTRA_ENV.clear()
    _EXTRA_ENV.update(extra)
    try:
        for tool in tools:
            for name, step in _steps(root, tool, uv, log, npm):
                if name in done or (name in ('DeviceLayout.jl', 'JosephsonCircuits.jl') and not julia_ok):
                    continue
                done.add(name)
                try:
                    step()
                except (SetupError, OSError) as exc:
                    problems.append(f'{name}: {exc}')
                    log(f'Could not set up {name}: {exc}')
                    if name == 'Julia':
                        julia_ok = False
    finally:
        _EXTRA_ENV.clear()
        for key in ('UV_CACHE_DIR', 'npm_config_cache'):  # the download caches this call chose; kept ones are the caller's
            if key in extra:
                shutil.rmtree(extra[key], ignore_errors=True)
        try:
            (root / '.setup').rmdir()  # only when nothing else is in it
        except OSError:
            pass
    return problems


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
    """The design, mesh and schematic tools (every tool but Claude Code); returns what went wrong (empty = all fine)."""
    return ensure(root, ['layout-env', 'mesh-env', 'devicelayout', 'josephson'], uv, log)


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description='Set up the optional tools of QuDeS: the design, mesh and schematic tools '
                                             '(Python environments and Julia) and Claude Code for the Assistant.')
    ap.add_argument('--root', type=Path, default=ROOT)
    ap.add_argument('--uv', default=None)
    ap.add_argument('--npm', default=None, help='npm for Claude Code (default: the one on the PATH)')
    ap.add_argument('--tool', action='append', choices=list(TOOLS), help='only this tool (repeat for more; default: all)')
    ap.add_argument('--update', action='store_true', help='only the tools already set up, brought to this version')
    ap.add_argument('--status', action='store_true', help='show what is set up and stop')
    args = ap.parse_args(argv)
    root = args.root.resolve()
    if args.status:
        for tool, info in TOOLS.items():
            print(f"{tool:13} {state(root, tool):9} {info['label']}, for {info['for']}")
        return 0
    problems = ensure(root, args.tool, args.uv, print, only_present=args.update, npm=args.npm)
    for p in problems:
        print(f'WARNING: {p}', file=sys.stderr)
    if problems:
        print('The tools above are unavailable until they are set up; the rest of the app is unaffected. Run this '
              'again later, or set them up in the app where they are needed.', file=sys.stderr)
    return 1 if problems else 0


if __name__ == '__main__':
    sys.exit(main())
