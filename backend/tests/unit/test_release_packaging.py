"""Release packaging: the reviewed payload list, the release build's refusals, the payload scan, the pinned uv bootstrap,
and the Linux uninstall that keeps your files.

Rules:
- the payload is the tracked files of the shipped paths only (an untracked file never ships), minus tests and caches;
- a release build refuses uncommitted changes and DRC code not signed for this version, and marks its payload;
- the scan reports local or secret files by name, credential-shaped text and Git LFS pointers, in folders and archives;
- the uv the setups bootstrap is one version with one hash per archive, the same uv CI uses, and a download whose hash
  differs is not installed; the cryptography pin of the release builds is uv.lock's;
- the Linux uninstall moves user_data and custom_components next to the app folder unless --purge;
- the Linux install needs Node.js only for the assistant (22 or newer) when it installs a release, which brings the
  built web app, and Node.js 20.19+ or 22.12+ for the Vite dev server when it installs a source checkout.
"""
from __future__ import annotations

import hashlib
import json
import importlib.util
import io
import os
import re
import subprocess
import sys
import tarfile
import zipfile
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[3]
PACKAGING = ROOT / 'packaging'


def _load(name):
    spec = importlib.util.spec_from_file_location(name, PACKAGING / f'{name}.py')
    mod = importlib.util.module_from_spec(spec)
    sys.modules[name] = mod
    spec.loader.exec_module(mod)
    return mod


bp = _load('build_payload')
scan = _load('scan_payload')


def _text(rel: str) -> str:
    return (ROOT / rel).read_text(encoding='utf-8')


# --- pins agree --------------------------------------------------------------------------------------------------

def _uv_pin() -> tuple[str, dict[str, str]]:
    version, hashes = None, {}
    for line in _text('packaging/uv-pin.txt').splitlines():
        if line.startswith('version '):
            version = line.split()[1]
        elif re.match(r'^[0-9a-f]{64}\s+\S+$', line):
            digest, name = line.split()
            hashes[name] = digest
    return version, hashes


def test_the_bootstrapped_uv_is_the_one_ci_and_the_release_use():
    version, _ = _uv_pin()
    for wf in ('ci.yml', 'security.yml', 'release.yml'):
        assert f'UV_VERSION: "{version}"' in _text(f'.github/workflows/{wf}'), wf


def test_every_platform_the_setups_handle_has_a_pinned_hash():
    _, hashes = _uv_pin()
    targets = set(re.findall(r'TARGET=([a-z0-9_]+-[a-z0-9_-]+)', _text('packaging/uv-bootstrap.sh')))
    assert targets == {'x86_64-unknown-linux-gnu', 'aarch64-unknown-linux-gnu', 'aarch64-apple-darwin', 'x86_64-apple-darwin'}
    for t in targets:
        assert f'uv-{t}.tar.gz' in hashes, t
    for arch in ('x86_64', 'aarch64'):  # setup-env.ps1: AMD64 and ARM64 Windows
        assert f'uv-{arch}-pc-windows-msvc.zip' in hashes


def test_no_setup_pipes_a_download_into_a_shell():
    for rel in ('packaging/windows/setup-env.ps1', 'packaging/linux/install.sh', 'packaging/macos/make_app.py'):
        text = _text(rel)
        assert '| iex' not in text and '| sh' not in text and 'astral.sh/uv/install' not in text, rel


def test_the_release_builds_pin_uv_locks_cryptography():
    lock = _text('uv.lock')
    locked = re.search(r'name = "cryptography"\nversion = "([^"]+)"', lock.replace('\r\n', '\n')).group(1)
    assert f'CRYPTOGRAPHY: "{locked}"' in _text('.github/workflows/release.yml')
    assert f"cryptography=={locked}" in _text('packaging/windows/build_installer.ps1')
    assert f"cryptography=={locked}" in _text('packaging/macos/build_dmg.sh')


# --- the reviewed file list --------------------------------------------------------------------------------------

