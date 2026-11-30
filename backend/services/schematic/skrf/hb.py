"""Harmonic balance of one Josephson junction embedded in a scikit-rf circuit, the scikit-rf engine's nonlinear analysis.

The rest of the circuit stays what the S-parameter solve uses: lines, CPW, Touchstone blocks, and the other junctions as
their linear ``Lj || Cj``. It is read per frequency as a linear network between the schematic's ports and the junction's
terminals, built with the junction left out and probed. Seen from the junction it is a Thevenin source. With the
incident waves a at the ports, as peak phasors so that the power available from a port is ``|a|² / 2``::

    v(ω) = T(ω)·a - Z(ω) i(ω)          v across the junction (terminal 1 - terminal 2), i through it (1 -> 2)
    b    = S_open(ω) a + W(ω) i         the waves leaving the ports (S_open: the circuit with the junction open)

The junction is the Josephson element in parallel with its capacitance, i = Ic sin φ + Cj dv/dt, v = (Φ0/2π) dφ/dt.
Driven by one tone of angular frequency ω from a port and a DC bias current Ib across the junction, the steady state is
periodic, φ(t) = φ0 + Σ_k Re[φ_k e^{jkωt}] (k = 1..K). Harmonic balance asks every harmonic of the circuit's equation
to hold. The junction's current is found from φ(t) on a time grid, and Newton's method uses the exact Jacobian, the
time-varying conductance Ic cos φ::

    jkω (Φ0/2π) φ_k (1 + jkω Cj Z_k) + Z_k I_k = T_k a δ_k1      k ≥ 1
    I_0 + (Φ0/2π) φ0 / L_dc = Ib                                  k = 0 (v has no DC part)

L_dc is the DC inductance of the circuit across the junction, read at 1 and 2 MHz. When there is none, the bias flows
through the junction alone. A sweep continues from its point before, so a bistable resonance shows its hysteresis
between an upward and a downward sweep. Where that fails, the drive is ramped up from zero.

There are two analyses.

* ``drive``: the tone is the measurement. Its frequency and its power (or the DC bias) are swept, and the large-signal
  S-parameters at the tone come out (b_p / a_q at ω). They show the power-dependent shift of a resonance and its
  bifurcation. The junction's state at each point (phase swing, current / Ic, the inductance it shows) and the power
  the ports send out at 2ω to 4ω come with them. In a lossless circuit that power is where ``|S|`` < 1 at the tone goes.
* ``pumped``: a strong pump holds the junction in its periodic state and a weak signal is swept. The circuit
  linearized about the pumped state, a conversion matrix over the sidebands ω_s + mω_p (m = -M..M), gives the
  signal's S-parameters (gain) and the idlers. With the pump off it is the small-signal response at the DC bias,
  where the junction is Lj / cos φ0.

A SQUID is a junction of critical current Ic(Φ). It has no loop inductance, so its current-phase relation stays a sine.
"""
from __future__ import annotations

import math
from dataclasses import dataclass

import numpy as np
import skrf as rf

from backend.services import blas
from backend.services.schematic.common import GND, SchematicError
from backend.services.schematic.skrf import catalog, document, solve

PHI0_2PI = solve.PHI0 / (2 * math.pi)  # reduced flux quantum, Wb
DC_PROBE_HZ = 1e6  # the circuit's DC inductance across the junction is read here and at twice this
DC_AGREE = 0.02  # ... and taken when the two readings agree this well (an inductive path); else there is none
MAX_OUTER = 101
MAX_FREQ = 1001
MAX_HARMONICS = 32
MAX_SIDEBANDS = 8
NEWTON_ITER = 60
NEWTON_REL = 1e-10  # converged: the scaled residual below this share of the drive's (both about radians of phase)
NEWTON_FLOOR = 1e-15  # ... or below this (round-off)
MAX_STEP_RAD = 1.0  # a Newton step is cut to this much phase
RAMP_HALVINGS = 8  # the drive ramp gives up when its step is 2^-this of the full drive
SWING_TRIES = (1.3, 1.7, 2.2, 3.0, 0.7, 0.45, 0.2, 0.08)  # last resort: the point before with its swing scaled by these ...
PHASE_TRIES = 8  # ... and turned by this many phases round the circle
TAIL_WARN = 1e-3  # the top harmonic above this share of the first: too few harmonics
PHASE_ROUNDOFF = 1e-12  # a DC phase below this is round-off of zero (an unbiased junction), reported as 0
REPORTED_HARMONICS = 3  # drive: the power the ports send out at 2f .. 4f
DEGENERATE_REL = 1e-9  # a signal this close to m fp / 2 is moved off it by DEGENERATE_SHIFT fp
DEGENERATE_SHIFT = 1e-7

_MIN_GRID_POINTS = 64        # time samples per period, at least
_DIVERGED_RAD = 1e4          # Newton's method has diverged once any unknown exceeds this much phase
_DC_PHASE_ITER = 100
_DC_PHASE_TOL_RAD = 1e-14
_TINY_AMPLITUDE = 1e-12      # a first-harmonic phase or current below this counts as zero


