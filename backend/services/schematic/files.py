"""Where the Schematic tab keeps its documents.

Each engine has its own suffix: ``<name>.skrf.schematic.json``, ``<name>.jc.schematic.json`` and
``<name>.scq.schematic.json``. The folder is ``<app>/user_data/schematics`` (see app_paths; QUDES_SCHEMATIC_DIR
overrides it). Each engine lists and opens only its own files.
"""
from __future__ import annotations

import json
from collections.abc import Callable
from pathlib import Path
from backend.services import app_paths, atomic

ENGINES = ('skrf', 'jc', 'scq')
# The part of a document's file suffix after its engine key.
SCHEMATIC_SUFFIX = '.schematic.json'


def suffix(engine: str) -> str:
    """Return the file suffix of `engine`'s documents, e.g. ``'.skrf.schematic.json'``."""
    return f'.{engine}{SCHEMATIC_SUFFIX}'


def schematics_dir() -> Path:
    """Return the default folder of schematic documents."""
    return app_paths.schematics_dir()


def _folder(directory: str | None) -> Path:
    """The folder to use: `directory` if given (it must be absolute), else the default one."""
    folder = Path(directory).expanduser() if directory else schematics_dir()
    if not folder.is_absolute():
        raise ValueError(f'Folder must be an absolute path: {directory}')
    return folder


def _stem(name: str, engine: str) -> str | None:
    """The document name in file `name` when the file belongs to `engine`, else None."""
    own_suffix = suffix(engine)
    if name.endswith(own_suffix):
        return name[:-len(own_suffix)]
    return None


def save(engine: str, doc: dict, normalize: Callable[[dict], dict], directory: str | None = None) -> dict:
    """Normalize and write a document.

    Parameters
    ----------
    engine : str
        The engine key.
    doc : dict
        The document to save.
    normalize : callable
        The engine's ``normalize``.
    directory : str, optional
        An absolute folder; the default folder if not given.

    Returns
    -------
    dict
        ``{'path': str, 'doc': dict}`` with the written path and the normalized document.
    """
    doc = normalize(doc)
    folder = _folder(directory)
    folder.mkdir(parents=True, exist_ok=True)
    path = folder / f"{doc['name']}{suffix(engine)}"
    # Written atomically, so another browser tab never reads a half-written file.
    atomic.write_text(path, json.dumps(doc, indent=2))
    return {'path': str(path), 'doc': doc}


def list_documents(engine: str, directory: str | None = None) -> list[dict]:
    """List `engine`'s documents in a folder, newest first.

    Returns
    -------
    list of dict
        ``{'name', 'path', 'modified'}`` per document.
    """
    folder = _folder(directory)
    if not folder.is_dir():
        return []
    entries = []
    for path in folder.glob('*.json'):
        stem = _stem(path.name, engine)
        if stem is None:
            continue
        entries.append({'name': stem, 'path': str(path), 'modified': path.stat().st_mtime})
    return sorted(entries, key=lambda entry: -entry['modified'])


def load_document(engine: str, path: str, normalize: Callable[[dict], dict]) -> dict:
    """Read and normalize the `engine` document at the absolute `path`.

    Raises
    ------
    ValueError
        If `path` is not absolute, is not a file, or does not have one of `engine`'s suffixes.
    """
    file_path = Path(path).expanduser()
    if not file_path.is_absolute() or _stem(file_path.name, engine) is None or not file_path.is_file():
        raise ValueError(f'Not a {engine} schematic file: {path}')
    return normalize(json.loads(file_path.read_text(encoding='utf-8')))
