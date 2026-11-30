"""The assistant's tools on the Simulate page's design and on this computer's Ansys job.

The design is the one ``services/design_loader.py`` holds, per workspace like the page. The job is the one in
``services/sim_jobs.py``. Each public function is the tool of the same name in ``tools.py``. An edit goes through
design_loader's own setters, so it is validated and undoable exactly like the page's edits.
"""
from __future__ import annotations

from typing import Any

from backend.services import design_loader, sim_jobs

# What a port or rule carries for the viewer only. It is derived again on every edit.
_DERIVED = ('polygon', 'line', 'error', 'window')
# Most shapes listed by get_simulate_design(detail='shapes').
_MAX_SHAPES = 400
# Half-width of a lumped port on a pin that has no width (design units).
_MIN_PORT_HALF_WIDTH = 1e-3
# Characters of the load log and lines of the job log returned to the model.
_LOAD_LOG_CHARS = 2000
_JOB_LOG_LINES = 40


def _require() -> dict:
    """The loaded Simulate design state, or a ValueError telling the model to load one."""
    current = design_loader.current()
    if not current or not current.get('ok') or not current.get('design'):
        raise ValueError('No design is loaded on the Simulate page. Load one with load_design_in_simulate.')
    return current


def _clean(items: list[dict] | None, keep_error: bool = False) -> list[dict]:
    """The items without their viewer-only keys (``_DERIVED``), optionally keeping 'error'."""
    return [{k: v for k, v in item.items() if k not in _DERIVED or (keep_error and k == 'error')} for item in items or []]


def _round(v: Any) -> Any:
    """Round every float in `v` (recursing into lists and dicts) to 5 digits."""
    if isinstance(v, float):
        return round(v, 5)
    if isinstance(v, list):
        return [_round(x) for x in v]
    if isinstance(v, dict):
        return {k: _round(x) for k, x in v.items()}
    return v


def _bounds(polygons: list) -> list[float] | None:
    """The [x0, y0, x1, y1] box around the outer rings of `polygons`, or None for no points."""
    xs = [point[0] for polygon in polygons or [] for point in polygon[0]]
    ys = [point[1] for polygon in polygons or [] for point in polygon[0]]
    if not xs:
        return None
    return [round(min(xs), 5), round(min(ys), 5), round(max(xs), 5), round(max(ys), 5)]


def _summary(cur: dict) -> dict:
    """A short view of the loaded design: script, chips, layers, components, region, ports, junctions, mesh rules."""
    design = cur.get('design') or {}
    return _round({
        'loaded': True,
        'ok': cur.get('ok'),
        'script_path': cur.get('script_path'),
        'script_kind': cur.get('script_kind'),
        **{k: cur[k] for k in ('error', 'warning', 'notice', 'region_error') if cur.get(k)},
        'units': design.get('units'),
        'chips': [{'name': c.get('name'), 'bounds': c.get('bounds')} for c in design.get('chips') or []],
        'layers': design.get('layers'),
        'components': [c.get('name') for c in design.get('components') or []],
        'region': cur.get('region'),
        'ports': _clean(design.get('ports'), keep_error=True),
        'open_ends': _clean(design.get('open_ends')),
        'junctions': [{k: v for k, v in p.items() if k not in ('polygons',)} for p in design.get('jj_points') or []],
        'junction_wires': len(design.get('jj_wires') or []),
        'mesh_rules': _clean(design.get('mesh_rules')),
        'can_undo': cur.get('can_undo'),
        'can_redo': cur.get('can_redo'),
    })


def _shape_entry(shape: dict) -> dict:
    """One shape's identifying keys that are set, plus its bounding box."""
    keys = ('id', 'name', 'component', 'layer', 'chip', 'subtract', 'kind')
    return {k: shape.get(k) for k in keys if shape.get(k) is not None} | {'bounds': _bounds(shape.get('polygons'))}


def get_simulate_design(detail: str = 'summary') -> dict:
    """Return the Simulate page's design.

    Parameters
    ----------
    detail : str
        'summary' (default), 'components' (each component's class, options and pins) or 'shapes' (the first
        ``_MAX_SHAPES`` shapes with their bounds).
    """
    current = design_loader.current()
    if not current:
        return {'loaded': False}
    design = current.get('design') or {}
    if detail == 'components':
        return _round({'units': design.get('units'),
                       'components': [{k: c.get(k) for k in ('name', 'class_name', 'options', 'pins')}
                                      for c in design.get('components') or []]})
    if detail == 'shapes':
        shapes = design.get('shapes') or []
        return {'count': len(shapes), 'shapes': [_shape_entry(s) for s in shapes[:_MAX_SHAPES]]}
    return _summary(current)


