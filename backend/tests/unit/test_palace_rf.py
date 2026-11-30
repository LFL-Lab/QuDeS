"""Driven and eigenmode Palace runs (palace/config.py driven / eigenmode, palace/rf.py, manifest.py).

Rules:
- every conductor is PEC; a lumped port is a LumpedPort with its impedance (driven: its own excitation, so one run gives
  the whole S-matrix), a wave port a WavePort (an excitation in a driven run, a matched boundary in an eigenmode one),
  a junction a LumpedPort with Lj, Cj (and Rj) that is never excited; ports come first (by name), then junctions
- each face of the box is PEC, PMC or absorbing (second order in a driven run): the outer wall is split by face
  ('wall_xmin' ..) on the mesh's text, and a face that two groups share (a sheet on the substrate / vacuum interface)
  is left to the sheet - Palace refuses a face with two boundary elements
- driven results: the S-matrix from port-S.csv (dB, degrees) and a Touchstone file; eigenmode results: frequencies and Q
  (eig.csv), each junction's participation (port-EPR.csv) and the first-order EPR anharmonicities and cross-Kerr
- the manifest offers both with their settings: a driven run needs a port and a sensible sweep
- with the mesh environment and a local Palace, a pad shunted by a junction (a transmon) runs end to end and its
  first-order anharmonicity is -E_C of the mode's capacitance
"""
import copy
import json
import math
import subprocess

import pytest

from backend.services.palace import config, rf
from backend.services.palace import manifest as mf

L0 = {'substrate': 1, 'vacuum': 2}
TAGS = {
    'conductor_Q': [1, 2], 'conductor_ground': [2, 2],
    'port_L1': [3, 2, {'kind': 'lumped', 'name': 'L1', 'direction': [-1.0, 0.0, 0.0], 'impedance_ohm': 50.0}],
    'junction_jj_J': [4, 2, {'kind': 'junction', 'name': 'jj_J', 'key': 'jj/J', 'direction': [0.0, 1.0, 0.0],
                             'lj': '12nH', 'cj': '2fF', 'rj': ''}],
    'port_W1': [5, 2, {'kind': 'wave', 'name': 'W1', 'impedance_ohm': 50.0, 'deembed_um': 0.0, 'side': 'xmin'}],
    'substrate': [1, 3], 'vacuum': [2, 3],
}
WALLS = {'xmin': [20], 'xmax': [21], 'ymin': [22], 'ymax': [23], 'zmin': [24], 'zmax': [25]}


def manifest(kind, **solver):
    base = {'order': 2, 'amr_iterations': 0, 'amr_tolerance': 1e-3, 'linear_tolerance': 1e-8}
    if kind == 'driven':
        base.update(min_ghz=4, max_ghz=8, step_ghz=0.01, save_step=0, adaptive_tolerance=1e-3, touchstone=True)
    else:
        base.update(target_ghz=5, n_modes=3, eigen_tolerance=1e-6, eigen_solver='Default', save_modes=0, epr=True)
    base.update(solver)
    return {'kind': kind, 'name': 'chip', 'substrate': {'permittivity': 11.45, 'loss_tangent': 1e-6}, 'solver': base}


def build(kind, tags=TAGS, **solver):
    return config.build(manifest(kind, **solver), mesh_file='mesh.msh', volume_tags=L0, conductor_tags=[1, 2],
                        wall_tags=WALLS, tags=tags)