def _tracked(*extra: str) -> set[str]:
    return {*bp.TOP_FILES, 'backend/main.py', 'backend/tests/test_x.py', 'backend/__pycache__/m.pyc',
            'frontend/src/App.jsx', 'frontend/node_modules/x/index.js', 'assistant/.claude/skills/a.md',
            'frontend/src/knowledge/content/a.md',
            'launcher/launcher.py', 'custom_components/metal/a.py', *(n for n in bp.INCLUDE if '.' in Path(n).name),
            'LICENSES/x.txt', 'packaging/wheels/a.whl', *bp.DRC_SCRIPTS['linux'], *extra}


def test_a_payload_carries_only_its_own_platforms_numpy_wheel():
    win = 'packaging/wheels/numpy-1.26.4-cp313-cp313-win_amd64.whl'
    lin = 'packaging/wheels/numpy-1.26.4-cp313-cp313-manylinux_2_27_x86_64.manylinux_2_28_x86_64.whl'
    mac = 'packaging/wheels/numpy-1.26.4-cp313-cp313-macosx_14_0_arm64.whl'
    readme = 'packaging/wheels/README.md'

    def wheels(target):
        tracked = _tracked(win, lin, mac, readme, *bp.DRC_SCRIPTS[target])
        return [f for f in bp.select(target, tracked) if f.startswith('packaging/wheels/')]
    assert wheels('windows') == [readme, win]
    assert wheels('linux') == [readme, lin]
    assert wheels('macos') == [readme, mac]


def test_the_real_wheels_each_go_to_one_payload():
    """Every wheel in packaging/wheels names a platform the payloads know, so none is dropped from all of them."""
    for whl in (ROOT / 'packaging' / 'wheels').glob('*.whl'):
        rel = f'packaging/wheels/{whl.name}'
        assert sum(not bp._other_platform_wheel(rel, t) for t in bp.WHEEL_TAGS) == 1, whl.name


def test_only_tracked_files_of_the_shipped_paths_are_staged():
    files = bp.select('linux', _tracked('docs/other.md', 'config/site.json'))
    assert 'backend/main.py' in files and 'assistant/.claude/skills/a.md' in files
    assert 'backend/tests/test_x.py' not in files and 'frontend/node_modules/x/index.js' not in files
    assert 'backend/__pycache__/m.pyc' not in files
    assert 'config/site.json' not in files and 'docs/other.md' not in files  # not on the lists


def test_of_the_web_app_only_the_knowledge_docs_are_staged_the_build_brings_the_rest():
    files = bp.select('linux', _tracked('frontend/public/tutorials/media/a/b.webp', 'frontend/package.json',
                                        'frontend/src/knowledge/content/palace.md'))
    assert 'frontend/src/knowledge/content/palace.md' in files
    assert [f for f in files if f.startswith('frontend/')] == ['frontend/src/knowledge/content/a.md',
                                                               'frontend/src/knowledge/content/palace.md']


def test_the_web_app_is_built_with_the_locked_packages(monkeypatch, tmp_path):
    ran = []

    def run(cmd, cwd, check):
        ran.append((cmd, cwd))
        if 'build' in cmd:
            out = Path(cmd[cmd.index('--outDir') + 1])
            (out / '.vite').mkdir(parents=True)
            (out / 'index.html').write_text('<!doctype html>')
    monkeypatch.setattr(bp.shutil, 'which', lambda name: '/bin/npm' if name == 'npm' else None)
    monkeypatch.setattr(bp.subprocess, 'run', run)
    bp.build_web_app(tmp_path / 'dist')
    assert ran == [(['/bin/npm', 'ci', '--no-audit', '--no-fund'], bp.ROOT / 'frontend'),
                   (['/bin/npm', 'run', 'build', '--', '--outDir', str(tmp_path / 'dist'), '--emptyOutDir'],
                    bp.ROOT / 'frontend')]
    assert (tmp_path / 'dist' / 'index.html').is_file() and not (tmp_path / 'dist' / '.vite').exists()
    monkeypatch.setattr(bp.shutil, 'which', lambda name: None)
    with pytest.raises(bp.BuildError, match='needs Node.js and npm'):
        bp.build_web_app(tmp_path / 'again')


