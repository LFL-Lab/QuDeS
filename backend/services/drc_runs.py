"""DRC runs of a Design-tab design, kept beside the design: its history, its fix list, and saved results that can be run
again.

GDS 4 Fab keeps its checks the same way beside the GDS file, under the name "<file name>.<cell>". That gives one
history and fix list per cell checked; GDS 4 Fab has no Save result.

Every check of a saved design is recorded (`record`) in <design folder>/drc/<design name>_DRC_<YYYY-MM-DD_HH-MM-SS>/
with run.json and result.json only (run.json "full": false), so the history costs little. Save result (`save`) fills
that same folder with the rest::

    <name>.design.json   the design as it was when checked (it may have changed, or not been saved, since)
    checked_design.json  the built layout the check ran on (what /api/drc/check/design was sent)
    result.json          what the check found (rule codes and regions)
    run.json             when, which rule set and which version of its deck (deck_hash), the app version and commit, the
                         files above
    <name>.lyrdb         the violations as a KLayout marker database (when there are any)
    gds/                 the GDS files the foundry check wrote and checked (a deck with a design_map)

The deck itself is not copied: its values belong to the DRC service alone (services/drc_client.py). `rerun(folder)`
checks checked_design.json again with the same rule set, through the service, and says whether the deck is still the
version that was used (its hash) and whether the counts match result.json. ``python -m backend.services.drc_runs
<folder>`` does the same from a shell, for a full folder only, since a recorded run has no checked_design.json.

`history` lists a design's runs. `fix_list` follows the violations of one rule set from run to run and says which are
still there, which are gone (fixed, and in which run) and which are new. A finding is the same one in the next run when
that run has a finding of the same rule within TOL_UM of it (boxes grown by that much overlap; nearest first, one to
one). A run that was cut short (truncated) or that skipped the rule says nothing about it, so the finding keeps its
state. The list starts at the first run checked with the latest run's version of the rules (deck_hash), or at the run
`restart_fix_list` picked, kept in <design folder>/drc/fixlist.json ({design name: {rule set: run id}}).

A finding can be waived with a reason (`waive`, drc/waivers.json). It then counts as waived, not open, while checks
keep finding it in the same place. Only a person waives; a request from the assistant is refused.
"""
from __future__ import annotations

import json
import re
import shutil
import subprocess
import sys
import threading
import uuid
from datetime import datetime
from pathlib import Path
from typing import Any

from backend.services import actor, atomic, connectivity, drc, drc_client, ground_check
from backend.services.geometry_export import UNIT_TO_UM

FOLDER = 'drc'  # a design's DRC runs: <design folder>/drc/
KEEP_RECORDED = 100  # recorded-only runs kept per design and rule set (Save result's full runs and the list's start stay)
MATCH_CELLS_TOL = 20  # _match's grid cell, in tolerances
MATCH_MAX_CELLS = 400
_CHECK_GDS = re.compile(r'design_[0-9p]+nm\.gds')  # the GDS a foundry check writes (drc_design.gds_name)
FIXLIST = 'fixlist.json'  # in FOLDER: where each design's fix list starts, per rule set
WAIVERS = 'waivers.json'  # in FOLDER: {design name: {rule set: [{id, rule, bbox, reason, at}]}}, see waive()
TOL_UM = 5.0  # a finding moved by less than this between two runs is still the same finding
_RESULT_CACHE_SIZE = 512  # result.json files kept in memory before the cache starts over


class SaveError(ValueError):
    """A DRC run that cannot be recorded, saved or changed. The message is shown to the user."""


def _commit() -> str | None:
    """Return the app's git commit, or None outside a git checkout."""
    try:
        completed = subprocess.run(['git', 'rev-parse', 'HEAD'], cwd=drc.ROOT, capture_output=True, text=True,
                                   timeout=5)
    except (OSError, subprocess.SubprocessError):
        return None
    if completed.returncode != 0:
        return None
    return completed.stdout.strip() or None


def _write(path: Path, data: Any) -> None:
    """Write JSON atomically.

    A reader (the page polling the fix list) never sees half a file, and Windows' brief lock on a file being read is
    retried (services/atomic.py).
    """
    atomic.write_text(path, json.dumps(data, indent=2, default=str) + '\n')


# fixlist.json and waivers.json are read, changed and written back. Changes go one at a time, or two requests (two
# tabs) would each write their own copy and one change would be lost.
_EDIT = threading.Lock()


