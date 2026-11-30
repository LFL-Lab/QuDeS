"""Helpers for the opt-in real-AEDT suite (backend/tests/aedt).

Everything goes through the app's real build path: a job dict
{action: 'build', run: False, design, settings, paths} is written to disk and
run by backend/services/sim_worker.py in its own interpreter, exactly as the
web app does. The build is GRAPHICAL (settings.model.non_graphical=False), so
ansys_build leaves AEDT open on the built project when it is done; the helpers
here close that window again (connecting to it by its gRPC port, falling back
to killing it), then re-open the saved .aedt in a fresh graphical AEDT for the
assertions (open_hfss) and close that one too.

Only AEDT processes that appear during a test are ever closed or killed - an
AEDT the user already had open is never touched.
"""
from __future__ import annotations

import contextlib
import copy
import json
import os
import re
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[3]
WORKER = ROOT / 'backend' / 'services' / 'sim_worker.py'
HERE = Path(__file__).resolve().parent
FIXTURES = HERE / 'fixtures'
CLOSE_SCRIPT = HERE / '_close_build_aedt.py'

AEDT_VERSION = '2025.2'
AEDT_ROOT = Path(os.environ.get('ANSYSEM_ROOT252') or r'C:\Program Files\ANSYS Inc\v252\AnsysEM')
# First AEDT launch in a fresh interpreter sometimes fails in pyaedt with this.
LAUNCH_QUIRK = 'should return None'
BUILD_TIMEOUT_S = 1800

CHIP = [-0.5, -0.5, 0.5, 0.5]  # 1 mm x 1 mm chip, mm (design units)


# ---------------------------------------------------------------- processes

def aedt_installed() -> bool:
    return (AEDT_ROOT / 'ansysedt.exe').exists()


def aedt_pids() -> set[int]:
    import psutil

    out = set()
    for p in psutil.process_iter(['name']):
        if (p.info.get('name') or '').lower() == 'ansysedt.exe':
            out.add(p.pid)
    return out


USER_GRPC_PORT = 50051  # the port pyaedt sessions of the user default to: never ours


def _started_by_us(pid: int) -> bool:
    """An AEDT these tests launched: pyaedt started it as a gRPC server (`-grpcsrv <port>`, not the user's 50051) from
    this test process or one of its children - which may have exited since (a graphical build leaves its AEDT open).
    An AEDT the user opens during the run (Start menu, shortcut, their own pyaedt script) is never ours."""
    import psutil

    try:
        p = psutil.Process(pid)
        cmd = p.cmdline()
        if '-grpcsrv' not in cmd:
            return False
        arg = cmd[cmd.index('-grpcsrv') + 1] if cmd.index('-grpcsrv') + 1 < len(cmd) else ''
        port = re.search(r'\d+', arg)  # '<port>' or a longer server string that holds it
        if port and int(port.group()) == USER_GRPC_PORT:
            return False
        created = p.create_time()
        for parent in p.parents():
            if parent.pid == os.getpid():
                return True
        parent = p.parent()
        # the launcher is gone (or its pid was reused by a younger process): a child of ours that exited
        return parent is None or parent.create_time() > created
    except (psutil.Error, ValueError):
        return False


def new_aedt_pids(before: set[int]) -> list[int]:
    """The AEDTs started since `before` that these tests launched."""
    return sorted(pid for pid in aedt_pids() - before if _started_by_us(pid))


def kill_new_aedt(before: set[int], grace_s: float = 0.0) -> list[int]:
    """Kill every ansysedt.exe (and its children) these tests started since `before` (see _started_by_us).
    With grace_s, first wait that long for them to exit on their own."""
    import psutil

    new = new_aedt_pids(before)
    procs = []
    for pid in new:
        with contextlib.suppress(psutil.Error):
            procs.append(psutil.Process(pid))
    if grace_s and procs:
        _, procs = psutil.wait_procs(procs, timeout=grace_s)
    killed = []
    for p in procs:
        with contextlib.suppress(psutil.Error):
            for c in p.children(recursive=True):
                with contextlib.suppress(psutil.Error):
                    c.kill()
            p.kill()
            killed.append(p.pid)
    if killed:
        psutil.wait_procs([psutil.Process(k) for k in killed if psutil.pid_exists(k)], timeout=30)
    return killed


