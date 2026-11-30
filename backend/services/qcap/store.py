"""Where QCap's model files and the Q3D dataset tables live, and how they get there.

The folder is ``app_paths.squadds_dir()``, shared with services/squadds::

    <app>/user_data/squadds/
        QCap/qcap/*.pt, QCap/qcap-fast/*.pt          the model files, in the Hugging Face repository's layout
        PlanarCapacitance/data/<table>/*.parquet     the dataset tables the browser reads (designs, layouts,
                                                     simulations, labels: ~32 MB of the dataset's ~250 MB)
        PlanarCapacitance/gds/...                    one design's GDS, fetched when that design is opened
        qcap_worker.log                              what the QCap worker printed

Both downloads are user actions, started from the panels' Download buttons, and never happen at startup. Files come
straight from the Hub's HTTPS ``resolve`` URLs at the revisions the installed SQuADDS release pins. Each goes into
``<file>.part`` and is checked against its sha256 before it is renamed into place, so a partial or altered file never
passes for a good one. The sha256 comes from the SQuADDS manifest for the models and from the Hub's LFS ids for the
tables.
"""
from __future__ import annotations

import hashlib
import importlib.util
import json
import os
import threading
import time
from pathlib import Path
from typing import Any, Callable

from backend.services import app_paths
from backend.services.squadds.store import Canceled, _open

MODEL_REPO = 'SQuADDS/QCap'
DATASET_REPO = 'SQuADDS/SQuADDS_PlanarCapacitance'
# the tables the browser and the comparison read (the embeddings, priors and model inputs are for training)
DATASET_TABLES = ('data/designs', 'data/layouts', 'data/simulations', 'data/labels')
HOMEPAGE = 'https://lfl-lab.github.io/SQuADDS/ml-paper/'
CITATION = ('S. A. Shanto et al., "QCap: a physics-corrected graph neural network for the '
            'capacitance matrix of any planar superconducting device layout" (2026), '
            'https://lfl-lab.github.io/SQuADDS/ml-paper/paper/')
MODELS = ('qcap', 'qcap-fast')
DISPLAY = {'qcap': 'QCap', 'qcap-fast': 'QCap-Fast'}
CHUNK = 256 * 1024  # bytes read per step of a download

# Published sizes of the model checkpoints, in bytes. The manifest gives only their sha256.
_SMALL_CHECKPOINT_SUFFIX = 'sall_all_s0.pt'
_SMALL_CHECKPOINT_BYTES = 4172218
_CHECKPOINT_BYTES = 8410606


class StoreError(RuntimeError):
    """SQuADDS or its manifest is missing, a download failed its checks, or a path is not a dataset GDS."""


def hub_url() -> str:
    """The Hugging Face Hub base URL, or the mirror (or local test server) in QUDES_HF_URL."""
    return (os.environ.get('QUDES_HF_URL') or 'https://huggingface.co').rstrip('/')


def model_dir() -> Path:
    """The folder holding the QCap model files."""
    return app_paths.squadds_dir() / 'QCap'


def dataset_dir() -> Path:
    """The folder holding the dataset tables and the fetched GDS files."""
    return app_paths.squadds_dir() / 'PlanarCapacitance'


def manifest() -> dict:
    """SQuADDS's model manifest: which files, their sha256 and the pinned revision.

    It is read from the installed package without importing it, because importing it would import torch.

    Raises
    ------
    StoreError
        If SQuADDS is not installed, or is older than 0.5 and has no QCap manifest.
    """
    spec = importlib.util.find_spec('squadds')
    if spec is None or not spec.origin:
        raise StoreError('SQuADDS is not installed')
    path = Path(spec.origin).parent / 'ml' / 'capacitance' / 'manifest.json'
    if not path.is_file():
        raise StoreError(f'This SQuADDS ({path.parent}) has no QCap manifest: SQuADDS 0.5 or newer is needed')
    return json.loads(path.read_text(encoding='utf-8'))


def dataset_revision() -> str:
    """The dataset commit the installed SQuADDS reads (its PlanarCapacitanceDB pin)."""
    from squadds.ml.capacitance.dataset import DATASET_REVISION  # pandas / pyarrow only, no torch

    return DATASET_REVISION


def model_files(name: str) -> list[dict]:
    """``[{path, sha256}]`` of one model's files: its checkpoints, and the learned prior of QCap-Fast."""
    entry = manifest()['models'][name]
    files = [{'path': c['path'], 'sha256': c['sha256']} for c in entry.get('checkpoints') or []]
    if entry.get('learned_prior'):
        checkpoint = entry['learned_prior']['checkpoint']
        files.append({'path': checkpoint['path'], 'sha256': checkpoint['sha256']})
    return files


