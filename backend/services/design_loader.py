"""Run a design script in a child process and keep the latest result in memory.

The script runs through ``design_worker.py`` (Qiskit Metal) or ``layout_worker.py`` (gdswell and gdsfactory) in a
fresh interpreter. The result stays here, so a browser refresh does not need a re-run, and it is mirrored to a cache
file so a backend restart does not drop it either.

On top of the loaded design this module keeps the user's edits: boolean operations, drawn junction wires and
circuits, open ends, ports, fine-mesh rules and the simulation region, with an undo and redo history for the edits.
Each browser workspace (``workspace.py``) has its own loaded design and history.
"""
from __future__ import annotations

import json
import os
import subprocess
import tempfile
import threading
import time
from pathlib import Path

from backend.services import (app_paths, child_env, gds_grid, geometry_edit, junctions, mesh_rules, open_ends,
                              port_mesh, script_kind, virtual_shapes, workspace)
from backend.services import ports as ports_mod
from backend.services import region as region_mod

WORKER_PATH = Path(__file__).resolve().with_name('design_worker.py')
LAYOUT_WORKER_PATH = Path(__file__).resolve().with_name('layout_worker.py')
DEFAULT_TIMEOUT_S = float(os.environ.get('ANSYS_SIM_LOAD_TIMEOUT_S', '600'))
_LOG_TAIL_CHARS = 20_000

_MAX_HISTORY = 50
# The current design, boolean edits included, is mirrored to disk so a backend restart (for example uvicorn's
# auto-reload during development) does not drop it while the browser still shows it. Undo and redo are not persisted.
_STATE_DIR = app_paths.state_dir()
_CACHE_PATH = _STATE_DIR / 'ansys_sim_current_design.json'

_lock = threading.Lock()  # the current design and its undo / redo: held only for quick reads and swaps
_load_lock = threading.Lock()  # one design script running at a time (each is a full Metal import)
_current: dict | None = None
# Previous and undone `design` payloads of _current, for edits only. Loading the script starts a fresh history.
_undo: list[dict] = []
_redo: list[dict] = []

# Environment for the worker process: UTF-8 console output, unbuffered, and no GUI.
_WORKER_ENV = {
    'PYTHONIOENCODING': 'utf-8',
    'PYTHONUNBUFFERED': '1',
    'QISKIT_METAL_HEADLESS': '1',
    'MPLBACKEND': 'Agg',
}

# The design views a client result can carry: simulated design, whole chip, and the region a cut was made from.
_DESIGN_VIEWS = ('design', 'full_design', 'region_base')


class _Spaces:
    """The loaded design and edit history of the current request's workspace (``workspace.py``).

    The main workspace's design and history are the module globals above. A separate browser tab's live in
    ``others``, with a cache file of its own.
    """

    def __init__(self) -> None:
        self.others: dict[str, dict] = {}

    def _other(self) -> dict | None:
        """The state of the current workspace, or None for the main workspace."""
        ws = workspace.current()
        if ws == workspace.MAIN:
            return None
        if ws not in self.others:
            self.others[ws] = {'current': _load_cache(_cache_path()), 'undo': [], 'redo': []}
        return self.others[ws]

    @property
    def current(self) -> dict | None:
        """The loaded result of the current workspace."""
        other = self._other()
        if other is None:
            return _current
        return other['current']

    @current.setter
    def current(self, value: dict | None) -> None:
        global _current
        other = self._other()
        if other is None:
            _current = value
        else:
            other['current'] = value

    @property
    def undo(self) -> list[dict]:
        """The undo history of the current workspace."""
        other = self._other()
        if other is None:
            return _undo
        return other['undo']

    @property
    def redo(self) -> list[dict]:
        """The redo history of the current workspace."""
        other = self._other()
        if other is None:
            return _redo
        return other['redo']


_S = _Spaces()