def available_wave(power_dbm: float) -> float:
    """The incident wave ``|a|`` of `power_dbm` available from a port (peak phasor: ``P = |a|² / 2``)."""
    return math.sqrt(2 * 1e-3 * 10 ** (power_dbm / 10))


# ------------------------------------------------------------------ the circuit around the junction

@dataclass
class Embedding:
    """The linear circuit around the junction at the frequencies `f` (Hz, ascending): v = T a - Z i, b = S_open a + W i."""
    f: np.ndarray
    z: np.ndarray       # (n,)
    t: np.ndarray       # (n, ports)
    s_open: np.ndarray  # (n, ports, ports)
    w: np.ndarray       # (n, ports)

    def index(self, f_hz: np.ndarray) -> np.ndarray:
        """Return the indices of the frequencies `f_hz` (Hz), which must be among ``f``."""
        return np.searchsorted(self.f, f_hz)

    def at(self, f_signed: np.ndarray):
        """Return (z, t, s_open, w) at signed frequencies; a negative one gives the complex conjugate of the positive."""
        i = self.index(np.abs(f_signed))
        negative = f_signed < 0
        z, t, s, w = self.z[i], self.t[i], self.s_open[i], self.w[i]
        return (np.where(negative, z.conj(), z), np.where(negative[..., None], t.conj(), t),
                np.where(negative[..., None, None], s.conj(), s), np.where(negative[..., None], w.conj(), w))


def _probes(doc: dict, cid: str) -> tuple[list[tuple[str, str]], np.ndarray]:
    """The junction's terminals to probe and d, with v = d·V_probes. A grounded terminal is not probed."""
    nets = solve.net_map(doc)
    a, b, gnd = nets[(cid, '1')], nets[(cid, '2')], nets[GND]
    if a == b:
        raise SchematicError(f'{cid}: both terminals are on the same node', cid)
    if a == gnd:
        return [(cid, '2')], np.array([-1.0])
    if b == gnd:
        return [(cid, '1')], np.array([1.0])
    return [(cid, '1'), (cid, '2')], np.array([1.0, -1.0])


def embedding(doc: dict, cid: str, f_hz: np.ndarray) -> tuple[Embedding, list[dict], list[str]]:
    """Return the circuit around junction `cid` at `f_hz`, the schematic's ports ``[{'id', 'z0'}]`` and the warnings.

    Raises
    ------
    SchematicError
        If the schematic has no port, or the build fails.

    Notes
    -----
    With the probes' reference z and R = (I - S_QQ)^-1, where Q are the probes and P the ports::

        Z = z (2 dᵀ R d - dᵀ d),   T = 2 √z dᵀ R S_QP,   S_open = S_PP + S_PQ R S_QP,   W = -√z S_PQ R d
    """
    probes, d = _probes(doc, cid)
    f = np.unique(np.asarray(f_hz, float))
    built = solve.build(doc, rf.Frequency.from_f(f, unit='hz'), probes=probes, omit=cid, keep_ports=True)
    s = solve.external_s(built)
    n_probes = len(probes)
    n_ports = len(built.external) - n_probes
    if n_ports == 0:
        raise SchematicError('Add at least one port to the schematic: harmonic balance drives the circuit from a port')
    eye = np.eye(n_probes)
    r = np.full((len(f), n_probes, n_probes), np.nan, dtype=complex)
    for k, s_qq in enumerate(s[:, n_ports:, n_ports:]):
        try:
            r[k] = np.linalg.inv(eye - s_qq)
        except np.linalg.LinAlgError:
            # An open circuit across the junction at this frequency; the point stays NaN.
            pass
    z0 = solve.REF_Z0
    sqrt_z0 = math.sqrt(z0)
    rd = np.einsum('nij,j->ni', r, d)
    z = z0 * (2 * rd @ d - d @ d)
    t = 2 * sqrt_z0 * np.einsum('i,nij,njp->np', d, r, s[:, n_ports:, :n_ports])
    s_open = s[:, :n_ports, :n_ports] + s[:, :n_ports, n_ports:] @ r @ s[:, n_ports:, :n_ports]
    w = -sqrt_z0 * np.einsum('npq,nq->np', s[:, :n_ports, n_ports:], rd)
    ports = [{'id': p, 'z0': built.z0[p]} for p in built.external[:n_ports]]
    return Embedding(f, z, t, s_open, w), ports, built.warnings