def model_present(name: str) -> bool:
    """Whether all of a model's files are here.

    Only their presence is checked. The worker checks every sha256 when it loads them.
    """
    try:
        return all((model_dir() / f['path']).is_file() for f in model_files(name))
    except (StoreError, KeyError):
        return False


def models_status() -> list[dict]:
    """Per model, for the panel: whether it is downloaded and what the manifest says about it."""
    try:
        man = manifest()
    except StoreError as exc:
        return [{'key': k, 'name': DISPLAY[k], 'present': False, 'error': str(exc)} for k in MODELS]
    rows = []
    for key in MODELS:
        entry = man['models'].get(key) or {}
        rows.append({'key': key, 'name': DISPLAY[key], 'present': model_present(key), 'title': entry.get('title'),
                     'warning': entry.get('warning'), 'revision': entry.get('revision'),
                     'reference': entry.get('reference'), 'time': entry.get('time_x86'),
                     'default': key == man.get('default_model')})
    return rows


def dataset_present() -> bool:
    """Whether every table in ``DATASET_TABLES`` has at least one Parquet file here."""
    folder = dataset_dir()
    if not folder.is_dir():
        return False
    return all(any((folder / t).glob('*.parquet')) for t in DATASET_TABLES)


# --- listing what to fetch ------------------------------------------------------------------------------------------

def _read_json(url: str, opener) -> Any:
    """GET a JSON document through ``opener`` (``_open`` by default)."""
    stream, _, _ = (opener or _open)(url)
    try:
        return json.loads(stream.read().decode('utf-8'))
    finally:
        close = getattr(stream, 'close', None)
        if close:
            close()


def model_items(names=MODELS) -> list[dict]:
    """What a model download fetches: ``[{rel, url, dest, size, sha256}]``, with the published sizes."""
    man = manifest()
    items = []
    for name in names:
        revision = man['models'][name]['revision']
        for file in model_files(name):
            if file['path'].endswith(_SMALL_CHECKPOINT_SUFFIX):
                size = _SMALL_CHECKPOINT_BYTES
            else:
                size = _CHECKPOINT_BYTES
            items.append({'rel': file['path'], 'url': f'{hub_url()}/{MODEL_REPO}/resolve/{revision}/{file["path"]}',
                          'dest': model_dir() / file['path'], 'size': size, 'sha256': file['sha256']})
    return items


def dataset_items(opener=None) -> list[dict]:
    """What the dataset download fetches: every Parquet file of ``DATASET_TABLES`` at the pinned revision.

    Each item carries the size and sha256 (the LFS id) the Hub lists for it.

    Raises
    ------
    StoreError
        If the Hub lists no tables at that revision.
    """
    revision = dataset_revision()
    items = []
    for table in DATASET_TABLES:
        listing = _read_json(f'{hub_url()}/api/datasets/{DATASET_REPO}/tree/{revision}/{table}', opener)
        for file in listing:
            if file.get('type') != 'file' or not file['path'].endswith('.parquet'):
                continue
            lfs = file.get('lfs') or {}
            items.append({'rel': file['path'],
                          'url': f'{hub_url()}/datasets/{DATASET_REPO}/resolve/{revision}/{file["path"]}',
                          'dest': dataset_dir() / file['path'], 'size': int(file.get('size') or 0),
                          'sha256': lfs.get('oid')})
    if not items:
        raise StoreError(f'The Hub lists no tables for {DATASET_REPO} at {revision}')
    return items


def gds_item(rel: str) -> dict:
    """The download item of one design's GDS.

    ``rel`` is the layouts table's path, such as ``gds/atlas/q3d_cap_0001.gds``. It must stay inside the dataset's
    ``gds/`` folder.

    Raises
    ------
    StoreError
        If ``rel`` is not a dataset GDS path.
    """
    rel = rel.replace('\\', '/').lstrip('/')
    if '..' in rel.split('/') or not rel.startswith('gds/') or not rel.endswith('.gds'):
        raise StoreError(f'Not a dataset GDS path: {rel!r}')
    return {'rel': rel, 'url': f'{hub_url()}/datasets/{DATASET_REPO}/resolve/{dataset_revision()}/{rel}',
            'dest': dataset_dir() / rel, 'size': 0, 'sha256': None}


# --- fetching -------------------------------------------------------------------------------------------------------

