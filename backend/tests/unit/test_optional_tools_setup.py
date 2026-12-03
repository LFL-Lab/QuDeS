"""launcher/layout_setup.py, the optional tools as a whole: their state on disk, setting up only some of them or only
those already there (an upgrade), Claude Code, and a Julia download that continues where it stopped. No network."""
import hashlib
import io
import sys
import urllib.error
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[3] / 'launcher'))
import layout_setup as ls  # noqa: E402


def _write(path: Path, text: str = '') -> Path:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text, encoding='utf-8')
    return path


def _stamp(stamp: Path, source: Path) -> None:
    _write(stamp, ls.file_hash(source))


def test_the_state_of_each_tool_is_read_from_its_stamps(tmp_path):
    assert {tool: ls.state(tmp_path, tool) for tool in ls.TOOLS} == dict.fromkeys(ls.TOOLS, 'missing')
    lock = _write(tmp_path / 'tools' / 'layout_env' / 'uv.lock', 'lock 1')
    (tmp_path / 'tools' / 'layout_env' / '.venv').mkdir()
    assert ls.state(tmp_path, 'layout-env') == 'outdated'  # an environment nobody stamped
    _stamp(tmp_path / 'tools' / 'layout_env' / '.venv' / '.lock-hash', lock)
    assert ls.state(tmp_path, 'layout-env') == 'ready'
    lock.write_text('lock 2', encoding='utf-8')
    assert ls.state(tmp_path, 'layout-env') == 'outdated'  # a new version pins other packages
    req = _write(tmp_path / 'requirements' / 'mesh.txt', 'meshwell==1')
    _stamp(tmp_path / 'tools' / 'mesh_env' / '.venv' / '.requirements-hash', req)
    assert ls.state(tmp_path, 'mesh-env') == 'ready'  # made with pip
    manifest = _write(tmp_path / 'tools' / 'schematic_env' / 'julia' / 'Manifest.toml', 'm')
    _stamp(manifest.with_name('.manifest-hash'), manifest)
    assert ls.state(tmp_path, 'josephson') == 'outdated'  # its packages, but no Julia
    _write(ls.julia_exe(tmp_path))
    assert ls.state(tmp_path, 'josephson') == 'ready' and ls.state(tmp_path, 'devicelayout') == 'missing'
    manifest = _write(tmp_path / 'tools' / 'layout_env' / 'julia' / 'Manifest.toml', 'm')
    _stamp(manifest.with_name('.manifest-hash'), manifest)
    assert ls.state(tmp_path, 'devicelayout') == 'outdated'  # its driver's layout environment is not current
    lock.write_text('lock 1', encoding='utf-8')
    assert ls.state(tmp_path, 'devicelayout') == 'ready'
    package_lock = _write(tmp_path / 'tools' / 'claude_code' / 'package-lock.json', '{}')
    _stamp(tmp_path / 'tools' / 'claude_code' / 'node_modules' / '.lock-hash', package_lock)
    assert ls.state(tmp_path, 'claude-code') == 'ready'
    with pytest.raises(ValueError):
        ls.state(tmp_path, 'nothing')


def _record(monkeypatch):
    ran = []
    monkeypatch.setattr(ls, 'setup_python_env', lambda *a: ran.append('layout-env'))
    monkeypatch.setattr(ls, 'setup_mesh_env', lambda *a: ran.append('mesh-env'))
    monkeypatch.setattr(ls, 'install_julia', lambda *a: ran.append('Julia'))
    monkeypatch.setattr(ls, 'setup_julia_project', lambda *a: ran.append('DeviceLayout.jl'))
    monkeypatch.setattr(ls, 'setup_josephson_project', lambda *a: ran.append('JosephsonCircuits.jl'))
    monkeypatch.setattr(ls, 'setup_claude_code', lambda root, log, npm: ran.append(('claude-code', npm)))
    return ran


