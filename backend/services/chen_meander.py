"""A meandered CPW resonator as N coupled lines, after the method of L. Chen's PhD thesis.

L. Chen, "Addressing Key Scaling Challenges in Fixed-Frequency Transmon Architectures", PhD thesis, UC Berkeley (2025),
https://escholarship.org/uc/item/6644g65v. The procedure here, step by step:

1. A 2D cross-section of the N parallel CPW traces gives the N x N per-unit-length inductance and capacitance
   matrices L and C for the trace width w, gap g and center-to-center spacing s. They are inputs here, as the
   cross-section solver gives them.
2. The coupled lines are diagonalized and each normal mode is a line of its own, taken back to the
   physical ports. For N lines see Paul, "Analysis of Multiconductor Transmission
   Lines" (2nd ed., 2007), ch. 7. For a lossless line C^1/2 L C^1/2 = U Λ² Uᵀ, the voltage transformation is
   T = C^-1/2 U, and the 2N-port of a length d is Z = [[T Zs Tᵀ, T Zm Tᵀ], [T Zm Tᵀ, T Zs Tᵀ]]. Per mode i,
   Zs = -j Z0,i cot θi and Zm = -j Z0,i csc θi, with Z0,i = Λi and θi = ω Λi d. The C^1/2-scaled modes have
   unit capacitance, so their impedance and their delay per length are both Λi. The physical Z does not depend on how
   the modes are scaled.
3. Port reduction: adjacent ports are joined, V_i = V_i+2 and I_i = -I_i+2, alternately at the far and the
   near end, which leaves a 2-port.
4. Bends: a bend has length l_bend = π s. A share r_bend of it is coupled line. At each connection point the coupled
   line segments that meet there are longer by r_bend π s / 2 each, and the adjacent ports are joined through an
   uncoupled line of (1 - r_bend) π s; r_bend = 1 joins them directly. Only the lines that bend at an end
   get longer there, as a short coupled section of just those lines (their rows and columns of L and C). So the
   resonator's open and shorted ends get no extra length, and the total length is N d + (N - 1) π s. The uncoupled line
   is the lone CPW of the same w and g (its own cross-section, L1 and C1).
5. One end of the 2-port is terminated by a short (a λ/4 resonator) or left open (λ/2). The resonances are the poles of
   the impedance seen at the other end.

No fit of r_bend (default 0.3) or of a frequency correction to measured resonators is done here. Kinetic inductance
and the silicon overetch are not in this network model. The network is lossless and built with scikit-rf
(``rf.circuit.Circuit`` does the port reduction).
"""
from __future__ import annotations

import math
from dataclasses import dataclass

import numpy as np
import skrf as rf
from scipy.optimize import brentq

UM = 1e-6
Z_PORT = 50.0  # ohm; reference impedance of the S-parameters the networks are written in. It drops out of Z_in.
_HZ_PER_GHZ = 1e9
_SPEED_OF_LIGHT = 299792458.0  # m/s
_SYMMETRY_RTOL = 1e-3  # a solver's L and C are symmetric only to its own accuracy
_ROOT_XTOL_HZ = 1e-3
_ROOT_RTOL = 1e-13


class MeanderError(ValueError):
    """A meander that cannot be modeled, with the reason."""


