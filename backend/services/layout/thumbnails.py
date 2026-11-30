"""Small pictures of the Design tab's library components, shown next to their names in the palette.

Each picture is the component itself, built alone with its default options by its own tool. The build runs as the engine
host's ``thumbnail`` op on the background process, so a design's build never waits for it. The component's polygons are
drawn as SVG paths in a 100 x 100 box, with y up as on the canvas. What is sent is

    {"ok": true, "key": "...", "view": [x, y, w, h], "metal": "M ... Z", "gap": "M ... Z"}
    {"ok": false, "key": "...", "error": "..."}

and the page draws it with its own colors (light and dark). When the component did not build, the palette shows a
neutral placeholder.

Pictures are kept on disk under ``<user_data>/cache/thumbnails/<tool>/`` by a key made of the component's name, the
tool's version and the size and modification time of the file the component is defined in. A component file edited by
hand, in the app or outside it, has a new key, so its picture is made again. For a file in the custom components folder
the newest file of that folder counts too, because a cell may use a helper file next to it. Old pictures of the same
component are removed when a new one is written.
"""
from __future__ import annotations

import hashlib
import json
import re
import threading
from pathlib import Path
from typing import Any

from backend.services import app_paths

VERSION = 2  # the drawing: a change of how pictures are drawn makes them all again
BOX = 100.0  # the picture's longer side, in its own units
_DIGITS = 1  # decimals of the coordinates (0.1 % of the box)
_MAX_POINTS = 60_000  # a picture of more points than this (a huge cell) is thinned
_SAFE = re.compile(r'[^A-Za-z0-9_.-]+')
_locks: dict[str, threading.Lock] = {}
_locks_guard = threading.Lock()


def cache_dir() -> Path:
    """Return the folder the pictures are kept in."""
    return app_paths.user_data_dir() / 'cache' / 'thumbnails'


def _stat(path: Path) -> list:
    """Return ``[mtime_ns, size]`` of a file, or ``[None, None]`` when it cannot be read."""
    try:
        st = path.stat()
        return [st.st_mtime_ns, st.st_size]
    except OSError:
        return [None, None]


def _newest_in(folder: Path) -> int | None:
    """Return the newest mtime (ns) of the ``*.py`` files in `folder`, or None."""
    try:
        return max((p.stat().st_mtime_ns for p in folder.glob('*.py')), default=None)
    except OSError:
        return None


def key_of(tool: str, entry: dict, version: str | None) -> str:
    """Return the picture's key.

    It changes when the component's file changes (for a custom component, any file of its folder) or the tool's
    version changes.
    """
    source = entry.get('source')
    parts: list[Any] = [VERSION, tool, entry.get('name'), version]
    if source:
        path = Path(source)
        parts += [str(path), *_stat(path)]
        try:
            if path.parent.resolve().is_relative_to(app_paths.components_dir().resolve()):
                parts.append(_newest_in(path.parent))
        except OSError:
            pass
    return hashlib.sha1(json.dumps(parts, default=str).encode()).hexdigest()[:16]


def _file(tool: str, name: str, key: str) -> Path:
    """Return the cache file of one picture."""
    return cache_dir() / _SAFE.sub('_', tool) / f'{_SAFE.sub("_", name)}.{key}.json'


def _lock(path: Path) -> threading.Lock:
    """Return the lock that guards one cache file, so a picture is made only once at a time."""
    with _locks_guard:
        return _locks.setdefault(str(path), threading.Lock())


def _fmt(v: float) -> str:
    """Format a coordinate with at most ``_DIGITS`` decimals and no trailing zeros."""
    text = f'{v:.{_DIGITS}f}'.rstrip('0').rstrip('.')
    return '0' if text in ('-0', '') else text


def _rings_of(shapes: list[dict]) -> list[tuple[bool, list]]:
    """Return ``(is_gap, ring)`` for every ring of three or more points in `shapes`."""
    rings = []
    for shape in shapes:
        is_gap = bool(shape.get('subtract'))
        for poly in shape.get('polygons') or []:
            for ring in poly:
                if isinstance(ring, list) and len(ring) >= 3:
                    rings.append((is_gap, ring))
    return rings


