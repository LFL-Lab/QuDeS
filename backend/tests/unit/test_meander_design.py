"""The design-driven meander module: reading a made-up meandered CPW and mapping it onto Chen's profile.

The designs here are built from polygons the way the Simulate page's design carries them: a ground plane with the CPW's
gaps cut out, and the signal metal on top. Palace is not needed: the cross-section solve is replaced by a fake that
returns capacitance matrices computed from the cut's geometry, and what is tested is the mapping of the design onto
Chen's inputs and the composition, against ``chen_meander.run`` fed the same matrices.
"""
from __future__ import annotations

import math

import numpy as np
import pytest
from shapely.geometry import LineString, box

from backend.services import chen_meander
from backend.services.meander_design import compose, extract, job
from backend.services.meander_design import xsec as xsec_mod

W, G = 12.0, 7.0  # made-up trace width and gap (um)
PITCH = 70.0
STRAIGHT = 1500.0
N = 5


def _rings(poly):
    return [[list(map(float, c)) for c in poly.exterior.coords]] + [[list(map(float, c)) for c in r.coords]
                                                                   for r in poly.interiors]


def meander_path(n=N, d=STRAIGHT, s=PITCH, lead_in=0.0, tail=0.0, arc_points=24):
    """The centerline (um): straights along x joined by semicircles of radius s / 2, with collinear lead and tail."""
    pts = [(-lead_in, 0.0)]
    for k in range(n):
        y = k * s
        xs = (0.0, d) if k % 2 == 0 else (d, 0.0)
        pts.append((xs[0], y))
        pts.append((xs[1], y))
        if k < n - 1:
            cx = xs[1]
            sign = 1 if k % 2 == 0 else -1
            for a in np.linspace(-math.pi / 2, math.pi / 2, arc_points)[1:-1]:
                pts.append((cx + sign * (s / 2) * math.cos(a), y + s / 2 + (s / 2) * math.sin(a)))
    last_forward = (n - 1) % 2 == 0
    pts[-1] = (d + tail, (n - 1) * s) if last_forward else (-tail, (n - 1) * s)
    return [p for k, p in enumerate(pts) if k == 0 or p != pts[k - 1]]


def make_design(path, w=W, g=G, name='res1', short_end=True, extra_shapes=()):
    """A design (um) with `path` as a CPW: open at its start, shorted into the ground at its end."""
    line = LineString(path)
    p0, p1 = np.array(path[0]), np.array(path[1])
    direction = (p0 - p1) / np.hypot(*(p0 - p1))
    start_gap = LineString([tuple(p0 + direction * g), *path])
    trace = line.buffer(w / 2, cap_style='flat', join_style='round')
    gaps = start_gap.buffer(w / 2 + g, cap_style='flat', join_style='round')
    if not short_end:
        p2, p3 = np.array(path[-1]), np.array(path[-2])
        out = (p2 - p3) / np.hypot(*(p2 - p3))
        gaps = LineString([tuple(p0 + direction * g), *path, tuple(p2 + out * g)]).buffer(
            w / 2 + g, cap_style='flat', join_style='round')
    x0, y0, x1, y1 = gaps.bounds
    ground = box(x0 - 400, y0 - 400, x1 + 400, y1 + 400).difference(gaps)
    return {
        'units': 'um',
        'ground': [{'chip': '', 'layer': 1, 'polygons': [_rings(p) for p in getattr(ground, 'geoms', [ground])]}],
        'shapes': [{'component': name, 'element': 'trace', 'chip': '', 'layer': 1, 'kind': 'path',
                    'polygons': [_rings(trace)]}, *extra_shapes],
        'components': [{'name': name, 'class_name': 'RouteMeander'}],
    }


def fake_palace_c(man, eps_r, folder=None, np_=None):
    """Stand-in for ``xsec._solve_once``: a Maxwell matrix (F/m) from the manifest's traces, no field solve.

    The diagonal is the conformal-mapping CPW capacitance of each trace plus its coupling to the neighbors, which
    fall off with the center distance; the vacuum matrix is scaled by (eps_r + 1) / 2.
    """
    conductors = [c for c in man['cross_section']['layers'][0]['conductors'] if not c['ground']]
    n = len(conductors)
    x = [0.5 * (c['intervals'][0][0] + c['intervals'][0][1]) for c in conductors]
    w = [c['intervals'][0][1] - c['intervals'][0][0] for c in conductors]
    ground = next(c for c in man['cross_section']['layers'][0]['conductors'] if c['ground'])
    g = conductors[0]['intervals'][0][0] - ground['intervals'][0][1]
    c0_single = xsec_mod.cpw_conformal(w[0], g, 1.0)[1]
    c = np.zeros((n, n))
    for i in range(n):
        for j in range(n):
            if i != j:
                c[i, j] = -0.3 * c0_single * math.exp(-abs(x[i] - x[j]) / 60.0)
    for i in range(n):
        c[i, i] = c0_single - c[i].sum()
    return c * (eps_r + 1) / 2