def test_a_driven_run_excites_every_port_and_never_a_junction():
    cfg = build('driven', boundaries={'xmin': 'absorbing', 'zmax': 'absorbing', 'ymin': 'pmc'})
    assert cfg['Problem']['Type'] == 'Driven'
    b = cfg['Boundaries']
    assert b['PEC']['Attributes'] == [1, 2, 21, 23, 24]  # the conductors and the PEC faces
    assert b['Absorbing'] == {'Attributes': [20, 25], 'Order': 2} and b['PMC'] == {'Attributes': [22]}
    lumped = {e['Index']: e for e in b['LumpedPort']}
    assert lumped[1] == {'Index': 1, 'Attributes': [3], 'Direction': [-1.0, 0.0, 0.0], 'R': 50.0, 'Excitation': 1}
    assert lumped[3] == {'Index': 3, 'Attributes': [4], 'Direction': [0.0, 1.0, 0.0], 'L': pytest.approx(12e-9),
                         'C': pytest.approx(2e-15)}  # the junction: no excitation, no R
    assert b['WavePort'] == [{'Index': 2, 'Attributes': [5], 'Mode': 1, 'Offset': 0.0, 'Excitation': 2}]
    d = cfg['Solver']['Driven']
    assert d['Samples'] == [{'Type': 'Linear', 'MinFreq': 4.0, 'MaxFreq': 8.0, 'FreqStep': 0.01, 'SaveStep': 0}]
    assert d['AdaptiveTol'] == 1e-3 and cfg['Solver']['Linear']['ComplexCoarseSolve'] is True
    assert cfg['Domains']['Materials'][0] == {'Attributes': [1], 'Permittivity': 11.45, 'LossTan': 1e-6}
    assert 'AdaptiveTol' not in build('driven', adaptive_tolerance=0)['Solver']['Driven']


def test_an_eigenmode_run_loads_the_ports_and_reads_the_junctions():
    cfg = build('eigenmode', boundaries={'zmax': 'absorbing'}, eigen_solver='SLEPc')
    b = cfg['Boundaries']
    assert cfg['Problem']['Type'] == 'Eigenmode' and b['Absorbing'] == {'Attributes': [25], 'Order': 1}
    assert all('Excitation' not in e for e in b['LumpedPort'] + b['WavePort'])  # loads and a matched boundary
    assert cfg['Solver']['Eigenmode'] == {'Target': 5.0, 'N': 3, 'Tol': 1e-6, 'Save': 0, 'Type': 'SLEPc'}


def test_config_errors():
    bare = {k: v for k, v in TAGS.items() if not k.startswith(('port_', 'junction_'))}
    with pytest.raises(ValueError, match='needs at least one lumped or wave port'):
        build('driven', tags=bare)
    no_lj = {**TAGS, 'junction_jj_J': [4, 2, {**TAGS['junction_jj_J'][2], 'lj': ''}]}
    with pytest.raises(ValueError, match='no Lj'):
        build('eigenmode', tags=no_lj)
    with pytest.raises(ValueError, match='PEC, PMC or absorbing|pec, pmc, absorbing'):
        build('driven', boundaries={'xmin': 'pml'})
    assert config.quantity('12nH', 'H') == pytest.approx(12e-9) and config.quantity(' 2 fF', 'F') == pytest.approx(2e-15)
    assert config.quantity('50', 'Ohm') == 50 and config.quantity('', 'H') is None
    with pytest.raises(ValueError, match='not a value'):
        config.quantity('twelve', 'H')


# ------------------------------------------------------------------ the mesh's outer wall

MSH = """$MeshFormat
2.2 0 8
$EndMeshFormat
$PhysicalNames
6
2 1 "conductor_Q"
2 2 "substrate___vacuum"
2 3 "vacuum___None"
2 4 "substrate___None"
3 1 "vacuum"
3 2 "substrate"
$EndPhysicalNames
$Nodes
5
1 0 0 0
2 1 0 0
3 0 1 0
4 0 0 1
5 1 1 1
$EndNodes
$Elements
6
1 2 2 1 1 1 2 3
2 2 2 2 2 1 2 3
3 2 2 3 3 1 3 4
4 2 2 4 4 2 5 3
5 2 2 3 5 1 2 4
6 4 2 1 1 1 2 3 4
$EndElements
"""


def test_a_wall_triangle_off_every_face_is_an_error(tmp_path):
    path = tmp_path / 'mesh.msh'
    path.write_text(MSH)
    with pytest.raises(rf.RFError, match='on no face'):
        rf.split_walls(path, {})


