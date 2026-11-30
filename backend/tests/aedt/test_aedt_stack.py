"""Real-AEDT: a flip chip built as one design (stack_sim.py + ansys_build) - a 2 x 2 mm bottom chip (Level 1, face up)
with a CPW feed from its left edge to a readout pad, and a 1.2 x 1.2 mm chip (Level 2) face down 10 um above it with a
transmon-like pad, a drawn junction from that pad to its ground, a ground band fine-mesh rule on that pad, and four
bumps (PEC posts) joining the two grounds. Checked in AEDT: one substrate per chip at its height, the vacuum box around the
stack, each chip's metal at its face (the flip chip's hanging below it), the bumps between the metals, the wave port
on the bottom chip's edge, a lumped port and the junction port on the underside of the flip chip's metal, the
fine-mesh operations on the flip chip's faces, a design that validates; Q3D puts both grounds and the bumps in one
ground net. A coarse driven solve runs when ANSYS_SIM_AEDT_SOLVE=1.

Process safety (unlike the graphical helpers of aedt_support): every AEDT here is NON-GRAPHICAL and launched as a new
desktop by this test - the build's by sim_worker (ansys_build.build: new_desktop=True, closed on exit), the inspection's
by Desktop(new_desktop=True) - and is pinned by process id: only AEDT processes started by this test (a descendant of
the build's worker, or the inspection desktop's own pid) are ever killed. An AEDT that is already running (a user's,
on any port) is never attached to nor closed.

Opt-in, standalone (no conftest needed):
    .venv\\Scripts\\python.exe -m pytest backend/tests/aedt/test_aedt_stack.py -m aedt --noconftest
        --basetemp=user_data/aedt_test_tmp/flipchip -p no:cacheprovider
"""
from __future__ import annotations

import contextlib
import json
import os
import subprocess
import sys
import time
from pathlib import Path

import pytest

pytestmark = pytest.mark.aedt

ROOT = Path(__file__).resolve().parents[3]
WORKER = ROOT / 'backend' / 'services' / 'sim_worker.py'
FIXTURES = Path(__file__).resolve().parent / 'fixtures'
AEDT_ROOT = Path(os.environ.get('ANSYSEM_ROOT252') or r'C:\Program Files\ANSYS Inc\v252\AnsysEM')
VERSION = '2025.2'
BUILD_TIMEOUT_S = 1800


def _requested(config) -> bool:
    expr = (config.getoption('markexpr', default='') or '').replace(' ', '')
    return os.environ.get('ANSYS_SIM_AEDT_TESTS') == '1' or ('aedt' in expr and 'notaedt' not in expr)


@pytest.fixture(autouse=True)
def _opt_in(request):
    if not _requested(request.config):
        pytest.skip('real-AEDT test: run with -m aedt (or ANSYS_SIM_AEDT_TESTS=1)')
    if not (AEDT_ROOT / 'ansysedt.exe').exists():
        pytest.skip(f'AEDT 2025 R2 not found at {AEDT_ROOT}')


# ------------------------------------------------------------------ processes, pinned to this test

def _aedt_descendants(pid: int) -> set[int]:
    import psutil

    try:
        return {c.pid for c in psutil.Process(pid).children(recursive=True) if (c.name() or '').lower() == 'ansysedt.exe'}
    except psutil.Error:
        return set()


def _kill(pids) -> None:
    import psutil

    procs = []
    for pid in pids:
        with contextlib.suppress(psutil.Error):
            p = psutil.Process(pid)
            if (p.name() or '').lower() == 'ansysedt.exe':
                procs.append(p)
    for p in procs:
        with contextlib.suppress(psutil.Error):
            for c in p.children(recursive=True):
                with contextlib.suppress(psutil.Error):
                    c.kill()
            p.kill()
    if procs:
        psutil.wait_procs(procs, timeout=30)