def _cache_path() -> Path:
    """The cache file of the current workspace."""
    ws = workspace.current()
    if ws == workspace.MAIN:
        return _CACHE_PATH
    return _CACHE_PATH.with_name(f'{_CACHE_PATH.stem}.{ws}.json')


def _save_cache() -> None:
    """Mirror the current design to its cache file, or delete the file when nothing is loaded."""
    path = _cache_path()
    try:
        if _S.current is None:
            path.unlink(missing_ok=True)
        else:
            path.parent.mkdir(parents=True, exist_ok=True)
            tmp = path.with_suffix('.tmp')
            tmp.write_text(json.dumps(_S.current), encoding='utf-8')
            tmp.replace(path)
    except OSError:
        pass  # a cache, never worth failing a request over


def _load_cache(path: Path | None = None) -> dict | None:
    """The cached result at `path` (the main cache by default), or None if unusable."""
    try:
        data = json.loads((path or _CACHE_PATH).read_text(encoding='utf-8'))
        if not (data.get('ok') and data.get('design')):
            return None
        return data
    except (OSError, ValueError, AttributeError):
        return None


class InvalidScriptPath(ValueError):
    """The script path is not an absolute path to an existing ``.py`` file."""


def validate_script_path(path: str) -> Path:
    """Check that `path` is an absolute path to an existing Python file and return it resolved.

    Raises
    ------
    InvalidScriptPath
        When the path is relative, does not exist, or is not a ``.py`` file.
    """
    p = Path(path).expanduser()
    if not p.is_absolute():
        raise InvalidScriptPath(f'Path must be absolute: {path}')
    if not p.is_file():
        raise InvalidScriptPath(f'File not found: {path}')
    if p.suffix.lower() != '.py':
        raise InvalidScriptPath(f'Not a Python file: {path}')
    return p.resolve()


def _tail(text: str) -> str:
    """The last ``_LOG_TAIL_CHARS`` characters of a log, marked as truncated when cut."""
    if len(text) <= _LOG_TAIL_CHARS:
        return text
    return '…(truncated)…\n' + text[-_LOG_TAIL_CHARS:]


def _timeout_output(exc: subprocess.TimeoutExpired) -> str:
    """The console output captured before a timeout, as text."""
    if isinstance(exc.stdout, str):
        return exc.stdout
    return (exc.stdout or b'').decode('utf-8', 'replace')