def _after(result: dict) -> dict:
    """What an edit returns: the new state in short, or only 'ok' and 'error' when there is no design."""
    if result.get('design'):
        return _summary(result)
    return {k: result.get(k) for k in ('ok', 'error')}


def load_design_in_simulate(path: str) -> dict:
    """Load a design script on the Simulate page and return its summary, or the error with the log's tail."""
    result = design_loader.load(path)
    if not result.get('ok'):
        return {'ok': False, 'error': result.get('error'), 'log_tail': (result.get('log') or '')[-_LOAD_LOG_CHARS:]}
    return _after(result)


# Ports

def _pin(cur: dict, component: str | None, pin: str | None) -> dict:
    """A component's pin in the simulated view, or a ValueError that lists what exists."""
    components = _view(cur).get('components') or []
    found_component = next((c for c in components if c.get('name') == component), None)
    if found_component is None:
        raise ValueError(f'No component {component!r}. Components: {", ".join(c.get("name", "") for c in components)}.')
    pins = found_component.get('pins') or []
    found_pin = next((p for p in pins if p.get('name') == pin), None)
    if found_pin is None:
        raise ValueError(f'{component} has no pin {pin!r}. Pins: {", ".join(p.get("name", "") for p in pins)}.')
    return found_pin


def _view(cur: dict) -> dict:
    """The design as simulated, with the region applied. That is where a port must sit."""
    return cur['design']


def _whole(cur: dict) -> dict:
    """The whole edited chip, whose lists the edits replace. While a region is set, the view is only part of it."""
    return cur.get('full_design') or cur['design']


def _wave_edge(cur: dict, middle: list[float]) -> tuple[list, list]:
    """Return the chip side (of the region) nearest a point, and the point projected onto that side.

    Raises
    ------
    ValueError
        When the design has no chip outline.
    """
    x, y = middle
    best = None
    for chip in _view(cur).get('chips') or []:
        x0, y0, x1, y1 = chip['bounds']
        sides = (
            ([[x0, y0], [x0, y1]], [x0, min(max(y, y0), y1)], abs(x - x0)),
            ([[x1, y0], [x1, y1]], [x1, min(max(y, y0), y1)], abs(x - x1)),
            ([[x0, y0], [x1, y0]], [min(max(x, x0), x1), y0], abs(y - y0)),
            ([[x0, y1], [x1, y1]], [min(max(x, x0), x1), y1], abs(y - y1)),
        )
        for edge, at, distance in sides:
            if best is None or distance < best[2]:
                best = (edge, at, distance)
    if best is None:
        raise ValueError('The design has no chip outline to put a wave port on.')
    return best[0], best[1]


def _pin_port(cur: dict, how: str, component: str | None, pin: str | None, layer) -> dict:
    """Propose a lumped port across a pin ('lumped_at_pin') or a wave port on the nearest chip side."""
    found_pin = _pin(cur, component, pin)
    mx, my = found_pin['middle']
    nx, ny = found_pin['normal']
    if how == 'lumped_at_pin':
        half = (found_pin.get('width') or 0) / 2
        if not half:
            half = _MIN_PORT_HALF_WIDTH
        # The port edge runs across the pin, perpendicular to its normal, centered on its middle.
        edge = [[mx - ny * half, my + nx * half], [mx + ny * half, my - nx * half]]
        return design_loader.propose_port('edge', edge, [mx, my], layer, 'metal')
    edge, at = _wave_edge(cur, [mx, my])
    return design_loader.propose_port('wave', edge, at, layer, 'chip')


