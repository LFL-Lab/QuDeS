"""launcher/layout_setup.py: installs the optional design tools (gdswell / gdsfactory environment, Julia, DeviceLayout.jl).

Rules: Julia comes from one pinned release and is only unpacked after its SHA-256 matches; every step is skipped when its
stamp says it is already done; a failed step is reported (never raised out of ensure_all) and a failed Julia download
skips the DeviceLayout step; nothing here needs the network in these tests.
"""
import hashlib
import io
import sys
import tarfile
import zipfile
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[3] / 'launcher'))
import layout_setup as ls  # noqa: E402


def test_every_platform_build_is_pinned_to_one_release_with_a_sha256():
    for (system, machine), (url, sha, kind) in ls.JULIA_BUILDS.items():
        assert ls.JULIA_VERSION in url and url.startswith('https://julialang-s3.julialang.org/')
        assert len(sha) == 64 and set(sha) <= set('0123456789abcdef')
        assert kind == ('zip' if system == 'Windows' else 'tar')


@pytest.mark.parametrize('system, machine, expect', [
    ('Windows', 'AMD64', 'win64.zip'), ('Windows', 'x86_64', 'win64.zip'),
    ('Darwin', 'arm64', 'macaarch64'), ('Darwin', 'x86_64', 'mac64'),
    ('Linux', 'x86_64', 'linux-x86_64'), ('Linux', 'AMD64', 'linux-x86_64'), ('Linux', 'aarch64', 'linux-aarch64'),
])
def test_build_for_known_platforms(system, machine, expect):
    assert expect in ls.build_for(system, machine)[0]


def test_build_for_unknown_platform_is_none():
    assert ls.build_for('Linux', 'riscv64') is None


def _serve(monkeypatch, payload: bytes):
    class Resp(io.BytesIO):
        headers = {'Content-Length': str(len(payload))}

        def __enter__(self):
            return self

        def __exit__(self, *a):
            return False

    monkeypatch.setattr(ls.urllib.request, 'urlopen', lambda url, timeout=0: Resp(payload))


def test_download_checks_the_hash(monkeypatch, tmp_path):
    payload = b'x' * 3_000_000
    _serve(monkeypatch, payload)
    logged = []
    ls.download('https://x/julia.zip', tmp_path / 'a', hashlib.sha256(payload).hexdigest(), logged.append)
    assert (tmp_path / 'a').read_bytes() == payload and logged  # progress was reported


def test_download_with_a_wrong_hash_deletes_the_file_and_raises(monkeypatch, tmp_path):
    _serve(monkeypatch, b'tampered')
    with pytest.raises(ls.SetupError, match='corrupt'):
        ls.download('https://x/julia.zip', tmp_path / 'a', '0' * 64, lambda m: None)
    assert not (tmp_path / 'a').exists()


def _julia_zip(path: Path):
    with zipfile.ZipFile(path, 'w') as z:
        z.writestr('julia-1.10.10/bin/julia.exe', 'exe')
        z.writestr('julia-1.10.10/lib/x.dll', 'dll')


def _julia_tar(path: Path):
    with tarfile.open(path, 'w:gz') as t:
        for name in ('julia-1.10.10/bin/julia', 'julia-1.10.10/lib/x.so'):
            data = b'bin'
            info = tarfile.TarInfo(name)
            info.size = len(data)
            t.addfile(info, io.BytesIO(data))


@pytest.mark.parametrize('kind, make, member', [('zip', _julia_zip, 'bin/julia.exe'), ('tar', _julia_tar, 'bin/julia')])
def test_extract_flattens_the_top_folder(tmp_path, kind, make, member):
    archive = tmp_path / 'a'
    make(archive)
    dest = tmp_path / 'tools' / 'julia'
    dest.parent.mkdir()
    ls.extract(archive, kind, dest)
    assert (dest / member).is_file() and (dest / 'lib').is_dir()
    assert not any(p.name.startswith('julia_unpack_') for p in dest.parent.iterdir())  # temp folder cleaned up


def test_extract_replaces_an_older_install(tmp_path):
    dest = tmp_path / 'tools' / 'julia'
    (dest / 'bin').mkdir(parents=True)
    (dest / 'old.txt').write_text('old', encoding='utf-8')
    archive = tmp_path / 'a'
    _julia_zip(archive)
    ls.extract(archive, 'zip', dest)
    assert not (dest / 'old.txt').exists()


def test_install_julia_is_skipped_when_it_is_there(tmp_path, monkeypatch):
    exe = ls.julia_exe(tmp_path)
    exe.parent.mkdir(parents=True)
    exe.write_text('', encoding='utf-8')
    monkeypatch.setattr(ls, 'download', lambda *a: pytest.fail('must not download'))
    assert ls.install_julia(tmp_path, lambda m: None) is False


