"""The real ``xsec._solve_once`` and ``xsec.view`` of the meander design, with the mesher and Palace stubbed.

The other meander tests replace ``_solve_once`` by a fake. Here it runs for real, so the Palace configuration it
writes (the reference length that makes C come out per meter, no field saved, the tags) and the reading of
``terminal-C.csv`` are checked, without a Palace install.
"""
from __future__ import annotations

import numpy as np
import pytest

from backend.services.meander_design import xsec as xsec_mod
from backend.services.palace import config as palace_config

TRACES = [xsec_mod.Trace(0.0, 10.0, 6.0), xsec_mod.Trace(40.0, 10.0, 6.0)]
GROUPS = {'substrate': (1, 3), 'vacuum': (2, 3), 'conductor_t1': (3, 2), 'conductor_t2': (4, 2),
          'conductor_ground': (5, 2), 'wall': (6, 2)}
# A Maxwell matrix in farads, as Palace writes it: rows are labeled, the first column is the terminal index.
CSV = 'i,C[i][1] (F),C[i][2] (F)\n1,3.0e-11,-1.0e-11\n2,-1.0e-11,2.5e-11\n'


@pytest.fixture
def stubbed(monkeypatch, tmp_path):
    seen = {}

    def build_mode_mesh(man, path):
        seen['man'] = man
        return GROUPS

    def run(folder, cfg, np_):
        seen['cfg'], seen['np'] = cfg, np_
        post = tmp_path / 'post'
        post.mkdir(exist_ok=True)
        (post / 'terminal-C.csv').write_text(CSV)
        return post

    monkeypatch.setattr(xsec_mod.runner, 'build_mode_mesh', build_mode_mesh)
    monkeypatch.setattr(xsec_mod.local, 'run', run)
    return seen


def test_solve_once_asks_palace_for_c_per_meter_and_reads_the_matrix(stubbed, tmp_path):
    man = xsec_mod.manifest(xsec_mod.CrossSection(TRACES))
    c = xsec_mod._solve_once(man, 11.45, tmp_path / 'run', 3)
    cfg = stubbed['cfg']
    # Palace reports C times its reference length, with the out-of-plane depth one reference length: with
    # Lc = 1 m (in mesh units of um) the matrix is in F/m, and the matrix is taken as written.
    assert cfg['Model']['Lc'] == pytest.approx(1.0 / palace_config.L0_M) == pytest.approx(1e6)
    assert cfg['Solver']['Electrostatic']['Save'] == 0
    assert stubbed['np'] == 3
    np.testing.assert_allclose(c, [[3.0e-11, -1.0e-11], [-1.0e-11, 2.5e-11]])
    assert c.shape == (2, 2)


def test_solve_once_passes_the_permittivity_and_the_tags(stubbed, tmp_path):
    man = xsec_mod.manifest(xsec_mod.CrossSection(TRACES))
    xsec_mod._solve_once(man, 1.0, tmp_path / 'run', None)
    text = repr(stubbed['cfg'])
    assert "'Permittivity': 1.0" in text  # vacuum run: the substrate has epsilon_r 1
    terminals = stubbed['cfg']['Boundaries']['Terminal']
    assert sorted(t['Attributes'][0] for t in terminals) == [3, 4]
    assert sorted(stubbed['cfg']['Boundaries']['Ground']['Attributes']) == [5, 6]


def test_view_describes_the_cut_for_the_page():
    xs = xsec_mod.CrossSection(TRACES)
    out = xsec_mod.view(xs)
    assert out['method'] == 'palace'
    assert [t['x_um'] for t in out['traces']] == [0.0, 40.0]
    assert out['eps_lower'] == xs.eps_r and out['eps_upper'] == 1.0
    conductors = {m['conductor'] for m in out['metal']}
    assert conductors == {0, 1, 2}
    assert out['settings']['order'] == xs.order and out['settings']['eps_r'] == xs.eps_r
    assert out['settings']['mesh_min_um'] > 0
