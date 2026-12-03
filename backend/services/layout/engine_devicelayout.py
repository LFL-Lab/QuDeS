"""Design-tab engine on DeviceLayout.jl, the Julia CAD package from the AWS Center for Quantum Computing.

DeviceLayout.jl is at https://github.com/aws-cqc/DeviceLayout.jl. Its own connectivity is *schematic-driven*.
Components have named *hooks*. ``fuse!`` joins two hooks, moving the second component so the hooks coincide and face
each other, and ``route!`` draws a flexible route between two hooks once everything is positioned (``plan``). This
engine writes that Julia for the document, runs it, and reads the result back:

* every group of snap-connected instances becomes one ``SchematicGraph``, whose first instance sits at the group's
  pose (x, y, rotation, mirror) from the document. Each group renders into its own cell, referenced from the top cell;
* a snap becomes ``fuse!`` and a route ``route!(g, Paths.StraightAnd90(radius), ...)``. A route needs both ends in the
  same group, because DeviceLayout positions routes only after the fused components are placed;
* the GDS that Julia writes is read with KLayout (``layout_export.load_gds``), and the hook positions Julia prints
  become the ports the UI connects.

The components are DeviceLayout's ``ExamplePDK`` transmon and readout resonator plus core building blocks (CPW
straight, launcher, spacer). The engine needs Julia 1.10, downloaded into tools/julia by launcher/layout_setup.py
(the Design tab's Set up) or named by QUDES_JULIA, with ``DeviceLayout`` and ``FileIO`` in tools/layout_env/julia or QUDES_JULIA_PROJECT. It is
verified against Julia 1.10.10 and DeviceLayout 1.19.0.
"""
from __future__ import annotations

import math
import os
import re
import shutil
import subprocess
import tempfile
from pathlib import Path

from backend.services import child_env
from backend.services.layout import document as docmod
from backend.services.layout.common import UM_PER_MM, chip_lines

NAME = 'devicelayout'
LABEL = 'DeviceLayout.jl'
MIN_JULIA = (1, 10)
PROJECT_DIR = Path(__file__).resolve().parents[3] / 'tools' / 'layout_env' / 'julia'
# How long one design build may run Julia (s).
RUN_TIMEOUT_S = float(os.environ.get('QUDES_JULIA_TIMEOUT_S', '900'))
SETUP_HINT = ('Set it up with Set up on the Design tab, or run `python launcher/layout_setup.py --tool devicelayout` '
              '(it downloads Julia and installs DeviceLayout.jl), or set QUDES_JULIA to a Julia 1.10+ executable and '
              f'add DeviceLayout and FileIO to the project in {PROJECT_DIR}.')

# The compass hooks at each Spacer corner.
_SIDES = ('east', 'northeast', 'north', 'northwest', 'west', 'southwest', 'south', 'southeast')


def _p(name, default, label=None, kind='number'):
    """Return one parameter entry of the palette. A number is a length in um, an integer has no unit."""
    return {'name': name, 'type': kind, 'default': default, 'unit': 'um' if kind != 'integer' else None,
            'label': label or name}


LIBRARY = [
    {'name': 'ExampleRectangleTransmon', 'category': 'Qubits',
     'doc': 'Transmon with a rectangular island and a SQUID (DeviceLayout ExamplePDK).',
     'params': [_p('cap_width', 24.0), _p('cap_length', 520.0), _p('cap_gap', 30.0), _p('junction_gap', 12.0),
                _p('island_rounding', 0.0)],
     'ports': ['readout', 'xy', 'z']},
    {'name': 'ExampleClawedMeanderReadout', 'category': 'Resonators',
     'doc': 'Claw-coupled meandered readout resonator (DeviceLayout ExamplePDK).',
     'params': [_p('total_length', 5000.0), _p('coupling_length', 200.0), _p('coupling_gap', 5.0),
                _p('bend_radius', 50.0), _p('meander_turn_count', 5, kind='integer'), _p('total_y_length', 1656.0),
                _p('hanger_length', 500.0), _p('shield_width', 2.0), _p('claw_trace', 32.0), _p('claw_length', 160.0),
                _p('claw_gap', 6.0), _p('grasp_width', 84.0)],
     'ports': ['qubit', 'feedline']},
    {'name': 'CPWStraight', 'category': 'Waveguides', 'doc': 'Straight CPW path.',
     'params': [_p('length', 1000.0), _p('trace', 10.0), _p('gap', 6.0)], 'ports': ['p0', 'p1']},
    {'name': 'Launcher', 'category': 'Waveguides', 'doc': 'Wirebond launcher tapering to a CPW.',
     'params': [_p('trace', 10.0), _p('gap', 6.0)], 'ports': ['p0', 'p1']},
    {'name': 'Spacer', 'category': 'Other', 'doc': 'Geometry-less anchor with compass hooks at its two corners.',
     'params': [_p('dx', 1000.0), _p('dy', 0.0)], 'ports': [f'{p}_{s}' for p in ('p0', 'p1') for s in _SIDES]},
]
_BY_NAME = {e['name']: e for e in LIBRARY}