def _read_store(path: Path) -> dict:
    """Read a design's fixlist.json or waivers.json for a change.

    Returns {} when there is none yet. An unreadable one (a hand edit gone wrong) raises SaveError rather than reading
    as {}, so the change does not replace everything in it.
    """
    try:
        text = path.read_text(encoding='utf-8')
    except FileNotFoundError:
        return {}
    except OSError as exc:
        raise SaveError(f'Could not read {path}: {exc}') from exc
    try:
        data = json.loads(text)
    except ValueError as exc:
        raise SaveError(f'{path} is not valid JSON ({exc}); fix or remove it, then try again.') from exc
    if not isinstance(data, dict):
        raise SaveError(f'{path} is not a JSON object; fix or remove it, then try again.')
    return data


def _run_folder(directory: Path, name: str, now: datetime) -> Path:
    """Create and return a new run folder named after the design and the time."""
    base = directory / FOLDER / f'{name}_DRC_{now:%Y-%m-%d_%H-%M-%S}'
    base.parent.mkdir(parents=True, exist_ok=True)
    folder, n = base, 2
    while True:  # two checks in the same second (two tabs, or the user and the assistant): the second gets _2
        try:
            folder.mkdir()
            return folder
        except FileExistsError:
            folder = base.with_name(f'{base.name}_{n}')
            n += 1


def _place(directory: str, name: str) -> Path:
    """Return the saved design's folder, or raise SaveError for an unsaved design or a bad name."""
    if not directory or not Path(directory).is_absolute():
        raise SaveError('Save the design first: its DRC results are kept in its folder.')
    if not name or any(c in name for c in '\\/:*?"<>|'):
        raise SaveError(f'Not a design name: {name!r}')
    return Path(directory)


def _run_info(place: Path, name: str, saved: str, ruleset: str | None, result: dict, files: dict, full: bool,
              app_version: str | None, folder: Path) -> dict:
    """Return the content of a run's run.json."""
    counts = result.get('counts') or {}
    return {
        'design': name, 'design_folder': str(place), 'saved': saved,
        'ruleset': result.get('ruleset') or ruleset, 'deck': result.get('deck'), 'deck_hash': result.get('deck_hash'),
        'errors': counts.get('error', 0), 'warnings': counts.get('warning', 0), 'truncated': bool(result.get('truncated')),
        'full': full, 'app_version': app_version, 'commit': _commit() if full else None, 'files': files,
        **({'reproduce': f'python -m backend.services.drc_runs "{folder}"'} if full else {}),
    }


def record(directory: str, name: str, ruleset: str | None, result: dict, app_version: str | None = None) -> dict:
    """Keep a check in the design's history: a run folder with run.json and result.json.

    Returns
    -------
    dict
        ``{folder, id}`` of the new run.
    """
    place = _place(directory, name)
    if not isinstance(result, dict):
        raise SaveError('There is no DRC result to record.')
    now = datetime.now()
    folder = _run_folder(place, name, now)
    files = {'result': 'result.json'}
    _write(folder / 'result.json', result)
    _write(folder / 'run.json', _run_info(place, name, now.isoformat(timespec='seconds'), ruleset, result, files, False,
                                          app_version, folder))
    _prune(place, name, result.get('ruleset') or ruleset)
    return {'folder': str(folder), 'id': folder.name}


def _prune(place: Path, name: str, ruleset: str | None) -> None:
    """Keep only the newest KEEP_RECORDED recorded-only runs of a design and rule set.

    Every check is recorded (the user's and the assistant's), so the history would otherwise grow without end. Runs
    kept by Save result, and the run the fix list starts at, are never removed.
    """
    if not ruleset:
        return
    runs = history(str(place), name, ruleset)
    start = _starts(place).get(name, {}).get(ruleset)
    recorded = [r for r in runs if not r['full'] and r['id'] != start]
    for r in recorded[:max(0, len(recorded) - KEEP_RECORDED)]:
        shutil.rmtree(r['folder'], ignore_errors=True)


# result.json by (path, mtime, size): fix_list reads every run of a chain on every call.
_RESULTS: dict[tuple[str, int, int], dict] = {}
_RESULTS_LOCK = threading.Lock()


