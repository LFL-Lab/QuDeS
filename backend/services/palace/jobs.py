"""Palace jobs on the HPC: upload the bundle, sbatch it, fetch the results.

The jobs run on the SSH login of the host in use (``services/hpc.py`` ``session``) and store their records in the same
file as the AEDT jobs, with ``kind='palace'``. A Palace record has no ``local_aedt``, and its ``local_dir`` is the bundle
folder. ``hpc.refresh()`` keeps their Slurm state up to date and calls ``hpc.fetch()`` when one completes, which hands
Palace jobs to ``fetch()`` here.
"""
from __future__ import annotations

import json
import os
import posixpath
import re
import stat
import threading
import time
import uuid
from pathlib import Path

from backend.services import hpc
from backend.services.palace import slurm
from backend.services.palace.manifest import GDS_NAME

# What a download brings back: the answer and the inputs that produced it, not the mesh or the field files.
RESULT_FILES = ('results.json', 'palace.json', 'mesh_tags.json', 'manifest.json')

# Files of an earlier local run that only go up when the manifest says the job uses that mesh.
_LOCAL_RUN_FILES = {'mesh.msh', 'mesh_tags.json', 'palace.json', 'results.json'}

_TOUCHSTONE_NAME = re.compile(r'.+\.s\d+p')  # a driven run's <name>.s<N>p


def submit(bundle_dir: str, remote_base: str, opts: dict, auto_fetch: bool = True) -> dict:
    """Upload the bundle folder, write job.sh and sbatch it.

    Parameters
    ----------
    bundle_dir : str
        The local bundle folder.
    remote_base : str
        The remote folder under which the job's own folder is made.
    opts : dict
        The Slurm options (see ``slurm.job_script``).
    auto_fetch : bool
        Download the results when the job completes.

    Returns
    -------
    dict
        The new job record, in state 'UPLOADING'. The upload runs in the background and the record tracks it.

    Raises
    ------
    hpc.HpcError
        When a bundle file is missing or there is no HPC session.
    """
    local = Path(bundle_dir)
    for needed in (GDS_NAME, 'manifest.json', slurm.RUNNER_NAME):
        if not (local / needed).is_file():
            raise hpc.HpcError(f'{needed} is missing in {local} - build the Palace bundle first.')
    slurm.job_script(opts)  # bad settings raise here, before anything is uploaded
    hpc.session._require()
    job = {
        'id': uuid.uuid4().hex[:10], 'kind': 'palace', 'name': opts.get('job_name') or local.name,
        'local_dir': str(local), 'local_aedt': None, 'host': hpc.session.host, 'port': hpc.session.port,
        'user': hpc.session.user,
        'remote_dir': None, 'slurm_id': None, 'state': 'UPLOADING', 'progress': 0.0,
        'submitted_at': time.time(), 'finished_at': None, 'elapsed': None, 'message': '',
        'auto_fetch': bool(auto_fetch), 'fetch': None, 'opts': opts,
    }
    hpc._add_job(job)
    hpc._thread(_submit_worker, job['id'], local, remote_base, opts)
    return job


def upload_names(local: Path) -> set[str]:
    """The names of the bundle files that go up.

    That is all of them, except the mesh and result files of an earlier local run unless the manifest says the job
    uses that mesh (``mesh.prebuilt``). A stale or unused mesh.msh can be hundreds of MB.
    """
    names = {path.name for path in local.iterdir() if path.is_file()}
    try:
        manifest = json.loads((local / 'manifest.json').read_text(encoding='utf-8'))
        prebuilt = bool(manifest.get('mesh', {}).get('prebuilt'))
    except (OSError, ValueError, AttributeError):
        prebuilt = False
    if not prebuilt:
        names -= _LOCAL_RUN_FILES
    return names