def run_build(out: Path, name: str, design: dict, settings: dict, run: bool = False) -> tuple[dict, str]:
    """The app's real build path (sim_worker.py in its own interpreter, non-graphical AEDT launched as a new desktop),
    watched: the AEDT processes it starts are recorded as they appear and any still alive at the end are killed."""
    out.mkdir(parents=True, exist_ok=True)
    paths = {'project_dir': str(out), 'aedt': str(out / f'{name}.aedt'), 'gds': str(out / f'{name}.gds'),
             'results_dir': str(out / f'{name}_results')}
    job, res = out / 'job.json', out / 'result.json'
    job.write_text(json.dumps({'action': 'build', 'run': run, 'design': design, 'settings': settings, 'paths': paths}),
                   encoding='utf-8')
    log_path = out / 'build.log'
    mine: set[int] = set()
    with open(log_path, 'w', encoding='utf-8') as fh:
        proc = subprocess.Popen([sys.executable, str(WORKER), str(job), str(res)], cwd=str(ROOT), stdout=fh,
                                stderr=subprocess.STDOUT)
        t0 = time.time()
        try:
            while proc.poll() is None:
                mine |= _aedt_descendants(proc.pid)
                if time.time() - t0 > BUILD_TIMEOUT_S:
                    raise AssertionError(f'build {name} timed out')
                time.sleep(2)
        finally:
            if proc.poll() is None:
                proc.kill()
            _kill(mine)  # the build closes its own AEDT; anything of it left over goes
    log = log_path.read_text(encoding='utf-8', errors='ignore')
    result = json.loads(res.read_text(encoding='utf-8')) if res.exists() else {'ok': False, 'error': 'no result'}
    assert result.get('ok'), f"build failed: {result.get('error') or result.get('designs')}\n{log[-4000:]}"
    return result, log


@contextlib.contextmanager
def open_design(aedt: Path, kind: str, design: str):
    """The saved project in a NEW non-graphical AEDT (never an existing one), closed and - by its own pid - killed on
    exit."""
    from ansys.aedt.core import Desktop, Hfss, Q3d

    desktop = Desktop(version=VERSION, non_graphical=True, new_desktop=True, close_on_exit=True)
    pid = desktop.aedt_process_id
    try:
        cls = {'hfss': Hfss, 'q3d': Q3d}[kind]
        app = cls(project=str(aedt), design=design, version=VERSION, non_graphical=True, new_desktop=False,
                  remove_lock=True, aedt_process_id=pid)
        assert app.design_name == design
        yield app
    finally:
        with contextlib.suppress(Exception):
            desktop.release_desktop(close_projects=True, close_on_exit=True)
        time.sleep(2)
        _kill([pid])


# ------------------------------------------------------------------ the flip chip

def _sq(x0, y0, x1, y1):
    return [[[x0, y0], [x1, y0], [x1, y1], [x0, y1], [x0, y0]]]


def _shape(i, comp, el, poly, subtract=False):
    return {'id': i, 'component': comp, 'element': el, 'kind': 'poly', 'layer': 1, 'chip': 'main', 'subtract': subtract,
            'helper': False, 'polygons': [poly], 'lines': []}


def _chip(half, shapes, comps):
    from backend.services.geometry_export import compute_ground

    chips = [{'name': 'main', 'bounds': [-half, -half, half, half]}]
    return {'units': 'mm', 'bounds': chips[0]['bounds'], 'chips': chips, 'layers': [1], 'shapes': shapes,
            'ground': compute_ground(chips, shapes), 'variables': {},
            'components': [{'name': c, 'id': k, 'class_name': 'X', 'module': 'x', 'shape_count': 2, 'options': {},
                            'pins': []} for k, c in enumerate(comps)]}