def _result(folder: str) -> dict:
    """Return a run's result.json, cached while the file is unchanged."""
    path = Path(folder) / 'result.json'
    stat = path.stat()
    key = (str(path), stat.st_mtime_ns, stat.st_size)
    with _RESULTS_LOCK:
        hit = _RESULTS.get(key)
    if hit is not None:
        return hit
    data = json.loads(path.read_text(encoding='utf-8'))
    with _RESULTS_LOCK:
        if len(_RESULTS) >= _RESULT_CACHE_SIZE:
            _RESULTS.clear()
        _RESULTS[key] = data
    return data


def _own_run(place: Path, name: str, folder: str) -> Path:
    """Return a run folder of this design's history (a recorded run Save result fills in), or raise SaveError."""
    run_folder = Path(folder)
    if (run_folder.parent.resolve() != (place / FOLDER).resolve() or not run_folder.name.startswith(f'{name}_DRC_')
            or not (run_folder / 'run.json').is_file()):
        raise SaveError(f'Not a DRC run of {name}: {folder}')
    return run_folder


def save(directory: str, name: str, doc: dict, design: dict, ruleset: str | None, result: dict,
         lyrdb: str | None = None, app_version: str | None = None, folder: str | None = None) -> dict:
    """Write a result's folder (see the module docstring) under the saved design's folder.

    Parameters
    ----------
    folder : str, optional
        The run `record` kept of this check, which is filled in. Without it a new run folder is made.

    Returns
    -------
    dict
        ``{folder, files}``.
    """
    place = _place(directory, name)
    if not isinstance(result, dict) or not isinstance(design, dict):
        raise SaveError('There is no DRC result to save.')
    if folder:
        folder = _own_run(place, name, folder)
        saved = json.loads((folder / 'run.json').read_text(encoding='utf-8')).get('saved')
        if (folder / 'gds').exists():
            shutil.rmtree(folder / 'gds')
    else:
        now = datetime.now()
        folder, saved = _run_folder(place, name, now), now.isoformat(timespec='seconds')
    files = {'design': f'{name}.design.json', 'checked_design': 'checked_design.json', 'result': 'result.json'}
    _write(folder / files['design'], doc)
    _write(folder / files['checked_design'], design)
    _write(folder / files['result'], result)
    if lyrdb:
        files['lyrdb'] = f'{name}.lyrdb'
        (folder / files['lyrdb']).write_text(lyrdb, encoding='utf-8')
    # Only the foundry check's own GDS files are copied: design_<unit>nm.gds in its per-check folder
    # (drc_design.check_design). `result` comes from the client, so any other path named there (a credentials file,
    # say) is not copied. Every check rewrites them, so they are kept here as they are now, after this check.
    gds = [Path(p) for p in [result.get('gds')]
           if isinstance(p, str) and _CHECK_GDS.fullmatch(Path(p).name) and Path(p).parent.name.startswith('check_')
           and Path(p).is_file()]
    if gds:
        (folder / 'gds').mkdir()
        files['gds'] = []
        for p in gds:
            shutil.copy2(p, folder / 'gds' / p.name)
            files['gds'].append(f'gds/{p.name}')
    _write(folder / 'run.json', _run_info(place, name, saved, ruleset, result, files, True, app_version, folder))
    return {'folder': str(folder), 'files': files}


def _counts_per_rule(result: dict) -> dict:
    """Return {rule id: count} of a result."""
    return {rule['id']: rule.get('count', 0) for rule in result.get('rules', [])}


def rerun(folder: str | Path) -> dict:
    """Check a saved result's checked_design.json again with its rule set.

    Returns
    -------
    dict
        ``{result, saved, now, deck_same, same}``. `saved` and `now` are the counts then and now. `deck_same` says
        whether the deck is the version that was used (None for the ground and connectivity checks, which have no
        deck). `same` says whether the counts match, in all and per rule.
    """
    folder = Path(folder)
    run = json.loads((folder / 'run.json').read_text(encoding='utf-8'))
    if not (folder / 'checked_design.json').is_file():
        raise SaveError('This run was only recorded in the history: Save result keeps what is needed to run it again.')
    design = json.loads((folder / 'checked_design.json').read_text(encoding='utf-8'))
    saved = json.loads((folder / 'result.json').read_text(encoding='utf-8'))
    if run.get('ruleset') == ground_check.GROUND_RULESET:
        result, deck_same = ground_check.check_design(design), None
    elif run.get('ruleset') == connectivity.RULESET:
        result, deck_same = connectivity.check_design(design), None
    else:
        result = drc_client.check_design(design, run.get('ruleset'))
        deck_same = result.get('deck_hash') == run.get('deck_hash')
    same = saved.get('counts') == result.get('counts') and _counts_per_rule(saved) == _counts_per_rule(result)
    return {'result': result, 'saved': saved.get('counts'), 'now': result.get('counts'), 'deck_same': deck_same,
            'same': same}


