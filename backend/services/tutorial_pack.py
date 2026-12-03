"""The tutorial pack: the tutorials' pictures and clips and the tutorial search model, an optional download.

An installed app carries only the getting-started tutorial's media. The rest, with the search model, is the tutorial
pack of its release (QuDeS-tutorials-<version>.zip, made by packaging/build_payload.py), which this module installs
into tools/tutorials: downloaded from the release, or from a file the user downloaded, for a computer that is offline.
backend/web_server.py serves that folder at /tutorials/media/ and /tutorials/search-model/. Until it is there, the
tutorials show their text and search uses its keyword layers.

The app's frontend/dist/tutorials/pack.json (written by the build) names the pack it wants and its SHA-256, and a pack
is installed only when its SHA-256 is that one. A source folder has no pack.json: Vite serves the media and the model
from frontend/public, so no pack is needed there.
"""
from __future__ import annotations

import hashlib
import json
import shutil
import threading
import zipfile
from pathlib import Path

from backend.services import app_paths

PACK_DIR = app_paths.ROOT / 'tools' / 'tutorials'
WANTED = app_paths.ROOT / 'frontend' / 'dist' / 'tutorials' / 'pack.json'
PARTS = ('media', 'search-model')
MAX_UNPACKED = 2**30  # bytes a pack may unpack to
CHUNK = 2**20

_lock = threading.Lock()
_job = {'state': 'idle', 'done': 0, 'total': 0, 'error': None}  # the download in progress (start_download)


class PackError(Exception):
    """A pack that cannot be installed, with the reason in words for the page."""


def _read(path: Path) -> dict | None:
    try:
        return json.loads(path.read_text(encoding='utf-8'))
    except (OSError, ValueError):
        return None


def wanted() -> dict | None:
    """What frontend/dist/tutorials/pack.json says of the pack this app wants; None in a source folder."""
    info = _read(WANTED)
    return info if info and info.get('sha256') and info.get('file') else None


def status() -> dict:
    """Whether the app needs a pack and has it: {needed, installed, outdated, pack, job}."""
    want = wanted()
    with _lock:
        job = dict(_job)
    if want is None:
        return {'needed': False, 'installed': True, 'outdated': False, 'pack': None, 'job': job}
    have = _read(PACK_DIR / 'pack.json')
    same = bool(have and have.get('sha256') == want['sha256'])
    pack = {key: want.get(key) for key in ('file', 'version', 'bytes', 'url')}
    return {'needed': True, 'installed': same, 'outdated': bool(have) and not same, 'pack': pack, 'job': job}


def _sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open('rb') as f:
        for block in iter(lambda: f.read(CHUNK), b''):
            digest.update(block)
    return digest.hexdigest()


def _member_path(name: str) -> tuple[str, ...]:
    """The parts of a zip member's path, refused unless it lies in one of PARTS."""
    parts = tuple(name.replace('\\', '/').split('/'))
    if (name.startswith(('/', '\\')) or ':' in name or not parts or parts[0] not in PARTS
            or any(p in ('', '.', '..') for p in parts[1:])):
        raise PackError(f'The pack holds a file outside its folders ({name}); it was not installed.')
    return parts


def install_file(path: Path) -> dict:
    """Install the pack in `path` once its SHA-256 is the one this app wants; returns the status.

    The pack is unpacked next to tools/tutorials and then put in its place, so a failed install leaves the pack that
    was there.

    Raises
    ------
    PackError
        In a source folder, for a file that is not this app's pack, or for a pack with files outside its folders.
    """
    want = wanted()
    if want is None:
        raise PackError('This app runs from its source folder, which has the tutorial media already.')
    if _sha256(path) != want['sha256']:
        raise PackError(f"This file is not the tutorial pack of QuDeS {want.get('version')} (its SHA-256 differs). "
                        f"The pack this app needs is {want['file']}.")
    new, old = PACK_DIR.with_name('tutorials.new'), PACK_DIR.with_name('tutorials.old')
    shutil.rmtree(new, ignore_errors=True)
    try:
        with zipfile.ZipFile(path) as z:
            members = [m for m in z.infolist() if not m.is_dir()]
            if sum(m.file_size for m in members) > MAX_UNPACKED:
                raise PackError('The pack unpacks to more than 1 GB; it was not installed.')
            for member in members:
                target = new.joinpath(*_member_path(member.filename))
                target.parent.mkdir(parents=True, exist_ok=True)
                with z.open(member) as src, target.open('wb') as dst:
                    shutil.copyfileobj(src, dst, CHUNK)
        (new / 'pack.json').write_text(json.dumps(want, indent=1) + '\n', encoding='utf-8')
        shutil.rmtree(old, ignore_errors=True)
        if PACK_DIR.exists():
            PACK_DIR.rename(old)
        new.rename(PACK_DIR)
    except zipfile.BadZipFile as exc:
        raise PackError(f'The pack is not a readable zip file ({exc}).') from exc
    finally:
        shutil.rmtree(new, ignore_errors=True)
        shutil.rmtree(old, ignore_errors=True)
    return status()


def upload_target() -> tuple[Path, int]:
    """Where an uploaded pack is written before install_file, and the most bytes it may have.

    Raises
    ------
    PackError
        In a source folder.
    """
    want = wanted()
    if want is None:
        raise PackError('This app runs from its source folder, which has the tutorial media already.')
    part = PACK_DIR.with_name('tutorials.upload')
    part.parent.mkdir(parents=True, exist_ok=True)
    return part, int(want['bytes'])


def start_download() -> dict:
    """Start downloading and installing the pack from its release; returns the status (job 'downloading').

    Raises
    ------
    PackError
        When this app has no address to download its pack from.
    """
    want = wanted()
    if want is None or not want.get('url'):
        raise PackError('This app has no address to download its tutorial pack from: download the file from the '
                        'release page and use Install from file.')
    with _lock:
        if _job['state'] == 'downloading':
            return status()
        _job.update(state='downloading', done=0, total=int(want['bytes']), error=None)
    threading.Thread(target=_download, args=(want,), daemon=True).start()
    return status()


def _download(want: dict) -> None:
    import httpx

    part = PACK_DIR.with_name('tutorials.download')
    part.parent.mkdir(parents=True, exist_ok=True)
    try:
        with httpx.stream('GET', want['url'], follow_redirects=True, timeout=httpx.Timeout(60, connect=20)) as r:
            if r.status_code != 200:
                raise PackError(f"The download failed (HTTP {r.status_code}). If the release is not public, download "
                                f"{want['file']} from its release page and use Install from file.")
            with part.open('wb') as f:
                for chunk in r.iter_bytes(CHUNK):
                    with _lock:
                        _job['done'] += len(chunk)
                        if _job['done'] > _job['total']:
                            raise PackError(f"The download is larger than the tutorial pack ({want['file']}).")
                    f.write(chunk)
        install_file(part)
        with _lock:
            _job.update(state='done')
    except (PackError, OSError, httpx.HTTPError) as exc:
        with _lock:
            _job.update(state='error', error=str(exc) or type(exc).__name__)
    finally:
        part.unlink(missing_ok=True)


def remove() -> dict:
    """Remove the installed pack; returns the status."""
    shutil.rmtree(PACK_DIR, ignore_errors=True)
    return status()
