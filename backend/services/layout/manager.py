"""The API side of the Design tab: keeps engine host processes running and turns a layout document into geometry.

There is one host per Python environment (engine_host.py):

* ``main`` is this app's own interpreter, with Qiskit Metal (numpy 1);
* ``layout`` is the sidecar environment (tools/layout_env), with gdsfactory, gdswell and DeviceLayout.jl's driver
  (numpy 2).

A host is started on first use and restarted if it dies or a call times out. Calls to one host are serialized, because
an engine is not thread-safe.

A stack of chips is built chip by chip, each in its own frame, in two passes. The first pass builds every chip alone.
The second rebuilds the chips that get something from the others: the cut-outs opposite the facing chip's components,
the wedges of rounded ground corners, the ground patched by hand and the parts of flip-chip components on the facing
chip. The last first pass is kept, so picking corners to round finds them on exactly that geometry without a build.
"""
from __future__ import annotations

import json
import os
import queue
import subprocess
import sys
import threading
from pathlib import Path
from typing import Any

from backend.services import app_paths, child_env, gds_grid, script_kind
from backend.services.layout import document as docmod
from backend.services.layout import facing, flux_holes, gds_layers, ground_fillets, ground_patches, opposite_cutouts, stack, terminations

HOST_PATH = Path(__file__).resolve().with_name('engine_host.py')
CALL_TIMEOUT_S = float(os.environ.get('QUDES_LAYOUT_CALL_TIMEOUT_S', '180'))
ENGINE_HOST = {'metal': 'main', 'gdsfactory': 'layout', 'gdswell': 'layout', 'devicelayout': 'layout'}
LABELS = {'gdsfactory': 'gdsfactory', 'gdswell': 'gdswell', 'metal': 'Qiskit Metal', 'devicelayout': 'DeviceLayout.jl'}

# Shortest time a measuring call may take (s), since it builds the component several times.
_MEASURE_TIMEOUT_S = 90.0
# Cached drag handles kept before the cache is emptied.
_SENSITIVITY_CACHE_MAX = 200


class LayoutError(RuntimeError):
    """A layout engine failed or refused a request. The message is shown to the user."""


class EngineUnavailable(LayoutError):
    """The layout tool asked for is not installed or cannot start."""


class _Host:
    """One engine host process, spoken to over stdin and stdout with one JSON message per line."""

    def __init__(self, name: str):
        self.name = name
        self._lock = threading.Lock()
        self._proc: subprocess.Popen | None = None
        self._lines: queue.Queue[str | None] = queue.Queue()
        self._next_id = 0

    def _python(self) -> str:
        """Return the interpreter this host runs in."""
        # 'layout' and its twin 'layout_aux' run in the layout environment.
        if self.name.startswith('layout'):
            python, problem = script_kind.interpreter_for(script_kind.LAYOUT)
            if python is None:
                raise EngineUnavailable(problem)
            return python
        return sys.executable

    def _start(self) -> None:
        """Start the process and a thread that queues its output lines, None at the end."""
        # gdswell writes a cache folder into its working directory: keep that out of the project.
        workdir = app_paths.state_dir() / 'qudes_layout_host'
        workdir.mkdir(parents=True, exist_ok=True)
        env = child_env.clean_env(PYTHONIOENCODING='utf-8', PYTHONUNBUFFERED='1', QISKIT_METAL_HEADLESS='1',
                                  MPLBACKEND='Agg')
        self._proc = subprocess.Popen(
            [self._python(), str(HOST_PATH)], stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
            text=True, encoding='utf-8', errors='replace', env=env, cwd=str(workdir))
        self._lines = lines = queue.Queue()
        proc = self._proc

        def pump() -> None:
            assert proc.stdout is not None
            for line in proc.stdout:
                lines.put(line)
            lines.put(None)  # EOF: the process is gone

        threading.Thread(target=pump, daemon=True).start()

    def stop(self) -> None:
        """Kill the process if it is running."""
        proc, self._proc = self._proc, None
        if proc and proc.poll() is None:
            proc.kill()

    def call(self, engine: str, op: str, args: dict | None = None, timeout: float = CALL_TIMEOUT_S) -> Any:
        """Ask the host to run `op` of `engine` and return its result.

        Raises
        ------
        LayoutError
            When the engine reports an error, the process stops, or no answer comes within `timeout` seconds. A
            process that stopped or timed out is killed, so the next call starts a fresh one.
        """
        with self._lock:
            if self._proc is None or self._proc.poll() is not None:
                self._start()
            assert self._proc is not None and self._proc.stdin is not None
            self._next_id += 1
            req_id = self._next_id
            try:
                self._proc.stdin.write(json.dumps({'id': req_id, 'engine': engine, 'op': op, 'args': args or {}}) + '\n')
                self._proc.stdin.flush()
            except OSError:
                self.stop()
                raise LayoutError('The layout engine process stopped; try again.') from None
            while True:
                try:
                    line = self._lines.get(timeout=timeout)
                except queue.Empty:
                    self.stop()
                    raise LayoutError(f'{LABELS.get(engine, engine)} did not answer within {timeout:.0f} s '
                                      'and was restarted.') from None
                if line is None:
                    self.stop()
                    raise LayoutError('The layout engine process exited unexpectedly; try again.')
                try:
                    resp = json.loads(line)
                except ValueError:
                    continue  # not ours: a library wrote to the real stdout
                if resp.get('id') != req_id:
                    continue  # a late answer to an earlier, timed-out call
                if not resp.get('ok'):
                    raise LayoutError(resp.get('error') or 'Engine error')
                return resp['result']