def test_the_outer_wall_is_split_by_face_and_a_shared_face_goes_to_the_sheet(tmp_path):
    path = tmp_path / 'mesh.msh'
    # without the slanted wall triangle (element 4): x = 0 and y = 0 walls; the interface copy of the sheet is dropped
    lines = MSH.replace('6\n1 2 2 1 1', '5\n1 2 2 1 1').replace('4 2 2 4 4 2 5 3\n', '')
    path.write_text(lines)
    groups = {'conductor_Q': [1, 2], 'substrate___vacuum': [2, 2], 'vacuum___None': [3, 2], 'substrate___None': [4, 2],
              'vacuum': [1, 3]}
    out = rf.split_walls(path, groups)
    assert set(out) == {'conductor_Q', 'substrate___vacuum', 'vacuum', 'wall_xmin', 'wall_ymin'}
    rows = path.read_text().split('$Elements\n')[1].split('$EndElements')[0].split('\n')
    assert rows[0] == '4'  # the sheet once (its interface copy gone), two wall triangles, the tetrahedron
    tri = [r.split() for r in rows[1:] if r and r.split()[1] == '2']
    assert sorted(t[3] for t in tri) == sorted(['1', str(out['wall_xmin'][0]), str(out['wall_ymin'][0])])
    assert [r.split()[0] for r in rows[1:] if r] == ['1', '2', '3', '4']  # renumbered
    volumes, conductors, walls = rf.tag_maps({**out, 'substrate': [9, 3]})
    assert conductors == [1] and walls == {'xmin': [out['wall_xmin'][0]], 'ymin': [out['wall_ymin'][0]]}
    text = path.read_text()  # solved again on the same mesh: the same groups
    assert rf.split_walls(path, groups) == out and path.read_text() == text


# ------------------------------------------------------------------ results

S_CSV = """        f (GHz),             |S[1][1]| (dB),        arg(S[1][1]) (deg.),             |S[2][1]| (dB),        arg(S[2][1]) (deg.),             |S[1][2]| (dB),        arg(S[1][2]) (deg.),             |S[2][2]| (dB),        arg(S[2][2]) (deg.)
 4.00000000e+00,        -2.0e+01,        +9.0e+01,        -6.0e+00,        -1.8e+02,        -6.0e+00,        -1.8e+02,        -2.0e+01,        +0.0e+00
 5.00000000e+00,        -4.0e+01,        +0.0e+00,        -1.0e-02,        +4.5e+01,        -1.0e-02,        +4.5e+01,        -4.0e+01,        +0.0e+00
"""


def test_the_s_matrix_and_its_touchstone_file(tmp_path):
    (tmp_path / 'port-S.csv').write_text(S_CSV)
    s = rf.s_matrix(tmp_path / 'port-S.csv', 2)
    assert s['freq_ghz'] == [4.0, 5.0]
    assert s['s_re'][0][0][0] == pytest.approx(0, abs=1e-12) and s['s_im'][0][0][0] == pytest.approx(0.1)
    assert s['s_re'][0][1][0] == pytest.approx(-10 ** (-6 / 20))  # S21 at 4 GHz: -6 dB at 180 degrees
    rf.touchstone(tmp_path / 'chip.s2p', s, [50.0, 50.0], 'chip')
    lines = (tmp_path / 'chip.s2p').read_text().splitlines()
    assert lines[1] == '# GHz S RI R 50'
    first = [float(v) for v in lines[2].split()]
    assert first[0] == 4 and first[1:3] == pytest.approx([0, 0.1], abs=1e-12)  # S11, then S21
    assert first[3] == pytest.approx(-10 ** (-6 / 20))
    skrf = pytest.importorskip('skrf')
    net = skrf.Network(str(tmp_path / 'chip.s2p'))
    assert net.s.shape == (2, 2, 2) and net.s[1, 1, 0] == pytest.approx(10 ** (-0.01 / 20) * complex(math.cos(math.pi / 4), math.sin(math.pi / 4)))
    rf.touchstone(tmp_path / 'mixed.s2p', s, [50.0, 25.0], 'chip')
    mixed = (tmp_path / 'mixed.s2p').read_text()
    assert '[Reference] 50 25' in mixed and '[Two-Port Data Order] 21_12' in mixed


EIG = """        m,                Re{f} (GHz),                Im{f} (GHz),                          Q,              Error (Bkwd.),               Error (Abs.)
 1.00e+00,        +6.0e+00,        +3.0e-04,        +1.0e+04,        +2.6e-16,        +6.3e-12
 2.00e+00,        +8.0e+00,        +4.0e-04,        +1.0e+04,        +2.9e-16,        +7.0e-12
"""
EPR = """        m,                       p[3]
 1.00e+00,        -9.5e-01
 2.00e+00,        +2.0e-02
"""