def run_script(script: Path, timeout_s: float = DEFAULT_TIMEOUT_S) -> dict:
    """Execute `script` in a fresh interpreter and return the worker's result with the captured console output.

    Parameters
    ----------
    script : Path
        The design script. A chip stack's script loads every chip's script and merges them.
    timeout_s : float
        How long the script may run before it is stopped (s).

    Returns
    -------
    dict
        The worker's result plus ``log``, ``script_path``, ``script_kind``, ``elapsed_s`` and ``loaded_at``.

    Notes
    -----
    This never raises for script-level failures. Those come back as ``ok=False`` with the traceback and log.

    Qiskit Metal scripts run in this app's interpreter (``design_worker.py``). gdswell and gdsfactory scripts run in
    the Python 3.13 layout environment (``layout_worker.py``), see ``script_kind.py``. Both produce the same result.
    """
    whole = _stack_script(script)
    if whole is not None:
        from backend.services import stack_sim

        result = stack_sim.load(script, whole, lambda p: run_script(p, timeout_s))
        result.update({'script_path': str(script), 'loaded_at': time.time()})
        return result
    kind = script_kind.detect(script)
    python, problem = script_kind.interpreter_for(kind)
    worker = LAYOUT_WORKER_PATH if kind == script_kind.LAYOUT else WORKER_PATH
    if problem:
        return {'ok': False, 'error': problem, 'traceback': None, 'design': None, 'log': '',
                'script_path': str(script), 'elapsed_s': 0.0, 'script_kind': kind}
    env = child_env.clean_env()  # no app keys, provider keys or SSH agent: the script is not the app's own code
    env.update(_WORKER_ENV)
    t0 = time.perf_counter()
    with tempfile.TemporaryDirectory(prefix='ansys_sim_') as tmp:
        out_path = Path(tmp) / 'result.json'
        try:
            proc = subprocess.run(
                [python, str(worker), str(script), str(out_path)],
                cwd=str(script.parent),
                env=env,
                stdout=subprocess.PIPE,
                stderr=subprocess.STDOUT,
                stdin=subprocess.DEVNULL,
                text=True,
                encoding='utf-8',
                errors='replace',
                timeout=timeout_s,
            )
            log = proc.stdout or ''
            returncode = proc.returncode
        except subprocess.TimeoutExpired as exc:
            return {
                'ok': False,
                'error': f'Script did not finish within {timeout_s:.0f} s and was stopped.',
                'traceback': None,
                'design': None,
                'log': _tail(_timeout_output(exc)),
                'script_path': str(script),
                'script_kind': kind,
                'elapsed_s': round(time.perf_counter() - t0, 2),
            }

        if out_path.is_file():
            result = json.loads(out_path.read_text(encoding='utf-8'))
        else:
            result = {
                'ok': False,
                'error': f'Design worker exited with code {returncode} without producing a result.',
                'traceback': None,
                'design': None,
            }

    result.update({
        'log': _tail(log),
        'script_path': str(script),
        'script_kind': kind,
        'elapsed_s': round(time.perf_counter() - t0, 2),
        'loaded_at': time.time(),
    })
    _attach_stack(script, result)
    return result


def _stack_script(script: Path) -> dict | None:
    """The stack line of a stack script (the whole assembly, no geometry of its own), else None."""
    from backend.services import stack_sim
    from backend.services.layout import stack as stack_mod

    try:
        info = stack_mod.read_stack_header(script.read_text(encoding='utf-8'))
    except (OSError, UnicodeDecodeError):
        return None
    if stack_sim.is_stack_script(info):
        return info
    return None


def _attach_stack(script: Path, result: dict) -> None:
    """Attach the chip stack to the design of one chip of a stack, so a cross-section can cut every chip.

    A chip's script says it belongs to a stack (``layout/stack.py`` ``stack_header``). Each chip in the attached
    stack carries the absolute path of its own script.
    """
    from backend.services.layout import stack as stack_mod

    if not result.get('ok') or not isinstance(result.get('design'), dict):
        return
    try:
        info = stack_mod.read_stack_header(script.read_text(encoding='utf-8'))
    except OSError:
        return
    if not info:
        return
    chips = [{**c, 'script': str(script.parent / str(c.get('script', '')))}
             for c in info['chips'] if isinstance(c, dict)]
    result['design']['stack'] = {'active': info.get('active'), 'chips': chips}
    whole = script.parent / str(info.get('stack_script') or '')
    if info.get('stack_script') and whole.is_file():
        # The whole stack's script, for "Load the whole stack".
        result['design']['stack']['stack_script'] = str(whole)


def _carry_over_from_previous(result: dict) -> None:
    """Carry edits and the simulation region over from the previous load of the same script.

    Edits that can be matched to the new geometry by name are kept: metal merged into ground and the drawn junction
    wiring. Unite and subtract are not replayed. The region is kept if it still applies, for example when the
    selected objects still exist.
    """
    same = bool(_S.current and _S.current.get('script_path') == result['script_path'])
    if same and _S.current.get('design'):
        note = _reapply_edits(_S.current['design'], result)
        if note:
            result['notice'] = note
    previous_region = _S.current.get('region') if same else None
    if not previous_region:
        return
    try:
        region_mod.apply_region(result['design'], previous_region)
        result['region'] = previous_region
    except region_mod.RegionError as exc:
        note = f'Simulation region reset to the full chip: {exc}'
        if result.get('warning'):
            result['warning'] = f"{result['warning']}; {note}"
        else:
            result['warning'] = note