def test_install_julia_downloads_verifies_and_unpacks(tmp_path, monkeypatch):
    def fake_download(url, dest, sha, log):
        _julia_zip(dest) if sys.platform == 'win32' else _julia_tar(dest)

    monkeypatch.setattr(ls, 'download', fake_download)
    monkeypatch.setattr(ls, 'build_for', lambda s, m: ('https://x', '0' * 64, 'zip' if sys.platform == 'win32' else 'tar'))
    assert ls.install_julia(tmp_path, lambda m: None) is True
    assert ls.julia_exe(tmp_path).is_file()
    assert not list((tmp_path / 'tools').glob('*.download'))


def test_install_julia_says_so_on_an_unsupported_platform(tmp_path, monkeypatch):
    monkeypatch.setattr(ls, 'build_for', lambda s, m: None)
    with pytest.raises(ls.SetupError, match='QUDES_JULIA'):
        ls.install_julia(tmp_path, lambda m: None)


def test_python_env_step_runs_once_per_lock_file(tmp_path, monkeypatch):
    project = tmp_path / 'tools' / 'layout_env'
    project.mkdir(parents=True)
    (project / 'pyproject.toml').write_text('', encoding='utf-8')
    (project / 'uv.lock').write_text('v1', encoding='utf-8')
    (project / '.venv').mkdir()
    ran = []
    monkeypatch.setattr(ls, 'run', lambda cmd, cwd, log, what: ran.append(cmd))
    assert ls.setup_python_env(tmp_path, 'uv', lambda m: None) is True
    assert ran[0][:3] == ['uv', 'sync', '--frozen']
    assert ls.setup_python_env(tmp_path, 'uv', lambda m: None) is False  # stamp matches
    (project / 'uv.lock').write_text('v2', encoding='utf-8')
    assert ls.setup_python_env(tmp_path, 'uv', lambda m: None) is True  # lock changed
    assert len(ran) == 2


def test_julia_project_step_needs_a_manifest_and_runs_once(tmp_path, monkeypatch):
    assert ls.setup_julia_project(tmp_path, lambda m: None) is False  # nothing committed
    project = tmp_path / 'tools' / 'layout_env' / 'julia'
    project.mkdir(parents=True)
    (project / 'Manifest.toml').write_text('m1', encoding='utf-8')
    ran = []
    monkeypatch.setattr(ls, 'run', lambda cmd, cwd, log, what: ran.append(cmd))
    assert ls.setup_julia_project(tmp_path, lambda m: None) is True
    assert 'Pkg.instantiate()' in ran[0][-1] and f'--project={project}' in ran[0]
    assert ls.setup_julia_project(tmp_path, lambda m: None) is False


def test_josephson_project_step_is_its_own_project_and_runs_once(tmp_path, monkeypatch):
    assert ls.setup_josephson_project(tmp_path, lambda m: None) is False  # nothing committed
    project = tmp_path / 'tools' / 'schematic_env' / 'julia'
    project.mkdir(parents=True)
    (project / 'Manifest.toml').write_text('m1', encoding='utf-8')
    ran = []
    monkeypatch.setattr(ls, 'run', lambda cmd, cwd, log, what: ran.append((cmd, what)))
    assert ls.setup_josephson_project(tmp_path, lambda m: None) is True
    assert f'--project={project}' in ran[0][0] and 'JosephsonCircuits.jl' in ran[0][1]
    assert ls.setup_josephson_project(tmp_path, lambda m: None) is False
    (project / 'Manifest.toml').write_text('m2', encoding='utf-8')
    assert ls.setup_josephson_project(tmp_path, lambda m: None) is True  # the Manifest changed


def test_ensure_all_reports_failures_without_raising_and_skips_deviceLayout_without_julia(tmp_path, monkeypatch):
    calls = []
    monkeypatch.setattr(ls, 'setup_python_env', lambda *a: calls.append('py') or True)
    monkeypatch.setattr(ls, 'install_julia', lambda *a: (_ for _ in ()).throw(ls.SetupError('no network')))
    monkeypatch.setattr(ls, 'setup_julia_project', lambda *a: calls.append('jl') or True)
    problems = ls.ensure_all(tmp_path, 'uv', lambda m: None)
    assert calls == ['py'] and problems == ['Julia: no network']


def test_ensure_all_without_uv_makes_the_python_environments_with_pip_and_still_does_julia(tmp_path, monkeypatch):
    monkeypatch.setattr(ls, 'find_uv', lambda: None)
    made = []
    monkeypatch.setattr(ls, 'pip_env', lambda root, project, req, python, what, log: made.append((project.name, req)) or True)
    monkeypatch.setattr(ls, 'install_julia', lambda *a: True)
    monkeypatch.setattr(ls, 'setup_julia_project', lambda *a: True)
    monkeypatch.setattr(ls, 'setup_josephson_project', lambda *a: True)
    assert ls.ensure_all(tmp_path, None, lambda m: None) == []
    assert made == [('layout_env', 'layout.txt'), ('mesh_env', 'mesh.txt')]