@dataclass
class Meander:
    """A meandered resonator: N straights of length d joined by bends, and the cross-sections' L and C."""

    n: int  # number of coupled lines (straights)
    d_um: float  # length of each straight (the coupled section)
    s_um: float  # center-to-center spacing of neighboring straights
    L: np.ndarray  # N x N inductance per unit length, H/m (the N-trace cross-section)
    C: np.ndarray  # N x N capacitance per unit length, F/m
    L1: float  # the lone CPW's inductance per unit length, H/m (the uncoupled bend line)
    C1: float  # the lone CPW's capacitance per unit length, F/m
    r_bend: float = 0.3  # the value the thesis reports; this model does not fit it
    end: str = 'short'  # the far end of the meander: 'short' (λ/4) or 'open' (λ/2)

    @property
    def bend_um(self) -> float:
        """Length of one bend, π s (um)."""
        return math.pi * self.s_um

    @property
    def length_um(self) -> float:
        """Total length of the resonator, N d + (N - 1) π s (um)."""
        return self.n * self.d_um + (self.n - 1) * self.bend_um

    def check(self) -> None:
        """Raise MeanderError when a value cannot be modeled.

        L and C must be N x N, finite, symmetric and positive definite (Maxwell matrices).
        """
        n = self.n
        if not isinstance(n, int) or n < 1:
            raise MeanderError('N must be a whole number of lines, at least 1')
        for name, value in (('d', self.d_um), ('s', self.s_um), ('L1', self.L1), ('C1', self.C1)):
            if not (isinstance(value, (int, float)) and math.isfinite(value) and value > 0):
                raise MeanderError(f'{name} must be a positive number')
        if not 0 <= self.r_bend <= 1:
            raise MeanderError('r_bend must be between 0 and 1')
        if self.end not in ('short', 'open'):
            raise MeanderError("the far end is 'short' or 'open'")
        for name, matrix in (('L', self.L), ('C', self.C)):
            _check_matrix(name, matrix, n)


def _check_matrix(name: str, matrix: np.ndarray, n: int) -> None:
    """Raise MeanderError unless `matrix` is an N x N finite, symmetric, positive definite matrix."""
    if matrix.shape != (n, n):
        raise MeanderError(f'{name} must be {n} x {n} (one row and column per line), '
                           f'not {matrix.shape[0]} x {matrix.shape[1]}')
    if not np.all(np.isfinite(matrix)):
        raise MeanderError(f'{name} has an entry that is not a number')
    if not np.allclose(matrix, matrix.T, rtol=_SYMMETRY_RTOL, atol=0):
        raise MeanderError(f'{name} must be symmetric')
    if np.linalg.eigvalsh((matrix + matrix.T) / 2).min() <= 0:
        hint = ' (a Maxwell matrix: positive diagonal, negative off-diagonal capacitances)' if name == 'C' else ''
        raise MeanderError(f'{name} must be positive definite{hint}')


def _sqrtm_spd(m: np.ndarray) -> np.ndarray:
    """Return the square root of a symmetric positive definite matrix."""
    eigenvalues, eigenvectors = np.linalg.eigh((m + m.T) / 2)
    return (eigenvectors * np.sqrt(eigenvalues)) @ eigenvectors.T


def coupled_z(f_hz: np.ndarray, L: np.ndarray, C: np.ndarray, d_m: float) -> np.ndarray:
    """Return the Z matrices of N lossless coupled lines of length `d_m` (step 2 of the procedure).

    Parameters
    ----------
    f_hz : ndarray
        Frequencies (Hz), shape (F,).
    L, C : ndarray
        N x N inductance (H/m) and capacitance (F/m) per unit length.
    d_m : float
        Length of the lines (m).

    Returns
    -------
    ndarray
        Complex Z matrices, shape (F, 2N, 2N). Ports 0..N-1 are the near ends and N..2N-1 the far ends.
    """
    n = len(L)
    c_sqrt = _sqrtm_spd(C)
    lam2, u = np.linalg.eigh(c_sqrt @ L @ c_sqrt)  # Λ²: C^1/2 L C^1/2 = U Λ² Uᵀ
    lam = np.sqrt(lam2)
    t = np.linalg.solve(c_sqrt, u)  # T = C^-1/2 U, V = T V_m, I = T⁻ᵀ I_m
    theta = 2 * np.pi * f_hz[:, None] * lam[None, :] * d_m
    zs = -1j * lam[None, :] / np.tan(theta)
    zm = -1j * lam[None, :] / np.sin(theta)
    z = np.zeros((len(f_hz), 2 * n, 2 * n), dtype=complex)
    z[:, :n, :n] = np.einsum('ij,fj,kj->fik', t, zs, t)
    z[:, n:, n:] = z[:, :n, :n]
    z[:, :n, n:] = np.einsum('ij,fj,kj->fik', t, zm, t)
    z[:, n:, :n] = z[:, :n, n:]
    return z