def dc_inverse_inductance(doc: dict, cid: str) -> tuple[float, str | None]:
    """Return 1 / L_dc of the circuit across the junction, and a warning when it cannot be read.

    It is 0 when there is no inductive DC path. Re(jω / Z) is 1/L for an inductive path and stays so from 1 to 2 MHz.
    A capacitive or resistive path gives a value that changes with ω, or none, and is no DC path for the bias.
    """
    try:
        emb, _, _ = embedding(doc, cid, np.array([DC_PROBE_HZ, 2 * DC_PROBE_HZ]))
    except SchematicError as exc:
        return 0.0, (f'The DC path across {cid} could not be read at {DC_PROBE_HZ / 1e6:g} MHz ({exc}); '
                     f'the DC bias is taken to flow through the junction alone')
    with np.errstate(all='ignore'):
        estimates = (1j * 2 * math.pi * emb.f / emb.z).real
    inductive = np.all(np.isfinite(estimates)) and np.all(estimates > 0)
    if inductive and abs(estimates[0] - estimates[1]) <= DC_AGREE * estimates.max():
        return float(estimates.mean()), None
    return 0.0, None


# ------------------------------------------------------------------ the harmonic-balance problem

class Grid:
    """The time grid of one period and the Fourier maps for K harmonics.

    The unknowns are x = [φ0, a1, b1, .. aK, bK], with φ(θ) = φ0 + Σ a_k cos kθ + b_k sin kθ, so the phasor of
    harmonic k is a_k - j b_k. The grid has a power of two samples, at least 8 per harmonic.
    """

    def __init__(self, k: int):
        self.k = k
        n = max(_MIN_GRID_POINTS, 1 << int(math.ceil(math.log2(8 * k + 8))))
        self.theta = 2 * math.pi * np.arange(n) / n
        orders = np.arange(1, k + 1)
        self.basis = np.empty((n, 2 * k + 1))
        self.basis[:, 0] = 1
        self.basis[:, 1::2] = np.cos(np.outer(self.theta, orders))
        self.basis[:, 2::2] = np.sin(np.outer(self.theta, orders))
        # Shape (K, n): maps a sampled signal to the phasor of each harmonic.
        self.fwd = (2 / n) * np.exp(-1j * np.outer(orders, self.theta))

    def phasors(self, x: np.ndarray) -> np.ndarray:
        """Return the phasors of harmonics 1..K of the unknowns `x`."""
        return x[1::2] - 1j * x[2::2]

    def from_phasors(self, phi0: float, ph: np.ndarray) -> np.ndarray:
        """Return the unknowns x of DC phase `phi0` and harmonic phasors `ph`."""
        x = np.empty(2 * self.k + 1)
        x[0] = phi0
        x[1::2] = ph.real
        x[2::2] = -ph.imag
        return x

    def two_sided(self, g: np.ndarray, n: int) -> np.ndarray:
        """Complex Fourier coefficients G_m of the sampled real signal g, m = -n..n (g = Σ G_m e^{jmθ})."""
        m = np.arange(-n, n + 1)
        return np.exp(-1j * np.outer(m, self.theta)) @ g / len(self.theta)


@dataclass
class Problem:
    """One operating point: the circuit at the harmonics (alpha_k, z_k), the drive (vth_k) and the junction."""
    omega: float
    alpha: np.ndarray  # jkω (Φ0/2π)(1 + jkω Cj Z_k)
    z: np.ndarray
    vth: np.ndarray
    ic: float
    inv_ldc: float
    ib: float

    def __post_init__(self):
        self.scale = 1 / (np.abs(self.alpha) + np.abs(self.z) * self.ic)

    def scaled(self, lam: float) -> Problem:
        """Return the same problem with the drive scaled by `lam`."""
        return Problem(self.omega, self.alpha, self.z, self.vth * lam, self.ic, self.inv_ldc, self.ib)


def make_problem(omega: float, z: np.ndarray, vth: np.ndarray, ic: float, cj: float, inv_ldc: float, ib: float) -> Problem:
    """Return the problem at angular frequency `omega` (rad/s) with the circuit's impedance `z` at each harmonic.

    `vth` is the Thevenin drive at each harmonic (V), `ic` the critical current (A), `cj` the junction's capacitance
    (F), `inv_ldc` the inverse DC inductance (1/H) and `ib` the DC bias (A).
    """
    k_omega = omega * np.arange(1, len(z) + 1)
    return Problem(omega, 1j * k_omega * PHI0_2PI * (1 + 1j * k_omega * cj * z), z, vth, ic, inv_ldc, ib)


def _system(x: np.ndarray, g: Grid, p: Problem) -> tuple[np.ndarray, np.ndarray]:
    """The scaled residual (real, 2K+1) and its Jacobian."""
    phi = g.basis @ x
    i_t = p.ic * np.sin(phi)
    gb = (p.ic * np.cos(phi))[:, None] * g.basis
    ik = g.fwd @ i_t
    r = (p.alpha * g.phasors(x) + p.z * ik - p.vth) * p.scale
    jr = p.z[:, None] * (g.fwd @ gb)
    idx = np.arange(g.k)
    jr[idx, 1 + 2 * idx] += p.alpha
    jr[idx, 2 + 2 * idx] -= 1j * p.alpha
    jr *= p.scale[:, None]
    r0 = (i_t.mean() + PHI0_2PI * p.inv_ldc * x[0] - p.ib) / p.ic
    j0 = gb.mean(axis=0) / p.ic
    j0[0] += PHI0_2PI * p.inv_ldc / p.ic
    return np.concatenate([[r0], r.real, r.imag]), np.vstack([j0, jr.real, jr.imag])


