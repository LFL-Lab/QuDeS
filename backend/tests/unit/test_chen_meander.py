"""L. Chen's meander model (backend/services/chen_meander.py) against the thesis's own closed forms."""
import math

import numpy as np
import pytest

from backend.services import chen_meander as cm

C0 = 299792458.0
V = 0.404 * C0  # the thesis's phase velocity for its CPW (Fig. 3.12)
L1, C1 = 50.0 / V, 1 / (50.0 * V)


def test_one_line_is_a_quarter_wave():
    m = cm.Meander(1, 5250, 50, np.array([[L1]]), np.array([[C1]]), L1, C1)
    out = cm.run(m, 1, 20)
    assert out['modes_ghz'][0] == pytest.approx(V / (4 * 5250e-6) / 1e9, rel=1e-9)
    assert out['modes_ghz'][1] == pytest.approx(3 * V / (4 * 5250e-6) / 1e9, rel=1e-9)


def test_two_coupled_lines_match_the_thesis_port_reduction():
    """N = 2, ports 2 and 4 joined (r_bend = 1: the coupled lines are π s / 2 longer each), port 3 open: eq. 3.88."""
    L = np.array([[L1, 0.05 * L1], [0.05 * L1, L1]])
    C = np.array([[1.05 * C1, -0.05 * C1], [-0.05 * C1, 1.05 * C1]])
    m = cm.Meander(2, 2000, 50, L, C, L1, C1, r_bend=1.0, end='open')
    f = np.array([1.3e9, 4.1e9, 7.7e9])
    z = cm.coupled_z(f, L, C, (2000 + math.pi * 50 / 2) * 1e-6)
    P = {1: 0, 2: 2, 3: 1, 4: 3}  # thesis port -> ours (line 1 in/out = 1, 2; line 2 = 3, 4)

    def Z(a, b):
        return z[:, P[a], P[b]]

    z11 = Z(1, 1) + (Z(1, 2) - Z(1, 4)) * (Z(4, 1) - Z(2, 1)) / (Z(2, 2) + Z(4, 4) - Z(2, 4) - Z(4, 2))
    np.testing.assert_allclose(cm.z_in(m, f), z11, rtol=1e-9)


def test_decoupled_lines_keep_the_total_length():
    """No coupling: the meander is one line of length N d + (N - 1) π s for any r_bend (eq. 3.92)."""
    for r in (0.0, 0.3, 1.0):
        m = cm.Meander(4, 800, 40, np.eye(4) * L1, np.eye(4) * C1, L1, C1, r_bend=r)
        f0 = cm.run(m, 1, 12)['modes_ghz'][0]
        assert f0 == pytest.approx(V / (4 * (4 * 800 + 3 * math.pi * 40) * 1e-6) / 1e9, rel=1e-7)


def test_bad_inputs_are_named():
    with pytest.raises(cm.MeanderError, match='2 x 2'):
        cm.Meander(2, 100, 40, np.eye(3) * L1, np.eye(2) * C1, L1, C1).check()
    with pytest.raises(cm.MeanderError, match='symmetric'):
        cm.Meander(2, 100, 40, np.array([[L1, 0.1 * L1], [0, L1]]), np.eye(2) * C1, L1, C1).check()
    with pytest.raises(cm.MeanderError, match='r_bend'):
        cm.Meander(1, 100, 40, np.eye(1) * L1, np.eye(1) * C1, L1, C1, r_bend=1.5).check()


def test_the_positive_definite_hint_is_for_the_capacitance_matrix_only():
    negative = -np.eye(2)
    with pytest.raises(cm.MeanderError, match=r'^L must be positive definite$'):
        cm.Meander(2, 100, 40, negative, np.eye(2) * C1, L1, C1).check()
    with pytest.raises(cm.MeanderError, match=r'C must be positive definite \(a Maxwell matrix'):
        cm.Meander(2, 100, 40, np.eye(2) * L1, negative, L1, C1).check()