# A host does one thing at a time. Building the design is what the page waits for, so the slower measuring jobs that
# run in the background (the drag handles of a selected component, the parameters behind a ruler, the palette's
# pictures from thumbnails.py) get a second process of their own and never make a build wait. It is started only when
# one is asked for.
_hosts = {'main': _Host('main'), 'layout': _Host('layout'), 'main_aux': _Host('main_aux'), 'layout_aux': _Host('layout_aux')}
_cache: dict[str, Any] = {}
_BACKGROUND_OPS = ('sensitivity', 'ruler_params', 'thumbnail')


def _call(tool: str, op: str, args: dict | None = None, timeout: float = CALL_TIMEOUT_S) -> Any:
    """Run `op` of `tool` on the right host: the background host for measuring jobs, the main one otherwise."""
    if tool not in ENGINE_HOST:
        raise LayoutError(f'Unknown tool {tool!r}')
    host = ENGINE_HOST[tool]
    if op in _BACKGROUND_OPS:
        host += '_aux'
    return _hosts[host].call(tool, op, args, timeout)


def shutdown() -> None:
    """Stop every host and forget what was cached."""
    for host in _hosts.values():
        host.stop()
    _cache.clear()


def status(refresh: bool = False) -> dict[str, dict]:
    """Return ``{tool: {label, available, version, note}}`` for every tool, cached unless `refresh` is set."""
    if not refresh and 'status' in _cache:
        return _cache['status']
    answers = {}

    def ask(tool: str) -> None:
        try:
            info = _call(tool, 'status', timeout=60)
        except LayoutError as exc:
            info = {'available': False, 'version': None, 'note': str(exc)}
        answers[tool] = {'label': LABELS[tool], **info}

    def ask_all(tools: list[str]) -> None:
        for tool in tools:
            ask(tool)

    # The two engine processes start, and import their libraries, side by side rather than one after the other.
    by_host: dict[str, list[str]] = {}
    for tool, host in ENGINE_HOST.items():
        by_host.setdefault(host, []).append(tool)
    threads = [threading.Thread(target=ask_all, args=(tools,)) for tools in by_host.values()]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join()
    ordered = {tool: answers[tool] for tool in ENGINE_HOST}
    _cache['status'] = ordered
    return ordered


def warm() -> None:
    """Start the engines and load their libraries before the first visit to the Design tab.

    Their imports take many seconds. Any failure is ignored here: the first real request reports it.
    """
    def head_start(host: str, tool: str) -> None:
        try:
            _hosts[host].call(tool, 'status', timeout=120)
        except Exception:  # noqa: BLE001 - only a head start: the first request reports any real problem
            pass

    try:
        available = [tool for tool, info in status().items() if info.get('available')]
        for tool in available:
            library(tool)
        # The second process of each engine, for background measuring, imports its libraries now too.
        firsts = {ENGINE_HOST[t]: t for t in reversed(available)}
        threads = [threading.Thread(target=head_start, args=(host + '_aux', tool)) for host, tool in firsts.items()]
        for thread in threads:
            thread.start()
        for thread in threads:
            thread.join()
    except Exception:  # noqa: BLE001
        pass


def _require(tool: str) -> None:
    """Raise unless `tool` is known and available."""
    info = status().get(tool)
    if info is None:
        raise LayoutError(f'Unknown tool {tool!r}')
    if not info['available']:
        raise EngineUnavailable(f"{LABELS[tool]} is not available: {info.get('note') or 'not installed'}")