def clear_locks(folder: Path) -> None:
    """A killed AEDT leaves <project>.aedt.lock (the next open refuses the
    project) and autosave files (graphical AEDT then asks about recovery)."""
    for pat in ('*.aedt.lock', '*.aedt.auto', '*.lock'):
        for f in folder.glob(pat):
            with contextlib.suppress(OSError):
                f.unlink()


# ------------------------------------------------------------------ designs

def sq(x0, y0, x1, y1):
    return [[[x0, y0], [x1, y0], [x1, y1], [x0, y1], [x0, y0]]]


def shape(i, comp, el, poly, subtract=False, kind='poly', layer=1):
    return {'id': i, 'component': comp, 'element': el, 'kind': kind, 'layer': layer, 'chip': 'main',
            'subtract': subtract, 'helper': False, 'polygons': [poly], 'lines': []}


def make_design(shapes: list[dict], bounds=CHIP) -> dict:
    from backend.services.geometry_export import compute_ground

    chips = [{'name': 'main', 'bounds': list(bounds)}]
    return {'units': 'mm', 'bounds': list(bounds), 'chips': chips, 'layers': sorted({s['layer'] for s in shapes}),
            'shapes': shapes, 'ground': compute_ground(chips, shapes), 'components': [], 'variables': {}}


def pad_in_pocket(with_metal_jj: bool = False) -> dict:
    """A 100 um pad in a 200 x 300 um pocket."""
    shapes = [shape(0, 'Q', 'pad', sq(-0.05, 0.0, 0.05, 0.1)),
              shape(1, 'Q', 'pocket', sq(-0.1, -0.1, 0.1, 0.2), True)]
    if with_metal_jj:  # a Qiskit Metal junction shape: must NOT be simulated
        shapes.append(shape(2, 'Q', 'rect_jj', sq(-0.01, 0.1, 0.01, 0.2), kind='junction'))
    return make_design(shapes)


def add_wire_junction(design: dict, kind: str = 'single', name: str = 'SQ', pos=(0, 0.15),
                      points=((0, 0.09), (0, 0.21)), **point) -> dict:
    """A drawn 3 um wire (pad -> ground) with a junction point on it (a SQUID: a 12 x 14 um loop)."""
    from backend.services import junctions

    spec = {'wires': [{'id': 'w1', 'name': 'wire1', 'layer': 1, 'width_um': 3,
                       'points': [list(p) for p in points]}],
            'points': [{'id': 'p1', 'name': name, 'wire': 'w1', 'pos': list(pos), 'length_um': 2, 'kind': kind,
                        **({'loop_w_um': 12, 'loop_h_um': 14} if kind != 'single' else {}), **point}]}
    design['jj_wires'], design['jj_points'] = junctions.normalize(spec, design)
    return design


def cpw_to_pad(pocket_top: float = 0.07) -> dict:
    """A CPW (10 um trace, 6 um gaps) from the chip's left edge to a 100 um
    pad in a cutout."""
    return make_design([shape(0, 'cpw', 'trace', sq(-0.5, -0.005, -0.05, 0.005)),
                        shape(1, 'cpw', 'cut', sq(-0.5, -0.011, -0.05, 0.011), True),
                        shape(2, 'Q', 'pad', sq(-0.05, -0.05, 0.05, 0.05)),
                        shape(3, 'Q', 'cut', sq(-0.07, -0.07, 0.07, pocket_top), True)])


def set_ports(design: dict, specs: list[dict]) -> dict:
    from backend.services import ports

    design['ports'] = ports.validate(ports.normalize(specs, design), design)
    bad = [(p['name'], p['error']) for p in design['ports'] if p.get('error')]
    assert not bad, f'port setup is invalid: {bad}'
    return design


# ----------------------------------------------------------------- settings