def fetch(item: dict, opener=None, cancel: threading.Event | None = None,
          progress: Callable[[int], None] | None = None) -> Path:
    """Download one item into its ``dest`` through ``dest.part``.

    The length is checked against the server's and the sha256 against the published one when it is known. The part
    file is removed on any failure or cancel.

    Parameters
    ----------
    item : dict
        ``{rel, url, dest, size, sha256}`` as the ``*_items`` functions give them.
    opener : callable, optional
        ``opener(url) -> (stream, length, ...)``, ``_open`` by default.
    cancel : threading.Event, optional
        Set to stop the download, which then raises ``Canceled``.
    progress : callable, optional
        Called with the byte count of each chunk written.

    Returns
    -------
    Path
        ``dest``.
    """
    dest: Path = item['dest']
    dest.parent.mkdir(parents=True, exist_ok=True)
    part = dest.with_name(dest.name + '.part')
    stream, length, _ = (opener or _open)(item['url'])
    h = hashlib.sha256()
    try:
        with open(part, 'wb') as out:
            while True:
                if cancel is not None and cancel.is_set():
                    raise Canceled()
                chunk = stream.read(CHUNK)
                if not chunk:
                    break
                out.write(chunk)
                h.update(chunk)
                if progress:
                    progress(len(chunk))
        got = part.stat().st_size
        if length is not None and got != length:
            raise StoreError(f'{item["rel"]}: got {got} of {length} bytes')
        if item.get('sha256') and h.hexdigest() != item['sha256']:
            raise StoreError(f'{item["rel"]}: sha256 {h.hexdigest()[:12]} differs from the published '
                             f'{item["sha256"][:12]}; not kept')
    except BaseException:
        part.unlink(missing_ok=True)
        raise
    finally:
        close = getattr(stream, 'close', None)
        if close:
            close()
    os.replace(part, dest)
    return dest


class Downloader:
    """One download at a time per kind, in a background thread.

    ``state()`` is what the panel polls. ``list_items(opener)`` returns the items to fetch. The ones already here are
    skipped unless the download is forced.
    """

    def __init__(self, name: str, list_items: Callable[[Any], list[dict]], opener=None):
        self.name = name
        self._list = list_items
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

    def _add(self, n: int) -> None:
        """Count ``n`` more bytes done."""
        with self._lock:
            self._state['done_bytes'] = self._state.get('done_bytes', 0) + n

    def running(self) -> bool:
        """Whether the download thread is alive."""
        return self._thread is not None and self._thread.is_alive()

    def start(self, force: bool = False) -> dict:
        """Start the download unless one is running, and return the state either way."""
        with self._lock:
            if self.running():
                return dict(self._state)
            self._cancel.clear()
            self._state = {'state': 'running', 'file': None, 'done_bytes': 0, 'total_bytes': 0, 'files_done': 0,
                           'files_total': 0, 'error': None, 'started': time.time(), 'finished': None}
            self._thread = threading.Thread(target=self._run, args=(force,), daemon=True,
                                            name=f'qcap-{self.name}-download')
            self._thread.start()
            return dict(self._state)

    def cancel(self) -> dict:
        """Ask the running download to stop at its next chunk."""
        self._cancel.set()
        return self.state()

    def wait(self, timeout: float | None = None) -> None:
        """Wait for the download thread to finish."""
        if self._thread is not None:
            self._thread.join(timeout)

    def _run(self, force: bool) -> None:
        """The download thread: fetch every item, recording the progress and the outcome or error."""
        try:
            items = [i for i in self._list(self._opener) if force or not i['dest'].is_file()]
            self._set(files_total=len(items), total_bytes=sum(i['size'] for i in items))
            for item in items:
                self._set(file=item['rel'])
                fetch(item, self._opener, self._cancel, self._add)
                self._set(files_done=self.state()['files_done'] + 1)
            self._set(state='done', file=None, finished=time.time())
        except Canceled:
            self._set(state='cancelled', file=None, finished=time.time())
        except Exception as exc:  # noqa: BLE001 - whatever went wrong is shown in the panel
            self._set(state='error', error=f'{type(exc).__name__}: {exc}', finished=time.time())


models_download = Downloader('models', lambda opener: model_items())
dataset_download = Downloader('dataset', dataset_items)


_gds_locks: dict[str, threading.Lock] = {}
_gds_locks_guard = threading.Lock()


def ensure_gds(rel: str, opener=None) -> Path:
    """The local copy of one dataset GDS, fetched the first time it is asked for.

    Only one fetch per file runs at a time. Otherwise two views of the same design would write the same ``.part``
    file, which Windows refuses.
    """
    item = gds_item(rel)
    key = str(item['dest'])
    with _gds_locks_guard:
        lock = _gds_locks.setdefault(key, threading.Lock())
    with lock:
        if not item['dest'].is_file():
            fetch(item, opener)
    return item['dest']


def status() -> dict:
    """Everything the QCap panel shows: the models, the dataset, the downloads, links and licenses."""
    return {
        'models': models_status(),
        'models_dir': str(model_dir()),
        'models_download': models_download.state(),
        'dataset': {'present': dataset_present(), 'dir': str(dataset_dir()), 'repo': DATASET_REPO,
                    'download': dataset_download.state()},
        'repo': MODEL_REPO,
        'homepage': HOMEPAGE,
        'citation': CITATION,
        'license': {'models': 'MIT', 'dataset': 'CC-BY-4.0'},
    }