# ---------------------------------------------------------------------- history and fix list
def history(directory: str, name: str, ruleset: str | None = None) -> list[dict]:
    """List the design's runs, oldest first (only `ruleset`'s when given).

    Returns
    -------
    list of dict
        ``{id, folder, saved, ruleset, deck_hash, errors, warnings, truncated, full}`` per run. Folders that cannot be
        read are left out.
    """
    base = _place(directory, name) / FOLDER
    runs = []
    if not base.is_dir():
        return runs
    for run_folder in base.iterdir():
        if not run_folder.is_dir() or not run_folder.name.startswith(f'{name}_DRC_'):
            continue
        try:
            run = json.loads((run_folder / 'run.json').read_text(encoding='utf-8'))
        except (OSError, ValueError):
            continue
        if run.get('design') != name or (ruleset is not None and run.get('ruleset') != ruleset):
            continue
        # A run without "full" is a full one.
        runs.append({'id': run_folder.name, 'folder': str(run_folder), 'saved': run.get('saved'),
                     'ruleset': run.get('ruleset'), 'deck_hash': run.get('deck_hash'), 'errors': run.get('errors', 0),
                     'warnings': run.get('warnings', 0), 'truncated': bool(run.get('truncated')),
                     'full': run.get('full', True)})
    runs.sort(key=lambda r: (r['saved'] or '', r['id']))
    return runs


def _starts(place: Path) -> dict:
    """Return fixlist.json ({design name: {rule set: run id}}), or {} when it is missing or unreadable."""
    try:
        data = json.loads((place / FOLDER / FIXLIST).read_text(encoding='utf-8'))
        return data if isinstance(data, dict) else {}
    except (OSError, ValueError):
        return {}


def restart_fix_list(directory: str, name: str, ruleset: str) -> dict:
    """Start the design's fix list for `ruleset` again from its latest run, whose findings become the new list."""
    place = _place(directory, name)
    runs = history(directory, name, ruleset)
    if not runs:
        raise SaveError('There is no DRC run of this design with these rules yet: run DRC first.')
    with _EDIT:
        starts = _read_store(place / FOLDER / FIXLIST)
        starts.setdefault(name, {})[ruleset] = runs[-1]['id']
        _write(place / FOLDER / FIXLIST, starts)
    return fix_list(directory, name, ruleset)


def _findings(result: dict) -> list[dict]:
    """Return a result's findings that count (not the specks of polygon resolution), with their index as "_i"."""
    return [{**m, '_i': i} for i, m in enumerate(result.get('markers') or []) if m.get('bbox') and not m.get('tiny')]


def _center(b: list) -> tuple[float, float]:
    """Return the center of a [x0, y0, x1, y1] box."""
    return (b[0] + b[2]) / 2, (b[1] + b[3]) / 2