# Libraries that read user files (custom components and cells) are asked for again each time, so an edited
# component shows up when the page is reloaded.
_UNCACHED_LIBRARIES = {'metal', 'gdsfactory', 'gdswell'}


def library(tool: str) -> list[dict]:
    """Return the palette entries of `tool`."""
    key = f'library:{tool}'
    if key not in _cache or tool in _UNCACHED_LIBRARIES:
        _require(tool)
        _cache[key] = _call(tool, 'library')
    return _cache[key]


def library_warnings(tool: str) -> list[str]:
    """Return the problems with the tool's user-supplied components, such as a file that does not import.

    Returns ``[]`` for tools without any, or when the engine cannot be asked.
    """
    try:
        return _call(tool, 'library_warnings')
    except LayoutError:
        return []


def route_params(tool: str) -> list[dict]:
    """Return the route options of `tool`."""
    key = f'route:{tool}'
    if key not in _cache:
        _require(tool)
        _cache[key] = _call(tool, 'route_params')
    return _cache[key]


# The last builds' first passes, which the ground fillets are cut from, keyed by the document without what only the
# second pass uses. Picking corners to round (ground_corners) finds them on exactly that geometry without building again.
SINGLE_CHIP = ground_fillets.SINGLE_CHIP  # a single chip's key where answers go by chip id
_FIRST_PASS: dict[str, dict] = {}
# Per chip, what ground_fillets keeps between picks (its cut-outs united).
_FIRST_PASS_CACHES: dict[str, dict] = {}


def _first_pass_key(doc: dict) -> str:
    """Return the key of a document's first pass: the document without its fillets and patches, as JSON."""
    return json.dumps({k: v for k, v in doc.items() if k not in ('ground_fillets', 'ground_patches')}, sort_keys=True, default=str)


def first_pass(doc: dict) -> dict:
    """Return chip id -> its first build, from the last build of the same document or built now.

    `doc` is normalized. A single chip's build is under SINGLE_CHIP.
    """
    key = _first_pass_key(doc)
    hit = _FIRST_PASS.get(key)
    if hit is not None:
        return hit
    if doc.get('stack'):
        built = {c['id']: _build_chip(stack.sub_doc(doc, c['id'])) for c in doc['stack']}
    else:
        built = {SINGLE_CHIP: _build_chip(doc)}
    # The value built here is returned rather than read back, because another tab's build may clear the cache meanwhile.
    _FIRST_PASS.clear()
    _FIRST_PASS[key] = built
    return built


def _first_pass_caches(doc: dict) -> dict:
    """Return the ground_fillets caches of the document's first pass, emptied when the document changes."""
    key = _first_pass_key(doc)
    if key not in _FIRST_PASS_CACHES:
        _FIRST_PASS_CACHES.clear()
        _FIRST_PASS_CACHES[key] = {}
    return _FIRST_PASS_CACHES[key]


def ground_corners(doc: Any, chip_id: str | None, radius_mm: float, within_mm: list | None = None,
                   keep_um: float | None = None) -> list[dict]:
    """Return the corners of a chip's ground that a fillet of `radius_mm` would round, as the build would.

    Parameters
    ----------
    doc : Any
        The layout document.
    chip_id : str or None
        A chip of the stack. None or SINGLE_CHIP for a single chip.
    radius_mm : float
        The fillet radius (mm).
    within_mm : list, optional
        ``[x0, y0, x1, y1]`` in the chip's frame. Only the corners in that box are returned.
    keep_um : float, optional
        The new fillet's junction keep-out (um). None takes the one the chip's fillet entries ask for, as the ground
        check does.

    Returns
    -------
    list of dict
        ``[{at, kind, wedge}]`` in mm, in the chip's own frame. Corners that a ground fillet of the document rounds
        already are left out.

    Notes
    -----
    The corners are found on the chip's first pass with the cut-outs opposite the facing chip, as the build finds them.
    """
    doc = docmod.normalize(doc)
    _require(doc['tool'])
    if not doc.get('stack'):
        if chip_id not in (None, SINGLE_CHIP):
            raise docmod.LayoutDocError('The design is a single chip: pick its corners without a chip')
        chip_id = SINGLE_CHIP
    elif chip_id not in {c['id'] for c in doc['stack']}:
        raise docmod.LayoutDocError('Corners are picked on a chip of the stack')
    parts = first_pass(doc)
    caches = _first_pass_caches(doc)
    if '__cuts' not in caches:
        caches['__cuts'] = _cutouts(doc, parts)
    cuts = caches['__cuts']
    own_fillets = [f for f in doc.get('ground_fillets') or [] if f.get('chip', SINGLE_CHIP) == chip_id]
    mine = {**doc, 'ground_fillets': own_fillets}
    chip_design = parts[chip_id].get('design') or {}
    done = ground_fillets.polygons(mine, {chip_id: chip_design}, cuts, caches)
    if keep_um is None:
        keep_um = ground_fillets.keep_um_of(own_fillets)
    return ground_fillets.candidates_first_pass(parts[chip_id].get('design') or {}, cuts.get(chip_id) or [], radius_mm,
                                                done.get(chip_id, {}), within_mm, caches.setdefault(chip_id, {}),
                                                keep_um)