def _submit_worker(job_id: str, local: Path, remote_base: str, opts: dict):
    """Upload the bundle and sbatch it, recording progress and the outcome on the job."""
    try:
        sftp = hpc.session.sftp()
        try:
            remote_dir = hpc._new_remote_dir(sftp, remote_base, local.name)
            hpc._update(job_id, remote_dir=remote_dir, message='Uploading the bundle')
            names = upload_names(local)
            files = [path for path in sorted(local.iterdir()) if path.is_file() and path.name in names]
            total_bytes = max(sum(path.stat().st_size for path in files), 1)
            sent_bytes = 0
            for path in files:
                sftp.put(str(path), posixpath.join(remote_dir, path.name))
                sent_bytes += path.stat().st_size
                hpc._update(job_id, progress=round(sent_bytes / total_bytes, 3))
            with sftp.open(posixpath.join(remote_dir, 'job.sh'), 'w') as fh:
                fh.write(slurm.job_script(opts))
        finally:
            sftp.close()
        slurm_id = hpc._sbatch(remote_dir, 'job.sh')
        hpc._update(job_id, slurm_id=slurm_id, state='PENDING', progress=1.0,
                    message=f'Submitted as Slurm job {slurm_id}')
    except Exception as exc:
        hpc._update(job_id, state='SUBMIT_FAILED', message=str(exc) or type(exc).__name__)


def _target(job: dict, dest_dir: str | None) -> Path:
    """Where results go: ``dest_dir`` when given, else ``<bundle>/results``."""
    if dest_dir and str(dest_dir).strip():
        return Path(dest_dir).expanduser()
    return Path(job['local_dir']) / 'results'


def _uploaded_job(job_id: str) -> dict:
    """The job's record; HpcError when it has no remote folder (nothing to download)."""
    job = hpc.get_job(job_id)
    if not job.get('remote_dir'):
        raise hpc.HpcError('The job has no remote folder.')
    return job


def fetch_info(job_id: str, dest_dir: str | None = None) -> dict:
    """What a download of the job would do, and the result files already in the target folder.

    Returns
    -------
    dict
        ``{'bytes': None, 'remote_path', 'default_dir', 'name', 'existing': [{name, path, kind, bytes, modified}]}``.
    """
    job = _uploaded_job(job_id)
    target = _target(job, dest_dir)
    existing = []
    for name in RESULT_FILES:
        path = target / name
        if path.is_file():
            info = path.stat()
            existing.append({'name': name, 'path': str(path), 'kind': 'results', 'bytes': info.st_size,
                             'modified': info.st_mtime})
    return {'bytes': None, 'remote_path': job['remote_dir'], 'default_dir': str(target), 'name': job['name'],
            'existing': existing}


def fetch(job_id: str, dest_dir: str | None = None) -> dict:
    """Start downloading the job's results in the background.

    The download brings results.json, the Palace config, tags and manifest, ``postpro/*.csv|json``, ``view/*.npz``
    (the final mesh and the saved fields, for the Results page) and the Slurm logs into ``<bundle>/results``, or into
    ``dest_dir``.

    Returns
    -------
    dict
        The job record with its ``fetch`` state. When a download is running already, the record as it is.

    Raises
    ------
    hpc.HpcError
        When the job has no remote folder or the target folder cannot be made.
    """
    job = _uploaded_job(job_id)
    target = _target(job, dest_dir)
    try:
        target.mkdir(parents=True, exist_ok=True)
    except OSError as exc:
        raise hpc.HpcError(f'Cannot use {target}: {exc}') from exc
    if not hpc.claim_fetch(job_id):  # one is running already
        return hpc.get_job(job_id)
    try:
        job = hpc._update(job_id, fetch={'state': 'running', 'done_bytes': 0, 'total_bytes': None,
                                         'started_at': time.time(), 'message': 'Starting download',
                                         'dest_dir': str(target)})
        hpc._thread(_fetch_worker, job, target)
    except BaseException:
        hpc._fetch_events.pop(job_id, None)
        raise
    return job


def _is_dir(entry) -> bool:
    """Whether an SFTP listing entry is a folder."""
    return stat.S_ISDIR(entry.st_mode or 0)


def _is_file(entry) -> bool:
    """Whether an SFTP listing entry is a regular file (not a folder, link, pipe or device)."""
    return stat.S_ISREG(entry.st_mode or 0)