def newton(x0: np.ndarray, g: Grid, p: Problem) -> np.ndarray | None:
    """Return the steady state from the guess `x0`, or None when Newton's method does not converge."""
    x = x0.copy()
    # The DC row is judged against the bias and the harmonics against the drive, so a strong bias cannot hide a weak
    # tone.
    drive_scale = float(np.max(np.abs(p.vth * p.scale), initial=0))
    tol = np.full(2 * g.k + 1, max(NEWTON_REL * drive_scale, NEWTON_FLOOR))
    tol[0] = max(NEWTON_REL * abs(p.ib) / p.ic, NEWTON_FLOOR)
    for _ in range(NEWTON_ITER):
        r, jac = _system(x, g, p)
        if not np.all(np.isfinite(r)):
            return None
        if np.all(np.abs(r) < tol):
            return x
        try:
            dx = np.linalg.solve(jac, -r)
        except np.linalg.LinAlgError:
            return None
        big = np.max(np.abs(dx))
        if big > MAX_STEP_RAD:
            dx *= MAX_STEP_RAD / big
        x += dx
        if np.max(np.abs(x)) > _DIVERGED_RAD:
            return None
    return None


def dc_phase(ic: float, inv_ldc: float, ib: float, cid: str) -> float:
    """Return φ0 of the undriven junction, on the branch through φ0 = 0.

    It solves Ic sin φ0 + (Φ0/2π) φ0 / L_dc = Ib.

    Raises
    ------
    SchematicError
        If the bias is not below the critical current with no DC path, or there is no stable DC state.
    """
    k = PHI0_2PI * inv_ldc
    if k == 0:
        if abs(ib) >= ic:
            raise SchematicError(f'The DC bias ({ib * 1e6:.4g} uA) is not below the critical current of {cid} '
                                 f'({ic * 1e6:.4g} uA)', cid)
        return math.asin(ib / ic)
    phi = ib / (ic + k)
    for _ in range(_DC_PHASE_ITER):
        f = ic * math.sin(phi) + k * phi - ib
        df = ic * math.cos(phi) + k
        if df <= 0:
            break
        step = f / df
        phi -= step
        if abs(step) < _DC_PHASE_TOL_RAD:
            return phi
    raise SchematicError(f'No stable DC state of {cid} at this bias (the loop through the circuit is hysteretic)', cid)


def _det_sign(x: np.ndarray, g: Grid, p: Problem) -> float:
    """The sign of the Jacobian's determinant at `x`, which flips at each fold of a bistable resonance."""
    return float(np.linalg.slogdet(_system(x, g, p)[1])[0])


def _ramp(x: np.ndarray, g: Grid, p: Problem) -> tuple[np.ndarray, float]:
    """Ramp the drive up from the state `x` of no drive, returning the last state and the share of the drive reached.

    The step doubles after each success and halves after each failure, until it is 2^-RAMP_HALVINGS.
    """
    lam, step = 0.0, 1.0
    while lam < 1:
        next_lam = min(1.0, lam + step)
        trial = newton(x, g, p.scaled(next_lam))
        if trial is None:
            step /= 2
            if step < 2.0 ** -RAMP_HALVINGS:
                break
            continue
        x, lam = trial, next_lam
        step = min(1.0, step * 2)
    return x, lam


def steady_state(p: Problem, g: Grid, guess: np.ndarray | None, phi0: float) -> np.ndarray | None:
    """Return the stable periodic steady state, or None when none is found.

    Newton's method starts from `guess`, the point before. If that fails, the drive is ramped up from zero, starting
    from the DC state φ0. If that fails too, Newton's method starts from `guess` with its swing scaled and turned.
    Past the fold of a bistable resonance the branch the sweep was on ends, and the state jumps to the other, which
    swings more or less and at another phase. Of several, the one nearest to `guess` is taken.

    Notes
    -----
    Newton's method finds the unstable middle branch of a bistable resonance as readily as the two stable ones. The
    determinant of the Jacobian changes sign at each fold, so a state is taken only with the sign of the undriven one,
    which is stable.
    """
    x = g.from_phasors(phi0, np.zeros(g.k, complex))
    stable = _det_sign(x, g, p)

    def ok(y):
        return y is not None and _det_sign(y, g, p) == stable

    if guess is not None:
        y = newton(guess, g, p)
        if ok(y):
            return y
    if not np.any(p.vth):
        y = newton(x, g, p)
        if ok(y):
            return y
        return None
    x, lam = _ramp(x, g, p)
    if lam >= 1 and ok(x):
        return x
    if guess is None:
        return None
    phasors = g.phasors(guess)
    best, distance = None, math.inf
    for swing in SWING_TRIES:
        for n in range(PHASE_TRIES):
            start = g.from_phasors(guess[0], phasors * swing * np.exp(2j * math.pi * n / PHASE_TRIES))
            y = newton(start, g, p)
            if ok(y) and np.linalg.norm(y - guess) < distance:
                best, distance = y, np.linalg.norm(y - guess)
    return best


