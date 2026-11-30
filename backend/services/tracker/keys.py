"""What a "results only" save can keep of a run: its key results, to tick in the Save dialog.

Each candidate is a number, a short text, an array (kept whole) or a small result file the run wrote (an exported
Touchstone, CSV or JSON file). ``default`` marks the ones ticked to start with.

A kind with its own definition (``key_results.py``) offers its named key results first, ticked, and everything else it
returned as "other values", not ticked. A kind without one uses the generic rule. That offers the run's numbers and
short texts, its arrays and its small result files, and ticks the numbers whose name looks like a frequency, Q,
capacitance, inductance, energy, participation or loss.
"""
from __future__ import annotations

import re
from pathlib import Path
from typing import Any

from . import key_results

_IMPORTANT = re.compile(r'freq|ghz|mhz|f0|f01|f12|_f$|^f_|^q$|q_|_q$|kappa|alpha|chi|anharm|t1|t2|t_phi|cap|_ff$|ff$|'
                        r'^c_|^c$|ind|_nh$|nh$|_ph$|^l_|^l$|^ej|^ec|^el|lj|particip|epr|^p_|loss|tan_?d|s11|s21|'
                        r'mutual|^m_|phi0|zz|coupling|^g_|_g$|impedance|z0', re.I)
# 'mesh' holds the meshes themselves (meshview). A full save keeps them whole, but they are not results to tick.
_SKIP = {'log', 'ok', 'stopped', 'log_total', 'progress', 'request', 'paths', 'run',
         'mesh'}
_RESULT_FILE = re.compile(r'\.(s\d+p|csv|json|txt|tab|dat)$', re.I)
MAX_FILE_BYTES = 5_000_000
MAX_CANDIDATES = 300

# Deepest nesting of a run's answer that is searched.
_MAX_DEPTH = 8
# Longest text offered as a candidate, and longest preview of a value (characters).
_MAX_TEXT_CHARS = 200
_PREVIEW_CHARS = 80
# A numeric list longer than this is offered whole as an array; a list up to _MAX_LIST_ITEMS is searched item by item.
_ARRAY_MIN_ITEMS = 8
_MAX_LIST_ITEMS = 64
# Items checked to decide whether a list is numeric.
_NUMERIC_CHECK_ITEMS = 20
# Folder levels searched for result files below each run folder, and the most result files offered.
_RESULT_FILE_LEVELS = 4
_MAX_RESULT_FILES = 50


def _short(v: Any) -> str:
    """A short preview of a value."""
    if isinstance(v, float):
        return f'{v:.6g}'
    return str(v)[:_PREVIEW_CHARS]


def _numeric_list(v: list) -> bool:
    """True when a (possibly nested) list holds numbers or dicts, judged from its first items."""
    flat = v
    while flat and isinstance(flat[0], list):
        flat = flat[0]
    if not flat:
        return False
    return all(isinstance(x, (int, float, dict)) and not isinstance(x, bool) for x in flat[:_NUMERIC_CHECK_ITEMS])


def _number_candidate(path: str, name: str, value: Any, preview: str) -> dict:
    """A number candidate, ticked when its name looks important."""
    return {'key': path, 'type': 'number', 'value': value, 'preview': preview, 'default': bool(_IMPORTANT.search(name))}


def _walk(v: Any, path: str, depth: int, out: list) -> None:
    """Append the candidates found in `v` (at dotted `path`) to `out`."""
    if len(out) >= MAX_CANDIDATES or depth > _MAX_DEPTH:
        return
    name = path.rsplit('.', 1)[-1].split('[', 1)[0]
    if name in _SKIP:
        return
    if isinstance(v, bool) or v is None:
        return
    if isinstance(v, (int, float)):
        out.append(_number_candidate(path, name, v, _short(v)))
    elif isinstance(v, str):
        if len(v) <= _MAX_TEXT_CHARS:
            out.append({'key': path, 'type': 'text', 'value': v, 'preview': _short(v), 'default': False})
    elif isinstance(v, dict):
        if set(v) == {'re', 'im'}:
            out.append(_number_candidate(path, name, v, f"{_short(v['re'])}{v['im']:+.4g}j"))
            return
        for k, x in v.items():
            _walk(x, f'{path}.{k}' if path else str(k), depth + 1, out)
    elif isinstance(v, list):
        if not v:
            return
        if len(v) > _ARRAY_MIN_ITEMS and _numeric_list(v):
            out.append({'key': path, 'type': 'array', 'value': v, 'preview': f'{len(v)} values', 'default': False})
        elif len(v) <= _MAX_LIST_ITEMS:
            for i, x in enumerate(v):
                _walk(x, f'{path}[{i}]', depth + 1, out)
        else:
            out.append({'key': path, 'type': 'array', 'value': v, 'preview': f'{len(v)} items', 'default': False})


def result_files(paths: list[str]) -> list[dict]:
    """Return the small result files (Touchstone, CSV, JSON, text) among the run's files and in its folders.

    Folders are searched up to four levels down, except ``.aedtresults`` folders, which hold solver internals rather
    than results. At most ``_MAX_RESULT_FILES`` are returned from folders.
    """
    found: list[dict] = []
    seen: set[str] = set()

    def add(p: Path, root: Path | None) -> None:
        try:
            size = p.stat().st_size
        except OSError:
            return
        if str(p) in seen or size > MAX_FILE_BYTES or not _RESULT_FILE.search(p.name):
            return
        seen.add(str(p))
        label = p.relative_to(root).as_posix() if root else p.name
        found.append({'key': f'file:{p}', 'type': 'file', 'path': str(p), 'label': label, 'bytes': size,
                      'preview': f'{size / 1e3:.0f} kB', 'default': True})

    for raw in paths:
        path = Path(raw)
        if path.is_file():
            add(path, None)
        elif path.is_dir() and not path.name.lower().endswith('.aedtresults'):
            for depth in range(_RESULT_FILE_LEVELS):
                for candidate in path.glob('/'.join(['*'] * (depth + 1))):
                    if candidate.is_file():
                        add(candidate, path)
                    if len(found) >= _MAX_RESULT_FILES:
                        return found
    return found


def candidates(kind: str, outputs: Any, files: list[str], inputs: Any = None) -> list[dict]:
    """Return the key-result candidates of a run for the Save dialog.

    A kind with a key-result definition gets its named results first, then the generic candidates not ticked, then
    its result files. A failing definition falls back to the generic list.
    """
    generic: list[dict] = []
    _walk(outputs, '', 0, generic)
    try:
        named = key_results.defined(kind, outputs, inputs)
    except Exception:  # noqa: BLE001 - an answer the definition does not expect: offer the generic list
        named = None
    if named is None:
        return generic + result_files(files)
    taken = {c['key'] for c in named}
    rest = [{**c, 'default': False} for c in generic if c['key'] not in taken]
    return named + rest + result_files(files)