# --- Julia discovery ---------------------------------------------------------

JULIA_DIR = Path(__file__).resolve().parents[3] / 'tools' / 'julia'


def _julia() -> str | None:
    """Return the Julia executable, or None when there is none.

    QUDES_JULIA wins, then the Julia the installer bundles under tools/julia, then the one on PATH.
    """
    override = os.environ.get('QUDES_JULIA')
    if override:
        return override if Path(override).is_file() else None
    for rel in ('bin/julia.exe', 'bin/julia'):
        if (JULIA_DIR / rel).is_file():
            return str(JULIA_DIR / rel)
    return shutil.which('julia')


def _project() -> Path:
    """Return the Julia project that holds DeviceLayout and FileIO."""
    return Path(os.environ.get('QUDES_JULIA_PROJECT') or PROJECT_DIR)


def _run_julia(args: list[str], timeout: float) -> subprocess.CompletedProcess:
    """Run Julia with `args` and capture its output as text. Julia gets no stdin, so it can never wait for input."""
    julia = _julia()
    if not julia:
        raise RuntimeError(f'Julia not found. {SETUP_HINT}')
    return subprocess.run([julia, *args], capture_output=True, text=True, encoding='utf-8', errors='replace',
                          timeout=timeout, stdin=subprocess.DEVNULL, env=child_env.clean_env())


def status() -> dict:
    """Return whether Julia and DeviceLayout are usable, with their versions or what to do about it."""
    julia = _julia()
    if not julia:
        return {'available': False, 'version': None, 'note': f'Julia not found. {SETUP_HINT}'}
    try:
        version_text = _run_julia(['--version'], 30).stdout
        match = re.search(r'(\d+)\.(\d+)\.(\d+)', version_text)
        if match:
            version = tuple(int(x) for x in match.groups())
        else:
            version = (0, 0, 0)
        found = '.'.join(map(str, version))
        if version[:2] < MIN_JULIA:
            return {'available': False, 'version': f'julia {found}',
                    'note': f'DeviceLayout.jl needs Julia {MIN_JULIA[0]}.{MIN_JULIA[1]}+, found {found}. {SETUP_HINT}'}
        probe = _run_julia([f'--project={_project()}', '-e', 'using DeviceLayout; print(pkgversion(DeviceLayout))'], 300)
        if probe.returncode != 0:
            return {'available': False, 'version': f'julia {found}',
                    'note': f'DeviceLayout is not installed in {_project()}. {SETUP_HINT}'}
        return {'available': True, 'version': f'julia {found} / DeviceLayout {probe.stdout.strip()}', 'note': None}
    except (OSError, subprocess.SubprocessError) as exc:
        return {'available': False, 'version': None, 'note': f'Could not run Julia: {exc}'}


def library() -> list[dict]:
    """Return the palette entries of every component this engine can place."""
    return LIBRARY


def route_params() -> list[dict]:
    """Return the route options the Design tab offers for this engine (um)."""
    return [_p('radius', 50.0, 'Bend radius (um)'), _p('trace', 10.0, 'CPW trace (um)'), _p('gap', 6.0, 'CPW gap (um)')]


# --- Julia source --------------------------------------------------------------

def _um(v) -> str:
    """Return a length in um as a Julia quantity."""
    return f'{float(v):.10g}μm'


