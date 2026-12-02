"""Where the SQuADDS database lives, how it gets there, and the environment that keeps its libraries in the app.

The folder is ``app_paths.squadds_dir()``, which QUDES_SQUADDS_DIR moves::

    <app>/user_data/squadds/
        SQuADDS_DB/<file>.json                the database files, as published on the Hugging Face Hub
        SQuADDS_DB/manifest.json              which revision, when, how big
        hf/ mpl/ numba/ tmp/                  Hugging Face, matplotlib and numba caches and the worker's temp folder
        worker.log                            what the worker printed (SQuADDS prints a lot)

The download is a user action, started from the panel's Download button. Nothing is fetched at startup or by a query.
The files are read straight from the Hub's HTTPS ``resolve`` URLs, with no Hugging Face cache involved, into
``<file>.part`` and renamed when complete. An interrupted download therefore never leaves a partial file that looks
finished.
"""
from __future__ import annotations

import json
import os
import threading
import time
import urllib.request
from pathlib import Path
from typing import Any, Callable

from backend.services import app_paths
from backend.services import child_env as env_util

REPO = 'SQuADDS/SQuADDS_DB'
HOMEPAGE = 'https://lfl-lab.github.io/SQuADDS'
CITATION = ('S. Shanto et al., "SQuADDS: A validated design database and simulation workflow for superconducting qubit '
            'design", Quantum 8, 1465 (2024), doi:10.22331/q-2024-09-09-1465')
# The files the panel's systems need (qubit + quarter-wave resonator), with their published sizes for the progress bar
# before the server says. The half-wave and interdigital-capacitor sets (~220 MB more) are not used.
FILES: tuple[dict[str, Any], ...] = (
    {'name': 'qubit-TransmonCross-cap_matrix.json',
     'what': 'TransmonCross qubits with a readout claw (Q3D capacitance matrices)',
     'size': 8316283},
    {'name': 'cavity_claw-RouteMeander-eigenmode.json',
     'what': 'Meandered resonators coupled through a CoupledLineTee (HFSS eigenmode)',
     'size': 3742310},
)
MANIFEST = 'manifest.json'
CHUNK = 256 * 1024  # bytes read per step of a download
TIMEOUT_S = 60  # network timeout of one request, in seconds
_JSON_SNIFF_BYTES = 64  # bytes read from a finished download to check that it is JSON


def base_url() -> str:
    """Where the files are read from: the Hub, or the mirror (or local test server) in QUDES_SQUADDS_URL."""
    return (os.environ.get('QUDES_SQUADDS_URL') or f'https://huggingface.co/datasets/{REPO}/resolve/main').rstrip('/')


def data_dir() -> Path:
    """The SQuADDS folder: the database, the library caches and the worker log."""
    return app_paths.squadds_dir()


def dataset_dir() -> Path:
    """The folder holding the database files."""
    return data_dir() / 'SQuADDS_DB'


def child_env(base: dict | None = None) -> dict:
    """The environment of the SQuADDS worker.

    Every cache and temp folder of the libraries it imports (Hugging Face, matplotlib, numba, and pyaedt's logs
    through the temp folder) is put inside ``data_dir()``. The Hugging Face libraries are set offline, because the
    files are already here and a query never downloads.
    """
    root = data_dir()
    folders = {'hf': root / 'hf', 'mpl': root / 'mpl', 'numba': root / 'numba', 'tmp': root / 'tmp'}
    for folder in folders.values():
        folder.mkdir(parents=True, exist_ok=True)
    env = env_util.clean_env(base)  # without the app's and other secrets
    env.update({
        'HF_HOME': str(folders['hf']),
        'HF_HUB_CACHE': str(folders['hf'] / 'hub'),
        'HUGGINGFACE_HUB_CACHE': str(folders['hf'] / 'hub'),
        'HF_DATASETS_CACHE': str(folders['hf'] / 'datasets'),
        'HF_HUB_OFFLINE': '1',
        'HF_DATASETS_OFFLINE': '1',
        'HF_HUB_DISABLE_TELEMETRY': '1',
        'MPLCONFIGDIR': str(folders['mpl']),
        'MPLBACKEND': 'Agg',
        'NUMBA_CACHE_DIR': str(folders['numba']),
        'TMP': str(folders['tmp']),
        'TEMP': str(folders['tmp']),
        'TMPDIR': str(folders['tmp']),
        'QISKIT_METAL_HEADLESS': '1',
        'PYTHONIOENCODING': 'utf-8',
        'PYTHONUNBUFFERED': '1',
    })
    return env


def files_status() -> list[dict]:
    """Per database file: its name, description, published size, whether it is here and its size on disk."""
    folder = dataset_dir()
    rows = []
    for file in FILES:
        path = folder / file['name']
        rows.append({'name': file['name'], 'what': file['what'], 'size': file['size'], 'present': path.is_file(),
                     'bytes': path.stat().st_size if path.is_file() else 0})
    return rows


def downloaded() -> bool:
    """Whether every database file is here."""
    return all(f['present'] for f in files_status())


def manifest() -> dict | None:
    """The download's manifest.json, or None when there is none."""
    try:
        return json.loads((dataset_dir() / MANIFEST).read_text(encoding='utf-8'))
    except (OSError, ValueError):
        return None


# --- download ---------------------------------------------------------------------------------------------------------

class Canceled(Exception):
    """A download stopped by the user."""