def load(path: str, timeout_s: float = DEFAULT_TIMEOUT_S) -> dict:
    """Run the design script at `path` and make its result the current design.

    Parameters
    ----------
    path : str
        Absolute path to the script.
    timeout_s : float
        How long the script may run (s).

    Returns
    -------
    dict
        The client view of the result, or the failed result as the worker returned it.

    Raises
    ------
    InvalidScriptPath
        When `path` is not an absolute path to an existing ``.py`` file.

    Notes
    -----
    Only one load runs at a time, because each spawns a full Metal import. The script runs outside the state lock,
    since it can take minutes, so edits, undo, Save state and other tabs keep working meanwhile. The state lock is
    taken only to swap the result in.
    """
    script = validate_script_path(path)
    with _load_lock:
        result = run_script(script, timeout_s)
    with _lock:
        if result.get('ok'):
            _carry_over_from_previous(result)
            _S.current = result
            _S.undo.clear()
            _S.redo.clear()
            _save_cache()
    if result.get('ok'):
        return _with_edit_state(result)
    return result


def _merge_ground_flags(old: dict, design: dict) -> tuple[dict, int, set]:
    """Set "merge into ground" on the new shapes that were merged before, matched by (component, element).

    Returns the design, how many shapes were merged, and the keys of merged shapes no longer in the design.
    """
    keys = {(s['component'], s['element']) for s in old.get('shapes') or [] if s.get('ground')}
    merged, missing = 0, set(keys)
    if not keys:
        return design, merged, missing
    shapes = []
    for s in design['shapes']:
        key = (s['component'], s['element'])
        if key in keys and not s['subtract'] and s['kind'] != 'junction' and s['polygons']:
            s = {**s, 'ground': True}
            merged += 1
            missing.discard(key)
        shapes.append(s)
    return geometry_edit._finalize(design, shapes), merged, missing


def _keep_open_ends(old: dict, design: dict) -> tuple[dict, list]:
    """Carry the previous open ends that still fit onto the new design; return it and the kept open ends."""
    if not old.get('open_ends'):
        return design, []
    try:
        kept = open_ends.normalize(old['open_ends'], design)
    except open_ends.OpenEndError:
        kept = []
    return geometry_edit._finalize({**design, 'open_ends': kept}, design['shapes']), kept


def _keep_ports(old: dict, design: dict) -> dict:
    """Carry the previous ports onto the new design, unless they no longer fit."""
    if not old.get('ports'):
        return design
    try:
        return {**design, 'ports': ports_mod.normalize(old['ports'], design)}
    except ports_mod.PortError:
        return design


def _keep_junction_wires(old: dict, design: dict) -> tuple[dict, list, list]:
    """Carry the previous junction wires and points onto the new design; return it, the wires and the points."""
    if not old.get('jj_wires'):
        return design, [], []
    try:
        wires, points = junctions.normalize({'wires': old['jj_wires'], 'points': old.get('jj_points') or []}, design)
    except junctions.JunctionError:
        wires, points = [], []
    return {**design, 'jj_wires': wires, 'jj_points': points}, wires, points


def _keep_mesh_rules(old: dict, design: dict) -> tuple[dict, list]:
    """Carry the previous fine-mesh rules over, each with the shapes it names that are still there.

    Rules name real shapes by (component, element), open ends and junction wires through their virtual shapes, and
    ports and junctions by id.
    """
    if not old.get('mesh_rules'):
        return design, []
    present = {(s['component'], s['element']) for s in design['shapes']} | virtual_shapes.keys(design)
    port_objects = set(port_mesh.objects(design))
    kept = []
    for rule in old['mesh_rules']:
        known = port_objects if rule.get('kind') == 'port' else present
        shapes = [key for key in rule['shapes'] if tuple(key) in known]
        if shapes:
            kept.append({**rule, 'shapes': shapes})
    try:
        kept = mesh_rules.normalize(kept, design)  # refreshes the band previews
    except mesh_rules.MeshRuleError:
        pass
    return {**design, 'mesh_rules': kept}, kept


