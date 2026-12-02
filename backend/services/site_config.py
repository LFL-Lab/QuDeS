"""Site- and user-specific settings, kept out of the code so the code can be public.

They hold the HPC clusters, the storage places a remote folder starts from, and the local Palace. They are read from
the first of these files that exists::

    $ANSYS_SIM_SITE_CONFIG
    <app>/config/site.json                   (git-ignored)
    <app>/user_data/settings/site.json       (for installed copies)
    <app>/config/site.example.json           (placeholders)
"""
from __future__ import annotations

import json
import os
import re
from pathlib import Path
from backend.services import app_paths

ROOT = Path(__file__).resolve().parents[2]

# Keys of the first cluster that another cluster without them takes over, for clusters that share file systems and
# modules.
_SHARED_CLUSTER_KEYS = ('storage', 'default_subfolder', 'default_setup', 'palace', 'probe_roots')
# Where the HPC page looks for the user's scratch and project folders, as shell globs: <root>/<user> for scratch and
# <root>/<account> for each Slurm account. They match the usual names (/scratch, /scratch1, /project, ...). A site
# whose folders are named otherwise lists its own in ``probe_roots``.
DEFAULT_PROBE_ROOTS = {'scratch': ['/scratch*'], 'project': ['/project*']}
# Most MPI processes the local Palace gets by default.
_DEFAULT_LOCAL_NP_MAX = 8


def _candidates() -> list[Path]:
    """Return the site files to try, in order."""
    env = os.environ.get('ANSYS_SIM_SITE_CONFIG')
    return ([Path(env)] if env else []) + [
        ROOT / 'config' / 'site.json',
        app_paths.settings_dir() / 'site.json',
        ROOT / 'config' / 'site.example.json',
    ]


def load() -> dict:
    """Read the first site file that exists.

    Returns
    -------
    dict
        Its settings plus ``_source``, the file's path, or ``{'_source': None}`` when there is none.

    Raises
    ------
    ValueError
        If the file exists but cannot be read as JSON.
    """
    for path in _candidates():
        if path.is_file():
            try:
                data = json.loads(path.read_text(encoding='utf-8'))
            except (OSError, ValueError) as exc:
                raise ValueError(f'Could not read {path}: {exc}') from exc
            return {**data, '_source': str(path)}
    return {'_source': None}


def hpc(host: str | None = None) -> dict:
    """Return the site's cluster on `host`, or the first cluster when no host is given or none matches.

    Parameters
    ----------
    host : str, optional
        The cluster's login host, compared case-insensitively.

    Returns
    -------
    dict
        ``{'name', 'host', 'port', 'storage': [{name, path?}], 'default_subfolder', 'partitions': [{name, purpose}],
        'default_partition', 'default_setup', 'palace', 'resources', 'jobs', 'probe_roots', 'source', 'clusters'}``,
        where ``clusters`` is ``[{name, host, port, jobs}]`` for every cluster with a host.

        ``jobs`` lists the job types the cluster runs (from ``JOB_KINDS``, all by default), so a cluster can be set
        to run Palace only. ``default_setup`` is the shell lines, such as module loads, that pre-fill the HPC page's
        "Setup commands". The file may give it as a string or a list of lines.

    Notes
    -----
    site.json's ``hpc`` is the first cluster. Its optional ``clusters`` list adds others with the same keys, such as
    a second cluster that shares storage with the first. A cluster without storage, default_subfolder, default_setup,
    palace or probe_roots takes the first one's, for clusters that share file systems and modules, while its
    resources are its own.

    The partitions the page offers are read from the cluster after login (hpc.user_info). The site's list only
    describes them (their purpose) and stands in before login.

    ``probe_roots`` is ``{'scratch': [glob, ...], 'project': [glob, ...]}``, DEFAULT_PROBE_ROOTS for a kind the file
    does not list.
    """
    data = load()
    base = data.get('hpc') or {}
    inherited = {key: base[key] for key in _SHARED_CLUSTER_KEYS if key in base}
    raw = [base]
    for extra in base.get('clusters') or []:
        if isinstance(extra, dict) and extra.get('host'):
            raw.append({**inherited, **extra})
    clusters = [_cluster(c, data.get('_source')) for c in raw]
    wanted_host = (host or '').strip().lower()
    chosen = next((c for c in clusters if wanted_host and c['host'].lower() == wanted_host), clusters[0])
    summaries = [{'name': c['name'], 'host': c['host'], 'port': c['port'], 'jobs': c['jobs']}
                 for c in clusters if c['host']]
    return {**chosen, 'clusters': summaries}


JOB_KINDS = ('aedt', 'palace')