def junction_state(x: np.ndarray, g: Grid, p: Problem) -> dict:
    """Return what the junction does in the steady state `x`.

    That is its DC phase, the swing of its phase and current, the inductance it shows to the tone
    (Φ0/2π ``|φ1|`` / ``|I1|``) and on average to a weak signal (Φ0 / (2π <Ic cos φ>)). Currents are in units of Ic. The
    private ``_tail`` is the top harmonic's share of the first.
    """
    phi = g.basis @ x
    i_t = np.sin(phi)
    i_k = g.fwd @ i_t
    phasors = g.phasors(x)
    cos_mean = float(np.cos(phi).mean())
    lj0 = PHI0_2PI / p.ic
    if np.abs(phasors[0]) > _TINY_AMPLITUDE:
        tail = float(np.abs(phasors[-1]) / np.abs(phasors[0]))
    else:
        tail = 0.0
    if abs(x[0]) > PHASE_ROUNDOFF:
        phi_dc = float(x[0])
    else:
        phi_dc = 0.0
    if np.abs(i_k[0]) > _TINY_AMPLITUDE:
        lj_tone_nh = float(lj0 * np.abs(phasors[0]) / np.abs(i_k[0]) * 1e9)
    else:
        lj_tone_nh = lj0 / math.cos(x[0]) * 1e9
    if abs(cos_mean) > _TINY_AMPLITUDE:
        lj_small_nh = float(lj0 / cos_mean * 1e9)
    else:
        lj_small_nh = None
    return {
        'phi_dc': phi_dc,
        'phi_amp': float(np.abs(phasors[0])),
        'phi_swing': float((phi.max() - phi.min()) / 2),
        'i_peak': float(np.abs(i_t).max()),
        'i1': float(np.abs(i_k[0])),
        'lj_tone_nh': lj_tone_nh,
        'lj_small_nh': lj_small_nh,
        '_tail': tail,
    }


# ------------------------------------------------------------------ the analyses

STATE_KEYS = ('phi_dc', 'phi_amp', 'phi_swing', 'i_peak', 'i1', 'lj_tone_nh', 'lj_small_nh')


def _junction(doc: dict, cid: str):
    """The junction component `cid`, its critical current (A) and its capacitance (F)."""
    comp = next((c for c in doc['components'] if c['id'] == cid), None)
    if comp is None or comp['type'] not in catalog.JUNCTIONS:
        raise SchematicError(f'{cid!r} is not a Josephson junction or SQUID', cid)
    lj, cj = solve.junction_model(comp)
    if lj is None:
        raise SchematicError(f'{cid} has no critical current at this flux (the SQUID is fully suppressed)', cid)
    return comp, solve.PHI0 / (2 * math.pi * lj), cj


def _port_index(ports: list[dict], pid: str | None, what: str) -> int:
    """The index of port `pid` among `ports`; the first port when `pid` is None."""
    if pid is None:
        return 0
    for i, p in enumerate(ports):
        if p['id'] == pid:
            return i
    raise SchematicError(f'{what}: there is no port {pid!r} (ports: {", ".join(p["id"] for p in ports)})')


def _outer(sweep: dict | None, power_dbm: float | None, dc_ua: float) -> tuple[str, np.ndarray, list[tuple[float | None, float]]]:
    """The outer sweep: its variable, its values, and the (power dBm, DC bias A) of each point."""
    var = (sweep or {}).get('var') or 'none'
    if var == 'none':
        if power_dbm is not None:
            value = power_dbm
        else:
            value = np.nan
        return var, np.array([value]), [(power_dbm, dc_ua * 1e-6)]
    n = int(sweep.get('points') or 1)
    if not 1 <= n <= MAX_OUTER:
        raise SchematicError(f'The sweep takes 1 to {MAX_OUTER} points')
    values = np.linspace(float(sweep['start']), float(sweep['stop']), n)
    if var == 'power':
        return var, values, [(float(v), dc_ua * 1e-6) for v in values]
    if var == 'dc':
        return var, values, [(power_dbm, float(v) * 1e-6) for v in values]
    raise SchematicError(f'Unknown sweep variable {var!r} (power, dc or none)')


def _freqs(spec: dict, what: str) -> np.ndarray:
    """The frequencies (Hz) of a sweep ``{start, stop, points}`` given in GHz."""
    n = int(spec.get('points') or 1)
    lo, hi = float(spec['start']) * 1e9, float(spec['stop']) * 1e9
    if not 1 <= n <= MAX_FREQ:
        raise SchematicError(f'The {what} takes 1 to {MAX_FREQ} points')
    if lo <= 0 or (n > 1 and hi <= lo):
        raise SchematicError(f'The {what} needs a start above 0 and a stop above the start')
    if n == 1:
        return np.array([lo])
    return np.linspace(lo, hi, n)