def _add_subfolder(sftp, remote_dir: str, target: Path, folder: str, suffixes, pairs: list, sizes: dict) -> None:
    """Make ``target/folder`` and queue the remote folder's regular files that end in one of ``suffixes``."""
    (target / folder).mkdir(exist_ok=True)
    for entry in sftp.listdir_attr(posixpath.join(remote_dir, folder)):
        if entry.filename.endswith(suffixes) and _is_file(entry) and hpc.safe_name(entry.filename):
            remote = posixpath.join(remote_dir, folder, entry.filename)
            pairs.append((remote, target / folder / entry.filename))
            sizes[remote] = entry.st_size or 0


def _fetch_worker(job: dict, target: Path):
    """Download the job's result files, recording progress and the outcome on the job."""
    remote_dir, done_bytes = job['remote_dir'], 0
    stop = hpc._fetch_events.setdefault(job['id'], threading.Event())
    started = (job.get('fetch') or {}).get('started_at') or time.time()
    def waiting():
        hpc._update(job['id'], fetch={'state': 'running', 'done_bytes': 0, 'started_at': started,
                                      'message': 'Waiting for another download to finish', 'dest_dir': str(target)})

    def check_stop(_n):
        if stop.is_set():
            raise hpc.FetchCanceled()

    try:
        with hpc.fetch_slot(stop, waiting):
            sftp = hpc.session.sftp()
            try:
                # Names from the cluster become local file names, so only plain ones (no folder parts, no '..',
                # nothing Windows reads otherwise) of regular files are taken: a link on the cluster could point
                # anywhere there, and a pipe would never end. Nothing can land outside the results folder.
                entries = {entry.filename: entry for entry in sftp.listdir_attr(remote_dir)
                           if hpc.safe_name(entry.filename)}
                wanted = [name for name in entries if _is_file(entries[name]) and
                          (name in RESULT_FILES or name.startswith('slurm-') or _TOUCHSTONE_NAME.fullmatch(name))]
                pairs = [(posixpath.join(remote_dir, name), target / name) for name in wanted]
                sizes = {posixpath.join(remote_dir, name): entries[name].st_size or 0 for name in wanted}
                if 'view' in entries and _is_dir(entries['view']):  # the Results page's mesh and fields
                    _add_subfolder(sftp, remote_dir, target, 'view', '.npz', pairs, sizes)
                if 'postpro' in entries and _is_dir(entries['postpro']):
                    _add_subfolder(sftp, remote_dir, target, 'postpro', ('.csv', '.json'), pairs, sizes)
                if 'results.json' not in wanted:
                    raise hpc.HpcError(f'No results.json in {remote_dir} - did the job run? See the Slurm log.')
                total_bytes = sum(sizes.values())  # view/ and postpro/ count too, so progress never passes 100 %
                for remote, local in pairs:
                    check_stop(0)
                    # Into a part file, then renamed, so the Results page never reads a half-written file
                    hpc._get_file(sftp, remote, local, check_stop, root=target)
                    done_bytes += local.stat().st_size
                    hpc._update(job['id'], fetch={'state': 'running', 'done_bytes': done_bytes,
                                                  'total_bytes': total_bytes or None, 'started_at': started,
                                                  'message': f'Got {local.name}', 'dest_dir': str(target)})
            finally:
                sftp.close()
        hpc._update(job['id'], fetch={'state': 'done', 'done_bytes': done_bytes, 'dest_dir': str(target),
                                      'message': f'Downloaded {len(pairs)} file(s) to {target}'})
    except hpc.FetchCanceled:
        hpc._update(job['id'], fetch={'state': 'cancelled', 'done_bytes': done_bytes, 'dest_dir': str(target),
                                      'message': 'Download stopped (files already copied stay in the folder)'})
    except Exception as exc:
        hpc._update(job['id'], fetch={'state': 'failed', 'done_bytes': done_bytes, 'dest_dir': str(target),
                                      'message': str(exc) or type(exc).__name__})
    finally:
        hpc._fetch_events.pop(job['id'], None)  # releases the claim, so a later download can start
