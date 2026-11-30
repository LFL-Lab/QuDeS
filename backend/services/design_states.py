"""Saved states of a design.

A state is a named snapshot of the loaded design as set up for a simulation: its geometry with every edit (ground
merges, junctions, open ends, fine-mesh rules, simulation region), together with the simulation settings the browser
had for it.

States are kept next to the design script, in ``<script dir>/.sim_states/<script stem>/``, not with the app's cache.
Clearing the cache, closing the design or deleting the AEDT project never removes them. Loading one restores exactly
that snapshot, even if the script has changed since; the script's hash flags that case.
"""
from __future__ import annotations

import hashlib
import json
import re
import time
from pathlib import Path

STATES_DIRNAME = '.sim_states'
_ID_RE = re.compile(r'^[A-Za-z0-9_.-]{1,120}$')

# Per-session parts of a load result that a snapshot leaves out.
_SESSION_KEYS = ('can_undo', 'can_redo', 'full_design', 'region_base', 'log', 'traceback')
# Longest slug taken from a state's name, in characters.
_SLUG_MAX_CHARS = 60


class StateError(ValueError):
    """A state cannot be saved, found or read. The message is shown to the user."""


def states_dir(script_path: str) -> Path:
    """Return the folder that holds the saved states of a design script."""
    script = Path(script_path)
    return script.parent / STATES_DIRNAME / script.stem


def script_hash(script_path: str) -> str | None:
    """Return the SHA-256 hex digest of the script, or None if it cannot be read."""
    try:
        return hashlib.sha256(Path(script_path).read_bytes()).hexdigest()
    except OSError:
        return None


def _slug(name: str) -> str:
    """Turn a state's name into a file-name-safe slug, or 'state' when nothing is left."""
    slug = re.sub(r'[^A-Za-z0-9_-]+', '-', name.strip()).strip('-')[:_SLUG_MAX_CHARS]
    return slug or 'state'


def _summary(result: dict, settings: dict | None) -> dict:
    """Count what a state holds, for the list, so the list never reads the geometry."""
    design = result.get('design') or {}
    model = (settings or {}).get('model') or {}
    shapes = design.get('shapes') or []
    return {
        'shapes': len(shapes),
        'merged': sum(1 for shape in shapes if shape.get('ground')),
        'junction_wires': len(design.get('jj_wires') or []),
        'open_ends': len(design.get('open_ends') or []),
        'mesh_rules': len(design.get('mesh_rules') or []),
        'ports': len(design.get('ports') or []),
        'region': bool(result.get('region')),
        'simulation': model.get('build_sim'),
        'simulator': model.get('simulator'),
    }


def save(script_path: str, name: str, result: dict, settings: dict | None, note: str = '') -> dict:
    """Save the loaded design and its simulation settings as a named state.

    Parameters
    ----------
    script_path : str
        The design script the state belongs to.
    name : str
        The state's name. It must not be blank.
    result : dict
        The design as the app holds it, with its edits applied.
    settings : dict or None
        The browser's simulation settings for the design.
    note : str
        A free-text note.

    Returns
    -------
    dict
        The list entry of the new state, as in :func:`list_states`.

    Raises
    ------
    StateError
        If `name` is blank.
    """
    name = (name or '').strip()
    if not name:
        raise StateError('Give the state a name.')
    folder = states_dir(script_path)
    folder.mkdir(parents=True, exist_ok=True)
    stamp = time.strftime('%Y%m%d-%H%M%S')
    state_id = f'{stamp}_{_slug(name)}'
    suffix = 2
    while (folder / f'{state_id}.json').exists():
        state_id, suffix = f'{stamp}_{_slug(name)}-{suffix}', suffix + 1
    snapshot = {key: value for key, value in result.items() if key not in _SESSION_KEYS}
    record = {
        'id': state_id, 'name': name, 'note': note or '', 'saved_at': time.time(),
        'script_path': str(script_path), 'script_sha256': script_hash(script_path),
        'summary': _summary(result, settings), 'settings': settings, 'result': snapshot,
    }
    # Write to a temp file and rename, so a crash never leaves a half-written state.
    tmp_path = folder / f'{state_id}.json.tmp'
    tmp_path.write_text(json.dumps(record), encoding='utf-8')
    tmp_path.replace(folder / f'{state_id}.json')
    return _entry(record, script_path)


def _entry(record: dict, script_path: str) -> dict:
    """Return the list entry of a saved record, flagging whether the script changed since it was saved."""
    saved_hash = record.get('script_sha256')
    return {
        'id': record['id'], 'name': record['name'], 'note': record.get('note') or '',
        'saved_at': record.get('saved_at'), 'summary': record.get('summary') or {},
        'script_changed': bool(saved_hash) and saved_hash != script_hash(script_path),
    }


def list_states(script_path: str) -> list[dict]:
    """List the saved states of a design script, newest first. Unreadable files are skipped."""
    folder = states_dir(script_path)
    entries = []
    files = sorted(folder.glob('*.json')) if folder.is_dir() else []
    for state_file in files:
        try:
            record = json.loads(state_file.read_text(encoding='utf-8'))
            if not isinstance(record, dict) or record.get('id') != state_file.stem:
                continue
            entries.append(_entry(record, script_path))
        except (OSError, ValueError, KeyError):
            continue
    return sorted(entries, key=lambda entry: entry.get('saved_at') or 0, reverse=True)


def _path(script_path: str, sid: str) -> Path:
    """Return the file of state `sid`, refusing ids that are not plain names."""
    if not _ID_RE.match(sid or ''):
        raise StateError('Unknown state.')
    path = states_dir(script_path) / f'{sid}.json'
    if not path.is_file():
        raise StateError('That saved state no longer exists.')
    return path


def read(script_path: str, sid: str) -> dict:
    """Return the full saved record of state `sid`.

    Raises
    ------
    StateError
        If the id is malformed or the state no longer exists.
    """
    return json.loads(_path(script_path, sid).read_text(encoding='utf-8'))


def delete(script_path: str, sid: str) -> None:
    """Delete state `sid`.

    Raises
    ------
    StateError
        If the id is malformed or the state no longer exists.
    """
    _path(script_path, sid).unlink()