def _check_counts(harmonics: int, sidebands: int | None = None) -> None:
    """Raise SchematicError if the number of harmonics or sidebands is out of range."""
    if not 1 <= harmonics <= MAX_HARMONICS:
        raise SchematicError(f'Harmonics: 1 to {MAX_HARMONICS}')
    if sidebands is not None and not 1 <= sidebands <= MAX_SIDEBANDS:
        raise SchematicError(f'Sidebands: 1 to {MAX_SIDEBANDS}')


def _embed(doc: dict, cid: str, f_hz: np.ndarray, harmonics: int):
    """``embedding``, with a hint added when a Touchstone file does not reach the highest harmonic."""
    try:
        return embedding(doc, cid, f_hz)
    except SchematicError as exc:
        if 'covers' in str(exc):
            raise SchematicError(f'{exc}. Harmonic balance needs the circuit up to {harmonics} times the tone frequency: '
                                 'fewer harmonics, or a file that reaches higher', exc.component) from None
        raise


def _common(doc: dict, cid: str):
    """What both analyses start from: the normalized document, Ic, Cj, 1 / L_dc and the first warnings."""
    doc = document.normalize(doc)
    _comp, ic, cj = _junction(doc, cid)
    others = [c['id'] for c in doc['components'] if c['type'] in catalog.JUNCTIONS and c['id'] != cid]
    warn = []
    if others:
        verb = 'stays' if len(others) == 1 else 'stay'
        warn.append(f'{", ".join(others)} {verb} linear (Lj || Cj)')
    inv_ldc, dc_warning = dc_inverse_inductance(doc, cid)
    if dc_warning:
        warn.append(dc_warning)
    return doc, ic, cj, inv_ldc, warn


def _nan_list(a: np.ndarray):
    """`a` as a list of floats, with None for each value that is not finite."""
    return [None if not np.isfinite(v) else float(v) for v in a]


def _per_port(values: np.ndarray) -> list:
    """An array of shape (ports, frequencies) as nested lists, with None for values that are not finite."""
    return [_nan_list(values[port]) for port in range(values.shape[0])]


def _per_point_and_port(values: np.ndarray) -> list:
    """An array of shape (points, ports, frequencies) as nested lists, with None for values that are not finite."""
    return [_per_port(values[point]) for point in range(values.shape[0])]


def _head(cid, ic, cj, inv_ldc, ports, var, outer_vals, harmonics):
    """The part of a result both analyses share: the junction, the ports and the outer sweep."""
    if inv_ldc > 0:
        l_dc_nh = 1 / inv_ldc * 1e9
    else:
        l_dc_nh = None
    return {
        'ok': True, 'engine': catalog.ENGINE, 'component': cid,
        'ic_na': ic * 1e9, 'lj_nh': PHI0_2PI / ic * 1e9, 'cj_ff': cj * 1e15,
        'l_dc_nh': l_dc_nh,
        'ports': ports, 'harmonics': harmonics,
        'sweep': {'var': var, 'values': _nan_list(outer_vals)},
    }