def test_a_failed_web_app_build_stops_the_payload(monkeypatch, tmp_path):
    def run(cmd, cwd, check):
        raise bp.subprocess.CalledProcessError(1, cmd)
    monkeypatch.setattr(bp.shutil, 'which', lambda name: '/bin/npm')
    monkeypatch.setattr(bp.subprocess, 'run', run)
    with pytest.raises(bp.BuildError, match='did not build'):
        bp.build_web_app(tmp_path / 'dist')


def test_a_listed_path_git_does_not_track_stops_the_build():
    tracked = _tracked() - {'packaging/uv-pin.txt'}
    with pytest.raises(bp.BuildError, match='uv-pin.txt is not tracked'):
        bp.select('linux', tracked)
    assert bp.select('linux', _tracked() - {'design_templates/README.md', 'packaging/drc_manifest.sig'})  # optional


def test_a_release_refuses_uncommitted_changes(monkeypatch, tmp_path):
    monkeypatch.setattr(bp, 'PAYLOAD', tmp_path / 'dist' / 'payload' / 'app')
    monkeypatch.setattr(bp, 'tracked_files', lambda: {'pyproject.toml'})
    monkeypatch.setattr(bp, 'select', lambda target, tracked: ['pyproject.toml'])
    monkeypatch.setattr(bp, 'uncommitted', lambda files: ['pyproject.toml'])
    with pytest.raises(bp.BuildError, match='committed files only.*pyproject.toml'):
        bp.build('linux', release=True)
    assert not bp.PAYLOAD.exists()


def test_a_release_needs_drc_code_signed_for_this_version(monkeypatch):
    dv = sys.modules.get('drc_verify') or _load('drc_verify')
    want = re.search(r'^version = "([^"]+)"', _text('pyproject.toml'), re.M).group(1)
    monkeypatch.setattr(dv, 'check', lambda folder, key: {'ok': False, 'why': '2 file(s) changed', 'changed': ['a', 'b'],
                                                          'version': want, 'key': 'K'})
    with pytest.raises(bp.BuildError, match='not signed for this release: 2 file'):
        bp.check_drc_signature(ROOT)
    monkeypatch.setattr(dv, 'check', lambda folder, key: {'ok': True, 'why': 'ok', 'changed': [], 'version': '0.0.1', 'key': 'K'})
    with pytest.raises(bp.BuildError, match='signed for 0.0.1'):
        bp.check_drc_signature(ROOT)


def test_a_release_payload_is_marked_and_listed(monkeypatch, tmp_path):
    payload = tmp_path / 'dist' / 'payload' / 'app'
    monkeypatch.setattr(bp, 'DIST', tmp_path / 'dist')
    monkeypatch.setattr(bp, 'PAYLOAD', payload)
    files = ['pyproject.toml', 'launcher/icons/qudes.ico']
    monkeypatch.setattr(bp, 'tracked_files', lambda: set(files))
    monkeypatch.setattr(bp, 'select', lambda target, tracked: files)
    monkeypatch.setattr(bp, 'uncommitted', lambda f: [])
    monkeypatch.setattr(bp, 'check_drc_signature', lambda folder: {'key': 'ABCD-EF01'})

    def build_web_app(dest):
        dest.mkdir(parents=True)
        (dest / 'index.html').write_text('<!doctype html>')
        _web_tutorials(dest / 'tutorials')
    monkeypatch.setattr(bp, 'build_web_app', build_web_app)
    path, ver = bp.build('linux', release=True)
    assert re.fullmatch(r'\d+\.\d+\.\d+\+\d{8}\.\d{4}', ver)
    assert (path / bp.DRC_RELEASE_MARKER).is_file() and 'ABCD-EF01' in (path / bp.DRC_RELEASE_MARKER).read_text()
    listing = (path / bp.FILE_LIST).read_text().splitlines()
    names = [line.split('  ', 1)[1] for line in listing]
    assert names == sorted(['VERSION', 'frontend/dist/index.html', 'frontend/dist/tutorials/media/app-tour/open.webp',
                            'frontend/dist/tutorials/media/manifest.json', 'frontend/dist/tutorials/pack.json',
                            'launcher/icons/qudes.ico', 'packaging/release.json', 'pyproject.toml'])
    pack = json.loads((path / 'frontend/dist/tutorials/pack.json').read_text())
    assert (tmp_path / 'dist' / 'tutorial-pack-linux.sha256').read_text() == f"{pack['sha256']}  {pack['file']}\n"
    digest = hashlib.sha256((path / 'pyproject.toml').read_bytes()).hexdigest()
    assert f'{digest}  pyproject.toml' in listing
    assert (tmp_path / 'dist' / 'payload-linux-files.sha256').read_text() == (path / bp.FILE_LIST).read_text()
    path, _ = bp.build('linux', release=False)  # a development build has no marker
    assert not (path / bp.DRC_RELEASE_MARKER).exists()