def test_ensure_sets_up_the_tools_asked_for_with_julia_once(tmp_path, monkeypatch):
    ran = _record(monkeypatch)
    assert ls.ensure(tmp_path, ['josephson', 'devicelayout'], 'uv', lambda m: None) == []
    assert ran == ['Julia', 'JosephsonCircuits.jl', 'layout-env', 'DeviceLayout.jl']  # its driver needs the layout env
    ran.clear()
    assert ls.ensure(tmp_path, None, 'uv', lambda m: None, npm='/bin/npm') == []
    assert ran == ['layout-env', 'mesh-env', 'Julia', 'DeviceLayout.jl', 'JosephsonCircuits.jl', ('claude-code', '/bin/npm')]
    with pytest.raises(ValueError):
        ls.ensure(tmp_path, ['nothing'], 'uv', lambda m: None)


def test_an_upgrade_brings_only_the_tools_already_there_to_this_version(tmp_path, monkeypatch):
    ran = _record(monkeypatch)
    assert ls.ensure(tmp_path, None, 'uv', lambda m: None, only_present=True) == []
    assert ran == []  # a fresh install sets up nothing
    (tmp_path / 'tools' / 'mesh_env' / '.venv').mkdir(parents=True)
    (tmp_path / 'tools' / 'claude_code' / 'node_modules').mkdir(parents=True)
    ls.ensure(tmp_path, None, 'uv', lambda m: None, only_present=True)
    assert ran == ['mesh-env', ('claude-code', None)]


def test_a_failed_tool_is_reported_and_the_others_still_run(tmp_path, monkeypatch):
    ran = _record(monkeypatch)
    monkeypatch.setattr(ls, 'setup_claude_code', lambda *a: (_ for _ in ()).throw(ls.SetupError('needs Node.js 22')))
    assert ls.ensure(tmp_path, ['claude-code', 'mesh-env'], 'uv', lambda m: None) == ['Claude Code: needs Node.js 22']
    assert ran == ['mesh-env']


def _claude(tmp_path):
    return _write(tmp_path / 'tools' / 'claude_code' / 'package-lock.json', '{"lock": 1}')


def test_claude_code_is_installed_with_npm_once_per_lock_file(tmp_path, monkeypatch):
    lock = _claude(tmp_path)
    ran = []
    monkeypatch.setattr(ls, 'run', lambda cmd, cwd, log, what: ran.append(([str(c) for c in cmd], cwd)))
    monkeypatch.setattr(ls, '_node_major', lambda node: 22)
    (tmp_path / 'tools' / 'claude_code' / 'node_modules').mkdir()
    assert ls.setup_claude_code(tmp_path, lambda m: None, '/opt/node/bin/npm') is True
    assert ran == [(['/opt/node/bin/npm', 'ci', '--no-audit', '--no-fund'], lock.parent)]
    assert ls.state(tmp_path, 'claude-code') == 'ready'
    assert ls.setup_claude_code(tmp_path, lambda m: None, '/opt/node/bin/npm') is False


def test_claude_code_needs_npm_and_a_new_enough_node(tmp_path, monkeypatch):
    _claude(tmp_path)
    monkeypatch.setattr(ls, 'run', lambda *a: pytest.fail('must not run npm'))
    monkeypatch.setattr(ls.shutil, 'which', lambda name, path=None: None)
    with pytest.raises(ls.SetupError, match='Node.js 22 or newer, with npm'):
        ls.setup_claude_code(tmp_path, lambda m: None)
    monkeypatch.setattr(ls.shutil, 'which', lambda name, path=None: f'/usr/bin/{name}')
    monkeypatch.setattr(ls, '_node_major', lambda node: 20)
    with pytest.raises(ls.SetupError, match='this computer has Node.js 20'):
        ls.setup_claude_code(tmp_path, lambda m: None)
    assert ls.setup_claude_code(tmp_path / 'other', lambda m: None) is False  # no Claude Code folder


class _Resp(io.BytesIO):
    def __init__(self, data, status):
        super().__init__(data)
        self.status, self.headers = status, {'Content-Length': str(len(data))}

    def __enter__(self):
        return self

    def __exit__(self, *a):
        return False