def build(doc: Any) -> dict:
    """Validate the document, then build it with its tool.

    Raises
    ------
    LayoutDocError
        When the document is not valid.
    LayoutError
        When the tool is not available or its engine fails.
    """
    doc = docmod.normalize(doc)
    _require(doc['tool'])
    if doc.get('stack'):
        return _build_stack(doc)
    if doc.get('ground_fillets'):
        # The corners are found on a first build, then the chip is built again with the wedges.
        filleted, added = _single_with_fillets(doc, first_pass(doc)[SINGLE_CHIP])
        result = _build_chip(filleted)
        if added:
            # Where the fillets rounded a corner (um), for the Design tab to mark.
            result['ground_fillets'] = {SINGLE_CHIP: added}
    else:
        result = _build_chip(ground_patches.with_patches(doc))
        if not doc.get('ground_patches'):
            # This build is its first pass too, so picking corners needs no build of its own.
            _FIRST_PASS.clear()
            _FIRST_PASS[_first_pass_key(doc)] = {SINGLE_CHIP: result}
    gds_layers.stamp(result.get('design'), gds_layers.by_name(doc))
    _stamp_grid(result, doc)
    return result


def _build_stack(doc: dict) -> dict:
    """Build an assembly: each chip alone in its own frame, a second pass where needed, then the results put together."""
    parts = {c['id']: _build_chip(stack.sub_doc(doc, c['id'])) for c in doc['stack']}
    _FIRST_PASS.clear()
    _FIRST_PASS[_first_pass_key(doc)] = dict(parts)
    # The cut-outs opposite the other chip's components need those built, so each chip that gets some is built a
    # second time. So are the parts of flip-chip components on the facing chip, placed where the first pass put them.
    added: dict[str, dict] = {}
    for cid, extra in second_pass(doc, parts, added).items():
        parts[cid] = _build_chip(facing.with_copies(stack.sub_doc(doc, cid), extra))
    merged = stack.merge(doc, {cid: facing.fold(p) for cid, p in parts.items()})
    if added:
        # Where the ground fillets rounded a corner (um, each chip's own frame), for the Design tab to mark.
        merged['ground_fillets'] = added
    gds_layers.stamp(merged.get('design'), gds_layers.by_name(doc))
    _stamp_grid(merged, doc)
    return merged


# Tools whose cells are made in a layout with a fixed 1 nm database unit. Qiskit Metal draws in floating point.
_ONE_NM_TOOLS = ('gdsfactory', 'gdswell', 'devicelayout')


def _stamp_grid(result: dict, doc: dict) -> None:
    """Record the document's GDS grid on the built design, so its GDS export and Simulate use it.

    A tool that draws its cells on a 1 nm database unit rounds anything finer, which a note says.
    """
    steps = gds_grid.steps_of(doc)
    gds_grid.stamp(result.get('design'), steps)
    if steps[-1] < gds_grid.DEFAULT_UNIT_UM - 1e-12 and doc['tool'] in _ONE_NM_TOOLS:
        result.setdefault('notes', []).append(
            f"The design's GDS grid is {gds_grid.label(steps)}, but {doc['tool']} draws its cells on a 1 nm database "
            'unit, so finer coordinates are rounded to 1 nm. Qiskit Metal keeps them.')