def _web_tutorials(tutorials: Path) -> None:
    # What a web app build has of the tutorials: media with their manifest, and the search model.
    for rel, data in {'media/app-tour/open.webp': b'RIFF tour', 'media/place-qubit/move.webm': b'webm clip',
                      'media/place-qubit/move.webp': b'RIFF poster', 'search-model/meta.json': b'{}',
                      'search-model/embeddings.bin': bytes(64)}.items():
        (tutorials / rel).parent.mkdir(parents=True, exist_ok=True)
        (tutorials / rel).write_bytes(data)
    manifest = {'app-tour/open': {'image': True}, 'place-qubit/move': {'image': True, 'clip': True}}
    (tutorials / 'media' / 'manifest.json').write_text(json.dumps(manifest), encoding='utf-8')


def test_the_tutorial_pack_takes_the_media_and_model_and_the_build_keeps_the_getting_started_media(tmp_path):
    tutorials = tmp_path / 'dist' / 'tutorials'
    _web_tutorials(tutorials)
    info = bp.make_tutorial_pack(tutorials, tmp_path / 'QuDeS-tutorials-1.2.3.zip', '1.2.3', 'owner/QuDeS')
    with zipfile.ZipFile(tmp_path / 'QuDeS-tutorials-1.2.3.zip') as z:
        names = z.namelist()
        assert all(m.compress_type == zipfile.ZIP_STORED and m.date_time == bp.PACK_DATE for m in z.infolist())
    assert names == sorted(names) and len(names) == info['files'] == 6
    assert 'media/place-qubit/move.webm' in names and 'search-model/embeddings.bin' in names
    left = sorted(p.relative_to(tutorials).as_posix() for p in tutorials.rglob('*') if p.is_file())
    assert left == ['media/app-tour/open.webp', 'media/manifest.json', 'pack.json']
    assert json.loads((tutorials / 'media' / 'manifest.json').read_text()) == {'app-tour/open': {'image': True}}
    assert json.loads((tutorials / 'pack.json').read_text()) == info
    assert info['url'] == 'https://github.com/owner/QuDeS/releases/download/v1.2.3/QuDeS-tutorials-1.2.3.zip'
    assert info['sha256'] == hashlib.sha256((tmp_path / 'QuDeS-tutorials-1.2.3.zip').read_bytes()).hexdigest()


def test_the_tutorial_pack_is_the_same_file_from_every_build(tmp_path):
    shas = []
    for name in ('a', 'b'):
        tutorials = tmp_path / name / 'tutorials'
        _web_tutorials(tutorials)
        os.utime(tutorials / 'media' / 'app-tour' / 'open.webp', (1e9, 1e9 if name == 'a' else 2e9))
        shas.append(bp.make_tutorial_pack(tutorials, tmp_path / name / 'pack.zip', '1.0.0')['sha256'])
    assert shas[0] == shas[1]
    assert json.loads((tmp_path / 'a' / 'tutorials' / 'pack.json').read_text())['url'] is None