def _server(monkeypatch, payload, honours_range=True):
    asked = []

    def urlopen(request, timeout=0):
        asked.append(request.get_header('Range'))
        start = int(request.get_header('Range')[6:-1]) if request.get_header('Range') else 0
        if not honours_range or not start:
            return _Resp(payload, 200)
        if start >= len(payload):
            raise urllib.error.HTTPError(request.full_url, 416, 'Range Not Satisfiable', {}, None)
        return _Resp(payload[start:], 206)
    monkeypatch.setattr(ls.urllib.request, 'urlopen', urlopen)
    return asked


@pytest.mark.parametrize('honours_range', [True, False])
def test_an_interrupted_download_continues_where_it_stopped(tmp_path, monkeypatch, honours_range):
    payload = bytes(range(256)) * 9000
    asked = _server(monkeypatch, payload, honours_range)
    (tmp_path / 'a').write_bytes(payload[:1_000_000])
    ls.download('https://x/julia.zip', tmp_path / 'a', hashlib.sha256(payload).hexdigest(), lambda m: None)
    assert (tmp_path / 'a').read_bytes() == payload and asked == ['bytes=1000000-']


def test_a_download_already_whole_is_only_checked(tmp_path, monkeypatch):
    payload = b'julia' * 1000
    asked = _server(monkeypatch, payload)
    (tmp_path / 'a').write_bytes(payload)
    ls.download('https://x/julia.zip', tmp_path / 'a', hashlib.sha256(payload).hexdigest(), lambda m: None)
    assert (tmp_path / 'a').read_bytes() == payload and asked == [f'bytes={len(payload)}-']


def test_a_broken_download_keeps_its_part_for_the_next_try(tmp_path, monkeypatch):
    def failing(url, dest, sha, log):
        dest.write_bytes(b'part')
        raise OSError('connection reset')
    monkeypatch.setattr(ls, 'download', failing)
    monkeypatch.setattr(ls, 'build_for', lambda s, m: ('https://x', '0' * 64, 'zip'))
    with pytest.raises(OSError):
        ls.install_julia(tmp_path, lambda m: None)
    assert (tmp_path / 'tools' / f'julia-{ls.JULIA_VERSION}.download').read_bytes() == b'part'


def test_an_installed_app_keeps_what_the_tools_download_in_its_folder(tmp_path, monkeypatch):
    for key in ('UV_CACHE_DIR', 'npm_config_cache', 'JULIA_DEPOT_PATH', 'UV_PYTHON_INSTALL_DIR', 'UV_PYTHON_PREFERENCE'):
        monkeypatch.delenv(key, raising=False)
    assert ls.app_env(tmp_path) == {}  # a source folder keeps the defaults
    _write(tmp_path / 'VERSION', '1.0.0')
    (tmp_path / 'python').mkdir()
    monkeypatch.setenv('JULIA_DEPOT_PATH', '/elsewhere')  # what the caller set stays
    env = ls.app_env(tmp_path)
    assert env == {'UV_CACHE_DIR': str(tmp_path / '.setup' / 'uv-cache'),
                   'npm_config_cache': str(tmp_path / '.setup' / 'npm-cache'),
                   'UV_PYTHON_INSTALL_DIR': str(tmp_path / 'python'), 'UV_PYTHON_PREFERENCE': 'only-managed'}
    seen = []

    def fake_run(cmd, cwd, log, what):
        seen.append({key: ls._EXTRA_ENV.get(key) for key in env})  # pylint: disable=protected-access
        (tmp_path / '.setup' / 'uv-cache').mkdir(parents=True)
    monkeypatch.setattr(ls, 'run', fake_run)
    _write(tmp_path / 'tools' / 'mesh_env' / 'pyproject.toml')
    _write(tmp_path / 'tools' / 'mesh_env' / 'uv.lock', 'lock')
    (tmp_path / 'tools' / 'mesh_env' / '.venv').mkdir()
    assert ls.ensure(tmp_path, ['mesh-env'], 'uv', lambda m: None) == []
    assert seen == [env] and not (tmp_path / '.setup').exists()  # the cache it chose is gone
    assert ls._EXTRA_ENV == {}  # pylint: disable=protected-access
