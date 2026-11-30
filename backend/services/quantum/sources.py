"""The finished simulations in a folder that the Modules page's quantization modules can take, and their capacitance
matrices.

Each kind of result feeds one module::

    capacitance  LOM          an Ansys Q3D matrix export (<design>_capacitance.txt, with its <design>_circuit.json
                              junction hints) or a Palace electrostatic run (results.json with 'matrix_F')
    eigenmode    EPR          a Palace eigenmode run (results.json: modes, Q, each junction's signed participation), the
                              participations epr_aedt.py read from an HFSS eigenmode (<design>_<setup>_epr.json), or an
                              AEDT project whose eigenmode designs it can read them from (kind 'aedt')
    driven       Black-box    a Touchstone file (HFSS driven modal / terminal, or anything else) or a Palace driven run
                              (results.json + its Touchstone; the port names come from results.json)

A Palace run is its folder: the bundle for a local run, ``<bundle>/results`` for a downloaded one. This module only
reads files.
"""
from __future__ import annotations

import json
import os
import re
import time
from pathlib import Path

from backend.services import lom

KINDS = ('capacitance', 'eigenmode', 'driven')
EPR_SUFFIX = '_epr.json'
MAX_DEPTH = 5  # folders walked below the scanned one
MAX_ITEMS = 400  # results listed per scan, at most
# never worth walking into: field / mesh output, AEDT's own folders, environments
SKIP_DIRS = {'node_modules', '.git', '.venv', '__pycache__', 'postpro', 'view', 'mesh', 'native', 'pyEPR', 'data-pyEPR'}
_TOUCHSTONE = re.compile(r'\.s(\d+)p$', re.I)
_AEDT_DIR_SUFFIXES = ('.aedtresults', '.aedtexport', '.pyaedt')
_Q3D_SUFFIX = '_capacitance.txt'


class SourceError(ValueError):
    """A folder or result that cannot be scanned or read."""


def _json(path: Path) -> dict | None:
    """A JSON object read from a file, or None when it is missing, invalid or not an object."""
    try:
        data = json.loads(path.read_text(encoding='utf-8'))
    except (OSError, ValueError):
        return None
    return data if isinstance(data, dict) else None


_SUMMARIES: dict[str, tuple[tuple[int, int], dict | None]] = {}  # path -> ((mtime_ns, size), summary)


def _summary(path: Path) -> dict | None:
    """What a listing needs from a results.json or an EPR file, remembered until the file changes.

    A folder can hold thousands of runs, and the list is asked for again on every visit.
    """
    try:
        st = path.stat()
    except OSError:
        return None
    stamp = (st.st_mtime_ns, st.st_size)
    hit = _SUMMARIES.get(str(path))
    if hit and hit[0] == stamp:
        return hit[1]
    res = _json(path)
    summary = None
    if res is not None:
        ports = [{k: q.get(k) for k in ('name', 'kind', 'lj', 'cj')}
                 for q in res.get('ports') or [] if isinstance(q, dict)]
        summary = {
            'palace_kind': palace_kind(res), 'touchstone': res.get('touchstone'), 'ports': ports,
            'modes': len(res.get('modes') or []), 'junctions': len(res.get('junctions') or []),
            'nets': len(res.get('nets') or []),
            'format': res.get('format'), 'design': res.get('design'), 'setup': res.get('setup'),
            'project': res.get('project'),
        }
    _SUMMARIES[str(path)] = (stamp, summary)
    return summary


def palace_manifest(folder: Path) -> dict:
    """The run's manifest.json: next to results.json (a local run) or in the bundle above it (downloaded results)."""
    for candidate in (folder / 'manifest.json', folder.parent / 'manifest.json'):
        data = _json(candidate) if candidate.is_file() else None
        if data:
            return data
    return {}


def palace_kind(results: dict) -> str | None:
    """'capacitance', 'eigenmode' or 'driven' for a Palace results.json (an electrostatic one has no 'kind')."""
    if 'matrix_F' in results:
        return 'capacitance'
    return {'eigenmode': 'eigenmode', 'driven': 'driven'}.get(results.get('kind'))