def test_no_tutorial_pack_from_a_build_without_its_media(tmp_path):
    with pytest.raises(bp.BuildError, match='no tutorial media'):
        bp.make_tutorial_pack(tmp_path / 'tutorials', tmp_path / 'pack.zip', '1.0.0')
    _web_tutorials(tmp_path / 'tutorials')
    (tmp_path / 'tutorials' / 'media' / 'place-qubit' / 'move.webm').write_bytes(
        b'version https://git-lfs.github.com/spec/v1\noid sha256:abc\n')
    with pytest.raises(bp.BuildError, match='git lfs pull'):
        bp.make_tutorial_pack(tmp_path / 'tutorials', tmp_path / 'pack.zip', '1.0.0')


def test_the_real_checkout_selects_every_signed_drc_file():
    try:
        tracked = bp.tracked_files()
    except bp.BuildError:
        pytest.skip('not a git checkout')
    dv = sys.modules.get('drc_verify') or _load('drc_verify')
    for target in bp.DRC_SCRIPTS:
        files = set(bp.select(target, tracked))
        assert set(dv.SIGNED_FILES) <= files, target
        assert {'packaging/uv-pin.txt', 'packaging/uv-bootstrap.sh'} <= files


# --- the scan ----------------------------------------------------------------------------------------------------

def _tree(tmp_path: Path, files: dict[str, bytes]) -> Path:
    root = tmp_path / 'payload'
    for name, data in files.items():
        (root / name).parent.mkdir(parents=True, exist_ok=True)
        (root / name).write_bytes(data)
    return root


BAD = {
    'config/site.json': b'{}',
    'user_data/settings/x.json': b'{}',
    'user_data2/ok.txt': b'fine',  # only the folder named user_data
    'decks/foundry.qdeck': b'\x00enc',
    'packaging/drc_signing.key': b'secret',
    'packaging/drc_signing_key.pub': b'AAAA',  # a public key is fine
    'home/.ssh/id_ed25519': b'k',
    '.env': b'A=1',
    'notes/log.txt': b'token ghp_' + b'a' * 36 + b'\n',
    'frontend/public/tutorials/media/a.webm': b'version https://git-lfs.github.com/spec/v1\noid sha256:00\n',
    'backend/main.py': b'print("hello")\n',
}


def test_the_scan_reports_what_must_not_ship(tmp_path):
    found = scan.scan(_tree(tmp_path, BAD))
    names = {f.split(':', 1)[0] for f in found}
    assert names == {'config/site.json', 'user_data/settings/x.json', 'decks/foundry.qdeck', 'packaging/drc_signing.key',
                     'home/.ssh/id_ed25519', '.env', 'notes/log.txt', 'frontend/public/tutorials/media/a.webm'}
    assert any('notes/log.txt:1: text shaped like a credential' == f for f in found)
    assert any('Git LFS pointer' in f for f in found)


def test_the_scan_reads_archives_member_by_member(tmp_path):
    z = tmp_path / 'a.zip'
    with zipfile.ZipFile(z, 'w') as zf:
        zf.writestr('QuDeS.app/Contents/Resources/app/config/site.json', '{}')
        zf.writestr('QuDeS.app/Contents/Resources/app/backend/main.py', 'x')
    t = tmp_path / 'a.tar.gz'
    with tarfile.open(t, 'w:gz') as tf:
        data = b'-----BEGIN OPENSSH PRIVATE KEY-----\nabc\n-----END OPENSSH PRIVATE KEY-----\n'
        info = tarfile.TarInfo('QuDeS-linux/app/notes.md')
        info.size = len(data)
        tf.addfile(info, io.BytesIO(data))
    assert scan.scan(z) == ['QuDeS.app/Contents/Resources/app/config/site.json: site settings of one computer']
    assert scan.scan(t) == ['QuDeS-linux/app/notes.md:1: text shaped like a credential']
    assert scan.main([str(z)]) == 1 and scan.main([]) == 2


