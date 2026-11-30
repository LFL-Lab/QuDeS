"""Surface (TLS) loss of a CPW or a pad pair (services/surface_loss): the analytic conformal-map model against its own
closed forms, and the Palace cross-section's mesh tags, palace.json and result parsing (Palace itself is not run here).

The conformal map's surface field integrates to the line voltage across a slot (CPW) or the pad gap; its capacitance
is the textbook one; MS and MA see the same metal integral, their ratio eps_s²; every p is linear in the layer
thickness; p grows like ln(1/cutoff) (equal steps per halving); a wider line has less surface participation.
"""
import math

import numpy as np
import pytest
from scipy import integrate

from backend.services.surface_loss import analytic, palace_xsec

EPS = 11.45


@pytest.mark.parametrize('kind', ['cpw', 'pads'])
def test_surface_field_integrates_to_the_line_voltage(kind):
    a, b = analytic.geometry(kind, 10.0, 6.0)
    k = a / b
    kp = math.sqrt(1 - k * k)
    e0 = b / analytic._k(kp) if kind == 'cpw' else b / (2 * analytic._k(k))
    field = lambda x: e0 / math.sqrt(abs((x * x - a * a) * (x * x - b * b)))
    v = integrate.quad(field, a, b)[0] if kind == 'cpw' else integrate.quad(field, -a, a)[0]
    assert v == pytest.approx(1.0, rel=1e-8)


def cpw_conformal(w_um, g_um, eps_r):
    """Thin CPW on an infinitely thick substrate with infinite ground (Simons, Coplanar Waveguide Circuits): (C, C0) per
    meter."""
    from scipy.constants import epsilon_0
    from scipy.special import ellipk

    k = w_um / (w_um + 2 * g_um)
    c0 = 4 * epsilon_0 * ellipk(k ** 2) / ellipk(1 - k ** 2)
    return c0 * (eps_r + 1) / 2, c0


def test_cpw_capacitance_is_the_conformal_one():
    fi = analytic.field_integrals('cpw', 10.0, 6.0, 0.003)
    c, _ = cpw_conformal(10.0, 6.0, EPS)
    assert fi['c_half_F_per_m'] * (EPS + 1) == pytest.approx(c, rel=1e-12)


def test_ms_over_ma_is_eps_squared_and_p_is_linear_in_thickness():
    same = {n: {'thickness_nm': 3.0, 'eps_r': 10.0, 'tan_delta': 1e-3} for n in analytic.INTERFACES}
    r = analytic.participation('cpw', 10.0, 6.0, EPS, same)
    p = {i['name']: i['p'] for i in r['interfaces']}
    assert p['ms'] / p['ma'] == pytest.approx(EPS ** 2, rel=1e-10)
    thick = {n: {**same[n], 'thickness_nm': 6.0} for n in same}
    # the cutoff held fixed: twice the layer, twice the participation
    r2 = analytic.participation('cpw', 10.0, 6.0, EPS, thick, edge_cutoff_um=0.003)
    for i, j in zip(r['interfaces'][:3], r2['interfaces'][:3]):
        assert j['p'] == pytest.approx(2 * i['p'], rel=1e-10)
    assert p['substrate'] == pytest.approx(EPS / (EPS + 1))


def test_q_total_and_t1_follow_from_p_and_tan_delta():
    r = analytic.participation('pads', 20.0, 20.0, EPS, freq_ghz=5.0)
    inv = sum(i['p'] * i['tan_delta'] for i in r['interfaces'])
    assert r['q_total'] == pytest.approx(1 / inv)
    assert r['t1_us'] == pytest.approx(r['q_total'] / (2 * math.pi * 5e9) * 1e6)
    for i in r['interfaces']:
        assert i['q'] == pytest.approx(1 / (i['p'] * i['tan_delta']))


def test_participation_grows_like_log_of_the_cutoff():
    p = [analytic.participation('cpw', 10.0, 6.0, EPS, edge_cutoff_um=d)['p_surface'] for d in (0.004, 0.002, 0.001)]
    assert p[0] < p[1] < p[2]
    assert p[2] - p[1] == pytest.approx(p[1] - p[0], rel=0.02)


def test_default_cutoff_is_the_thinnest_layer():
    layers = {'ma': {'thickness_nm': 2.0}, 'ms': {'thickness_nm': 5.0}}
    assert analytic.participation('cpw', 10, 6, EPS, layers)['edge_cutoff_um'] == pytest.approx(0.002)


def test_a_zero_thickness_names_the_layer_when_no_cutoff_is_given():
    with pytest.raises(analytic.SurfaceLossError, match='MS thickness_nm'):
        analytic.participation('cpw', 10, 6, EPS, {'ms': {'thickness_nm': 0.0}})