def _reload_note(merged: int, wires: list, points: list, kept_drawn: int, kept_open: list, kept_rules: list,
                 missing: set) -> str | None:
    """The UI note saying what a reload kept and which merged shapes are gone, or None when there is nothing to say."""
    parts = []
    if merged:
        parts.append(f'{merged} shape(s) merged into ground')
    if wires:
        parts.append(f'{len(wires)} junction wire(s) with {len(points)} junction(s)')
    if kept_drawn:
        parts.append(f'{kept_drawn} junction circuit(s)')
    if kept_open:
        parts.append(f'{len(kept_open)} open end(s)')
    if kept_rules:
        parts.append(f'{len(kept_rules)} fine-mesh rule(s)')
    note = f"Kept from before the reload: {' and '.join(parts)}." if parts else None
    if missing:
        gone = ', '.join(f'{c}.{e}' for c, e in sorted(missing))
        prefix = note + ' ' if note else ''
        note = prefix + f'No longer in the design, not merged: {gone}.'
    return note


def _reapply_edits(old: dict, result: dict) -> str | None:
    """Carry the edits of the previous load of this script onto the freshly loaded design in `result`.

    Kept are "merge into ground" flags (matched by component and element), open ends, ports, drawn junction wires
    and points, junction circuits and fine-mesh rules. Returns a note for the UI, or None.
    """
    design, merged, missing = _merge_ground_flags(old, result['design'])
    design, kept_open = _keep_open_ends(old, design)
    design = _keep_ports(old, design)
    design, wires, points = _keep_junction_wires(old, design)
    circuits, kept_drawn = _merge_circuits(old, design, wires, points)
    if circuits is not None:
        design = {**design, 'jj_circuits': circuits}
    design, kept_rules = _keep_mesh_rules(old, design)
    result['design'] = design
    return _reload_note(merged, wires, points, kept_drawn, kept_open, kept_rules, missing)


def _merge_circuits(old: dict, design: dict, wires: list, points: list) -> tuple[list | None, int]:
    """The junction circuits of a reloaded design.

    The Design tab's circuits (source ``'design'``) come as the new build exports them, each keeping the simulate
    toggle and ``'as'`` the user set before (matched by id). Then the circuits drawn on the Simulate page (source
    ``'drawn'``) are carried over; one that no longer fits, for example because its name is now taken, is dropped.

    Returns
    -------
    tuple
        ``(circuits, number of drawn circuits kept)``, or ``(None, 0)`` when there were none before and none now.
    """
    before = old.get('jj_circuits') or []
    fresh = design.get('jj_circuits') or []
    if not before and not fresh:
        return None, 0
    previous = {c['id']: c for c in before if c.get('source') == 'design'}
    merged = []
    for c in fresh:
        if c['id'] in previous:
            old_circuit = previous[c['id']]
            c = {**c, 'simulate': old_circuit.get('simulate', c.get('simulate')), 'as': old_circuit.get('as')}
        merged.append(c)
    taken = {p['name'] for p in points}
    try:
        circuits = junctions.normalize_circuits(merged, design, taken=taken, wires=wires)
    except junctions.JunctionError:
        circuits = []
    kept = 0
    for c in before:
        if c.get('source') != 'drawn':
            continue
        try:
            circuits = junctions.normalize_circuits(circuits + [c], design, taken=taken, wires=wires)
            kept += 1
        except junctions.JunctionError:
            pass
    return circuits, kept