def _coupled(freq: rf.Frequency, L, C, d_m: float, name: str) -> rf.Network:
    """Return the coupled lines of length `d_m` as a scikit-rf 2N-port."""
    z = coupled_z(freq.f, L, C, d_m)
    return rf.Network(frequency=freq, s=rf.network.z2s(z, z0=Z_PORT), z0=Z_PORT, name=name)


def _single(freq: rf.Frequency, L1: float, C1: float, d_m: float, name: str) -> rf.Network:
    """Return a lone lossless line of length `d_m` as a scikit-rf 2-port."""
    media = rf.media.DefinedGammaZ0(frequency=freq, z0_port=Z_PORT, z0=math.sqrt(L1 / C1),
                                    gamma=1j * 2 * np.pi * freq.f * math.sqrt(L1 * C1))
    line = media.line(d_m, unit='m')
    line.name = name
    return line


def connection_nodes(m: Meander, freq: rf.Frequency) -> tuple[dict, str]:
    """Return the meander's networks joined at their nodes, with the two ends left open, and the name of the tail node.

    Node names: ``n<i>`` and ``f<i>`` are the near and far ends of straight i, and ``<side>x<i>`` is the outer end of
    its coupled bend extension on that side. The value of each node is the list of (network, port) pairs joined
    there. ``n0`` is the open start that ``circuit`` probes, and the tail is the node of the last straight's free end.
    ``circuit`` closes the two ends; ``meander_design.compose`` closes them through connecting lines instead.
    """
    n = m.n
    L, C = np.asarray(m.L, float), np.asarray(m.C, float)
    node: dict[str, list] = {}

    def at(name, ntw, port):
        node.setdefault(name, []).append((ntw, port))

    block = _coupled(freq, L, C, m.d_um * UM, 'straights')
    for i in range(n):
        at(f'n{i}', block, i)
        at(f'f{i}', block, n + i)
    far = [(i, i + 1) for i in range(0, n - 1, 2)]  # bends at the far end
    near = [(i, i + 1) for i in range(1, n - 1, 2)]  # bends at the near end

    # The coupled share of each bend: the lines that bend at an end get longer there by r_bend π s / 2.
    extension_um = m.r_bend * m.bend_um / 2
    ends: dict[tuple[str, int], str] = {}
    for side, pairs in (('f', far), ('n', near)):
        bent = sorted({i for pair in pairs for i in pair})
        if not bent:
            continue
        if extension_um > 0:
            idx = np.array(bent)
            sub = _coupled(freq, L[np.ix_(idx, idx)], C[np.ix_(idx, idx)], extension_um * UM, f'bend_coupled_{side}')
            for k, i in enumerate(bent):
                at(f'{side}{i}', sub, k)
                at(f'{side}x{i}', sub, len(bent) + k)
                ends[(side, i)] = f'{side}x{i}'
        else:
            ends.update({(side, i): f'{side}{i}' for i in bent})

    # The uncoupled share, (1 - r_bend) π s of lone CPW, joins each pair of adjacent ports.
    uncoupled_um = (1 - m.r_bend) * m.bend_um
    for side, pairs in (('f', far), ('n', near)):
        for i, j in pairs:
            a, b = ends[(side, i)], ends[(side, j)]
            if uncoupled_um > 0:
                line = _single(freq, m.L1, m.C1, uncoupled_um * UM, f'bend_{side}{i}{j}')
                at(a, line, 0)
                at(b, line, 1)
            else:  # r_bend = 1: the adjacent ports are joined directly
                node[a] = node.get(a, []) + node.pop(b, [])

    # The last straight ends at the far side when N is odd, at the near side when N is even.
    tail = f'f{n - 1}' if (n - 1) % 2 == 0 else f'n{n - 1}'
    return node, tail


