"""The optional tutorial pack: what the app wants, installing it from a file or a download, and its routes."""
from __future__ import annotations

import hashlib
import io
import json
import time
import zipfile

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from backend.api import tutorials as tutorials_api
from backend.api.hpc import local_only
from backend.services import tutorial_pack as tp


def _zip(files: dict[str, bytes]) -> bytes:
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, 'w') as z:
        for name, data in files.items():
            z.writestr(name, data)
    return buf.getvalue()


PACK = _zip({'media/manifest.json': b'{"place-qubit/move": {"clip": true}}', 'media/place-qubit/move.webm': b'clip',
             'search-model/meta.json': b'{}'})


@pytest.fixture
def app_root(tmp_path, monkeypatch):
    """An installed app's folders, wanting PACK; returns the folder the pack installs into."""
    monkeypatch.setattr(tp, 'PACK_DIR', tmp_path / 'tools' / 'tutorials')
    monkeypatch.setattr(tp, 'WANTED', tmp_path / 'frontend' / 'dist' / 'tutorials' / 'pack.json')
    monkeypatch.setitem(tp._job, 'state', 'idle')  # pylint: disable=protected-access
    want(tmp_path, PACK)
    return tmp_path / 'tools' / 'tutorials'


def want(root, data: bytes, url: str | None = None) -> None:
    tp.WANTED.parent.mkdir(parents=True, exist_ok=True)
    tp.WANTED.write_text(json.dumps({'file': 'QuDeS-tutorials-1.0.0.zip', 'version': '1.0.0', 'bytes': len(data),
                                     'sha256': hashlib.sha256(data).hexdigest(), 'files': 3, 'url': url}))


def test_a_source_folder_needs_no_pack(tmp_path, monkeypatch):
    monkeypatch.setattr(tp, 'WANTED', tmp_path / 'missing' / 'pack.json')
    assert tp.status()['needed'] is False and tp.status()['installed'] is True
    with pytest.raises(tp.PackError, match='source folder'):
        tp.install_file(tmp_path / 'x.zip')
    with pytest.raises(tp.PackError, match='source folder'):
        tp.upload_target()


def test_the_pack_installs_from_its_file_and_is_removed(app_root, tmp_path):
    assert tp.status() == {'needed': True, 'installed': False, 'outdated': False, 'job': tp.status()['job'],
                           'pack': {'file': 'QuDeS-tutorials-1.0.0.zip', 'version': '1.0.0', 'bytes': len(PACK),
                                    'url': None}}
    (tmp_path / 'pack.zip').write_bytes(PACK)
    assert tp.install_file(tmp_path / 'pack.zip')['installed'] is True
    assert (app_root / 'media' / 'place-qubit' / 'move.webm').read_bytes() == b'clip'
    assert (app_root / 'search-model' / 'meta.json').is_file()
    assert sorted(p.name for p in app_root.parent.iterdir()) == ['tutorials']  # no .new or .old left
    # A new version wants another pack: the old one is outdated until it is replaced.
    want(tmp_path, PACK + b'x')
    assert tp.status()['outdated'] is True and tp.status()['installed'] is False
    assert tp.remove()['outdated'] is False and not app_root.exists()


def test_a_file_that_is_not_the_wanted_pack_changes_nothing(app_root, tmp_path):
    (tmp_path / 'pack.zip').write_bytes(PACK)
    tp.install_file(tmp_path / 'pack.zip')
    (tmp_path / 'other.zip').write_bytes(_zip({'media/manifest.json': b'{}'}))
    with pytest.raises(tp.PackError, match='SHA-256 differs.*QuDeS-tutorials-1.0.0.zip'):
        tp.install_file(tmp_path / 'other.zip')
    assert (app_root / 'media' / 'place-qubit' / 'move.webm').read_bytes() == b'clip'


@pytest.mark.parametrize('name', ['../evil.txt', 'media/../../evil.txt', '/abs.txt', 'C:/x.txt', 'other/x.txt',
                                  'media//x.txt'])