def test_a_clean_payload_passes(tmp_path):
    root = _tree(tmp_path, {'backend/main.py': b'x = 1\n', 'launcher/icons/a.png': b'\x89PNG\x00\x00'})
    assert scan.scan(root) == [] and scan.main([str(root)]) == 0


def test_the_history_scan_reads_every_ref_and_the_commit_messages(tmp_path):
    """--git: a file deleted later, a file only on another branch and a commit message are all public once the
    repository is; LFS pointers are normal in history. --words reports names from a private list."""
    repo = tmp_path / 'repo'
    repo.mkdir()

    def git(*args):
        subprocess.run(['git', '-C', str(repo), '-c', 'user.name=t', '-c', 'user.email=t@example.org',
                        '-c', 'commit.gpgsign=false', *args], check=True, capture_output=True)
    git('init', '-q', '-b', 'main')
    (repo / 'notes.txt').write_text('token ghp_' + 'b' * 36 + '\n')
    (repo / 'media.webm').write_bytes(b'version https://git-lfs.github.com/spec/v1\noid sha256:00\n')
    git('add', '.')
    git('commit', '-q', '-m', 'first')
    (repo / 'notes.txt').unlink()
    git('commit', '-qam', 'run on node7.private-cluster.example')
    git('checkout', '-q', '-b', 'side')
    (repo / '.env').write_text('A=1\n')
    git('add', '.env')
    git('commit', '-q', '-m', 'side')
    git('checkout', '-q', 'main')
    words = tmp_path / 'words.txt'
    words.write_text('private-cluster\n')
    found = scan.scan(repo, ['private-cluster'], history=True)
    assert 'notes.txt:1: text shaped like a credential' in found
    assert '.env: an environment file' in found
    assert any(f.startswith('<commit messages>:') and 'private-cluster' in f for f in found)
    assert not any('media.webm' in f for f in found)
    assert scan.main(['--git', '--words', str(words), str(repo)]) == 1


# --- the uv bootstrap (POSIX) ------------------------------------------------------------------------------------

posix = pytest.mark.skipif(sys.platform == 'win32', reason='POSIX shell scripts')


def _fake_uv_release(tmp_path: Path, target: str) -> Path:
    archive = tmp_path / 'served' / f'uv-{target}.tar.gz'
    archive.parent.mkdir(parents=True)
    with tarfile.open(archive, 'w:gz') as tf:
        for exe in ('uv', 'uvx'):
            data = b'#!/bin/sh\necho "uv 0.0.0 fake"\n'
            info = tarfile.TarInfo(f'uv-{target}/{exe}')
            info.size, info.mode = len(data), 0o755
            tf.addfile(info, io.BytesIO(data))
    return archive


def _run_bootstrap(tmp_path: Path, archive: Path, digest: str) -> subprocess.CompletedProcess:
    pack = tmp_path / 'pack'
    pack.mkdir(exist_ok=True)
    (pack / 'uv-bootstrap.sh').write_bytes((PACKAGING / 'uv-bootstrap.sh').read_bytes().replace(b'\r\n', b'\n'))
    (pack / 'uv-pin.txt').write_text(f'version 0.0.0\n{digest}  {archive.name}\n')
    bin_dir = tmp_path / 'bin'
    bin_dir.mkdir(exist_ok=True)
    curl = bin_dir / 'curl'  # serves the local archive: the test needs no network
    curl.write_text(f'#!/bin/sh\nwhile [ $# -gt 0 ]; do [ "$1" = -o ] && out="$2"; shift; done\ncp "{archive}" "$out"\n')
    curl.chmod(0o755)
    env = {**os.environ, 'HOME': str(tmp_path / 'home'), 'PATH': f'{bin_dir}:{os.environ["PATH"]}'}
    return subprocess.run(['sh', str(pack / 'uv-bootstrap.sh')], capture_output=True, text=True, env=env)