def _match(before: list[dict], now: list[dict], tol: float) -> dict[int, int]:
    """Pair each finding of `before` with the same finding of `now`.

    Two findings are the same when they have the same rule and their boxes overlap once grown by `tol`. The nearest
    pairs are taken first, and each finding is used once.

    Returns
    -------
    dict of int to int
        {index in before: index in now}.

    Notes
    -----
    Candidates come from a grid per rule, with cells of MATCH_CELLS_TOL x tol, so a check does not test every pair of boxes (n x m
    tests per run, for every run of the chain), and a check can have thousands of findings. A
    finding spanning more than MATCH_MAX_CELLS cells (a whole ground plane, say) is tried against everything instead.
    """
    cell = max(tol, 1e-12) * MATCH_CELLS_TOL

    def cells(b):
        """Return the grid cells a box grown by tol covers, or None when there are too many."""
        x0, y0 = int((b[0] - tol) // cell), int((b[1] - tol) // cell)
        x1, y1 = int((b[2] + tol) // cell), int((b[3] + tol) // cell)
        if (x1 - x0 + 1) * (y1 - y0 + 1) > MATCH_MAX_CELLS:
            return None
        return [(x, y) for x in range(x0, x1 + 1) for y in range(y0, y1 + 1)]

    grid: dict[str, dict[tuple[int, int], list[int]]] = {}
    big: dict[str, list[int]] = {}
    for j, m in enumerate(now):
        covered = cells(m['bbox'])
        if covered is None:
            big.setdefault(m.get('rule'), []).append(j)
        else:
            rule_grid = grid.setdefault(m.get('rule'), {})
            for c in covered:
                rule_grid.setdefault(c, []).append(j)
    pairs = []
    for i, a in enumerate(before):
        ab, (ax, ay) = a['bbox'], _center(a['bbox'])
        rule = a.get('rule')
        covered = cells(ab)
        if covered is None:  # a big one: every finding of its rule
            candidates = {j for js in grid.get(rule, {}).values() for j in js}
        else:
            rule_grid = grid.get(rule, {})
            candidates = {j for c in covered for j in rule_grid.get(c, ())}
        candidates.update(big.get(rule, ()))
        for j in sorted(candidates):
            bb = now[j]['bbox']
            if ab[0] - tol <= bb[2] and bb[0] <= ab[2] + tol and ab[1] - tol <= bb[3] and bb[1] <= ab[3] + tol:
                bx, by = _center(bb)
                pairs.append(((ax - bx) ** 2 + (ay - by) ** 2, i, j))
    pairs.sort()
    matched, used = {}, set()
    for _, i, j in pairs:
        if i not in matched and j not in used:
            matched[i] = j
            used.add(j)
    return matched


def _all_waivers(place: Path) -> dict:
    """Return waivers.json, or {} when it is missing or unreadable."""
    try:
        data = json.loads((place / FOLDER / WAIVERS).read_text(encoding='utf-8'))
        return data if isinstance(data, dict) else {}
    except (OSError, ValueError):
        return {}


def waive(directory: str, name: str, ruleset: str, rule: str, bbox: list, reason: str) -> dict:
    """Waive one finding of the design's fix list, for `reason` (a foundry exception, a deliberate feature).

    The waiver is stored with the finding's rule and box (drc/waivers.json) and applies while a later check finds that
    rule within TOL_UM of the box. Only a person waives: a request from the assistant is refused, so an agent cannot
    clear its own findings.

    Returns
    -------
    dict
        The fix list.
    """
    if actor.current() == actor.ASSISTANT:
        raise SaveError('Only a person can waive a DRC finding: ask the user to waive it in the fix list, with a reason.')
    place = _place(directory, name)
    reason = (reason or '').strip()
    if not reason:
        raise SaveError('Give the reason for the waiver.')
    if not rule or not (isinstance(bbox, list) and len(bbox) == 4 and all(isinstance(v, (int, float)) for v in bbox)):
        raise SaveError('A waiver needs the finding\'s rule and box.')
    with _EDIT:
        data = _read_store(place / FOLDER / WAIVERS)
        data.setdefault(name, {}).setdefault(ruleset, []).append(
            {'id': uuid.uuid4().hex[:10], 'rule': rule, 'bbox': [float(v) for v in bbox], 'reason': reason,
             'at': datetime.now().isoformat(timespec='seconds')})
        _write(place / FOLDER / WAIVERS, data)
    return fix_list(directory, name, ruleset)


def unwaive(directory: str, name: str, ruleset: str, waiver: str) -> dict:
    """Remove a waiver, so its finding is open again if a check still finds it. Returns the fix list."""
    place = _place(directory, name)
    with _EDIT:
        data = _read_store(place / FOLDER / WAIVERS)
        kept = [w for w in data.get(name, {}).get(ruleset, []) if w.get('id') != waiver]
        if len(kept) == len(data.get(name, {}).get(ruleset, [])):
            raise SaveError(f'No waiver {waiver!r} for these rules.')
        data[name][ruleset] = kept
        _write(place / FOLDER / WAIVERS, data)
    return fix_list(directory, name, ruleset)


def fix_list(directory: str, name: str, ruleset: str) -> dict:
    """Follow the design's violations of `ruleset` from the run the list starts at to the latest (module docstring).

    An open finding is waived when a waiver of its rule lies within TOL_UM of where it is now.

    Returns
    -------
    dict
        ``{ruleset, start, latest, runs, counts, items, waivers}``:

        - start, latest: runs as history() gives them; runs: the runs followed;
        - counts: ``{total, open, waived, fixed, new}``;
        - items: ``[{id, rule, severity, message, bbox, status, new, first_seen, fixed_in, marker, waiver}]``, open
          ones first, then waived, then fixed. status is 'open', 'waived' or 'fixed'; new means found after the start;
          first_seen and fixed_in are run ids; marker is its index in the latest result's markers while it is there;
          waiver is ``{id, reason, at}`` when waived;
        - waivers: ``[{id, rule, bbox, reason, at, item}]``, where item is the id of the item it waives, or None when
          its finding is gone or moved.
    """
    place = _place(directory, name)
    runs = history(directory, name, ruleset)
    waivers = _all_waivers(place).get(name, {}).get(ruleset, [])
    if not runs:
        return {'ruleset': ruleset, 'start': None, 'latest': None, 'runs': [],
                'counts': {'total': 0, 'open': 0, 'waived': 0, 'fixed': 0, 'new': 0}, 'items': [],
                'waivers': [{**w, 'item': None} for w in waivers]}
    latest = runs[-1]
    start_id = _starts(place).get(name, {}).get(ruleset)
    first = next((k for k, r in enumerate(runs) if r['id'] == start_id), None)
    if first is None:  # the first run checked with the version of the rules the latest one used
        first = next(k for k, r in enumerate(runs) if r['deck_hash'] == latest['deck_hash'])
    chain = runs[first:]
    items: list[dict] = []
    tol = TOL_UM / 1000.0
    for k, run in enumerate(chain):
        try:
            result = _result(run['folder'])
        except (OSError, ValueError):
            continue
        found = _findings(result)
        # The last run's tolerance is the waivers' too.
        tol = TOL_UM / UNIT_TO_UM.get(result.get('unit') or 'mm', 1000.0)
        hit = _match([it['_last'] for it in items], found, tol)
        unknown = {r.get('id') for r in result.get('rules') or [] if r.get('skipped')}
        for i, it in enumerate(items):
            it['marker'] = None
            if i in hit:
                m = found[hit[i]]
                it.update(_last=m, bbox=m['bbox'], status='open', fixed_in=None, marker=m['_i'])
            elif it['status'] == 'open' and not result.get('truncated') and it['rule'] not in unknown:
                it.update(status='fixed', fixed_in=run['id'])
        taken = set(hit.values())
        for j, m in enumerate(found):
            if j not in taken:
                items.append({'rule': m.get('rule'), 'severity': m.get('severity'), 'message': m.get('message'),
                              'bbox': m['bbox'], 'status': 'open', 'new': k > 0, 'first_seen': run['id'],
                              'fixed_in': None, 'marker': m['_i'], '_last': m})
    for n, it in enumerate(items):
        it['id'] = n
        it.pop('_last')
        it['waiver'] = None
    open_items = [it for it in items if it['status'] == 'open']
    hit = _match([{'rule': w.get('rule'), 'bbox': w.get('bbox')} for w in waivers if w.get('bbox')], open_items, tol)
    out_waivers = []
    for i, w in enumerate(waivers):
        it = open_items[hit[i]] if i in hit else None
        if it is not None:
            it.update(status='waived', waiver={'id': w.get('id'), 'reason': w.get('reason'), 'at': w.get('at')})
        out_waivers.append({**w, 'item': it['id'] if it is not None else None})
    order = {'open': 0, 'waived': 1, 'fixed': 2}
    items.sort(key=lambda it: (order[it['status']], it['severity'] != 'error', it['rule'] or '', it['id']))
    counts = {'total': len(items), **{s: sum(it['status'] == s for it in items) for s in ('open', 'waived', 'fixed')},
              'new': sum(bool(it['new']) for it in items)}
    return {'ruleset': ruleset, 'start': chain[0], 'latest': latest, 'runs': chain, 'counts': counts, 'items': items,
            'waivers': out_waivers}


if __name__ == '__main__':
    if len(sys.argv) != 2:
        sys.exit('usage: python -m backend.services.drc_runs <saved DRC result folder>')
    out = rerun(sys.argv[1])
    if out['deck_same'] is False:
        print('The rule set has changed since this result was saved (its deck_hash differs).')
    print(f"saved: {out['saved']}\nnow:   {out['now']}\n{'same result' if out['same'] else 'DIFFERENT result'}")
    sys.exit(0 if out['same'] else 1)