def _walk(root: Path):
    """Every file under ``root``, at most ``MAX_DEPTH`` folders down, in sorted order.

    ``SKIP_DIRS`` and AEDT's project folders (<name>.aedtresults, <name>.aedtexport, ...) are skipped.
    """
    base = len(root.parts)
    for here, dirs, files in os.walk(root):
        depth = len(Path(here).parts) - base
        if depth >= MAX_DEPTH:
            dirs[:] = []
        else:
            dirs[:] = sorted(d for d in dirs if d not in SKIP_DIRS and not d.lower().endswith(_AEDT_DIR_SUFFIXES))
        for f in sorted(files):
            yield Path(here) / f


def _item(kind: str, engine: str, path: Path, label: str, **extra) -> dict:
    """One listed result, with the file's modification time (0 when it cannot be read)."""
    try:
        mtime = path.stat().st_mtime
    except OSError:
        mtime = 0.0
    return {'kind': kind, 'engine': engine, 'path': str(path), 'label': label, 'mtime': mtime, **extra}


def _palace_label(folder: Path) -> str:
    """A Palace run's display name: its folder, with the manifest's run name in front when that differs."""
    name = palace_manifest(folder).get('name')
    where = folder.parent.name if folder.name == 'results' else folder.name
    if name and name != where:
        return f'{name} ({where})'
    return where


def _palace_item(results_path: Path, summary: dict, kind: str) -> dict | None:
    """The listing of a Palace run of the wanted kind, or None for another kind (or a driven run without its file)."""
    run_kind = summary['palace_kind']
    folder = results_path.parent
    if run_kind == kind == 'driven':
        touchstone = summary['touchstone']
        if touchstone and (folder / touchstone).is_file():
            return _item(kind, 'palace', folder / touchstone, _palace_label(folder), ports=summary['ports'])
        return None
    if run_kind != kind:
        return None
    if kind == 'eigenmode':
        extra = {'modes': summary['modes'], 'junctions': summary['junctions']}
    else:
        extra = {'nets': summary['nets']}
    return _item(kind, 'palace', folder, _palace_label(folder), **extra)


def _file_item(path: Path, name: str, kind: str) -> dict | None:
    """The listing of a non-Palace result file of the wanted kind, or None."""
    if kind == 'capacitance' and name.endswith(_Q3D_SUFFIX):
        return _item(kind, 'ansys', path, f"{path.name[:-len(_Q3D_SUFFIX)]} (Q3D, {path.parent.name})")
    if kind == 'eigenmode' and name.endswith(EPR_SUFFIX):
        data = _summary(path)
        if data and data['format'] == 'qudes-epr':
            label = f"{data['design']} / {data['setup']} (HFSS EPR, {Path(data['project'] or path).stem})"
            return _item(kind, 'ansys', path, label, modes=data['modes'], junctions=data['junctions'])
        return None
    if kind == 'eigenmode' and name.endswith('.aedt'):
        return _item('aedt', 'ansys', path, f'{path.stem} (AEDT project: read the participations)')
    if kind == 'driven' and _TOUCHSTONE.search(name):
        return _item(kind, 'touchstone', path, f'{path.name} ({path.parent.name})',
                     nports=int(_TOUCHSTONE.search(name).group(1)))
    return None


def scan(folder: str, kind: str) -> dict:
    """List the results of one kind under a folder, newest first.

    Returns
    -------
    dict
        ``folder``, ``kind``, ``items`` (``[{'kind', 'engine', 'path', 'label', 'mtime', ...}]``, at most
        ``MAX_ITEMS``) and ``scanned_at``.

    Raises
    ------
    SourceError
        For an unknown kind or a path that is not a folder.
    """
    if kind not in KINDS:
        raise SourceError(f'kind is one of {", ".join(KINDS)}')
    root = Path(str(folder or '').strip().strip('"')).expanduser()
    if not root.is_dir():
        raise SourceError(f'Not a folder: {root}')
    items: list[dict] = []
    palace_dirs: set[Path] = set()
    for path in _walk(root):
        name = path.name.lower()
        if name == 'results.json':
            summary = _summary(path)
            if not summary:
                continue
            if summary['palace_kind']:
                palace_dirs.add(path.parent)
            item = _palace_item(path, summary, kind)
        else:
            item = _file_item(path, name, kind)
        if item is not None:
            items.append(item)
    # A Palace run's own Touchstone is listed once, as the run.
    items = [it for it in items if not (it['engine'] == 'touchstone' and Path(it['path']).parent in palace_dirs)]
    items.sort(key=lambda it: -it['mtime'])
    return {'folder': str(root), 'kind': kind, 'items': items[:MAX_ITEMS], 'scanned_at': time.time()}