def base_settings(project: str, *, layer_model: str = 'solid', thickness_nm: float | None = None,
                  junctions: list[dict] | None = None, drivenmodal: bool = True, eigenmode: bool = False,
                  **dm) -> dict:
    s = json.loads((FIXTURES / 'jj_settings.json').read_text(encoding='utf-8'))
    s['model'].update({'project_name': project, 'non_graphical': False, 'margin_x': 0, 'margin_y': 0,
                       'junctions': copy.deepcopy(junctions or [])})
    s['model']['layers'][0]['model'] = layer_model
    if thickness_nm is not None:
        s['model']['layers'][0].update({'thickness': thickness_nm, 'elevation': 0})
    for k in ('q3d', 'maxwell'):
        s[k]['enabled'] = False
    s['eigenmode'].update({'enabled': eigenmode, 'design_name': 'HFSS_Eigenmode'})
    s['drivenmodal'] = {'enabled': drivenmodal, 'design_name': 'HFSS_DrivenModal', 'box_boundary': 'perfect_e',
                        'junction_mode': 'port', 'setup_name': 'Setup1', 'solution_freq': 5, 'max_delta_s': 0.02,
                        'max_passes': 2, 'min_passes': 1, 'min_converged': 1, 'percent_refinement': 30,
                        'basis_order': '1', 'sweeps': [], 'interp_tol': 0.5,
                        'interp_max_solutions': 250, 'ports': [], **dm}
    return s


# -------------------------------------------------------------------- build

class BuildRun:
    def __init__(self, result: dict, log: str, paths: dict, messages: dict):
        self.result = result
        self.log = log
        self.paths = paths
        self.aedt = Path(paths['aedt'])
        self.messages = messages  # {design: [AEDT message text]} from the build's own AEDT session

    def design_ok(self, key: str) -> None:
        d = (self.result.get('designs') or {}).get(key)
        assert d is not None, f'{key} was not built: {self.result.get("error")}\n{self.log[-3000:]}'
        assert d.get('ok'), f'{key} build failed: {d.get("error")}\n{self.log[-3000:]}'