def test_pip_env_makes_the_venv_and_installs_the_requirements_once_per_file(tmp_path, monkeypatch):
    project = tmp_path / 'tools' / 'mesh_env'
    assert ls.pip_env(tmp_path, project, 'mesh.txt', 'python3', 'mesh', lambda m: None) is False  # no requirements file
    (tmp_path / 'requirements').mkdir()
    (tmp_path / 'requirements' / 'mesh.txt').write_text('meshwell==1\n', encoding='utf-8')
    ran = []

    def fake_run(cmd, cwd, log, what):
        ran.append([str(c) for c in cmd])
        if cmd[1:3] == ['-m', 'venv']:
            python = ls._venv_python(project)
            python.parent.mkdir(parents=True)
            python.write_text('', encoding='utf-8')

    monkeypatch.setattr(ls, 'run', fake_run)
    assert ls.pip_env(tmp_path, project, 'mesh.txt', 'python3', 'mesh', lambda m: None) is True
    assert ran[0][:3] == ['python3', '-m', 'venv'] and ran[1][1:4] == ['-m', 'pip', 'install']
    assert ran[1][-1].endswith('mesh.txt')
    assert ls.pip_env(tmp_path, project, 'mesh.txt', 'python3', 'mesh', lambda m: None) is False  # done for this file
    (tmp_path / 'requirements' / 'mesh.txt').write_text('meshwell==2\n', encoding='utf-8')
    assert ls.pip_env(tmp_path, project, 'mesh.txt', 'python3', 'mesh', lambda m: None) is True  # the file changed


def test_main_exit_code_reflects_problems(tmp_path, monkeypatch, capsys):
    asked = []
    monkeypatch.setattr(ls, 'ensure', lambda root, tools, uv, log, only_present, npm: asked.append((tools, only_present)) or [])
    assert ls.main(['--root', str(tmp_path)]) == 0
    assert ls.main(['--root', str(tmp_path), '--tool', 'mesh-env', '--tool', 'josephson']) == 0
    assert ls.main(['--root', str(tmp_path), '--update']) == 0
    assert asked == [(None, False), (['mesh-env', 'josephson'], False), (None, True)]
    monkeypatch.setattr(ls, 'ensure', lambda *a, **k: ['Julia: no network'])
    assert ls.main(['--root', str(tmp_path)]) == 1
    assert 'WARNING: Julia: no network' in capsys.readouterr().err


def test_status_says_what_is_set_up_without_setting_anything_up(tmp_path, monkeypatch, capsys):
    monkeypatch.setattr(ls, 'ensure', lambda *a, **k: pytest.fail('must not set up'))
    assert ls.main(['--root', str(tmp_path), '--status']) == 0
    out = capsys.readouterr().out.splitlines()
    assert [line.split()[:2] for line in out] == [[tool, 'missing'] for tool in ls.TOOLS]


def test_mesh_env_step_syncs_the_mesh_environment_once_per_lock_file(tmp_path, monkeypatch):
    assert ls.setup_mesh_env(tmp_path, 'uv', lambda m: None) is False  # no tools/mesh_env in this install
    project = tmp_path / 'tools' / 'mesh_env'
    project.mkdir(parents=True)
    (project / 'pyproject.toml').write_text('', encoding='utf-8')
    (project / 'uv.lock').write_text('v1', encoding='utf-8')
    (project / '.venv').mkdir()
    ran = []
    monkeypatch.setattr(ls, 'run', lambda cmd, cwd, log, what: ran.append((cmd, what)))
    assert ls.setup_mesh_env(tmp_path, 'uv', lambda m: None) is True
    cmd, what = ran[0]
    assert cmd[:3] == ['uv', 'sync', '--frozen'] and cmd[-1] == project and 'Meshwell' in what
    assert ls.setup_mesh_env(tmp_path, 'uv', lambda m: None) is False  # stamp matches
    (project / 'uv.lock').write_text('v2', encoding='utf-8')
    assert ls.setup_mesh_env(tmp_path, 'uv', lambda m: None) is True  # lock changed (a new Python, a new Meshwell)


def test_ensure_all_sets_up_the_mesh_environment_too(tmp_path, monkeypatch):
    calls = []
    monkeypatch.setattr(ls, 'setup_python_env', lambda *a: calls.append('layout') or True)
    monkeypatch.setattr(ls, 'setup_mesh_env', lambda *a: calls.append('mesh') or True)
    monkeypatch.setattr(ls, 'install_julia', lambda *a: True)
    monkeypatch.setattr(ls, 'setup_julia_project', lambda *a: True)
    monkeypatch.setattr(ls, 'setup_josephson_project', lambda *a: True)
    assert ls.ensure_all(tmp_path, 'uv', lambda m: None) == []
    assert calls == ['layout', 'mesh']


def test_the_installer_payload_carries_the_mesh_environment():
    sys.path.insert(0, str(Path(__file__).resolve().parents[3] / 'packaging'))
    import build_payload

    assert {'tools/mesh_env/pyproject.toml', 'tools/mesh_env/uv.lock'} <= set(build_payload.INCLUDE)