def _cluster(h: dict, source) -> dict:
    """Normalize one cluster's settings for :func:`hpc`."""
    storage = []
    for place in h.get('storage') or []:
        if isinstance(place, str):
            place = {'name': place}
        if place.get('name'):
            entry = {'name': str(place['name'])}
            if place.get('path'):
                entry['path'] = str(place['path'])
            storage.append(entry)
    partitions = []
    for partition in h.get('partitions') or []:
        if isinstance(partition, str):
            partition = {'name': partition}
        if partition.get('name'):
            partitions.append({'name': str(partition['name']), 'purpose': str(partition.get('purpose') or '')})
    names = [partition['name'] for partition in partitions]
    default = str(h.get('default_partition') or '')
    if default not in names:
        default = names[0] if names else ''
    host = str(h.get('host') or '')
    allowed_jobs = h.get('jobs') or JOB_KINDS
    jobs = [kind for kind in JOB_KINDS if kind in allowed_jobs] or list(JOB_KINDS)
    return {'name': str(h.get('name') or host.split('.')[0].capitalize()), 'host': host, 'port': int(h.get('port') or 22),
            'storage': storage,
            'default_subfolder': str(h.get('default_subfolder') or 'aedt_runs'), 'partitions': partitions,
            'default_partition': default,
            'default_setup': _lines(h.get('default_setup')), 'palace': _palace(h.get('palace')),
            'resources': _resources(h.get('resources')),
            'jobs': jobs, 'probe_roots': _probe_roots(h.get('probe_roots')), 'source': source,
            'host_keys': _host_keys(h.get('host_keys'))}


def _host_keys(given) -> list[str]:
    """Return the host key fingerprints the site's admins published for a cluster, as ``SHA256:...`` strings.

    One string or a list; anything else (an MD5 fingerprint, a blank) is left out, so a typo cannot pass for a key.
    """
    items = [given] if isinstance(given, str) else given if isinstance(given, list) else []
    return [str(item).strip() for item in items if _FINGERPRINT.fullmatch(str(item).strip())]


_FINGERPRINT = re.compile(r'SHA256:[A-Za-z0-9+/]{43}=?')


def host_fingerprints(host: str, port: int) -> list[str]:
    """Return the published host key fingerprints of the site's cluster on exactly `host` and `port`.

    Unlike :func:`hpc` this never falls back to the first cluster: a fingerprint vouches only for its own host.
    """
    base = load().get('hpc') or {}
    raw = [base] + [c for c in base.get('clusters') or [] if isinstance(c, dict) and c.get('host')]
    wanted = (host or '').strip().lower()
    out: list[str] = []
    for c in raw:
        if str(c.get('host') or '').strip().lower() == wanted and int(c.get('port') or 22) == int(port or 22):
            out += _host_keys(c.get('host_keys'))
    return out


def _probe_roots(given) -> dict:
    """Return the folder roots of each kind, given as a list or one string, or the defaults for a kind not given."""
    if not isinstance(given, dict):
        given = {}
    roots = {}
    for kind, default in DEFAULT_PROBE_ROOTS.items():
        value = given.get(kind)
        if isinstance(value, str):
            value = [value]
        listed = [str(root).strip() for root in value or [] if str(root).strip()]
        roots[kind] = listed or list(default)
    return roots


def _lines(setup) -> str:
    """Join shell lines given in the file as a string or a list of lines into one string."""
    setup = setup or ''
    if isinstance(setup, list):
        setup = '\n'.join(str(line) for line in setup)
    return str(setup).strip('\n')


def _palace(p) -> dict:
    """Normalize the Palace-on-HPC defaults.

    Returns
    -------
    dict
        ``default_setup``, the shell lines that load modules and activate the Python environment with meshwell;
        ``palace_cmd``, blank for ``palace`` on the PATH or a command such as an apptainer line; and
        ``default_subfolder``, the remote folder under the storage place.
    """
    p = p if isinstance(p, dict) else {}
    return {'default_setup': _lines(p.get('default_setup')), 'palace_cmd': str(p.get('palace_cmd') or ''),
            'default_subfolder': str(p.get('default_subfolder') or 'palace_runs')}


def palace_local() -> dict:
    """Return the settings of Palace on this computer, used by Run here (services/palace/local_run.py).

    Returns
    -------
    dict
        From site.json's ``palace_local``: ``wsl_distro`` (blank for the default WSL distribution, ignored off
        Windows), ``palace`` (the executable inside it, '~' allowed; blank for ``palace`` on the PATH) and ``np``
        (MPI processes, by default the core count up to 8).
    """
    p = load().get('palace_local')
    p = p if isinstance(p, dict) else {}
    try:
        np_ = int(p.get('np') or 0)
    except (TypeError, ValueError):
        np_ = 0
    if np_ <= 0:
        np_ = min(_DEFAULT_LOCAL_NP_MAX, os.cpu_count() or 1)
    return {'wsl_distro': str(p.get('wsl_distro') or ''), 'palace': str(p.get('palace') or 'palace'),
            'np': np_}


def _resources(r) -> dict | None:
    """Normalize the optional reference card of a cluster, with tables of partitions, nodes or GPUs."""
    if not isinstance(r, dict):
        return None
    tables = []
    for t in r.get('tables') or []:
        if not isinstance(t, dict):
            continue
        if t.get('partitions'):
            tables.append({'title': str(t.get('title') or 'Partitions'), 'partitions': True})
            continue
        cols = [str(c) for c in t.get('columns') or []]
        rows = [list(row) for row in t.get('rows') or [] if isinstance(row, list)]
        if cols and rows:
            partition_column = t.get('partition_column')
            if not (isinstance(partition_column, int) and 0 <= partition_column < len(cols)):
                partition_column = None
            tables.append({'title': str(t.get('title') or ''), 'columns': cols, 'rows': rows,
                           'note': str(t.get('note') or ''),
                           'partition_column': partition_column})
    return {'title': str(r.get('title') or 'Cluster resources'), 'source': str(r.get('source') or ''),
            'updated': str(r.get('updated') or ''), 'summary': str(r.get('summary') or ''), 'tables': tables}