def test_the_modes_their_participation_and_the_epr_hamiltonian(tmp_path):
    post = tmp_path / 'postpro'
    post.mkdir()
    (post / 'eig.csv').write_text(EIG)
    (post / 'port-EPR.csv').write_text(EPR)
    ports = config.rf_ports(TAGS)
    out = rf.results_of(manifest('eigenmode'), ports, post)
    assert [m['f_ghz'] for m in out['modes']] == [6.0, 8.0] and out['modes'][0]['q'] == 1e4
    assert out['participation'] == {'jj_J': [-0.95, 0.02]}
    ej = (rf.HBAR / (2 * rf.E)) ** 2 / 12e-9 / rf.H
    phi2 = [0.95 * 6e9 / (2 * ej), 0.02 * 8e9 / (2 * ej)]
    epr = out['epr']
    assert epr['anharmonicity_mhz'][0] == pytest.approx(-ej * phi2[0] ** 2 / 2 / 1e6)
    assert epr['chi_mhz'][0][1] == pytest.approx(-ej * phi2[0] * phi2[1] / 1e6) and epr['chi_mhz'][1][0] == pytest.approx(epr['chi_mhz'][0][1])
    assert epr['ej_ghz']['jj_J'] == pytest.approx(ej / 1e9)
    assert 'epr' not in rf.results_of(manifest('eigenmode', epr=False), ports, post)


def test_driven_results_with_and_without_touchstone(tmp_path):
    post = tmp_path / 'postpro'
    post.mkdir()
    (post / 'port-S.csv').write_text(S_CSV)
    tags = {k: v for k, v in TAGS.items() if k != 'junction_jj_J'}
    out = rf.results_of(manifest('driven'), config.rf_ports(tags), post)
    assert [p['name'] for p in out['ports']] == ['L1', 'W1'] and out['touchstone'] == 'chip.s2p'
    assert (tmp_path / 'chip.s2p').is_file()
    assert 'touchstone' not in rf.results_of(manifest('driven', touchstone=False), config.rf_ports(tags), post)
    with pytest.raises(rf.RFError, match='port-S.csv'):
        rf.results_of(manifest('driven'), config.rf_ports(tags), tmp_path)


def test_junctions_as_ports_of_a_driven_run(tmp_path):
    """With junction_ports each junction is a 50 ohm excited port of its own (no Lj / Cj: black-box quantization puts
    them back), after the other ports; results.json names it and keeps its Lj and Cj, and a design with junctions and no
    other port can run."""
    lumped = {e['Index']: e for e in build('driven', junction_ports=True)['Boundaries']['LumpedPort']}
    assert lumped[3] == {'Index': 3, 'Attributes': [4], 'Direction': [0.0, 1.0, 0.0], 'R': 50.0, 'Excitation': 3}
    assert 'Excitation' not in {e['Index']: e for e in build('eigenmode', junction_ports=True)['Boundaries']['LumpedPort']}[3]
    only_jj = {k: v for k, v in TAGS.items() if not k.startswith('port_')}
    with pytest.raises(ValueError, match='at least one lumped or wave port'):
        build('driven', tags=only_jj)
    assert build('driven', tags=only_jj, junction_ports=True)['Boundaries']['LumpedPort'][0]['Excitation'] == 1
    post = tmp_path / 'postpro'
    post.mkdir()
    head = ', '.join(f'|S[{a}][{b}]| (dB), arg(S[{a}][{b}]) (deg.)' for a in (1, 2, 3) for b in (1, 2, 3))
    (post / 'port-S.csv').write_text('f (GHz), ' + head + '\n5.0, ' + ', '.join(['-1.0, 10.0'] * 9) + '\n')
    out = rf.results_of(manifest('driven', junction_ports=True), config.rf_ports(TAGS), post)
    assert [(p['name'], p['kind']) for p in out['ports']] == [('L1', 'lumped'), ('W1', 'wave'), ('jj_J', 'junction')]
    assert out['ports'][2] == {'index': 3, 'name': 'jj_J', 'kind': 'junction', 'impedance_ohm': 50.0, 'lj': '12nH',
                                    'cj': '2fF'}
    assert out['touchstone'] == 'chip.s3p' and (tmp_path / 'chip.s3p').is_file()
    assert 'junction_ports' in mf.RF_SOLVER_KEYS['driven'] and mf.DRIVEN_DEFAULTS['junction_ports'] is False


# ------------------------------------------------------------------ the manifest