def _ctor(inst: dict) -> str:
    """Return the Julia expression that makes an instance's component, its params laid over the defaults."""
    entry = _BY_NAME.get(inst['component'])
    if entry is None:
        raise KeyError(f'Unknown component {inst["component"]!r}')
    defaults = {p['name']: p['default'] for p in entry['params']}
    unknown = set(inst['params']) - set(defaults)
    if unknown:
        raise ValueError(f'Unknown parameter {sorted(unknown)[0]!r}')
    v = {**defaults, **inst['params']}
    name = inst['id']
    kind = inst['component']
    if kind == 'ExampleRectangleTransmon':
        return (f'ExampleRectangleTransmon(name="{name}", cap_width={_um(v["cap_width"])}, '
                f'cap_length={_um(v["cap_length"])}, cap_gap={_um(v["cap_gap"])}, '
                f'junction_gap={_um(v["junction_gap"])}, island_rounding={_um(v["island_rounding"])})')
    if kind == 'ExampleClawedMeanderReadout':
        parts = [f'{k}={_um(v[k])}' for k in ('total_length', 'coupling_length', 'coupling_gap', 'bend_radius',
                                              'total_y_length', 'hanger_length', 'shield_width', 'claw_trace',
                                              'claw_length', 'claw_gap', 'grasp_width')]
        return f'ExampleClawedMeanderReadout(name="{name}", meander_turn_count={int(v["meander_turn_count"])}, ' + ', '.join(parts) + ')'
    if kind == 'CPWStraight':
        return (f'let p = Path(; name="{name}", metadata=SemanticMeta(:metal_negative)); '
                f'straight!(p, {_um(v["length"])}, Paths.CPW({_um(v["trace"])}, {_um(v["gap"])})); p end')
    if kind == 'Launcher':
        return (f'let p = Path(; name="{name}", metadata=SemanticMeta(:metal_negative)); '
                f'launch!(p; trace1={_um(v["trace"])}, gap1={_um(v["gap"])}); p end')
    return f'Spacer({_um(v["dx"])}, {_um(v["dy"])}; name="{name}")'


def _groups(doc: dict) -> list[list[str]]:
    """Return the instance ids grouped by snap connection, in document order, each group's root first."""
    parent_of = {s['child']: s['parent'] for s in docmod.placement_order(doc)}
    order = [i['id'] for i in doc['instances']]

    def root(i: str) -> str:
        while i in parent_of:
            i = parent_of[i]
        return i

    groups: dict[str, list[str]] = {}
    for iid in order:
        groups.setdefault(root(iid), []).append(iid)
    return [[r] + [i for i in members if i != r] for r, members in groups.items()]