def circuit(m: Meander, f_hz) -> rf.Network:
    """Return the meander as a 1-port, seen from the open start of line 0, with the other end shorted or open."""
    freq = rf.Frequency.from_f(np.atleast_1d(np.asarray(f_hz, dtype=float)), unit='Hz')
    node, tail = connection_nodes(m, freq)
    port = rf.circuit.Circuit.Port(freq, 'probe', z0=Z_PORT)
    if m.end == 'short':
        term = rf.circuit.Circuit.Ground(freq, 'end', z0=Z_PORT)
    else:
        term = rf.circuit.Circuit.Open(freq, 'end', z0=Z_PORT)
    connections = [[(port, 0)] + node.pop('n0'), node.pop(tail) + [(term, 0)]] + list(node.values())
    return rf.circuit.Circuit(connections).network


def z_in(m: Meander, f_hz) -> np.ndarray:
    """Return the input impedance (ohm) of the meander at `f_hz` (Hz)."""
    s11 = circuit(m, f_hz).s[:, 0, 0]
    with np.errstate(divide='ignore', invalid='ignore'):
        return Z_PORT * (1 + s11) / (1 - s11)


def _b_in(m: Meander, f_hz) -> np.ndarray:
    """Return the input susceptance Im Y_in (S) of the meander at `f_hz` (Hz)."""
    s11 = circuit(m, f_hz).s[:, 0, 0]
    with np.errstate(divide='ignore', invalid='ignore'):
        return ((1 - s11) / (1 + s11) / Z_PORT).imag


def resonances(m: Meander, f_min_hz: float, f_max_hz: float, points: int = 2001, max_modes: int = 6) -> list[float]:
    """Return the poles of Z_in between `f_min_hz` and `f_max_hz` (Hz), lowest first.

    A pole is where Im Y_in rises through zero. Each sign change on a grid of `points` is refined with Brent's method,
    and the search stops after `max_modes` poles.
    """
    f = np.linspace(f_min_hz, f_max_hz, points)
    b = _b_in(m, f)
    poles = []
    for i in range(len(f) - 1):
        if np.isfinite(b[i]) and np.isfinite(b[i + 1]) and b[i] < 0 <= b[i + 1]:
            poles.append(brentq(lambda x: _b_in(m, x)[0], f[i], f[i + 1], xtol=_ROOT_XTOL_HZ, rtol=_ROOT_RTOL))
            if len(poles) == max_modes:
                break
    return poles


def run(m: Meander, f_min_ghz: float, f_max_ghz: float, points: int = 1501) -> dict:
    """Check the meander, find its resonances and sweep ``|Z_in|`` between `f_min_ghz` and `f_max_ghz`.

    Returns
    -------
    dict
        ``modes_ghz``, ``length_um``, ``bend_um``, the lone CPW's ``z0_single_ohm`` and ``v_single_over_c``, the
        ``unmeandered_f0_ghz`` of a straight line of the same length, and ``sweep`` (``f_ghz``, ``abs_z_ohm`` with None
        where Z_in is infinite).

    Raises
    ------
    MeanderError
        For a meander that cannot be modeled or an empty frequency range.
    """
    m.check()
    if not (0 < f_min_ghz < f_max_ghz):
        raise MeanderError('give a frequency range with 0 < f_min < f_max')
    f = np.linspace(f_min_ghz, f_max_ghz, points) * _HZ_PER_GHZ
    abs_z = np.abs(z_in(m, f))
    modes = resonances(m, f_min_ghz * _HZ_PER_GHZ, f_max_ghz * _HZ_PER_GHZ)
    v_single = 1 / math.sqrt(m.L1 * m.C1)
    straight_m = m.length_um * UM
    if m.end == 'short':
        unmeandered_f0_hz = v_single / (4 * straight_m)
    else:
        unmeandered_f0_hz = v_single / (2 * straight_m)
    return {
        'modes_ghz': [x / _HZ_PER_GHZ for x in modes],
        'length_um': m.length_um,
        'bend_um': m.bend_um,
        'z0_single_ohm': math.sqrt(m.L1 / m.C1),
        'v_single_over_c': v_single / _SPEED_OF_LIGHT,
        'unmeandered_f0_ghz': unmeandered_f0_hz / _HZ_PER_GHZ,
        'sweep': {'f_ghz': (f / _HZ_PER_GHZ).tolist(),
                  'abs_z_ohm': [float(x) if np.isfinite(x) else None for x in abs_z]},
    }