def test_the_manifest_offers_driven_and_eigenmode():
    assert {'driven', 'eigenmode'} <= set(mf.IMPLEMENTED)
    assert mf.boundaries(mf.DRIVEN_DEFAULTS) == {s: 'absorbing' for s in mf.SIDES}
    assert mf.boundaries(mf.EIGENMODE_DEFAULTS) == {s: 'pec' for s in mf.SIDES}
    with pytest.raises(mf.PalaceError, match='PEC, PMC or absorbing'):
        mf.boundaries({'boundary_xmin': 'pml'})


@pytest.fixture
def ports_design():
    from backend.tests.unit import ports_case as pc
    return pc


def test_the_manifest_of_a_driven_and_an_eigenmode_run(ports_design, tmp_path):
    pc = ports_design
    s = {**copy.deepcopy(pc.SETTINGS), 'palace_driven': {'min_ghz': 3, 'boundary_zmax': 'pec'}}
    s['model']['palace_sim'] = 'palace_driven'
    m = mf.build(pc.design(), s, str(tmp_path / 'd.gds'))
    assert m['kind'] == 'driven' and m['solver']['min_ghz'] == 3 and m['solver']['touchstone'] is True
    assert m['solver']['boundaries']['zmax'] == 'pec' and m['solver']['boundaries']['xmin'] == 'absorbing'
    s['model']['palace_sim'] = 'palace_eigenmode'
    m = mf.build(pc.design(), s, str(tmp_path / 'd.gds'))
    assert m['kind'] == 'eigenmode' and m['solver']['epr'] is True and m['solver']['target_ghz'] == 5.0
    s['model']['palace_sim'] = 'palace_driven'
    with pytest.raises(mf.PalaceError, match='at least one lumped or wave port'):
        mf.build(pc.design(wave=False, lumped=False), s, str(tmp_path / 'd.gds'))
    s['palace_driven'] = {'min_ghz': 9}
    with pytest.raises(mf.PalaceError, match='0 < start < stop'):
        mf.build(pc.design(), s, str(tmp_path / 'd.gds'))


# ------------------------------------------------------------------ end to end (local Palace)

def _palace_here():
    from backend.services.mesh import local as mesh_local
    from backend.services.palace import local
    if mesh_local.mesh_python() is None:
        return False
    try:
        return local.available()[0]
    except Exception:  # noqa: BLE001 - no WSL, no site settings
        return False


@pytest.mark.skipif(not _palace_here(), reason='needs the mesh environment and a local Palace')
def test_a_transmon_end_to_end_with_the_local_palace(ports_design, tmp_path):
    from backend.services.mesh import local as mesh_local
    from backend.services.mesh import spec as ms
    from backend.services.palace import local
    pc = ports_design
    s = copy.deepcopy(pc.SETTINGS)
    s['mesh'].update({'mesh_min_um': 5, 'mesh_max_um': 150})
    spec = ms.build(pc.design(wave=False, lumped=False), s, str(tmp_path / ms.GDS_NAME))[0]
    (tmp_path / 'spec.json').write_text(json.dumps(spec))
    subprocess.run([str(mesh_local.mesh_python()), str(mesh_local.MESHER_SCRIPT), 'spec.json', '4'], cwd=tmp_path, check=True,
                   capture_output=True)
    m = {**spec, **manifest('eigenmode', order=1, n_modes=2, boundaries={})}
    groups = json.loads((tmp_path / 'mesh_tags.json').read_text())

    def run_palace(here):
        argv, _ = local.command(4)
        subprocess.run(argv[:1] + ['--cd', str(here)] + argv[1:], check=True, capture_output=True)

    assert rf.run(tmp_path, m, groups, run_palace) == 0
    out = json.loads((tmp_path / 'results.json').read_text())
    f = out['modes'][0]['f_ghz'] * 1e9
    assert 3 < f / 1e9 < 12 and abs(out['participation']['jj_J'][0]) > 0.95  # the pad's mode, its inductance the junction
    c = 1 / ((2 * math.pi * f) ** 2 * 12e-9)  # the mode's capacitance
    e_c = rf.E ** 2 / (2 * c) / rf.H / 1e6
    assert out['epr']['anharmonicity_mhz'][0] == pytest.approx(-e_c * out['participation']['jj_J'][0] ** 2, rel=0.02)