def julia_source(doc: dict, gds_path: str) -> str:
    """Return the Julia script that builds the document and saves it as GDS at `gds_path`.

    Each group is built inside its own ``try``, so a group Julia cannot plan prints a ``GROUPERR`` line and the rest
    of the chip is still built. Every node prints its pose (``NODE``) and every hook its position (``HOOK``), in um
    and degrees in the group's own frame, for parse_output.

    Raises
    ------
    ValueError
        When a route joins two instances that are not in the same snap group.
    """
    doc = docmod.normalize(doc)
    by_id = docmod.instance_by_id(doc)
    steps = {s['child']: s for s in docmod.placement_order(doc)}
    groups = _groups(doc)
    group_of = {i: k for k, g in enumerate(groups) for i in g}
    for c in docmod.routes(doc):
        if group_of[c['a']['instance']] != group_of[c['b']['instance']]:
            raise ValueError(f'Route {c["id"]}: DeviceLayout routes need both ends positioned by snap connections '
                             'in the same group (e.g. chain them from a Spacer anchor)')
    lines = [
        'using DeviceLayout, DeviceLayout.PreferredUnits, DeviceLayout.SchematicDrivenLayout',
        'using DeviceLayout.SchematicDrivenLayout.ExamplePDK',
        'using DeviceLayout.SchematicDrivenLayout.ExamplePDK.Transmons',
        'using DeviceLayout.SchematicDrivenLayout.ExamplePDK.ReadoutResonators',
        'using FileIO',
        '',
        '_deg(x) = x isa Real ? rad2deg(x) : Float64(DeviceLayout.ustrip(DeviceLayout.uconvert(°, x)))',
        '_um(x) = Float64(DeviceLayout.ustrip(DeviceLayout.uconvert(μm, x)))',
        '# a clear error for a hook that does not exist (plan() only says "errors during planning")',
        'function _chk(node, hook)',
        '    names = collect(keys(hooks(component(node))))',
        '    hook in names || error("no hook :$hook on $(name(component(node))); available: " * join([h for h in names if !startswith(string(h), "_")], ", "))',
        'end',
        '# ExamplePDK layers, with metal drawn on (1, 0) and ground cut-outs on (1, 1) as the rest of QuDeS expects',
        'tech = ProcessTechnology(merge(ExamplePDK.LAYER_RECORD, (; metal_positive=GDSMeta(1, 0), metal_negative=GDSMeta(1, 1))), (;))',
        'target = ArtworkTarget(tech)',
        f'top = Cell("{doc["name"]}", nm)',
        '',
    ]
    for k, members in enumerate(groups, 1):
        root = by_id[members[0]]
        lines += [f'try  # group {k}', f'    g = SchematicGraph("group{k}")']
        for iid in members:
            lines.append(f'    n_{iid} = add_node!(g, {_ctor(by_id[iid])}; base_id="{iid}")')
        for iid in members[1:]:
            s = steps[iid]
            lines.append(f'    _chk(n_{s["parent"]}, :{s["parent_port"]}); _chk(n_{iid}, :{s["child_port"]})')
            lines.append(f'    fuse!(g, n_{s["parent"]} => :{s["parent_port"]}, n_{iid} => :{s["child_port"]})')
        for c in docmod.routes(doc):
            if group_of[c['a']['instance']] != k - 1:
                continue
            p = c['params'] or {}
            lines.append(f'    _chk(n_{c["a"]["instance"]}, :{c["a"]["port"]}); _chk(n_{c["b"]["instance"]}, :{c["b"]["port"]})')
            lines.append(
                f'    route!(g, Paths.StraightAnd90({_um(p.get("radius", 50.0))}), '
                f'n_{c["a"]["instance"]} => :{c["a"]["port"]}, n_{c["b"]["instance"]} => :{c["b"]["port"]}, '
                f'Paths.CPW({_um(p.get("trace", 10.0))}, {_um(p.get("gap", 6.0))}), SemanticMeta(:metal_negative))')
        lines += [
            '    sch = plan(g; log_dir=nothing)',
            '    check!(sch)',
            f'    cell = Cell("qudes_group{k}", nm)',
            '    render!(cell, sch, target)',
            f'    addref!(top, cell, Point({_um(root["x"] * UM_PER_MM)}, {_um(root["y"] * UM_PER_MM)}); '
            f'rot={root["rotation"]:g}°, xrefl={"true" if root["mirror"] else "false"})',
        ]
        for iid in members:
            lines += [
                f'    let trf = transformation(sch, n_{iid})',
                f'        println("NODE|{k}|{iid}|", _um(origin(trf).x), "|", _um(origin(trf).y), "|", _deg(rotation(trf)), "|", xrefl(trf))',
                '    end',
                f'    for (hn, h) in pairs(hooks(sch, n_{iid}))',
                f'        println("HOOK|{k}|{iid}|", hn, "|", _um(h.p.x), "|", _um(h.p.y), "|", _deg(out_direction(h)))',
                '    end',
            ]
        lines += ['catch err', f'    println("GROUPERR|{k}|", replace(sprint(showerror, err), \'\\n\' => \' \'))', 'end', '']
    lines.append(f'save("{Path(gds_path).as_posix()}", top)')
    return '\n'.join(lines) + '\n'


# --- build ---------------------------------------------------------------------

def _compose(group: dict, x: float, y: float, rot: float, mirror: bool) -> tuple[float, float, float, bool]:
    """Return a pose given in a group's frame in the design frame instead (um and degrees).

    The group is reflected in x when it is mirrored, then rotated by its rotation, then moved to its position.
    """
    if group['mirror']:
        sign = -1.0
    else:
        sign = 1.0
    px, py = x, y * sign
    angle = math.radians(group['rotation'])
    gx = group['x_um'] + px * math.cos(angle) - py * math.sin(angle)
    gy = group['y_um'] + px * math.sin(angle) + py * math.cos(angle)
    return gx, gy, (group['rotation'] + sign * rot) % 360, group['mirror'] != mirror