def _this_target() -> str:
    m = os.uname().machine
    if sys.platform == 'darwin':
        return 'aarch64-apple-darwin' if m == 'arm64' else 'x86_64-apple-darwin'
    return 'aarch64-unknown-linux-gnu' if m in ('aarch64', 'arm64') else 'x86_64-unknown-linux-gnu'


@posix
def test_the_bootstrap_installs_uv_only_when_the_hash_matches(tmp_path):
    archive = _fake_uv_release(tmp_path, _this_target())
    uv = tmp_path / 'home' / '.local' / 'bin' / 'uv'
    res = _run_bootstrap(tmp_path, archive, '0' * 64)
    assert res.returncode == 1 and 'not the pinned' in res.stderr and not uv.exists()
    res = _run_bootstrap(tmp_path, archive, hashlib.sha256(archive.read_bytes()).hexdigest())
    assert res.returncode == 0, res.stderr
    assert res.stdout.strip() == str(uv) and os.access(uv, os.X_OK) and (uv.parent / 'uvx').is_file()


# --- the Linux uninstall (POSIX) ---------------------------------------------------------------------------------

def _installed(tmp_path: Path) -> Path:
    app = tmp_path / 'QuDeS'
    for rel in ('launcher/launcher.py', 'VERSION', 'backend/main.py', 'user_data/designs/a.txt',
                'custom_components/mine/c.py'):
        (app / rel).parent.mkdir(parents=True, exist_ok=True)
        (app / rel).write_text('x')
    return app


def _uninstall(tmp_path: Path, app: Path, *args: str) -> subprocess.CompletedProcess:
    script = tmp_path / 'uninstall.sh'
    script.write_bytes((PACKAGING / 'linux' / 'uninstall.sh').read_bytes().replace(b'\r\n', b'\n'))
    env = {**os.environ, 'HOME': str(tmp_path / 'home')}
    return subprocess.run(['bash', str(script), '--prefix', str(app), '--yes', *args], capture_output=True, text=True,
                          env=env)


@posix
def test_the_linux_uninstall_keeps_your_files_by_default(tmp_path):
    app = _installed(tmp_path)
    res = _uninstall(tmp_path, app)
    assert res.returncode == 0, res.stdout + res.stderr
    assert not app.exists()
    assert (tmp_path / 'QuDeS-user_data' / 'designs' / 'a.txt').is_file()
    assert (tmp_path / 'QuDeS-custom_components' / 'mine' / 'c.py').is_file()
    app = _installed(tmp_path)  # a second uninstall does not mix into the first one's copy
    assert _uninstall(tmp_path, app).returncode == 0
    assert len(list(tmp_path.glob('QuDeS-user_data*'))) == 2


@posix
def test_the_linux_uninstall_purges_only_when_asked(tmp_path):
    app = _installed(tmp_path)
    assert _uninstall(tmp_path, app, '--purge').returncode == 0
    assert not app.exists() and not list(tmp_path.glob('QuDeS-*'))


# --- the Linux install's Node.js check (POSIX) ----------------------------------------------------------------------

def _install_check(tmp_path: Path, node_version: str, release: bool) -> str:
    """Run install.sh --check-only with a fake node of `node_version` (and fake npm, uv, git) first on the PATH."""
    tools = tmp_path / 'bin'
    tools.mkdir(parents=True)
    for name, out in (('node', node_version), ('npm', '10.0.0'), ('uv', 'uv 0.13.1'), ('git', 'git version 2')):
        (tools / name).write_text(f'#!/bin/sh\necho "{out}"\n')
        (tools / name).chmod(0o755)
    if release:  # an unpacked release: install.sh next to app/ with its VERSION
        here = tmp_path / 'QuDeS-linux-1.0.0'
        (here / 'app').mkdir(parents=True)
        (here / 'app' / 'pyproject.toml').write_text('')
        (here / 'app' / 'VERSION').write_text('1.0.0')
    else:  # a source checkout: packaging/linux/install.sh two folders below pyproject.toml
        here = tmp_path / 'src' / 'packaging' / 'linux'
        here.mkdir(parents=True)
        (tmp_path / 'src' / 'pyproject.toml').write_text('')
    script = here / 'install.sh'
    script.write_bytes((PACKAGING / 'linux' / 'install.sh').read_bytes().replace(b'\r\n', b'\n'))
    env = {**os.environ, 'HOME': str(tmp_path / 'home'), 'PATH': f'{tools}:/usr/bin:/bin'}
    res = subprocess.run(['bash', str(script), '--check-only', '--prefix', str(tmp_path / 'inst')],
                         capture_output=True, text=True, env=env)
    return res.stdout + res.stderr  # the free space check may stop it later, on a full test disk