def add_port(how: str, component: str | None = None, pin: str | None = None, a=None, b=None, width_um=None,
             layer=None, name=None, impedance_ohm=None) -> dict:
    """Add a port to the Simulate design.

    Parameters
    ----------
    how : str
        'lumped_line' (between points `a` and `b`, in design units), 'lumped_at_pin' (across a component's pin) or
        'wave_at_pin' (a wave port on the chip side nearest the pin). Any other value is read as 'wave_at_pin'.
    component, pin : str, optional
        The pin, for the pin-based kinds.
    width_um : float, optional
        Width of a 'lumped_line' port (um).
    name : str, optional
        Port name. The default is the first free ``Port<n>``.
    impedance_ohm : float, optional
        Port impedance (ohm).

    Returns
    -------
    dict
        The added port under 'added', plus the new design summary.
    """
    cur = _require()
    if how == 'lumped_line':
        if not a or not b:
            raise ValueError("lumped_line needs a and b (design units).")
        port = {'kind': 'lumped', 'method': 'line', 'a': a, 'b': b, 'layer': layer}
        if width_um:
            port['width_um'] = width_um
    else:
        port = _pin_port(cur, how, component, pin, layer)
    existing = _clean(_whole(cur).get('ports'))
    taken = {q.get('name') for q in existing}
    number = len(existing) + 1
    while f'Port{number}' in taken:
        number += 1
    port = {**port, 'name': name or f'Port{number}'}
    if impedance_ohm:
        port['impedance_ohm'] = impedance_ohm
    result = design_loader.set_ports([*existing, port])
    added = (result.get('design') or {}).get('ports', [])[-1:]
    return {'added': _clean(added, keep_error=True), **_after(result)}


def set_port(id: str, **changes) -> dict:
    """Change the fields of one port, given by id."""
    cur = _require()
    ports = _clean(_whole(cur).get('ports'))
    if not any(p.get('id') == id for p in ports):
        raise ValueError(f'No port {id!r}. Ports: {", ".join(str(p.get("id")) for p in ports)}.')
    return _after(design_loader.set_ports([{**p, **changes} if p.get('id') == id else p for p in ports]))


def remove_ports(ids: list[str]) -> dict:
    """Remove the ports with the given ids."""
    cur = _require()
    ports = _clean(_whole(cur).get('ports'))
    missing = set(ids) - {p.get('id') for p in ports}
    if missing:
        raise ValueError(f'No port {", ".join(sorted(missing))}.')
    return _after(design_loader.set_ports([p for p in ports if p.get('id') not in ids]))


# Mesh, open ends, region, undo

def propose_port_mesh(ids: list[str]) -> dict:
    """Add the mesh rules design_loader proposes around the given ports, and return them with the new state."""
    cur = _require()
    rules = design_loader.propose_mesh_rule([], [['port', i] for i in ids])
    existing = _clean(_whole(cur).get('mesh_rules'))
    return {'proposed': _clean(rules), **_after(design_loader.set_mesh_rules([*existing, *rules]))}


def set_mesh_rules(items: list[dict]) -> dict:
    """Replace the mesh rules."""
    _require()
    return _after(design_loader.set_mesh_rules(items))


def set_open_ends(items: list[dict]) -> dict:
    """Replace the open ends."""
    _require()
    return _after(design_loader.set_open_ends(items))


def set_region(region: dict | None = None) -> dict:
    """Set the simulated region of the chip, or clear it with None."""
    _require()
    return _after(design_loader.set_region(region))


def simulate_undo() -> dict:
    """Undo the last edit of the Simulate design."""
    _require()
    return _after(design_loader.undo())


def simulate_redo() -> dict:
    """Redo the last undone edit of the Simulate design."""
    _require()
    return _after(design_loader.redo())


# The Ansys job

def _job(job: dict | None) -> dict | None:
    """A job without its full log, with the log's last lines and its line count instead."""
    if not job:
        return None
    summary = {k: v for k, v in job.items() if k != 'log'}
    log = job.get('log') or []
    summary['log_tail'] = log[-_JOB_LOG_LINES:]
    summary['log_lines'] = len(log)
    return summary


def get_simulation_job() -> dict:
    """Return the current Ansys build job and results export job, each with its log's tail."""
    return {'build': _job(sim_jobs.current()), 'results_export': _job(sim_jobs.current_results())}


def cancel_simulation_job(job_id: str) -> dict:
    """Cancel an Ansys job.

    Raises
    ------
    ValueError
        When there is no job with that id.
    """
    job = sim_jobs.cancel(job_id)
    if job is None:
        raise ValueError(f'No job {job_id!r}.')
    return _job(job)