def _group_poses(doc: dict) -> tuple[list[list[str]], dict[int, dict]]:
    """Return the snap groups and each group's pose (its root instance's, um), keyed by group number from 1."""
    groups = _groups(doc)
    by_id = docmod.instance_by_id(doc)
    poses = {k: {'x_um': by_id[g[0]]['x'] * UM_PER_MM, 'y_um': by_id[g[0]]['y'] * UM_PER_MM,
                 'rotation': by_id[g[0]]['rotation'], 'mirror': by_id[g[0]]['mirror']}
             for k, g in enumerate(groups, 1)}
    return groups, poses


def _public_hook(name: str) -> bool:
    """Return True for a hook a user would connect to.

    A composite's internal hooks (``_1_junction``) and the left-handed twins (``p0_lh``) are not.
    """
    return not name.startswith('_') and not name.endswith('_lh')


def parse_output(stdout: str, groups: list[list[str]], poses: dict[int, dict]) -> tuple[dict, dict, dict]:
    """Read what the Julia script printed.

    Parameters
    ----------
    stdout : str
        Julia's output.
    groups : list of list of str
        The snap groups, as julia_source numbered them.
    poses : dict
        Each group's pose (_group_poses).

    Returns
    -------
    instances : dict
        ``{id: {x, y, rotation, mirror, ports: [...]}}`` in the design frame (mm).
    errors : dict
        ``{id: message}`` for every instance of a group Julia could not plan, check or render.
    pins : dict
        ``{id: [(hook, x_um, y_um, angle_deg)]}`` in the design frame, for the GDS reader.
    """
    instances: dict[str, dict] = {}
    errors: dict[str, str] = {}
    pins: dict[str, list] = {}
    for line in stdout.splitlines():
        parts = line.split('|')
        if parts[0] == 'GROUPERR' and len(parts) >= 3:
            for iid in groups[int(parts[1]) - 1]:
                errors[iid] = parts[2]
        elif parts[0] == 'NODE' and len(parts) >= 7:
            k, iid = int(parts[1]), parts[2]
            gx, gy, rot, mirror = _compose(poses[k], float(parts[3]), float(parts[4]), float(parts[5]), parts[6] == 'true')
            instances.setdefault(iid, {'ports': []}).update(
                x=round(gx / UM_PER_MM, 7), y=round(gy / UM_PER_MM, 7), rotation=round(rot, 3), mirror=mirror,
                placed_by=None)
        elif parts[0] == 'HOOK' and len(parts) >= 7 and _public_hook(parts[3]):
            k, iid = int(parts[1]), parts[2]
            gx, gy, ang, _m = _compose(poses[k], float(parts[4]), float(parts[5]), float(parts[6]), False)
            instances.setdefault(iid, {'ports': []})['ports'].append(
                {'name': parts[3], 'x': round(gx / UM_PER_MM, 7), 'y': round(gy / UM_PER_MM, 7),
                 'angle': round(ang, 3), 'width': 0.0})
            pins.setdefault(iid, []).append((parts[3], gx, gy, ang))
    return instances, errors, pins


def route_names(doc: dict) -> dict[str, str]:
    """Return the names to show for route components.

    DeviceLayout names a route's component ``r_<from>_<to>``. It is shown as ``<connection>_route``, as in the other
    tools.
    """
    return {f"r_{c['a']['instance']}_{c['b']['instance']}": f"{c['id']}_route" for c in docmod.routes(doc)}


def library_warnings() -> list[str]:
    """Custom component files that could not be loaded; DeviceLayout has no custom component files."""
    return []


def julia_error_details(stderr: str, limit: int = 3) -> str:
    """Return the first `limit` distinct reasons DeviceLayout logged to stderr, joined by ``" | "``.

    DeviceLayout logs the real reason (``┌ Error: StraightAnd90 routing cannot go backwards ...``) to stderr and then
    throws a generic "errors during planning / rendering".
    """
    seen: list[str] = []
    for line in stderr.splitlines():
        match = re.match(r'^[┌│]?\s*(?:Error|Warning): (.+)$', line.strip())
        if match and match.group(1) not in seen:
            seen.append(match.group(1))
    return ' | '.join(seen[:limit])


def _explain(errors: dict[str, str], stderr: str) -> dict[str, str]:
    """Replace the generic "See output for details" in group errors with the reasons Julia logged."""
    details = julia_error_details(stderr)
    if not details:
        return errors
    explained = {}
    for iid, message in errors.items():
        if 'See output for details' in message:
            explained[iid] = f'{message.split(" See output")[0]} {details}'
        else:
            explained[iid] = message
    return explained