@pytest.fixture(autouse=True)
def fake_palace(monkeypatch, tmp_path):
    """Every solve in this module goes to ``fake_palace_c``, with a throwaway cache folder."""
    monkeypatch.setattr(xsec_mod, '_solve_once', fake_palace_c)
    monkeypatch.setattr(xsec_mod.app_paths, 'user_data_dir', lambda: tmp_path)
    monkeypatch.setattr(job.local, 'available', lambda: (True, 'fake Palace'))


def xsec_lines(n=N, s=PITCH):
    """The nominal cross-sections' L, C (N traces and one) from the same (fake) solve the module uses."""
    res = xsec_mod.solve(xsec_mod.CrossSection([xsec_mod.Trace(i * s, W, G) for i in range(n)]))
    one = xsec_mod.solve(xsec_mod.CrossSection([xsec_mod.Trace(0.0, W, G)]))
    return res, one


@pytest.fixture(scope='module')
def plain():
    return make_design(meander_path())


@pytest.fixture(scope='module')
def led():
    return make_design(meander_path(lead_in=300.0, tail=200.0))


def test_the_meander_is_found_in_the_metal(plain):
    r = extract.read(plain, 'res1')
    prof = r['profile']
    assert prof['n'] == N
    assert prof['d_um'] == pytest.approx(STRAIGHT, abs=3.0)
    assert prof['s_um'] == pytest.approx(PITCH, abs=0.2)
    assert prof['w_um'] == pytest.approx(W, abs=0.1)
    assert prof['g_um'] == pytest.approx(G, abs=0.1)
    assert [e['kind'] for e in r['ends']] == ['open', 'short']
    assert r['far'] == 'short'


def test_bends_and_lengths_are_reported_against_chen(plain):
    prof = extract.read(plain, 'res1')['profile']
    assert len(prof['bends']) == N - 1
    for b in prof['bends']:
        assert b['chen_um'] == pytest.approx(math.pi * PITCH, rel=1e-3)
        # The drawn U-turn is a semicircle of diameter equal to the pitch: half of Chen's pi s.
        assert b['drawn_um'] == pytest.approx(math.pi * PITCH / 2, rel=0.08)
    expected_drawn = N * STRAIGHT + (N - 1) * math.pi * PITCH / 2
    assert prof['drawn_um'] == pytest.approx(expected_drawn, rel=0.01)
    assert prof['chen_um'] == pytest.approx(N * STRAIGHT + (N - 1) * math.pi * PITCH, rel=0.01)
    assert prof['difference_um'] == pytest.approx(prof['chen_um'] - prof['drawn_um'])
    assert prof['lead_in'] == [] or prof['lead_in'][0]['length_um'] < 5.0


def test_lead_in_and_tail_are_connecting_lines(led):
    prof = extract.read(led, 'res1')['profile']
    assert prof['n'] == N
    assert sum(x['length_um'] for x in prof['lead_in']) == pytest.approx(300.0, abs=4.0)
    assert sum(x['length_um'] for x in prof['tail']) == pytest.approx(200.0, abs=4.0)
    assert prof['d_um'] == pytest.approx(STRAIGHT, abs=3.0)
    parts = prof['parts']
    assert parts['coupled'] and parts['bends'] and parts['connecting']


def test_composite_without_connecting_lines_is_chens_circuit_exactly():
    res, one = xsec_lines()
    m = chen_meander.Meander(n=N, d_um=STRAIGHT, s_um=PITCH, L=res.L, C=res.C, L1=float(one.L[0, 0]),
                             C1=float(one.C[0, 0]), end='short')
    f = np.linspace(3e9, 9e9, 11)
    assert np.allclose(compose.circuit(compose.Composite(m), f).s, chen_meander.circuit(m, f).s, rtol=0, atol=1e-12)
    assert compose.run(compose.Composite(m), 2.0, 9.0)['modes_ghz'] == pytest.approx(
        chen_meander.run(m, 2.0, 9.0)['modes_ghz'], rel=1e-12)