def _apply_region_view(out: dict, result: dict, region: dict) -> None:
    """Show the simulated region in the client view, with the whole chip as ``full_design``.

    Falls back to the full chip with ``region_error`` set when the region no longer applies, for example after an
    edit removed every selected object.
    """
    try:
        out['design'] = region_mod.apply_region(result['design'], region)
        out['full_design'] = result['design']
        if region.get('within'):
            # Cut out of an objects region: the cut lines are drawn on that region.
            out['region_base'] = region_mod.base_of(result['design'], region)
        # The fine-mesh previews (a gap, a band) of what is simulated are clipped to the region.
        for key in ('design', 'region_base'):
            if out.get(key) and out[key].get('mesh_rules'):
                out[key] = {**out[key], 'mesh_rules': mesh_rules.in_region(out[key]['mesh_rules'], out[key])}
        # The spec plus the computed inner and outer rectangles, for the UI.
        out['region'] = out['design']['region']
    except region_mod.RegionError as exc:
        out['region'] = None
        out['region_error'] = str(exc)


def _with_edit_state(result: dict) -> dict:
    """The client view of a result.

    ``design`` is what gets simulated, with the region applied. ``full_design`` is the whole edited chip, sent only
    while a region is set. Each view also gets its junction previews, validated ports and virtual shapes.
    """
    out = {**result, 'can_undo': bool(_S.undo), 'can_redo': bool(_S.redo)}
    region = result.get('region')
    if region and result.get('design'):
        _apply_region_view(out, result, region)
    # Drawn junctions as built (a SQUID's loop and its two gaps, the lines), for the viewer.
    for key in _DESIGN_VIEWS:
        view = out.get(key)
        if view and (view.get('jj_wires') or view.get('jj_points') or view.get('jj_circuits')):
            try:
                out[key] = {**view, 'jj_preview': junctions.previews(view)}
            except Exception:  # never block the page over a preview
                pass
    # Ports are checked against the design as simulated, where a region's edge is the chip edge. This catches, for
    # example, a wave port left inside the model by a cut.
    if out.get('design') and out['design'].get('ports'):
        out['design'] = {**out['design'], 'ports': ports_mod.validate(out['design']['ports'], out['design'])}
    # Open-end gaps and junction wires as selectable shapes (virtual_shapes.py).
    for key in _DESIGN_VIEWS:
        view = out.get(key)
        if view and (view.get('open_ends') or view.get('jj_wires') or view.get('jj_circuits')):
            out[key] = {**view, 'virtual_shapes': virtual_shapes.build(view)}
    return out


def current() -> dict | None:
    """The client view of the current design, or None when nothing is loaded."""
    if _S.current:
        return _with_edit_state(_S.current)
    return None


def clear() -> None:
    """Forget the current design and its history."""
    _S.current = None
    _S.undo.clear()
    _S.redo.clear()
    _save_cache()


class NoDesignLoaded(RuntimeError):
    """An edit or proposal was asked for while no design is loaded."""


def _require_design() -> None:
    """Raise NoDesignLoaded when no design is loaded."""
    if _S.current is None:
        raise NoDesignLoaded('No design is loaded.')


def _push_undo(design: dict) -> None:
    """`design` goes on the undo history (the last _MAX_HISTORY are kept); a new edit ends the redo history."""
    _S.undo.append(design)
    del _S.undo[:-_MAX_HISTORY]
    _S.redo.clear()


def _set_design(design: dict) -> dict:
    """Make `design` the current design (mirrored to the cache file) and return the client view."""
    _S.current = {**_S.current, 'design': design}
    _save_cache()
    return _with_edit_state(_S.current)


def snapshot() -> dict | None:
    """A deep copy of the current design as held here, the thing ``design_states`` saves.

    It is the whole chip with the edits applied and the region spec.
    """
    with _lock:
        if _S.current:
            return json.loads(json.dumps(_S.current))
        return None