def flip_chip() -> dict:
    """The merged simulation design (stack_sim.merge), with a junction, ports and a fine-mesh rule on the flip chip."""
    from backend.services import junctions, mesh_rules, ports, stack_sim

    bottom = _chip(1.0, [_shape(0, 'feed', 'trace', _sq(-1.0, -0.005, -0.2, 0.005)),
                         _shape(1, 'feed', 'gap', _sq(-1.0, -0.011, -0.2, 0.011), True),
                         _shape(2, 'readout', 'pad', _sq(-0.2, -0.05, -0.1, 0.05)),
                         _shape(3, 'readout', 'pocket', _sq(-0.22, -0.07, -0.08, 0.07), True)], ['feed', 'readout'])
    # the flip chip in its own frame (looking at its patterned face): mirrored into the shared frame, x = -x_chip
    top = _chip(0.6, [_shape(0, 'Q1', 'pad', _sq(0.05, -0.1, 0.25, 0.1)),
                      _shape(1, 'Q1', 'pocket', _sq(0.0, -0.15, 0.3, 0.15), True)], ['Q1'])
    info = {'active': None, 'whole': True, 'chips': [
        {'id': 'chip1', 'label': 'Level 1', 'size': [2, 2], 'thickness': 0.5, 'material': 'silicon', 'flipped': False,
         'dx': 0, 'dy': 0, 'z_bottom': -0.5, 'z_top': 0.0, 'z_face': 0.0, 'script': 'flip_chip1.py'},
        {'id': 'chip2', 'label': 'Level 2 · qubit', 'size': [1.2, 1.2], 'thickness': 0.5, 'material': 'silicon',
         'flipped': True, 'dx': 0, 'dy': 0, 'z_bottom': 0.01, 'z_top': 0.51, 'z_face': 0.01, 'script': 'flip_chip2.py'}],
        'fixtures': [{'id': f'B{k}', 'kind': 'bump', 'shape': 'round', 'x': x, 'y': y, 'size': 0.03, 'chip': 'chip1'}
                     for k, (x, y) in enumerate([(0.4, 0.4), (0.4, -0.4), (-0.45, 0.4), (-0.45, -0.4)], 1)]}
    d = stack_sim.merge(info, {'chip1': bottom, 'chip2': top})
    # the flip chip's pad is at x -0.25 .. -0.05 in the shared frame, its pocket -0.3 .. 0: a junction from the pad up
    # to the ground across the pocket, on layer 1001 (Level 2's layer 1)
    spec = {'wires': [{'id': 'w1', 'name': 'wire1', 'layer': 1001, 'width_um': 3, 'points': [[-0.15, 0.09], [-0.15, 0.16]]}],
            'points': [{'id': 'p1', 'name': 'J1', 'wire': 'w1', 'pos': [-0.15, 0.125], 'length_um': 2, 'kind': 'single'}]}
    d['jj_wires'], d['jj_points'] = junctions.normalize(spec, d)
    wave = {**ports.propose(d, 'wave', [[-1.0, -0.005], [-1.0, 0.005]], layer=1), 'name': 'W1',
            'width_um': 150, 'height_um': 150}
    lumped = {**ports.propose(d, 'edge', [[-0.25, -0.1], [-0.25, 0.1]], layer=1001), 'name': 'L2'}
    d['ports'] = ports.validate(ports.normalize([wave, lumped], d), d)
    assert not [p['error'] for p in d['ports'] if p.get('error')], d['ports']
    pad = next(s['id'] for s in d['shapes'] if s['chip'] == 'chip2' and s['element'] == 'pad')
    (rule,) = mesh_rules.propose(d, [pad])
    d['mesh_rules'] = mesh_rules.normalize([{**rule, 'id': 'm1', 'name': 'mesh_qubit', 'band': True,
                                             'band_steps': [{'width_um': 10}]}], d)
    return d