@blas.one_thread  # many small dense solves: one BLAS thread (services/blas.py)
def drive(doc: dict, component: str, *, port: str | None, freq: dict, power_dbm: float | None, dc_ua: float = 0.0,
          sweep: dict | None = None, harmonics: int = 8, direction: str = 'up') -> dict:
    """Drive the circuit with one tone from `port` and return the large-signal response.

    Parameters
    ----------
    doc : dict
        The scikit-rf document.
    component : str
        Id of the junction treated nonlinearly.
    port : str or None
        The drive port; the first port when None.
    freq : dict
        The tone's frequency sweep ``{start, stop, points}`` in GHz.
    power_dbm : float or None
        The tone's available power (dBm), unless `sweep` sweeps it.
    dc_ua : float
        The DC bias (uA), unless `sweep` sweeps it.
    sweep : dict, optional
        The outer sweep ``{var: 'power' | 'dc' | 'none', start, stop, points}``.
    harmonics : int
        Harmonics of the tone kept in the balance.
    direction : str
        'up', 'down' or 'both'. Each sweep of the tone's frequency continues from the point before, so a bistable
        resonance differs between the two.

    Returns
    -------
    dict
        Per direction, the S-parameters at the tone (every port, driven from `port`), the junction's state, the
        power sent out at the harmonics and which points converged, plus warnings.
    """
    _check_counts(harmonics)
    if direction not in ('up', 'down', 'both'):
        raise SchematicError("The direction is 'up', 'down' or 'both'")
    doc, ic, cj, inv_ldc, warn = _common(doc, component)
    var, outer_vals, points = _outer(sweep, power_dbm, dc_ua)
    if any(pw is None for pw, _ in points):
        raise SchematicError('Give the power of the drive tone')
    f = _freqs(freq, 'frequency sweep')
    kk = np.arange(1, harmonics + 1)
    f_all = np.outer(f, kk)
    emb, ports, bw = _embed(doc, component, f_all.ravel(), harmonics)
    q = _port_index(ports, port, 'Drive port')
    idx = emb.index(f_all)
    g = Grid(harmonics)
    phi0s = [dc_phase(ic, inv_ldc, ib, component) for _, ib in points]
    nport = len(ports)
    n_harm = min(harmonics - 1, REPORTED_HARMONICS)
    out = _head(component, ic, cj, inv_ldc, ports, var, outer_vals, harmonics)
    out.update({'analysis': 'drive', 'port': ports[q]['id'], 'freq_ghz': (f / 1e9).tolist(),
                'harmonic_orders': list(range(2, n_harm + 2))})
    tail = 0.0
    runs = {}
    if direction == 'both':
        directions = ['up', 'down']
    else:
        directions = [direction]
    for dname in directions:
        if dname == 'up':
            order = np.arange(len(f))
        else:
            order = np.arange(len(f))[::-1]
        s_re = np.full((len(points), nport, len(f)), np.nan)
        s_im = np.full_like(s_re, np.nan)
        state = {k: np.full((len(points), len(f)), np.nan) for k in STATE_KEYS}
        conv = np.zeros((len(points), len(f)), bool)
        # Power out at 2f, 3f, ... per power in at f (dB).
        hdb = np.full((len(points), n_harm, nport, len(f)), np.nan)
        first_guess = None
        for o, ((pw, ib), phi0) in enumerate(zip(points, phi0s)):
            a = available_wave(pw)
            guess = first_guess
            for n_, i in enumerate(order):
                ii = idx[i]
                z = emb.z[ii]
                vth = np.zeros(harmonics, complex)
                vth[0] = emb.t[ii[0], q] * a
                p = make_problem(2 * math.pi * f[i], z, vth, ic, cj, inv_ldc, ib)
                x = steady_state(p, g, guess, phi0)
                if x is None:
                    continue
                guess = x
                if n_ == 0:
                    first_guess = x
                conv[o, i] = True
                js = junction_state(x, g, p)
                tail = max(tail, js.pop('_tail'))
                for k in STATE_KEYS:
                    state[k][o, i] = np.nan if js[k] is None else js[k]
                # The junction's current at every harmonic, its capacitance's share included, and the waves it sends
                # out.
                k_omega = p.omega * np.arange(1, harmonics + 1)
                i_k = ic * (g.fwd @ np.sin(g.basis @ x)) + 1j * k_omega * cj * (1j * k_omega * PHI0_2PI * g.phasors(x))
                b = emb.s_open[ii[0], :, q] * a + emb.w[ii[0]] * i_k[0]
                s_re[o, :, i] = (b / a).real
                s_im[o, :, i] = (b / a).imag
                with np.errstate(divide='ignore'):
                    hdb[o, :, :, i] = 20 * np.log10(np.abs(emb.w[ii[1:n_harm + 1]] * i_k[1:n_harm + 1, None]) / a)
        runs[dname] = {
            's_re': _per_point_and_port(s_re),
            's_im': _per_point_and_port(s_im),
            'junction': {k: [_nan_list(v[o]) for o in range(len(points))] for k, v in state.items()},
            'harmonics_db': [[_per_port(hdb[o, k]) for k in range(n_harm)] for o in range(len(points))],
            'converged': conv.tolist(),
        }
        if not conv.all():
            warn.append(f'{int((~conv).sum())} of {conv.size} points of the {dname} sweep have no stable periodic state '
                        'found (left blank): past the fold of a bistable resonance the search did not land on the other '
                        'branch, the response is not periodic there, or it needs more harmonics')
    if tail > TAIL_WARN:
        warn.append(f'The top harmonic reaches {tail:.2g} of the first: raise the harmonics')
    out['runs'] = runs
    out['warnings'] = bw + warn
    return out


def _nudge_degenerate(fs: np.ndarray, fp: float) -> np.ndarray:
    """Signals off the degenerate points m fp / 2, where the signal and its idler coincide (the conversion matrix here
    assumes they do not)."""
    r = 2 * fs / fp
    bad = np.abs(r - np.round(r)) < DEGENERATE_REL * np.maximum(1, np.abs(r))
    return np.where(bad, fs + DEGENERATE_SHIFT * fp, fs)


