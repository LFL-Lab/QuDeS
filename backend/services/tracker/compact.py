"""What of a run's request and result a record keeps.

A record keeps every setting and every number, but a long list only by its length, first values and range, and a long
text cut. A Design tab document is kept whole, once, as a snapshot. The build geometry a request carries (``design``)
is kept only by its hash.
"""
from __future__ import annotations

import hashlib
import json
import math
from pathlib import Path
from typing import Any

from . import store

MAX_LIST = 64
HEAD = 8
MAX_STR = 4000
MAX_DEPTH = 10
MAX_BYTES = 256_000
# Keys whose string value names a file or folder worth showing in the record (Reveal).
_PATH_KEYS = ('path', 'dir', 'file', 'folder', 'aedt', 'project', 'touchstone', 'gds')

# The (max_list, max_depth) settings fit() tries, from loose to tight.
_FIT_TIERS = ((MAX_LIST, MAX_DEPTH), (16, 7), (4, 4))
# Deepest nesting raw() copies; anything deeper becomes its text.
_RAW_MAX_DEPTH = 60
# Longest text kept of a value compact() does not know (characters).
_UNKNOWN_MAX_CHARS = 200
# files(): deepest nesting searched, length range of a path string (characters), and most paths returned.
_FILES_MAX_DEPTH = 6
_PATH_MIN_CHARS = 2
_PATH_MAX_CHARS = 400
_MAX_FILES = 20


def _plain(v: Any) -> Any:
    """A pydantic model as its dict and a numpy array or scalar as a list or number; anything else unchanged."""
    if hasattr(v, 'model_dump'):
        return v.model_dump()
    if hasattr(v, 'tolist'):
        return v.tolist()
    return v


def _compact_list(v: list, depth: int, max_list: int, max_depth: int) -> Any:
    """A list as it is when short, else its length, first ``HEAD`` items and, when all numeric, its range."""
    if len(v) <= max_list:
        return [compact(x, depth + 1, max_list, max_depth) for x in v]
    summary: dict[str, Any] = {'_list': len(v), 'head': [compact(x, depth + 1, max_list, max_depth) for x in v[:HEAD]]}
    numbers = [x for x in v if isinstance(x, (int, float)) and not isinstance(x, bool) and math.isfinite(x)]
    if numbers and len(numbers) == len(v):
        summary.update(min=min(numbers), max=max(numbers))
    return summary


def compact(v: Any, depth: int = 0, max_list: int = MAX_LIST, max_depth: int = MAX_DEPTH) -> Any:
    """Return `v` as small JSON-able data.

    Non-finite floats become text, long strings are cut at ``MAX_STR``, dicts deeper than `max_depth` become their key
    count, lists longer than `max_list` are summarized, and complex numbers become ``{re, im}``.
    """
    v = _plain(v)
    if v is None or isinstance(v, (bool, int)):
        return v
    if isinstance(v, float):
        if math.isfinite(v):
            return v
        return str(v)
    if isinstance(v, str):
        if len(v) <= MAX_STR:
            return v
        return f'{v[:MAX_STR]}… ({len(v)} characters)'
    if isinstance(v, dict):
        if depth >= max_depth:
            return {'_omitted': f'{len(v)} keys'}
        return {str(k): compact(x, depth + 1, max_list, max_depth) for k, x in v.items()}
    if isinstance(v, (list, tuple, set)):
        return _compact_list(list(v), depth, max_list, max_depth)
    if isinstance(v, complex):
        return {'re': v.real, 'im': v.imag}
    return str(v)[:_UNKNOWN_MAX_CHARS]


def raw(v: Any, depth: int = 0) -> Any:
    """Return `v` whole as JSON-able data, with numpy arrays as lists and complex numbers as ``{re, im}``.

    This is the run's complete request or answer, kept beside the record (``store.write_raw``) for a full save.
    """
    v = _plain(v)
    if depth > _RAW_MAX_DEPTH:
        return str(v)
    if v is None or isinstance(v, (bool, int, float, str)):
        return v
    if isinstance(v, complex):
        return {'re': v.real, 'im': v.imag}
    if isinstance(v, dict):
        return {str(k): raw(x, depth + 1) for k, x in v.items()}
    if isinstance(v, (list, tuple, set)):
        return [raw(x, depth + 1) for x in v]
    return str(v)  # paths and anything else as text


def fit(v: Any) -> Any:
    """Return :func:`compact` of `v`, made tighter until it is at most ``MAX_BYTES`` of JSON."""
    for max_list, max_depth in _FIT_TIERS:
        compacted = compact(v, max_list=max_list, max_depth=max_depth)
        if len(json.dumps(compacted, default=str)) <= MAX_BYTES:
            return compacted
    return {'_omitted': 'too large to keep'}


def _ref(geometry: Any) -> dict:
    """The build geometry by its sha256 and size only."""
    text = json.dumps(geometry, sort_keys=True, default=str)
    return {'_omitted': 'the build geometry', 'sha256': hashlib.sha256(text.encode('utf-8')).hexdigest(), 'bytes': len(text)}


def inputs(kwargs: dict) -> tuple[dict, dict]:
    """Return what a record keeps of an endpoint's request (its keyword arguments).

    A document (``doc``, at the top or one level down, as in a request whose ``opts`` carries it) is kept whole as a snapshot and
    referenced by its sha. The page's stop id (``run``) is dropped.

    Returns
    -------
    tuple
        ``(kept inputs, {snapshot role: sha})``.
    """
    snapshots: dict[str, str] = {}

    def walk(v: Any, depth: int) -> Any:
        v = _plain(v)
        if not isinstance(v, dict):
            return v
        kept = {}
        for k, x in v.items():
            x = _plain(x)
            if k == 'run':
                continue
            if k == 'doc' and isinstance(x, dict) and depth <= 2:
                sha = store.snapshot(x)
                snapshots.setdefault('doc', sha)
                kept[k] = {'_snapshot': sha, 'name': x.get('name'), 'tool': x.get('tool')}
            elif k == 'design' and isinstance(x, dict):
                kept[k] = _ref(x)
            elif isinstance(x, dict):
                kept[k] = walk(x, depth + 1)
            else:
                kept[k] = x
        return kept

    return fit(walk(dict(kwargs), 0)), snapshots


def files(*values: Any) -> list[str]:
    """Return the existing files and folders named in `values`, each once.

    A string counts when its key names a path (``_PATH_KEYS``) and it is an absolute path that exists. At most
    ``_MAX_FILES`` are returned.
    """
    found: list[str] = []

    def walk(v: Any, key: str, depth: int) -> None:
        if depth > _FILES_MAX_DEPTH:
            return
        if isinstance(v, dict):
            for k, x in v.items():
                walk(x, str(k).lower(), depth + 1)
        elif isinstance(v, list) and len(v) <= MAX_LIST:
            for x in v:
                walk(x, key, depth + 1)
        elif (isinstance(v, str) and _PATH_MIN_CHARS < len(v) < _PATH_MAX_CHARS
              and any(part in key for part in _PATH_KEYS)):
            try:
                path = Path(v)
                if path.is_absolute() and path.exists() and str(path) not in found:
                    found.append(str(path))
            except (OSError, ValueError):
                pass

    for v in values:
        walk(_plain(v), '', 0)
    return found[:_MAX_FILES]