def restore(snapshot: dict, note: str | None = None) -> dict:
    """Make a saved state (``design_states``) the current design, exactly as saved.

    Geometry, edits and region come back as they were; the undo history starts fresh.

    Raises
    ------
    ValueError
        When the saved state has no design.
    """
    if not snapshot.get('ok') or not snapshot.get('design'):
        raise ValueError('The saved state has no design.')
    with _lock:
        _S.current = {**snapshot, 'notice': note, 'loaded_at': time.time()}
        _S.undo.clear()
        _S.redo.clear()
        _save_cache()
        return _with_edit_state(_S.current)


def apply_boolean(op: str, ids: list[int], keep_tools: bool = False) -> tuple[dict, int]:
    """Apply a boolean edit (``'unite'``, ``'subtract'`` or ``'ground'``) to the current design.

    Returns
    -------
    tuple
        ``(client view, new shape id)``.

    Raises
    ------
    geometry_edit.EditError
        For an unknown operation or an invalid selection.
    NoDesignLoaded
        When no design is loaded.
    """
    with _lock:
        _require_design()
        design = _S.current['design']
        if op == 'unite':
            new_design, new_id = geometry_edit.unite(design, ids)
        elif op == 'subtract':
            new_design, new_id = geometry_edit.subtract(design, ids, keep_tools=keep_tools)
        elif op == 'ground':
            new_design, new_id = geometry_edit.to_ground(design, ids)
        else:
            raise geometry_edit.EditError(f'Unknown operation: {op}')
        _push_undo(design)
        return _set_design(new_design), new_id


def set_junctions(spec: dict) -> dict:
    """Replace the drawn junction wires and points, and the junction circuits when `spec` has ``'circuits'``.

    The change is undoable like a boolean edit. Fine-mesh rules follow renamed wires.

    Raises
    ------
    junctions.JunctionError
        For an invalid spec.
    """
    with _lock:
        _require_design()
        design = _S.current['design']
        wires, points = junctions.normalize(spec, design)
        given = spec.get('circuits')
        if given is None:
            circuits_spec = design.get('jj_circuits') or []
        else:
            circuits_spec = given
        circuits = junctions.normalize_circuits(circuits_spec, design, taken={p['name'] for p in points}, wires=wires)
        _push_undo(design)
        new = {**design, 'jj_wires': wires, 'jj_points': points, 'jj_circuits': circuits}
        new['mesh_rules'] = port_mesh.prune(new, _rename_wires(design, new))
        return _set_design(new)


def set_open_ends(spec: list[dict]) -> dict:
    """Replace the open-end cutouts (undoable). Raises open_ends.OpenEndError."""
    with _lock:
        _require_design()
        design = _S.current['design']
        ends = open_ends.normalize(spec, design)
        _push_undo(design)
        new = geometry_edit._finalize({**design, 'open_ends': ends}, design['shapes'])
        new['mesh_rules'] = port_mesh.prune(new, new.get('mesh_rules') or [])
        return _set_design(new)


def set_ports(spec: list[dict]) -> dict:
    """Replace the driven-modal ports (undoable). Raises ports.PortError."""
    with _lock:
        _require_design()
        design = _S.current['design']
        new_ports = ports_mod.normalize(spec, design)
        _push_undo(design)
        new = {**design, 'ports': new_ports}
        new['mesh_rules'] = port_mesh.prune(new, new.get('mesh_rules') or [])
        return _set_design(new)


def propose_port(kind: str, edge, at=None, layer=None, source: str = 'metal') -> dict:
    """Propose a port from a picked edge on the design as simulated (see ``ports.propose``)."""
    _require_design()
    view = _with_edit_state(_S.current)['design']  # the region as simulated, if one is set
    return ports_mod.propose(view, kind, edge, at, layer, source)


def set_mesh_rules(rules: list[dict]) -> dict:
    """Replace the fine-mesh rules (undoable). Raises mesh_rules.MeshRuleError."""
    with _lock:
        _require_design()
        design = _S.current['design']
        new_rules = mesh_rules.normalize(rules, design)
        _push_undo(design)
        return _set_design({**design, 'mesh_rules': new_rules})