def test_a_wider_line_has_less_surface_loss():
    s = analytic.scan('cpw', 10.0, 6.0, EPS)
    q = [r['q_total'] for r in s]
    w = [r['width_um'] for r in s]
    assert w == sorted(w) and q == sorted(q)
    assert any(r['factor'] == pytest.approx(1.0) for r in s)


@pytest.mark.parametrize('kw, msg', [
    (dict(kind='slot'), 'kind'),
    (dict(width_um=0), 'positive'),
    (dict(edge_cutoff_um=4.0), 'cutoff'),
    (dict(layers={'sa': {'eps_r': 0}}), 'SA eps_r'),
    (dict(layers={'ma': {'thickness_nm': 'thick'}}), 'MA thickness_nm'),
])
def test_bad_input_is_reported(kw, msg):
    args = dict(kind='cpw', width_um=10.0, gap_um=6.0, eps_s=EPS)
    with pytest.raises(analytic.SurfaceLossError, match=msg):
        analytic.participation(**{**args, **kw})


# ------------------------------------------------------------------ Palace cross-section

def test_palace_geometry_defaults_and_checks():
    g = palace_xsec.geometry({'width_um': 10, 'gap_um': 6, 'metal_um': 0.2})
    assert g['mesh_min_um'] == pytest.approx(0.05)
    assert g['corner_um'] == pytest.approx(0.003)  # the default layers' 3 nm
    assert g['amr_iterations'] == 0
    with pytest.raises(analytic.SurfaceLossError, match='metal_um'):
        palace_xsec.geometry({'width_um': 10, 'gap_um': 6, 'metal_um': 0})


@pytest.mark.parametrize('key', ['metal_um', 'substrate_um', 'eps_s', 'ground_um', 'vacuum_above_um', 'vacuum_below_um'])
def test_palace_geometry_check_names_the_quantity(key):
    with pytest.raises(analytic.SurfaceLossError) as e:
        palace_xsec.geometry({'width_um': 10, 'gap_um': 6, key: 0})
    msg = str(e.value)
    assert msg.startswith(f'{key} ')
    assert 'must be positive' in msg
    # only the metal's message speaks of MA and MS needing the metal's thickness
    assert ('MA and MS' in msg) == (key == 'metal_um')


@pytest.mark.parametrize('kind, signal, ground', [('cpw', [[206.0, 216.0]], 2), ('pads', None, 1)])
def test_palace_manifest_places_the_metal(kind, signal, ground):
    g = palace_xsec.geometry({'kind': kind, 'width_um': 10, 'gap_um': 6 if kind == 'cpw' else 4, 'metal_um': 0.2})
    man = palace_xsec.manifest(g)
    conds = man['cross_section']['layers'][0]['conductors']
    sig = next(c for c in conds if c['net'] == 'signal')
    gnd = next(c for c in conds if c['net'] == 'ground')
    if kind == 'cpw':
        assert sig['intervals'] == signal
    else:  # the pads' span is 24 um, ten spans of space on each side
        assert sig['intervals'][0] == pytest.approx([240.0, 250.0]) and gnd['intervals'][0] == pytest.approx([254.0, 264.0])
    assert len(gnd['intervals']) == ground
    assert man['mesh']['corner_um'] == pytest.approx(0.003)


@pytest.fixture(scope='module')
def meshed(tmp_path_factory):
    from backend.services.palace import runner
    g = palace_xsec.geometry({'kind': 'cpw', 'width_um': 10, 'gap_um': 6, 'metal_um': 0.5, 'ground_um': 30,
                              'vacuum_above_um': 60, 'vacuum_below_um': 60, 'substrate_um': 60, 'mesh_min_um': 0.5,
                              'corner_um': 0.1})
    man = palace_xsec.manifest(g)
    groups = runner.build_mode_mesh(man, tmp_path_factory.mktemp('spr') / 'mesh.msh', interfaces=True)
    return man, groups


def test_interfaces_split_the_metal_outline(meshed):
    _, groups = meshed
    for name in ('conductor_signal_ma', 'conductor_signal_ms', 'conductor_ground_ma', 'conductor_ground_ms', 'sa',
                 'wall', 'substrate', 'vacuum'):
        assert name in groups
    assert 'conductor_signal' not in groups