def build(doc: dict) -> dict:
    """Build a layout document with DeviceLayout.jl.

    Parameters
    ----------
    doc : dict
        The Design tab's document (document.py).

    Returns
    -------
    dict
        ``ok``, the exported ``design``, each built instance's pose and ports, per-instance ``errors``, the state of
        every connection and the equivalent ``script``. A connection fails when either of its instances does.

    Raises
    ------
    RuntimeError
        When Julia itself fails or writes no GDS. The message ends with the last lines of its output.
    """
    from backend.services.layout_export import export_layout, load_gds

    doc = docmod.normalize(doc)
    groups, poses = _group_poses(doc)
    with tempfile.TemporaryDirectory(prefix='qudes_dl_') as tmp:
        gds = str(Path(tmp) / 'design.gds')
        script_path = Path(tmp) / 'design.jl'
        script_path.write_text(julia_source(doc, gds), encoding='utf-8')
        run = _run_julia([f'--project={_project()}', str(script_path)], RUN_TIMEOUT_S)
        if run.returncode != 0 or not Path(gds).is_file():
            tail = (run.stderr or run.stdout or '').strip().splitlines()[-12:]
            raise RuntimeError('Julia failed:' + chr(10) + chr(10).join(tail))
        instances, errors, pins = parse_output(run.stdout, groups, poses)
        errors = _explain(errors, run.stderr)
        design = export_layout(load_gds(gds, pins=pins), chip=doc['chip'], name=doc['name'], names=route_names(doc), etch_bias=doc.get('etch_bias'))

    for s in docmod.placement_order(doc):
        if s['child'] in instances:
            instances[s['child']]['placed_by'] = s['connection']
    connections = []
    for c in doc['connections']:
        error = errors.get(c['a']['instance']) or errors.get(c['b']['instance'])
        connections.append({'id': c['id'], 'kind': c['kind'], 'ok': not error, 'error': error})
    return {'ok': True, 'design': design, 'instances': instances, 'errors': errors, 'connections': connections,
            'script': script(doc)}


def script(doc: dict) -> str:
    """Return a Python script for the Simulate tab that runs Julia on the generated file and hands its GDS to QuDeS."""
    doc = docmod.normalize(doc)
    lit = docmod.py_literal
    gds = f"{doc['name']}.gds"
    julia_text = julia_source(doc, gds)
    groups, poses = _group_poses(doc)
    return chr(10).join([
        '# qudes: devicelayout',
        f"\"\"\"{doc['name']} - generated by the QuDeS Design tab (DeviceLayout.jl): Julia writes the GDS, QuDeS reads it.\"\"\"",
        'import os',
        'import subprocess',
        'import tempfile',
        'from pathlib import Path',
        '',
        'from backend.services.layout.engine_devicelayout import _julia, parse_output, PROJECT_DIR',
        'from backend.services.layout_export import load_gds',
        '',
        'JULIA = _julia() or "julia"',
        'JULIA_PROJECT = os.environ.get("QUDES_JULIA_PROJECT", str(PROJECT_DIR))',
        f'GROUPS = {lit(groups)}',
        f'POSES = {lit(poses)}',
        f'QUDES_NAMES = {lit(route_names(doc))}',
        f'JULIA_SOURCE = {lit(julia_text.replace(Path(gds).as_posix(), "@GDS@"))}',
        '',
        'with tempfile.TemporaryDirectory(prefix="qudes_dl_") as tmp:',
        f'    gds_path = Path(tmp) / {lit(gds)}',
        '    jl = Path(tmp, "design.jl")',
        '    jl.write_text(JULIA_SOURCE.replace("@GDS@", gds_path.as_posix()), encoding="utf-8")',
        '    run = subprocess.run([JULIA, f"--project={JULIA_PROJECT}", str(jl)], check=True, capture_output=True, text=True, encoding="utf-8")',
        '    _instances, _errors, QUDES_PINS = parse_output(run.stdout, GROUPS, POSES)',
        '    design = load_gds(str(gds_path), pins=QUDES_PINS)',
        '',
        *chip_lines(doc),
        '',
    ])