@blas.one_thread  # many small dense solves: one BLAS thread (services/blas.py)
def pumped(doc: dict, component: str, *, pump_port: str | None, pump_ghz: float, power_dbm: float | None,
           signal_port: str | None, freq: dict, dc_ua: float = 0.0, sweep: dict | None = None, harmonics: int = 8,
           sidebands: int = 3) -> dict:
    """Return the small-signal response of the circuit linearized about its pumped steady state.

    A pump tone from `pump_port` at `pump_ghz` and the DC bias hold the junction in its steady state. The pump is off
    when `power_dbm` is None. A weak signal from `signal_port`, swept over `freq` (GHz), sees the circuit linearized
    about that state. At each point of `sweep` (pump power or DC bias) the result gives the signal's S-parameters
    (gain, every port) and the idlers at ``|f_s + m f_p|`` for m = -`sidebands`..`sidebands`.
    """
    _check_counts(harmonics, sidebands)
    doc, ic, cj, inv_ldc, warn = _common(doc, component)
    var, outer_vals, points = _outer(sweep, power_dbm, dc_ua)
    fp = float(pump_ghz) * 1e9
    if not fp > 0:
        raise SchematicError('The pump frequency must be above 0')
    fs = _freqs(freq, 'signal sweep')
    if any(pw is not None for pw, _ in points):
        fs = _nudge_degenerate(fs, fp)
    else:
        # No pump: nothing mixes, so there is the signal alone and no idler to coincide with it.
        sidebands = 0
    m = np.arange(-sidebands, sidebands + 1)
    f_side = fs[:, None] + m[None, :] * fp  # (F, D) signed
    kk = np.arange(1, harmonics + 1)
    emb, ports, bw = _embed(doc, component, np.concatenate([kk * fp, np.abs(f_side).ravel()]), harmonics)
    qp = _port_index(ports, pump_port, 'Pump port')
    qs = _port_index(ports, signal_port, 'Signal port')
    nport, nd, nf = len(ports), len(m), len(fs)
    g = Grid(harmonics)
    ip = emb.index(kk * fp)
    z_s, t_s, so_s, w_s = emb.at(f_side)  # (F, D), (F, D, P), (F, D, P, P), (F, D, P)
    w_side = 2 * math.pi * f_side
    alpha_s = 1j * w_side * PHI0_2PI * (1 + 1j * w_side * cj * z_s)
    diff = m[:, None] - m[None, :]  # G index of A[k, k']
    out = _head(component, ic, cj, inv_ldc, ports, var, outer_vals, harmonics)
    out.update({'analysis': 'pumped', 'pump_port': ports[qp]['id'], 'signal_port': ports[qs]['id'], 'pump_ghz': fp / 1e9,
                'sidebands': sidebands, 'freq_ghz': (fs / 1e9).tolist()})
    s_re = np.full((len(points), nport, nf), np.nan)
    s_im = np.full_like(s_re, np.nan)
    idl = np.full((len(points), nd, nport, nf), np.nan)
    state = {k: np.full(len(points), np.nan) for k in STATE_KEYS}
    conv = np.zeros(len(points), bool)
    guess = None
    tail = 0.0
    for o, (pw, ib) in enumerate(points):
        phi0 = dc_phase(ic, inv_ldc, ib, component)
        if pw is None:
            a = 0.0
        else:
            a = available_wave(pw)
        vth = np.zeros(harmonics, complex)
        vth[0] = emb.t[ip[0], qp] * a
        p = make_problem(2 * math.pi * fp, emb.z[ip], vth, ic, cj, inv_ldc, ib)
        x = steady_state(p, g, guess, phi0)
        if x is None:
            continue
        guess = x
        conv[o] = True
        js = junction_state(x, g, p)
        tail = max(tail, js.pop('_tail'))
        for k in STATE_KEYS:
            state[k][o] = np.nan if js[k] is None else js[k]
        gm = g.two_sided(ic * np.cos(g.basis @ x), 2 * sidebands)  # G_n, n = -2M..2M
        gmat = gm[diff + 2 * sidebands]  # (D, D)
        amat = z_s[:, :, None] * gmat[None] + alpha_s[:, :, None] * np.eye(nd)[None]
        rhs = np.zeros((nf, nd), complex)
        rhs[:, sidebands] = t_s[:, sidebands, qs]
        try:
            phis = np.linalg.solve(amat, rhs[..., None])[..., 0]  # (F, D)
        except np.linalg.LinAlgError:
            conv[o] = False
            continue
        i_tot = phis @ gmat.T + 1j * w_side * cj * (1j * w_side * PHI0_2PI * phis)
        b = w_s * i_tot[..., None]  # (F, D, P)
        b[:, sidebands, :] += so_s[:, sidebands, :, qs]
        s_re[o] = b[:, sidebands, :].real.T
        s_im[o] = b[:, sidebands, :].imag.T
        with np.errstate(divide='ignore'):
            idl[o] = 20 * np.log10(np.abs(b)).transpose(1, 2, 0)
    if not conv.all():
        warn.append(f'{int((~conv).sum())} of {conv.size} pump points have no stable periodic state found (left blank)')
    if tail > TAIL_WARN:
        warn.append(f'The top harmonic of the pump reaches {tail:.2g} of the first: raise the harmonics')
    idlers = []
    for j, order in enumerate(m):
        if order == 0:
            continue
        idlers.append({'m': int(order), 'f_ghz': (np.abs(f_side[:, j]) / 1e9).tolist(),
                       'db': [_per_port(idl[o, j]) for o in range(len(points))]})
    out.update({
        's_re': _per_point_and_port(s_re),
        's_im': _per_point_and_port(s_im),
        'idlers': idlers,
        'junction': {k: _nan_list(v) for k, v in state.items()},
        'converged': conv.tolist(),
        'warnings': bw + warn,
    })
    return out
