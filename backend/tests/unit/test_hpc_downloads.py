"""Downloads from the cluster stay inside the folder they are meant for: which remote names and file types are taken,
names this computer cannot tell apart, links in the destination, cut transfers, and how many downloads run at once.

The SFTP server is a small fake; nothing goes over a network.
"""
from __future__ import annotations

import os
import stat
import threading

import pytest

from backend.services import hpc


class _Attr:
    def __init__(self, name, mode, size=0):
        self.filename, self.st_mode, self.st_size = name, mode, size


class TreeSftp:
    """listdir_attr from a dict {folder: [(name, mode)]}, get writes `content`; `fail_after` bytes cuts a transfer."""

    def __init__(self, tree, content=b'data', fail=None):
        self.tree, self.content, self.fail, self.got = tree, content, fail, []

    def listdir_attr(self, path):
        return [_Attr(n, m, len(self.content)) for n, m in self.tree.get(path, [])]

    def get(self, remote, local, callback=None):
        self.got.append(remote)
        with open(local, 'wb') as f:
            f.write(self.content[:2])
            if self.fail:
                raise self.fail
            f.write(self.content[2:])
        if callback:
            callback(len(self.content), len(self.content))


FILE, DIR = stat.S_IFREG | 0o644, stat.S_IFDIR | 0o755


@pytest.mark.parametrize('name', ['CON', 'nul.txt', 'Com1.log', 'lpt9', 'aux.tar.gz', 'name.', 'name ', 'a?b', 'a*b',
                                  'a<b', 'a|b', 'a"b', 'tab\there', 'a/b', 'a\\b', 'c:x', '..', '.', ''])
def test_names_windows_cannot_keep_as_a_plain_file_are_refused(name):
    assert not hpc.safe_name(name)


@pytest.mark.parametrize('name', ['results.json', 'slurm-123.out', '.hidden', 'console.txt', 'CON2', 'a b.s2p',
                                  'Résultats.csv'])
def test_ordinary_names_are_kept(name):
    assert hpc.safe_name(name)


def test_only_folders_and_regular_files_are_downloaded(tmp_path):
    """A link on the cluster could point anywhere there, and a pipe or socket would never end: both are left out."""
    sftp = TreeSftp({'/r': [('a.txt', FILE), ('sub', DIR), ('link', stat.S_IFLNK | 0o777),
                            ('fifo', stat.S_IFIFO | 0o644), ('sock', stat.S_IFSOCK | 0o644)],
                     '/r/sub': [('b.txt', FILE)]})
    n = hpc._download_tree(sftp, '/r', tmp_path / 'out', lambda n: None)
    assert n == 2 and sftp.got == ['/r/a.txt', '/r/sub/b.txt']
    assert sorted(p.name for p in (tmp_path / 'out').rglob('*')) == ['a.txt', 'b.txt', 'sub']


def test_excluded_and_unsafe_names_are_left_out(tmp_path):
    sftp = TreeSftp({'/r': [('keep.txt', FILE), ('mesh.msh', FILE), ('NUL', FILE), ('a\\..\\x', FILE)]})
    assert hpc._download_tree(sftp, '/r', tmp_path, lambda n: None, exclude=['*.msh']) == 1
    assert sftp.got == ['/r/keep.txt']


def test_two_names_this_computer_cannot_tell_apart_stop_the_download(tmp_path, monkeypatch):
    """README and readme are one file on Windows and macOS: the download stops instead of keeping either silently."""
    monkeypatch.setattr(hpc, '_name_key', str.casefold)  # as on Windows, whatever runs the test
    sftp = TreeSftp({'/r': [('README', FILE), ('readme', FILE)]})
    with pytest.raises(hpc.HpcError, match='same name on this computer'):
        hpc._download_tree(sftp, '/r', tmp_path, lambda n: None)


def test_a_cut_transfer_leaves_neither_a_part_file_nor_a_cut_file(tmp_path):
    """The file arrives as .part and replaces the real name only when complete; an earlier copy stays as it was."""
    target = tmp_path / 'results.json'
    target.write_bytes(b'previous')
    sftp = TreeSftp({}, content=b'new content', fail=OSError('connection dropped'))
    with pytest.raises(OSError):
        hpc._get_file(sftp, '/r/results.json', target, lambda n: None)
    assert target.read_bytes() == b'previous'
    assert sorted(p.name for p in tmp_path.iterdir()) == ['results.json']


def test_a_completed_transfer_replaces_the_file_and_reports_its_bytes(tmp_path):
    seen = []
    target = tmp_path / 'f.bin'
    hpc._get_file(TreeSftp({}, content=b'0123456789'), '/r/f.bin', target, seen.append)
    assert target.read_bytes() == b'0123456789' and sum(seen) == 10
    assert not (tmp_path / 'f.bin.part').exists()


def _symlink_or_skip(link, target):
    try:
        os.symlink(target, link, target_is_directory=True)
    except (OSError, NotImplementedError):
        pytest.skip('this system does not let the test make a symbolic link')


def test_a_link_in_the_destination_cannot_send_files_elsewhere(tmp_path):
    """A folder in the destination that is a link to somewhere else: nothing is written through it."""
    outside = tmp_path / 'outside'
    outside.mkdir()
    dest = tmp_path / 'dest'
    dest.mkdir()
    _symlink_or_skip(dest / 'sub', outside)
    sftp = TreeSftp({'/r': [('sub', DIR)], '/r/sub': [('x.txt', FILE)]})
    with pytest.raises(hpc.HpcError, match='outside'):
        hpc._download_tree(sftp, '/r', dest, lambda n: None)
    assert list(outside.iterdir()) == []


def test_inside_folder_accepts_the_folder_and_below_it(tmp_path):
    (tmp_path / 'a' / 'b').mkdir(parents=True)
    assert hpc.inside_folder(tmp_path / 'x', tmp_path) == tmp_path / 'x'
    assert hpc.inside_folder(tmp_path / 'a' / 'b' / 'y', tmp_path)
    with pytest.raises(hpc.HpcError):
        hpc.inside_folder(tmp_path.parent / 'z', tmp_path)


def test_downloads_beyond_the_limit_wait_and_can_be_stopped_while_waiting(monkeypatch):
    monkeypatch.setattr(hpc, '_fetch_slots', threading.BoundedSemaphore(1))
    waited = []
    holder_in, release = threading.Event(), threading.Event()

    def holder():
        with hpc.fetch_slot(threading.Event(), lambda: None):
            holder_in.set()
            release.wait(5)

    t = threading.Thread(target=holder)
    t.start()
    assert holder_in.wait(5)
    stop = threading.Event()
    stop.set()
    with pytest.raises(hpc.FetchCanceled):
        with hpc.fetch_slot(stop, lambda: waited.append(1)):
            pass
    assert waited == [1]
    release.set()
    t.join(5)
    with hpc.fetch_slot(threading.Event(), lambda: waited.append(2)):  # free again: no wait
        pass
    assert waited == [1]