def propose_mesh_rule(shape_ids: list[int], objects: list | None = None) -> list[dict]:
    """Fine-mesh rules for the selected shapes, or for the selected port objects when `objects` is given.

    Shapes include metal, gaps and virtual shapes. `objects` is ``[[type, id], ...]`` (``port_mesh.py``).
    """
    _require_design()
    view = _with_edit_state(_S.current)['design']  # sized on the design as simulated
    if objects:
        return port_mesh.propose(view, objects)
    return mesh_rules.propose(view, shape_ids)


def for_build(design: dict) -> dict:
    """The design as the builders want it: on its GDS grid, with the fine-mesh rules' mesh fields on the ports.

    Every simulation input (the GDS of the Ansys and Palace builds, the mesh, the cross-section and the 3D view) is made
    from this geometry, so all of them are on the design's grid (``gds_grid.snap_design``). See
    ``port_mesh.apply_to_ports`` for the ports.
    """
    design = gds_grid.snap_design(design)
    if design.get('ports'):
        return {**design, 'ports': port_mesh.apply_to_ports(design)}
    return design


def _rename_wires(old: dict, new: dict) -> list[dict]:
    """The rules of `new`, following renamed wires: a rule naming ``('jj', old wire name)`` now names the new name."""
    before = {w['id']: w['name'] for w in old.get('jj_wires') or []}
    renames = {before[w['id']]: w['name'] for w in new.get('jj_wires') or []
               if w['id'] in before and before[w['id']] != w['name']}
    if not renames:
        return new.get('mesh_rules') or []
    rules = []
    for rule in new.get('mesh_rules') or []:
        shapes = []
        for component, element in rule['shapes']:
            if component == virtual_shapes.JJ_WIRE:
                shapes.append([component, renames.get(element, element)])
            else:
                shapes.append([component, element])
        # The rule list shows the label, so it follows the rename too.
        label = rule.get('label')
        for old_name, new_name in renames.items():
            if label and any(c == virtual_shapes.JJ_WIRE and e == old_name for c, e in rule['shapes']):
                label = label.replace(old_name, new_name)
        rules.append({**rule, 'shapes': shapes, 'label': label})
    return rules


def fit_circuit(template: str, at, angle: float = 0.0, settings: dict | None = None, layer=None) -> dict:
    """A junction-circuit template placed from a click in a gap of the whole chip's metal (junctions.fit_circuit)."""
    _require_design()
    return junctions.fit_circuit(_S.current['design'], template, at, angle, settings, layer)


def propose_open_end(edge, layer=None) -> dict:
    """Propose an open end from a picked edge on the design as simulated (see ``open_ends.propose``)."""
    _require_design()
    view = _with_edit_state(_S.current)['design']  # the region as simulated, if one is set
    return open_ends.propose(view, edge, layer)


def _step(src: list[dict], dst: list[dict]) -> dict:
    """Move one design from history `src` to `dst` (undo or redo) and return the client view."""
    with _lock:
        _require_design()
        if src:
            dst.append(_S.current['design'])
            _S.current = {**_S.current, 'design': src.pop()}
            _save_cache()
        return _with_edit_state(_S.current)


def set_region(region: dict | None) -> dict:
    """Set (or with None clear) the simulation region. Raises RegionError."""
    with _lock:
        _require_design()
        spec = region_mod.normalize(region)
        if spec:
            region_mod.apply_region(_S.current['design'], spec)  # validate
        _S.current = {**_S.current, 'region': spec}
        _save_cache()
        return _with_edit_state(_S.current)


def undo() -> dict:
    """Undo the last edit and return the client view."""
    return _step(_S.undo, _S.redo)


def redo() -> dict:
    """Redo the last undone edit and return the client view."""
    return _step(_S.redo, _S.undo)


_current = _load_cache()