@posix
def test_a_release_installs_without_node_and_names_what_the_assistant_needs(tmp_path):
    out = _install_check(tmp_path, 'v20.19.0', release=True)
    assert 'Node.js 22 or newer was not found (found: v20.19.0)' in out and 'is required' not in out


@posix
def test_a_release_takes_node_22_for_the_assistant(tmp_path):
    out = _install_check(tmp_path, 'v22.1.0', release=True)
    assert 'Node.js' not in out


@posix
def test_a_source_checkout_needs_the_node_the_vite_dev_server_needs(tmp_path):
    assert 'Node.js' not in _install_check(tmp_path / 'a', 'v20.19.0', release=False)
    out = _install_check(tmp_path / 'b', 'v22.1.0', release=False)
    assert 'is required to run the web app from a source checkout (found: v22.1.0)' in out


# --- size and startup reports ------------------------------------------------------------------------------------

sizes = _load('size_report')


def test_the_size_report_splits_a_package_by_part(tmp_path):
    t = tmp_path / 'QuDeS-linux-1.0.0.tar.gz'
    with tarfile.open(t, 'w:gz') as tf:
        for name, n in (('frontend/public/tutorials/media/a/b.webp', 200), ('frontend/dist/tutorials/media/c.webm', 100),
                        ('frontend/src/App.jsx', 20),
                        ('packaging/wheels/numpy.whl', 100), ('backend/main.py', 10), ('install.sh', 5)):
            data = b'x' * n
            info = tarfile.TarInfo(f'QuDeS-linux-1.0.0/{"" if name == "install.sh" else "app/"}{name}')
            info.size = len(data)
            tf.addfile(info, io.BytesIO(data))
    r = sizes.measure(t)
    assert r['bytes'] == t.stat().st_size and r['unpacked_bytes'] == 435 and r['files'] == 6
    assert r['parts']['tutorial media']['bytes'] == 300 and r['parts']['numpy wheels']['bytes'] == 100
    assert r['parts']['web app (rest)']['bytes'] == 20 and r['parts']['everything else']['bytes'] == 5
    exe = tmp_path / 'QuDeS-Setup-1.0.0.exe'
    exe.write_bytes(b'MZ' * 10)
    assert sizes.measure(exe) == {'path': str(exe), 'bytes': 20}
    assert '| tutorial media | 2 |' in sizes.markdown([r]) and sizes.main([str(t), '--json', str(tmp_path / 'o.json')]) == 0


def test_the_startup_measurement_refuses_ports_in_use():
    pytest.importorskip('psutil')
    startup = _load('measure_startup')
    import socket
    with socket.socket() as s:
        s.bind(('127.0.0.1', 0))
        s.listen()
        port = s.getsockname()[1]
        if not startup.on_ports({port}):
            pytest.skip('listening sockets of this process are not visible here')
        with pytest.raises(RuntimeError, match='already listens'):
            startup.one_run(ROOT, sys.executable, port, port + 10, idle=0, timeout=1)
    assert '| first (cold) | 4.2 |' in startup.markdown([{'seconds_to_ready': 4.2, 'rss_mb_at_ready': 500,
                                                           'rss_mb_after_idle': 900, 'processes': 6}], 20)