def settings(project: str, key: str, **over) -> dict:
    s = json.loads((FIXTURES / 'jj_settings.json').read_text(encoding='utf-8'))
    m = s['model']
    m.update({'project_name': project, 'non_graphical': True, 'aedt_version': VERSION, 'margin_x': 0, 'margin_y': 0,
              'vacuum_above': 400, 'vacuum_below': 400, 'junction_layer': 14, 'build_sim': key,
              'junctions': [{'key': 'jj/J1', 'lj': '12nH', 'cj': '0fF', 'rj': ''}],
              'layers': [{'key': '1', 'layer': 1, 'include': True, 'name': 'L1_metal', 'model': 'solid', 'elevation': 0,
                          'thickness': 150, 'material': 'pec'},
                         {'key': '1001', 'layer': 1001, 'include': True, 'name': 'L2_metal', 'model': 'solid',
                          'elevation': 0, 'thickness': 150, 'material': 'pec'}],
              'stack_chips': [{'key': 'chip1', 'material': 'silicon'}, {'key': 'chip2', 'material': 'silicon'}],
              'stack_gap_fill': 'vacuum', 'bump_model': 'conductor', 'bump_material': 'pec'})
    for k in ('q3d', 'maxwell', 'eigenmode', 'drivenmodal'):
        if k in s:
            s[k]['enabled'] = False
    s['drivenmodal'] = {'enabled': key == 'drivenmodal', 'design_name': 'HFSS_DrivenModal', 'box_boundary': 'perfect_e',
                        'junction_mode': 'port', 'setup_name': 'Setup1', 'solution_freq': 6, 'max_delta_s': 0.05,
                        'max_passes': 2, 'min_passes': 1, 'min_converged': 1, 'percent_refinement': 30,
                        'basis_order': '1', 'sweeps': [], 'interp_tol': 0.5, 'interp_max_solutions': 250, 'ports': []}
    s['q3d'].update({'enabled': key == 'q3d', 'design_name': 'Q3D', 'max_passes': 2, 'box_wall': False})
    for k, v in over.items():
        s[k].update(v)
    return s


def _bbox_um(app, name):
    return [round(v * 1000.0, 3) for v in app.modeler[name].bounding_box]


def test_flip_chip_driven_modal_builds_every_chip_at_its_height(tmp_path):
    d = flip_chip()
    result, log = run_build(tmp_path / 'dm', 'flipchip', d, settings('flipchip', 'drivenmodal'))
    dm = result['designs']['drivenmodal']
    assert dm['ok'], dm
    assert dm['ports'] == ['W1', 'L2'], dm
    assert '4 bump(s) as pec posts, 4 on ground' in log, log[-3000:]
    with open_design(Path(result['project']), 'hfss', 'HFSS_DrivenModal') as app:
        names = set(app.modeler.object_names)
        # a substrate per chip, at its height; the box around the stack (400 um past its bottom and its top). The gap
        # between the chips is the vacuum between their metal, so Level 2 is lifted by the reach of Level 1's metal up
        # and of its own metal down (150 nm each, see stack_sim.with_vacuum_gaps)
        lift = 0.3
        assert _bbox_um(app, 'substrate_L1') == [-1000, -1000, -500, 1000, 1000, 0]
        assert _bbox_um(app, 'substrate_L2') == [-600, -600, 10 + lift, 600, 600, 510 + lift]
        assert _bbox_um(app, 'vacuum_box') == [-1000, -1000, -900, 1000, 1000, 910 + lift]
        # each chip's metal at its face: Level 1's on top of its face, the flip chip's hanging below its face
        l1 = [n for n in names if n.startswith('L1_metal_')]
        l2 = [n for n in names if n.startswith('L2_metal_')]
        assert l1 and l2, sorted(names)
        assert {tuple(_bbox_um(app, n)[2::3]) for n in l1} == {(0.0, 0.15)}
        assert {tuple(_bbox_um(app, n)[2::3]) for n in l2} == {(9.85 + lift, 10.0 + lift)}
        # the bumps from Level 1's metal top to the flip chip's metal underside
        bumps = sorted(n for n in names if n.startswith('bump_'))
        assert bumps == ['bump_B1', 'bump_B2', 'bump_B3', 'bump_B4']
        assert all(tuple(_bbox_um(app, n)[2::3]) == (0.15, 9.85 + lift) for n in bumps)
        # the junction sheet and the lumped port on the underside of the flip chip's metal
        (jj,) = [n for n in names if n.startswith('JJ1_')]
        assert _bbox_um(app, jj)[2] == pytest.approx(9.85 + lift, abs=1e-3) and _bbox_um(app, jj)[5] == pytest.approx(9.85 + lift, abs=1e-3)
        assert _bbox_um(app, 'L2_sheet')[2] == pytest.approx(9.85 + lift, abs=1e-3)
        # the wave port stands on the box face at the bottom chip's edge
        assert _bbox_um(app, 'W1_sheet')[0] == pytest.approx(-1000, abs=1e-3)
        excitations = list(app.excitation_names or [])
        assert any(e.startswith('W1') for e in excitations) and any(e.startswith('L2') for e in excitations), excitations
        assert any(e.startswith('JJport1') for e in excitations), excitations
        # the fine-mesh rule on the flip chip: its pad's length mesh and its ground band imprinted on Level 2's plane
        ops = {m.name: dict(m.props) for m in app.mesh.meshoperations}
        assert any('ground_lvl' in k for k in ops), sorted(ops)
        assert app.validate_simple(), 'the design does not validate'