def test_connecting_line_is_a_lone_cpw_in_series():
    """A lead-in is a lone line between the port and the meander: a straight line plus a meander of N = 1 adds up."""
    one = xsec_lines(1)[1]
    L1, C1 = float(one.L[0, 0]), float(one.C[0, 0])
    m = chen_meander.Meander(n=1, d_um=2000.0, s_um=PITCH, L=one.L, C=one.C, L1=L1, C1=C1, end='short')
    whole = chen_meander.Meander(n=1, d_um=3000.0, s_um=PITCH, L=one.L, C=one.C, L1=L1, C1=C1, end='short')
    for lead, tail in (([compose.Line(1000.0, L1, C1)], []), ([], [compose.Line(1000.0, L1, C1)]),
                       ([compose.Line(400.0, L1, C1)], [compose.Line(600.0, L1, C1)])):
        got = compose.run(compose.Composite(m, lead, tail), 2.0, 9.0)['modes_ghz']
        assert got == pytest.approx(chen_meander.run(whole, 2.0, 9.0)['modes_ghz'], rel=1e-9)


def _chen_reference(lead=0.0, tail=0.0):
    res, one = xsec_lines()
    L1, C1 = float(one.L[0, 0]), float(one.C[0, 0])
    m = chen_meander.Meander(n=N, d_um=STRAIGHT, s_um=PITCH, L=res.L, C=res.C, L1=L1, C1=C1, end='short')
    c = compose.Composite(m, [compose.Line(lead, L1, C1)] if lead else [], [compose.Line(tail, L1, C1)] if tail else [])
    return compose.run(c, 2.0, 12.0)


# The design's d, s, w and g are measured from polygons (the medial axis of a discretized arc, w and g on a 0.05 um
# grid), so they differ from the nominal values by a fraction of a um (here d reads about 1 um short of 1500 um, which
# moves a resonance by about 5e-4). The tolerance is twice that.
MEASURED_RTOL = 1e-3


def test_pure_meander_agrees_with_chen_meander_run(plain):
    got = job.estimate(plain, 'res1', 2.0, 12.0)
    ref = chen_meander.run(chen_meander.Meander(
        n=N, d_um=STRAIGHT, s_um=PITCH, L=xsec_lines()[0].L, C=xsec_lines()[0].C,
        L1=float(xsec_lines()[1].L[0, 0]), C1=float(xsec_lines()[1].C[0, 0]), end='short'), 2.0, 12.0)
    assert len(got['modes_ghz']) == len(ref['modes_ghz']) >= 2
    assert got['modes_ghz'] == pytest.approx(ref['modes_ghz'], rel=MEASURED_RTOL)
    assert got['length_um'] == pytest.approx(ref['length_um'], rel=2e-3)
    assert got['profile']['n'] == N


def test_meander_with_lead_in_and_tail_agrees_with_chen_plus_lone_lines(led):
    got = job.estimate(led, 'res1', 2.0, 12.0)
    ref = _chen_reference(300.0, 200.0)
    assert got['modes_ghz'] == pytest.approx(ref['modes_ghz'], rel=MEASURED_RTOL)
    assert got['length_um'] == pytest.approx(ref['length_um'], rel=2e-3)


def test_open_open_line_probes_at_the_first_end():
    design = make_design(meander_path(), short_end=False)
    r = extract.read(design, 'res1')
    assert r['far'] == 'open'
    assert job.estimate(design, 'res1', 2.0, 14.0)['modes_ghz']


def test_a_route_without_cpw_is_refused(plain):
    with pytest.raises(extract.ExtractError):
        extract.read(plain, 'nothing')


def test_candidates_lists_the_resonator(plain):
    rows = extract.candidates(plain)
    assert [r['component'] for r in rows] == ['res1']
    assert rows[0]['resonator'] and rows[0]['n'] == N


def test_cross_section_result_is_cached_on_disk(tmp_path):
    xs = xsec_mod.CrossSection([xsec_mod.Trace(0.0, W, G)])
    first = xsec_mod.solve(xs)
    assert not first.cached
    assert xsec_mod.solve(xs).cached
    assert (tmp_path / 'meander_xsec_cache' / f'{xs.key()}.json').is_file()


def test_vacuum_cut_gives_chens_inductance():
    """L = mu0 eps0 C0^-1 from the vacuum solve."""
    from scipy import constants

    res = xsec_lines(2)[0]
    assert np.allclose(res.L, constants.mu_0 * constants.epsilon_0 * np.linalg.inv(res.C0))


def test_the_job_will_not_start_without_palace(monkeypatch, plain):
    monkeypatch.setattr(job.local, 'available', lambda: (False, 'palace not found'))
    with pytest.raises(job.JobError, match='Palace is not available'):
        job.start(plain, {}, {'route': 'res1'})


def test_coupled_cross_section_is_a_maxwell_matrix():
    res = xsec_lines(3)[0]
    assert np.allclose(res.C, res.C.T) and np.allclose(res.L, res.L.T)
    assert (np.diag(res.C) > 0).all() and res.C[0, 1] < 0
    assert np.linalg.eigvalsh(res.L).min() > 0