# ------------------------------------------------------------------ capacitance (LOM)

def _same_box(a, b, tol: float = 1e-3) -> bool:
    """Whether two bounding boxes are given and agree within ``tol`` (um) in every coordinate."""
    if a is None or b is None or len(a) != len(b):
        return False
    return all(abs(float(x) - float(y)) <= tol for x, y in zip(a, b))


def _palace_hints(manifest: dict) -> list[dict]:
    """Each junction of a Palace run's manifest with the two nets it bridges.

    The nets are found by matching the bounding boxes of the bodies the junction touches, like the Q3D build's
    circuit hints. A junction with one net found is taken to bridge it to ground.
    """
    nets = manifest.get('nets') or {}
    boxes = []  # (bbox, net)
    for signal in nets.get('signals') or []:
        boxes.append((signal.get('bbox_um'), signal['name']))
        boxes += [(also.get('bbox_um'), signal['name']) for also in signal.get('also') or []]
    boxes += [(g.get('bbox_um'), lom.GROUND) for g in nets.get('ground') or []]
    hints = []
    for junction in manifest.get('junctions') or []:
        ends = []
        for body_box in junction.get('bodies') or []:
            net = next((n for box, n in boxes if _same_box(box, body_box)), None)
            if net and net not in ends:
                ends.append(net)
        key = junction.get('key') or f'J{len(hints) + 1}'
        hints.append({'name': re.sub(r'[^\w.\-]+', '_', key), 'key': key, 'a': ends[0] if ends else None,
                      'b': ends[1] if len(ends) > 1 else lom.GROUND, 'lj': junction.get('lj') or '10nH',
                      'cj': junction.get('cj') or '0fF', 'bridges': ends})
    return hints


def load_capacitance(path: str) -> dict:
    """Read a capacitance result: a Q3D ``*_capacitance.txt`` export or a Palace electrostatic run folder.

    Returns
    -------
    dict
        ``path``, ``engine``, ``label``, ``nets``, ``matrix`` (Maxwell, signal nets), ``unit``, ``junctions`` (hints
        ``[{'name', 'a', 'b', 'lj', 'cj', 'bridges'}]``, possibly empty) and ``warnings``.

    Raises
    ------
    SourceError
        If the file cannot be read or no capacitance result is found.
    """
    given = Path(str(path or '').strip().strip('"')).expanduser()
    warnings: list[str] = []
    if given.is_file() and given.suffix.lower() == '.txt':
        try:
            data = lom.load_cap_file(given)
        except lom.LomError as exc:
            raise SourceError(str(exc)) from exc
        # Q3D's hints name the conductors as Q3D does. A net it does not export (or the ground) is left to the user.
        hints = (data.get('circuit') or {}).get('junctions') or []
        return {'path': str(given), 'engine': 'ansys', 'label': f'{given.name} (Q3D)', 'nets': data['nets'],
                'matrix': data['matrix'], 'unit': data['unit'], 'junctions': hints, 'warnings': warnings}
    folder = given.parent if given.is_file() else given
    for candidate in (folder / 'results', folder):
        res = _json(candidate / 'results.json') if (candidate / 'results.json').is_file() else None
        if res and 'matrix_F' in res:
            hints = _palace_hints(palace_manifest(candidate))
            if any(len(h['bridges']) != 2 for h in hints):
                warnings.append('Some junctions do not touch exactly two conductors - check their ends.')
            matrix_ff = [[v * 1e15 for v in row] for row in res['matrix_F']]
            return {'path': str(candidate), 'engine': 'palace', 'label': f'{_palace_label(candidate)} (Palace)',
                    'nets': list(res['nets']), 'matrix': matrix_ff, 'unit': 'fF', 'junctions': hints,
                    'warnings': warnings}
    raise SourceError(f'No capacitance result at {given}: a Q3D *_capacitance.txt or a Palace electrostatic run '
                      'folder.')