def _single_with_fillets(doc: dict, first: dict) -> tuple[dict, dict | None]:
    """Return a single chip's document ready for its second build, and the wedges of its ground fillets.

    The document gets its ground patches and the wedges, found on its first build `first`, in ``cutouts_um`` and
    ``fills_um``. The wedges are ``{cut, fill, corners}``, or None when there are none.
    """
    patched = ground_patches.with_patches(doc)
    added = ground_fillets.polygons(doc, {SINGLE_CHIP: first.get('design') or {}}, {}).get(SINGLE_CHIP)
    if added:
        patched = {**patched, 'cutouts_um': list(patched.get('cutouts_um') or []) + added['cut']}
        if added['fill']:
            patched['fills_um'] = list(patched.get('fills_um') or []) + added['fill']
    return patched, added


def _designs(parts: dict[str, dict]) -> dict[str, dict]:
    """Return each built chip's design, by chip id, leaving out chips that have none."""
    return {cid: p.get('design') or {} for cid, p in parts.items() if p.get('design')}


def _cutouts(doc: dict, parts: dict[str, dict]) -> dict[str, list]:
    """Return chip id -> the cut-outs opposite the facing chip's components (opposite_cutouts.py), from the builds."""
    if not doc.get('opposite_cutouts'):
        return {}
    return opposite_cutouts.polygons(doc, _designs(parts))


def second_pass(doc: dict, parts: dict[str, dict], added: dict | None = None) -> dict[str, dict]:
    """Return chip id -> what its second build adds to its document, from the first builds `parts`.

    Parameters
    ----------
    doc : dict
        The normalized stack document.
    parts : dict
        Each chip's first build, by chip id.
    added : dict, optional
        When given, it gets each chip's fillet wedges, ``{chip: {'cut': [[ring]], 'fill': [[ring]]}}`` in um.

    Returns
    -------
    dict
        Only the chips that get something. A chip gets the cut-outs opposite the facing chip (``cutouts_um``), the
        corners of its ground rounded (ground_fillets.py, the cuts with the cut-outs and the metal as ``fills_um``),
        the ground cut or filled by hand, and its part of flip-chip components on the facing chip (``facing``).
    """
    cuts = _cutouts(doc, parts)
    extras = {cid: {'cutouts_um': list(polys)} for cid, polys in cuts.items()}
    if doc.get('ground_fillets'):
        for cid, wedge in ground_fillets.polygons(doc, _designs(parts), cuts).items():
            if added is not None:
                added[cid] = wedge
            extra = extras.setdefault(cid, {'cutouts_um': []})
            extra['cutouts_um'] += wedge['cut']
            if wedge['fill']:
                extra['fills_um'] = wedge['fill']
    # The ground cut or filled by hand, from Check ground's Fix buttons.
    for cid, patch in ground_patches.polygons(doc).items():
        if cid in parts:
            extra = extras.setdefault(cid, {'cutouts_um': []})
            extra['cutouts_um'] += patch['cut']
            if patch['fill']:
                extra['fills_um'] = list(extra.get('fills_um') or []) + patch['fill']
    # Flip-chip components: their part on the facing chip (facing.py).
    for cid, more in facing.copies(doc, parts).items():
        if cid in parts:
            extras.setdefault(cid, {})['facing'] = more
    return extras


def _build_chip(doc: dict) -> dict:
    """Build one chip.

    Its flux holes go in as a hidden component of cut-outs (flux_holes.py) and are taken out of the result again. A
    junction connection is built with a Qiskit Metal junction class only (jj_manhattan, jj_dolan or the user's own),
    so other tools report it as failed.
    """
    built = flux_holes.inject(doc)
    result = flux_holes.strip(terminations.apply(built, _call(doc['tool'], 'build', {'doc': built})))
    if doc['tool'] != 'metal':
        # A junction connection is built with Qiskit Metal's junction classes only (engine_metal._junction).
        for state in result.get('connections') or []:
            if state.get('kind') == 'junction':
                state.update(ok=False, error='A junction between two pins is built with Qiskit Metal only (its junction classes)')
    note = flux_holes.unsupported(doc)
    if note:
        result.setdefault('notes', []).append(note)
    return result


def script(doc: Any) -> str:
    """Return the script that rebuilds the document, which is what Simulate loads.

    It is Python, driving Julia for DeviceLayout. A stack has one script per chip instead (chip_scripts).
    """
    doc = docmod.normalize(doc)
    _require(doc['tool'])
    if stack.is_stacked(doc):
        raise LayoutError('A stack of several chips has one script for each chip (Simulate takes one chip at a time)')
    if doc.get('ground_fillets'):
        return _script_of(_single_with_fillets(doc, first_pass(doc)[SINGLE_CHIP])[0])
    return _script_of(ground_patches.with_patches(doc))


