"""launcher/layout_setup.py: the failure paths of the optional design-tools setup (see test_layout_setup.py for the steps).

- A Julia archive must hold exactly one top-level folder (julia-<version>); anything else is refused before it can
  replace an install. An archive that unpacks without bin/julia(.exe) is an error naming the missing file, and the
  downloaded archive is removed either way.
- A command that fails (uv sync, Pkg.instantiate) raises a SetupError with its exit code and the last 8 lines of its
  output; it runs with VIRTUAL_ENV cleared, so an outer environment does not leak in.
- uv is found on the PATH, else in ~/.local/bin or ~/.cargo/bin (where its installer puts it).
- A stamp that cannot be read hashes to '' (so the step runs again).
No network and no real uv / julia: subprocess.run and the download are replaced.
"""
import sys
import zipfile
from pathlib import Path
from types import SimpleNamespace

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[3] / 'launcher'))
import layout_setup as ls  # noqa: E402


def test_an_unreadable_file_hashes_to_nothing(tmp_path):
    assert ls.file_hash(tmp_path / 'missing.lock') == ''


def test_an_archive_with_more_than_one_top_folder_is_refused_and_the_install_kept(tmp_path):
    archive = tmp_path / 'j.zip'
    with zipfile.ZipFile(archive, 'w') as z:
        z.writestr('julia-a/bin/julia.exe', '')
        z.writestr('julia-b/bin/julia.exe', '')
    dest = tmp_path / 'julia'
    dest.mkdir()
    (dest / 'keep.txt').write_text('old install')
    with pytest.raises(ls.SetupError, match='Unexpected layout'):
        ls.extract(archive, 'zip', dest)
    assert (dest / 'keep.txt').read_text() == 'old install'


def test_an_unpacked_julia_without_its_program_is_an_error_and_the_archive_is_removed(tmp_path, monkeypatch):
    def download(url, dest, sha, log):
        with zipfile.ZipFile(dest, 'w') as z:
            z.writestr('julia-1.10.10/share/readme.txt', '')
    monkeypatch.setattr(ls, 'download', download)
    monkeypatch.setattr(ls, 'build_for', lambda s, m: ('https://x', '0' * 64, 'zip'))
    logged = []
    with pytest.raises(ls.SetupError, match='Julia was unpacked but .* is missing'):
        ls.install_julia(tmp_path, logged.append)
    assert not list((tmp_path / 'tools').glob('*.download'))
    assert logged == ['Downloading Julia 1.10.10 (about 180 MB) ...', 'Unpacking Julia ...']


def test_a_failed_command_reports_its_exit_code_and_the_end_of_its_output(tmp_path, monkeypatch):
    seen = {}

    def run(cmd, **kw):
        seen.update(cmd=cmd, **kw)
        return SimpleNamespace(returncode=2, stdout='\n'.join(f'line {i}' for i in range(20)) + '\n')
    monkeypatch.setattr(ls.subprocess, 'run', run)
    monkeypatch.setenv('VIRTUAL_ENV', 'D:/other/.venv')
    logged = []
    with pytest.raises(ls.SetupError) as exc:
        ls.run([Path('uv'), 'sync'], tmp_path, logged.append, 'Setting up X')
    assert str(exc.value) == 'Setting up X failed (exit 2):\n' + '\n'.join(f'line {i}' for i in range(12, 20))
    assert logged == ['Setting up X ...']
    assert seen['cmd'] == ['uv', 'sync'] and seen['cwd'] == str(tmp_path) and seen['env']['VIRTUAL_ENV'] == ''


def test_a_command_that_succeeds_raises_nothing(tmp_path, monkeypatch):
    monkeypatch.setattr(ls.subprocess, 'run', lambda cmd, **kw: SimpleNamespace(returncode=0, stdout=''))
    ls.run(['uv', 'sync'], tmp_path, lambda m: None, 'Setting up X')


def test_uv_is_found_where_its_installer_puts_it(tmp_path, monkeypatch):
    monkeypatch.setattr(ls.shutil, 'which', lambda name: None)
    monkeypatch.setattr(ls.Path, 'home', classmethod(lambda cls: tmp_path))
    assert ls.find_uv() is None
    (tmp_path / '.cargo' / 'bin').mkdir(parents=True)
    (tmp_path / '.cargo' / 'bin' / 'uv').write_text('')
    assert ls.find_uv() == str(tmp_path / '.cargo' / 'bin' / 'uv')
    (tmp_path / '.local' / 'bin').mkdir(parents=True)
    (tmp_path / '.local' / 'bin' / 'uv.exe').write_text('')
    assert ls.find_uv() == str(tmp_path / '.local' / 'bin' / 'uv.exe')  # ~/.local/bin first
    monkeypatch.setattr(ls.shutil, 'which', lambda name: 'C:/uv/uv.exe')
    assert ls.find_uv() == 'C:/uv/uv.exe'