def _close_build_aedt(before: set[int], project: str, designs: list[str], out: Path) -> dict:
    """Close the AEDT the (graphical) build left open: connect to it by its
    gRPC port in a helper process, read the designs' message lists, quit it.
    Anything of ours still running afterwards is killed; other AEDTs are left alone."""
    new = new_aedt_pids(before)
    messages: dict = {}
    for pid in new:
        res = out / f'close_{pid}.json'
        cmd = [sys.executable, str(CLOSE_SCRIPT), str(pid), str(res), project, *designs]
        try:
            subprocess.run(cmd, cwd=str(ROOT), timeout=300, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        except subprocess.TimeoutExpired:
            pass
        if res.exists():
            with contextlib.suppress(ValueError):
                data = json.loads(res.read_text(encoding='utf-8'))
                if data.get('messages'):
                    messages.update(data['messages'])
                elif data.get('error'):
                    messages.setdefault('_close_error', []).append(data['error'])
    kill_new_aedt(before, grace_s=60)
    clear_locks(out)
    return messages


def run_build(out: Path, name: str, design: dict, settings: dict, messages_for: tuple[str, ...] = ()) -> BuildRun:
    """Build through sim_worker.py (the app's real path) into `out`; retry once
    on the pyaedt first-launch quirk. The build's AEDT is closed afterwards."""
    out.mkdir(parents=True, exist_ok=True)
    paths = {'project_dir': str(out), 'aedt': str(out / f'{name}.aedt'), 'gds': str(out / f'{name}.gds'),
             'results_dir': str(out / f'{name}_results')}
    settings = copy.deepcopy(settings)
    settings['model']['project_name'] = name
    job_path, res_path = out / 'job.json', out / 'result.json'
    job_path.write_text(json.dumps({'action': 'build', 'run': False, 'design': design, 'settings': settings,
                                    'paths': paths}), encoding='utf-8')
    result, log, messages = {}, '', {}
    for attempt in (1, 2):
        before = aedt_pids()
        res_path.unlink(missing_ok=True)
        log_path = out / f'build_{attempt}.log'
        # stdout to a file, not a pipe: the graphical AEDT the build leaves
        # open inherits it, and a pipe would then never reach EOF.
        with open(log_path, 'w', encoding='utf-8') as fh:
            try:
                subprocess.run([sys.executable, str(WORKER), str(job_path), str(res_path)], cwd=str(ROOT),
                               stdout=fh, stderr=subprocess.STDOUT, timeout=BUILD_TIMEOUT_S)
            except subprocess.TimeoutExpired:
                kill_new_aedt(before)
                clear_locks(out)
                raise AssertionError(f'build {name} timed out after {BUILD_TIMEOUT_S} s '
                                     f'(a modal dialog in AEDT?)\n{log_path.read_text(errors="ignore")[-3000:]}')
        log = log_path.read_text(encoding='utf-8', errors='ignore')
        result = json.loads(res_path.read_text(encoding='utf-8')) if res_path.exists() else {
            'ok': False, 'error': 'sim_worker wrote no result'}
        messages = _close_build_aedt(before, name, list(messages_for), out)
        if attempt == 1 and not result.get('ok') and LAUNCH_QUIRK in str(result.get('error')):
            continue  # AEDT launch quirk: once more
        break
    assert 'error' not in result or result.get('ok'), f'build {name} failed: {result.get("error")}\n{log[-3000:]}'
    return BuildRun(result, log, paths, messages)


# ------------------------------------------------------------------ inspect

@contextlib.contextmanager
def open_hfss(aedt: Path, design: str):
    """The saved project in a fresh GRAPHICAL AEDT, closed on exit."""
    from ansys.aedt.core import Hfss

    before = aedt_pids()
    app = None
    try:
        for attempt in (1, 2):
            try:
                app = Hfss(project=str(aedt), design=design, version=AEDT_VERSION, non_graphical=False,
                           new_desktop=True, close_on_exit=True, remove_lock=True)
                break
            except TypeError as exc:
                if attempt == 2 or LAUNCH_QUIRK not in str(exc):
                    raise
                kill_new_aedt(before)
                clear_locks(aedt.parent)
        assert app is not None and app.design_name == design, f'could not open {design} in {aedt}'
        yield app
    finally:
        if app is not None:
            with contextlib.suppress(Exception):
                app.desktop_class.release_desktop(close_projects=True, close_on_exit=True)
        kill_new_aedt(before, grace_s=60)
        clear_locks(aedt.parent)


# ------------------------------------------------------------------ reading

_UNITS_UM = {'': 1000.0, 'mm': 1000.0, 'um': 1.0, 'nm': 1e-3, 'cm': 1e4, 'm': 1e6, 'meter': 1e6, 'mil': 25.4}


def to_um(value) -> float:
    """An AEDT length (model units mm when bare) in um."""
    if isinstance(value, (int, float)):
        return float(value) * 1000.0
    m = re.fullmatch(r'\s*([-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?)\s*([A-Za-z]*)\s*', str(value))
    assert m, f'not a length: {value!r}'
    return float(m.group(1)) * _UNITS_UM[m.group(2).lower()]


def bbox_um(app, name: str) -> list[float]:
    return [v * 1000.0 for v in app.modeler[name].bounding_box]


def center_um(app, name: str) -> tuple[float, float, float]:
    b = bbox_um(app, name)
    return (b[0] + b[3]) / 2, (b[1] + b[4]) / 2, (b[2] + b[5]) / 2


def boundaries(app, btype: str) -> list:
    return [b for b in app.boundaries if b.type == btype]


def intline_um(bnd) -> list[tuple[float, float, float]]:
    """A port's (Mode1) integration line end points, um."""
    g = bnd.props['Modes']['Mode1']['IntLine']['GeometryPosition']
    return [(to_um(p['XPosition']), to_um(p['YPosition']), to_um(p['ZPosition'])) for p in g]


def mesh_ops(app) -> dict[str, dict]:
    """Each mesh operation's properties under the project's keys (MaxLength, RefineInside, Objects as a list):
    pyaedt sometimes hands back the property panel's names instead ('Max Length', 'Region': 'Inside Selection', a
    single object as a string)."""
    out = {}
    for m in app.mesh.meshoperations:
        p = dict(m.props)
        if 'MaxLength' not in p and 'Max Length' in p:
            p['MaxLength'] = p['Max Length']
        if 'RefineInside' not in p and 'Region' in p:
            p['RefineInside'] = str(p['Region']).strip().lower().startswith('in')  # 'Inside Selection'
        if isinstance(p.get('Objects'), str):
            p['Objects'] = [p['Objects']]
        out[m.name] = p
    return out


def truthy(v) -> bool:
    return v is True or str(v).strip().lower() == 'true'


def jj_sheets(app) -> list[str]:
    """Junction sheets JJ<i>_<name> (not the JJline<i> reference lines)."""
    return sorted(n for n in app.modeler.object_names if re.fullmatch(r'JJ\d+_\w+', n))