@pytest.mark.skipif(os.environ.get('ANSYS_SIM_AEDT_SOLVE') != '1', reason='set ANSYS_SIM_AEDT_SOLVE=1 for the coarse solve')
def test_flip_chip_driven_modal_solves_coarsely(tmp_path):
    d = flip_chip()
    d['mesh_rules'] = []  # coarse
    result, log = run_build(tmp_path / 'solve', 'flipsolve', d, settings('flipsolve', 'drivenmodal'), run=True)
    assert result['designs']['drivenmodal']['ok'], result['designs']
    assert 'solved in' in log, log[-3000:]


def test_flip_chip_q3d_joins_both_grounds_and_the_bumps_in_one_ground_net(tmp_path):
    d = flip_chip()
    result, log = run_build(tmp_path / 'q3d', 'flipq3d', d, settings('flipq3d', 'q3d'))
    q = result['designs']['q3d']
    assert q['ok'], q
    nets = q['nets']
    assert {'bump_B1', 'bump_B2', 'bump_B3', 'bump_B4'} <= set(nets['ground'])
    assert len([n for n in nets['ground'] if n.startswith(('L1_metal', 'L2_metal'))]) == 2, nets
    assert sorted(x['net'] for x in nets['signals']) == ['Q1', 'feed_readout'], nets
    with open_design(Path(result['project']), 'q3d', 'Q3D') as app:
        assert app.validate_simple(), 'the Q3D design does not validate'
        assert set(app.net_names) >= {'ground', 'Q1', 'feed_readout'}, app.net_names


def test_flip_chip_q3d_on_sheet_metal_joins_the_bumps_to_the_sheets(tmp_path):
    # sheets have no thickness: each bump ends on a sheet, nothing lies 10 nm past its ends
    rows = [{'key': k, 'layer': int(k), 'include': True, 'name': n, 'model': 'sheet', 'elevation': 0, 'thickness': 0,
             'material': 'pec'} for k, n in (('1', 'L1_metal'), ('1001', 'L2_metal'))]
    d = flip_chip()
    result, log = run_build(tmp_path / 'q3ds', 'flipq3ds', d, settings('flipq3ds', 'q3d', model={'layers': rows}))
    q = result['designs']['q3d']
    assert q['ok'], q
    assert '4 bump(s) as pec posts, 4 on ground' in log and 'touch no metal' not in log, log[-3000:]
    assert {'bump_B1', 'bump_B2', 'bump_B3', 'bump_B4'} <= set(q['nets']['ground'])
    assert sorted(x['net'] for x in q['nets']['signals']) == ['Q1', 'feed_readout'], q['nets']