def _open(url: str):
    """Open ``url``: ``(stream with .read(n), length or None, revision or None)``. Replaced in tests."""
    req = urllib.request.Request(url, headers={'User-Agent': 'QuDeS'})
    resp = urllib.request.urlopen(req, timeout=TIMEOUT_S)  # noqa: S310 - https to the Hub (or the configured mirror)
    length = resp.headers.get('Content-Length')
    return resp, (int(length) if length and length.isdigit() else None), resp.headers.get('X-Repo-Commit')


class Downloader:
    """One download at a time, in a background thread. ``state()`` is what the panel polls."""

    def __init__(self, opener: Callable[[str], tuple] | None = None):
        self._opener = opener
        self._lock = threading.Lock()
        self._thread: threading.Thread | None = None
        self._cancel = threading.Event()
        self._state: dict[str, Any] = {'state': 'idle'}

    def state(self) -> dict:
        """A copy of the download's state."""
        with self._lock:
            return dict(self._state)

    def _set(self, **kw) -> None:
        with self._lock:
            self._state.update(kw)

    def running(self) -> bool:
        """Whether the download thread is alive."""
        return self._thread is not None and self._thread.is_alive()

    def start(self, force: bool = False) -> dict:
        """Start downloading the files not here yet (all of them with ``force``), and return the state."""
        with self._lock:
            if self.running():
                return dict(self._state)
            todo = [f for f in FILES if force or not (dataset_dir() / f['name']).is_file()]
            self._cancel.clear()
            self._state = self.initial(todo)
            self._thread = threading.Thread(target=self._run, args=(todo,), daemon=True, name='squadds-download')
            self._thread.start()
            return dict(self._state)

    @staticmethod
    def initial(todo: list[dict]) -> dict:
        """The state of a download of ``todo`` that has just started."""
        return {'state': 'running', 'file': None, 'done_bytes': 0, 'total_bytes': sum(f['size'] for f in todo),
                'files_done': 0, 'files_total': len(todo), 'error': None, 'started': time.time(), 'finished': None}

    def cancel(self) -> dict:
        """Ask the running download to stop at its next chunk."""
        self._cancel.set()
        return self.state()

    def wait(self, timeout: float | None = None) -> None:
        """Wait for the download thread to finish."""
        if self._thread is not None:
            self._thread.join(timeout)

    def _run(self, todo: list[dict]) -> None:
        """The download thread: fetch every file, then write the manifest; record the outcome or error."""
        folder = dataset_dir()
        try:
            folder.mkdir(parents=True, exist_ok=True)
            revision = None
            for file in todo:
                revision = self._fetch(file, folder) or revision
                self._set(files_done=self.state()['files_done'] + 1)
            old = manifest() or {}
            sizes = {**(old.get('files') or {}), **{f['name']: (folder / f['name']).stat().st_size for f in todo}}
            (folder / MANIFEST).write_text(json.dumps({
                'repo': REPO, 'source': base_url(), 'revision': revision or old.get('revision'),
                'downloaded_at': time.strftime('%Y-%m-%d %H:%M:%S'), 'files': sizes}, indent=1), encoding='utf-8')
            self._set(state='done', file=None, finished=time.time())
        except Canceled:
            self._set(state='cancelled', file=None, finished=time.time())
        except Exception as exc:  # noqa: BLE001 - whatever went wrong is shown in the panel
            self._set(state='error', error=f'{type(exc).__name__}: {exc}', finished=time.time())

    def _fetch(self, f: dict, folder: Path) -> str | None:
        """Download one file through its ``.part`` file and return the Hub revision it came from.

        The length is checked against the server's, and the start of the file must look like JSON, so an error page
        never passes for the database.
        """
        self._set(file=f['name'])
        part = folder / (f['name'] + '.part')
        stream, length, revision = (self._opener or _open)(f'{base_url()}/{f["name"]}')
        if length and length != f['size']:  # the published size changed: count with the real one
            self._set(total_bytes=self.state()['total_bytes'] - f['size'] + length)
        try:
            with open(part, 'wb') as out:
                while True:
                    if self._cancel.is_set():
                        raise Canceled()
                    chunk = stream.read(CHUNK)
                    if not chunk:
                        break
                    out.write(chunk)
                    self._set(done_bytes=self.state()['done_bytes'] + len(chunk))
        except BaseException:
            part.unlink(missing_ok=True)
            raise
        finally:
            close = getattr(stream, 'close', None)
            if close:
                close()
        if length is not None and part.stat().st_size != length:
            got = part.stat().st_size
            part.unlink(missing_ok=True)
            raise OSError(f'{f["name"]}: got {got} of {length} bytes')
        try:
            with open(part, 'rb') as fh:
                head = fh.read(_JSON_SNIFF_BYTES).lstrip()
            if not head.startswith((b'[', b'{')):
                raise ValueError(f'{f["name"]} is not a JSON file')
        except BaseException:
            part.unlink(missing_ok=True)
            raise
        os.replace(part, folder / f['name'])
        return revision


downloader = Downloader()


def status() -> dict:
    """Everything the SQuADDS panel shows about the database and its download."""
    files = files_status()
    return {
        'downloaded': all(f['present'] for f in files),
        'data_dir': str(data_dir()),
        'dataset_dir': str(dataset_dir()),
        'files': files,
        'download_bytes': sum(f['size'] for f in files if not f['present']),
        'manifest': manifest(),
        'download': downloader.state(),
        'repo': REPO,
        'homepage': HOMEPAGE,
        'citation': CITATION,
    }