def test_palace_config_has_the_three_interfaces(meshed):
    man, groups = meshed
    tag = {n: t for n, (t, _) in groups.items()}
    layers = {'ms': {'thickness_nm': 2.0, 'eps_r': 11.0, 'tan_delta': 5e-4}}
    cfg = palace_xsec.palace_config_for(man, groups, layers)
    d = {e['Type']: e for e in cfg['Boundaries']['Postprocessing']['Dielectric']}
    assert sorted(d['MA']['Attributes']) == sorted([tag['conductor_signal_ma'], tag['conductor_ground_ma']])
    assert sorted(d['MS']['Attributes']) == sorted([tag['conductor_signal_ms'], tag['conductor_ground_ms']])
    assert d['SA']['Attributes'] == [tag['sa']]
    assert d['MS']['Thickness'] == pytest.approx(2e-3) and d['MS']['Permittivity'] == 11.0
    assert d['MA']['Thickness'] == pytest.approx(3e-3)  # the default layer
    assert sorted(cfg['Boundaries']['Terminal'][0]['Attributes']) == sorted(
        [tag['conductor_signal_ma'], tag['conductor_signal_ms']])
    assert tag['wall'] in cfg['Boundaries']['Ground']['Attributes']
    assert tag['sa'] not in cfg['Boundaries']['Ground']['Attributes']
    assert [e['Attributes'] for e in cfg['Domains']['Postprocessing']['Energy']] == [[tag['substrate']], [tag['vacuum']]]


SURFACE_Q = """        i,                  p_surf[1],                  Q_surf[1],                  p_surf[2],                  Q_surf[2],                  p_surf[3],                  Q_surf[3]
 1.00e+00,        +{ma:.12e},        +1.0e+07,        +{ms:.12e},        +1.0e+05,        +{sa:.12e},        +1.0e+05
"""
DOMAIN_E = """        i,                 E_elec (J),                  E_mag (J),                  E_cap (J),                  E_ind (J),              E_elec[1] (J),                  p_elec[1],               E_mag[1] (J),                   p_mag[1],              E_elec[2] (J),                  p_elec[2],               E_mag[2] (J),                   p_mag[2]
 1.00e+00,        +3.1e-08,        +0.0e+00,        +0.0e+00,        +0.0e+00,        +2.8e-08,        +{sub:.12e},        +0.0e+00,        +0.0e+00,        +2.6e-09,        +8.5e-02,        +0.0e+00,        +0.0e+00
"""


def _write_post(folder, ma, ms, sa, sub):
    folder.mkdir(parents=True, exist_ok=True)
    (folder / 'surface-Q.csv').write_text(SURFACE_Q.format(ma=ma, ms=ms, sa=sa))
    (folder / 'domain-E.csv').write_text(DOMAIN_E.format(sub=sub))


def test_results_read_the_final_mesh_and_every_amr_iteration(tmp_path):
    post = tmp_path / 'postpro'
    _write_post(post / 'iteration1', 1e-5, 1e-3, 9e-4, 0.914)
    _write_post(post / 'iteration2', 1.5e-5, 1.1e-3, 1.0e-3, 0.914)
    _write_post(post, 2e-5, 1.2e-3, 1.1e-3, 0.915)
    (post / 'terminal-C.csv').write_text('        i,                C[i][1] (F)\n 1.00e+00,        +1.65e-10\n')
    g = palace_xsec.geometry({'width_um': 10, 'gap_um': 6, 'metal_um': 0.2})
    r = palace_xsec.results(post, g, {}, 1e-7, 5.0)
    p = {i['name']: i['p'] for i in r['interfaces']}
    assert p == pytest.approx({'ma': 2e-5, 'ms': 1.2e-3, 'sa': 1.1e-3, 'substrate': 0.915})
    assert [h['iteration'] for h in r['history']] == [1, 2, 3]
    assert r['history'][0]['ms'] == pytest.approx(1e-3)
    assert r['c_F_per_m'] == pytest.approx(1.65e-10)
    inv = 2e-3 * (2e-5 + 1.2e-3 + 1.1e-3) + 1e-7 * 0.915
    assert r['q_total'] == pytest.approx(1 / inv)
    assert np.isfinite(r['t1_us'])


def test_a_bare_iteration_folder_is_iteration_zero_and_does_not_break_the_results(tmp_path):
    post = tmp_path / 'postpro'
    _write_post(post / 'iteration', 1e-5, 1e-3, 9e-4, 0.914)
    _write_post(post, 2e-5, 1.2e-3, 1.1e-3, 0.915)
    g = palace_xsec.geometry({'width_um': 10, 'gap_um': 6, 'metal_um': 0.2})
    r = palace_xsec.results(post, g, {}, 1e-7, 5.0)
    assert [h['iteration'] for h in r['history']] == [0, 2]