def _needs_second_pass(doc: dict) -> bool:
    """Return True when a stack's chips get something from the first builds of the others."""
    return bool(doc.get('opposite_cutouts') or doc.get('ground_fillets') or doc.get('ground_patches')
                or facing.any_faced(doc))


def chip_scripts(doc: Any) -> dict[str, str]:
    """Return the script of each chip of a stack alone, by chip id, since Simulate works on one chip at a time."""
    doc = docmod.normalize(doc)
    _require(doc['tool'])
    if not doc.get('stack'):
        raise LayoutError('The design is a single chip')
    extra = {}
    if _needs_second_pass(doc):
        extra = second_pass(doc, {c['id']: _build_chip(stack.sub_doc(doc, c['id'])) for c in doc['stack']})
    scripts = {}
    for c in doc['stack']:
        chip_doc = facing.with_copies(stack.sub_doc(doc, c['id']), extra.get(c['id'], {}))
        scripts[c['id']] = _script_of({**chip_doc, 'gds_layers': doc.get('gds_layers') or []})
    return scripts


def _script_of(doc: dict) -> str:
    """Return the script of one chip's document, with its flux holes, terminations and GDS layers in it."""
    # What goes on a GDS layer of its own: the design's entries and the placed components' own, facing copies too.
    names = gds_layers.by_name({'tool': doc['tool'], 'gds_layers': doc.get('gds_layers') or []}, doc.get('instances') or [])
    # The flux holes are a component in the script too.
    doc = flux_holes.inject({k: v for k, v in doc.items() if k != 'gds_layers'})
    text = _call(doc['tool'], 'script', {'doc': doc})
    if doc.get('terminations') and doc['tool'] in terminations.SCRIPT_TOOLS:
        # The patches come from the geometry, so the document is built once to find them.
        built = _call(doc['tool'], 'build', {'doc': doc})
        text = terminations.inject(doc['tool'], text, terminations.compute(doc, built)['patches'])
    # The GDS layers are carried in the script, for the design Simulate loads from it.
    return text + gds_layers.script_lines(names)


_SENSITIVITY_CACHE: dict[str, dict] = {}


def sensitivity(doc: Any, instance: str, pose: dict | None = None) -> dict:
    """Return the drag handles for the parameters of one placed component (see sensitivity.py).

    They are cached per component, parameters and pose, so selecting the same component again is instant.
    """
    doc = docmod.normalize(doc)
    _require(doc['tool'])
    inst = next((i for i in doc['instances'] if i['id'] == instance), None)
    if inst is None:
        raise LayoutError(f'No component {instance} in the design')
    placement = pose or [inst['x'], inst['y'], inst['rotation'], inst['mirror']]
    key = json.dumps([doc['tool'], inst['component'], inst['params'], placement], sort_keys=True, default=str)
    if key not in _SENSITIVITY_CACHE:
        if len(_SENSITIVITY_CACHE) > _SENSITIVITY_CACHE_MAX:
            _SENSITIVITY_CACHE.clear()
        args = {'doc': doc, 'instance_id': instance, 'pose': pose}
        _SENSITIVITY_CACHE[key] = _call(doc['tool'], 'sensitivity', args, timeout=max(CALL_TIMEOUT_S, _MEASURE_TIMEOUT_S))
    return {**_SENSITIVITY_CACHE[key], 'instance': instance}


def ruler_params(doc: Any, instance: str, points: list, pose: dict | None = None, axis: str | None = None,
                 poses: dict | None = None) -> dict:
    """Return the parameters that change the distance between two points (see sensitivity.ruler_params).

    `instance` is a placed component or a route, ``<connection id>_route``. `poses` is where the build put each
    component, which gives the routes' far ends.
    """
    doc = docmod.normalize(doc)
    _require(doc['tool'])
    is_instance = any(i['id'] == instance for i in doc['instances'])
    is_route = any(c['id'] + '_route' == instance and c.get('kind') == 'route' for c in doc['connections'])
    if not is_instance and not is_route:
        raise LayoutError(f'No component {instance} in the design')
    args = {'doc': doc, 'instance_id': instance, 'points': points, 'pose': pose}
    if axis in ('x', 'y'):
        args['axis'] = axis
    if poses:
        args['poses'] = poses
    return {**_call(doc['tool'], 'ruler_params', args, timeout=max(CALL_TIMEOUT_S, _MEASURE_TIMEOUT_S)), 'instance': instance}