def test_a_pack_with_files_outside_its_folders_is_refused(app_root, tmp_path, name):
    data = _zip({'media/manifest.json': b'{}', name: b'x'})
    want(tmp_path, data)
    (tmp_path / 'pack.zip').write_bytes(data)
    with pytest.raises(tp.PackError, match='outside its folders'):
        tp.install_file(tmp_path / 'pack.zip')
    assert not app_root.exists() and not (tmp_path / 'evil.txt').exists()


def test_a_damaged_pack_is_refused(app_root, tmp_path):
    want(tmp_path, b'not a zip')
    (tmp_path / 'pack.zip').write_bytes(b'not a zip')
    with pytest.raises(tp.PackError, match='not a readable zip'):
        tp.install_file(tmp_path / 'pack.zip')


def test_without_an_address_the_app_installs_from_a_file_only(app_root):
    with pytest.raises(tp.PackError, match='Install from file'):
        tp.start_download()


class _Response:
    def __init__(self, status, body):
        self.status_code, self.body = status, body

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        return False

    def iter_bytes(self, size):
        for i in range(0, len(self.body), size):
            yield self.body[i:i + size]


def _wait(state='downloading'):
    for _ in range(200):
        if tp.status()['job']['state'] != state:
            return tp.status()
        time.sleep(0.01)
    raise AssertionError('the download did not finish')


def test_the_pack_downloads_from_its_release(app_root, tmp_path, monkeypatch):
    import httpx
    want(tmp_path, PACK, url='https://example.invalid/QuDeS-tutorials-1.0.0.zip')
    asked = []
    monkeypatch.setattr(httpx, 'stream', lambda method, url, **kw: asked.append(url) or _Response(200, PACK))
    assert tp.start_download()['job']['state'] == 'downloading'
    done = _wait()
    assert done['installed'] is True and done['job']['state'] == 'done' and done['job']['done'] == len(PACK)
    assert asked == ['https://example.invalid/QuDeS-tutorials-1.0.0.zip']
    assert not (app_root.parent / 'tutorials.download').exists()


def test_a_failed_download_says_how_to_install_from_a_file(app_root, tmp_path, monkeypatch):
    import httpx
    want(tmp_path, PACK, url='https://example.invalid/pack.zip')
    monkeypatch.setattr(httpx, 'stream', lambda method, url, **kw: _Response(404, b''))
    tp.start_download()
    done = _wait()
    error = str(done['job']['error'])
    assert done['job']['state'] == 'error' and 'HTTP 404' in error
    assert 'Install from file' in error and done['installed'] is False


@pytest.fixture
def client(app_root):
    app = FastAPI()
    app.include_router(tutorials_api.router)
    app.dependency_overrides[local_only] = lambda: None
    return TestClient(app)


def test_the_routes_upload_check_and_remove_the_pack(client, app_root):
    assert client.get('/api/tutorials/pack').json()['installed'] is False
    bad = client.put('/api/tutorials/pack', content=PACK[:-1] + b'!')
    assert bad.status_code == 400 and 'SHA-256 differs' in bad.json()['detail']
    big = client.put('/api/tutorials/pack', content=PACK + b'more')
    assert big.status_code == 400 and 'larger than the tutorial pack' in big.json()['detail']
    ok = client.put('/api/tutorials/pack', content=PACK, headers={'content-type': 'application/octet-stream'})
    assert ok.status_code == 200 and ok.json()['installed'] is True
    assert not (app_root.parent / 'tutorials.upload').exists()
    assert client.post('/api/tutorials/pack/download').status_code == 400  # no address to download from
    assert client.delete('/api/tutorials/pack').json()['installed'] is False


def test_the_routes_answer_this_computer_only(app_root):
    app = FastAPI()
    app.include_router(tutorials_api.router)
    assert TestClient(app, client=('10.0.0.5', 1234)).get('/api/tutorials/pack').status_code == 403