def draw(shapes: list[dict]) -> dict | None:
    """Draw shapes as SVG paths in the picture box.

    Parameters
    ----------
    shapes : list of dict
        The built shapes, with polygons as lists of rings of ``[x, y]`` (mm).

    Returns
    -------
    dict or None
        ``{view, metal, gap}``, or None when there is nothing to draw.

    Notes
    -----
    Shapes on layers other than the chip's metal (``helper``: a junction, airbridge, bump or TSV layer) are drawn only
    when the component has nothing else. A junction cell is all junction layer, while a qubit's junction is a speck.
    """
    rings = _rings_of([s for s in shapes if not s.get('helper')])
    if not rings:
        rings = _rings_of([s for s in shapes if s.get('helper')])
    if not rings:
        return None
    xs = [p[0] for _, r in rings for p in r]
    ys = [p[1] for _, r in rings for p in r]
    x0, x1, y0, y1 = min(xs), max(xs), min(ys), max(ys)
    span = max(x1 - x0, y1 - y0)
    if not span > 0:
        return None
    scale = BOX / span
    # Keep every stride-th point (and each ring's last) so a huge cell stays under _MAX_POINTS. Ceiling division.
    stride = max(1, -(-len(xs) // _MAX_POINTS))
    paths = {False: [], True: []}
    for is_gap, ring in rings:
        points, last = [], None
        for i, (x, y) in enumerate(ring):
            if stride > 1 and i % stride and i != len(ring) - 1:
                continue
            point = (_fmt((x - x0) * scale), _fmt((y1 - y) * scale))  # y up on the chip, down in SVG
            if point != last:
                points.append(point)
                last = point
        if len(points) >= 3:
            paths[is_gap].append('M' + 'L'.join(f'{a} {b}' for a, b in points) + 'Z')
    width, height = (x1 - x0) * scale, (y1 - y0) * scale
    return {'view': [0, 0, round(width, _DIGITS) or BOX / 100, round(height, _DIGITS) or BOX / 100],
            'metal': ''.join(paths[False]), 'gap': ''.join(paths[True])}


def _build(tool: str, name: str) -> dict:
    """Build the component alone with its defaults. Returns ``{ok, view, metal, gap}`` or ``{ok: False, error}``."""
    from backend.services.layout import manager

    doc = {'tool': tool, 'name': 'thumbnail', 'connections': [],
           'instances': [{'id': 'T', 'component': name, 'params': {}, 'x': 0.0, 'y': 0.0, 'rotation': 0.0, 'mirror': False}]}
    got = manager._call(tool, 'thumbnail', {'doc': doc})
    if got.get('error'):
        return {'ok': False, 'error': str(got['error'])[:300]}
    picture = draw(got.get('shapes') or [])
    if not picture:
        return {'ok': False, 'error': 'The component draws no shapes with its defaults'}
    return {'ok': True, **picture}


def thumbnail(tool: str, name: str) -> dict:
    """Return the picture of `tool`'s library component `name`, from the disk cache or made now.

    Raises
    ------
    KeyError
        For a component the library does not have.
    manager.LayoutError
        When the engine cannot be reached. Nothing is cached then.
    """
    from backend.services.layout import manager

    entries = manager._cache.get(f'library:{tool}') or manager.library(tool)
    entry = next((e for e in entries if e.get('name') == name), None)
    if entry is None:
        raise KeyError(f'{name!r} is not a component of {tool}')
    key = key_of(tool, entry, _version(tool))
    path = _file(tool, name, key)
    with _lock(path):
        try:
            return {**json.loads(path.read_text(encoding='utf-8')), 'key': key}
        except (OSError, ValueError):
            pass
        picture = _build(tool, name)
        path.parent.mkdir(parents=True, exist_ok=True)
        # Remove the pictures of earlier versions of the component's file.
        for old in path.parent.glob(f'{_SAFE.sub("_", name)}.*.json'):
            if old != path:
                old.unlink(missing_ok=True)
        # Write to a temporary file first so a reader never sees half a picture.
        tmp = path.with_suffix('.tmp')
        tmp.write_text(json.dumps(picture, separators=(',', ':')), encoding='utf-8')
        tmp.replace(path)
    return {**picture, 'key': key}


def keys(tool: str, entries: list[dict]) -> dict[str, str]:
    """Return name -> picture key for a library.

    The palette asks for each picture by its key, so a picture whose file changed is fetched again.
    """
    version = _version(tool)
    return {e['name']: key_of(tool, e, version) for e in entries if e.get('name')}


def _version(tool: str) -> str | None:
    """Return the tool's version as last asked, without asking.

    A library is only read after the status was asked (manager._require), so the version is known by then.
    """
    from backend.services.layout import manager

    return ((manager._cache.get('status') or {}).get(tool) or {}).get('version')
