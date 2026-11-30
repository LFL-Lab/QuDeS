"""Modes, linewidths and Kerr shifts from a Touchstone file whose ports include the junctions.

This is multiport black-box quantization (Nigg et al., PRL 108, 240502 (2012); Solgun et al., arXiv:1505.04116).

Each port of the file gets a role. A junction port gets its linear inductance Lj and capacitance Cj put back across
it. A load port ends in an impedance, typically the 50 ohm of a feedline or drive line going to the instruments. The
other ports are left open or shorted. With the loads on and their ports eliminated, the junction ports see the
admittance matrix Y_red(ω). Adding the junctions gives::

    Y_tot(ω) = Y_red(ω) + diag(1/(jωLj) + jωCj)

For a lossless network B = Im Y_tot is real symmetric and rises with ω between its poles (Foster's theorem). A mode
therefore shows as an eigenvalue of B rising through zero, which finds the modes on the samples. With loss that zero is
not the mode: seen from a junction, a weakly coupled mode's zero of B and its broadened pole of Y can sit within one
linewidth. Each mode is therefore fitted as the complex pole p of Z_tot = Y_tot⁻¹ on a fine grid around it. The
S-parameters are splined, so Z_tot is known between the file's samples and a kHz-wide qubit line resolves::

    Z_tot(ω) ≈ R / (ω - p) + smooth,   p = ω_m + jκ_m/2,   R ≈ -j r rᵀ / 2

    κ_m   = 2 Im p                           energy decay rate (T1 = 1/κ, Q = ω/κ), the Purcell or readout linewidth
    Φ_mj  = r_j sqrt(ħ / (2 ω_m))            zero-point flux across junction j, φ_mj = Φ_mj / (ħ/2e)
    p_mj  = Φ_mj² / (2 Lj) / (ħ ω_m / 4)     share of the mode's inductive energy in junction j

For one lossless port r² = 1/C with C = Im Y'/2, and T1 = C / Re Y (Houck et al., PRL 101, 080502 (2008)). The modes
and φ_mj go into the same full-cosine Fock-space Hamiltonian as the LOM analysis (``lom.quantize``). That gives the
dressed frequencies, the anharmonicities and the cross-Kerr shifts: qubit-resonator χ and qubit-qubit ZZ.

Each junction's Purcell T1 against frequency is C_Σ / Re Y_env(ω). Y_env is the admittance across the junction, with
the other junctions as their Lj || Cj, and C_Σ is the capacitance of its qubit mode. It is the T1 the qubit would have
if it were tuned to that frequency.
"""
from __future__ import annotations

import math
import warnings
from pathlib import Path

import numpy as np
import skrf as rf
from scipy.constants import e as E_CHARGE
from scipy.constants import h as H_PLANCK
from scipy.constants import hbar as HBAR
from scipy.interpolate import CubicSpline
from scipy.optimize import brentq

from backend.services import blas
from backend.services import lom

PHI0_RED = HBAR / (2 * E_CHARGE)  # reduced flux quantum ħ/2e, in Wb
ROLES = ('junction', 'load', 'open', 'short')
MAX_MODES = 12  # modes reported
MAX_QUANTIZED = 6  # modes put in the Fock-space Hamiltonian
CURVE_POINTS = 1500  # samples of each Purcell curve, at most
FIT_POINTS = 200  # samples of Z_tot in a pole fit's window (even, so the center of a lossless pole is not one of them)
FIT_ITERATIONS = 4

_DEFAULT_LOAD_OHM = 50  # a load port with no impedance given ends in the instruments' 50 ohm
_QUBIT_PARTICIPATION = 0.5  # a mode with more than half its inductive energy in one junction is that junction's qubit


class AdmittanceError(ValueError):
    """An input the analysis cannot use: a missing or unreadable file, a bad port role or frequency range."""


def load(path: str) -> rf.Network:
    """Read a Touchstone file as a scikit-rf network.

    Raises
    ------
    AdmittanceError
        If the file does not exist or scikit-rf cannot parse it.
    """
    file_path = Path(path).expanduser()
    if not file_path.is_file():
        raise AdmittanceError(f'File not found: {path}')
    try:
        with warnings.catch_warnings():
            warnings.simplefilter('ignore')
            return rf.Network(str(file_path))
    except Exception as exc:  # noqa: BLE001 - any parse failure is the file's
        raise AdmittanceError(f'Could not read {file_path.name}: {exc}') from None


def info(path: str) -> dict:
    """Describe a Touchstone file: its ports and frequency range.

    Returns
    -------
    dict
        ``path``, ``name``, ``nports``, ``points``, ``f_start_ghz``, ``f_stop_ghz`` and ``ports``, one entry per port
        with its 1-based ``index``, its ``name`` (from the file when it has one) and its reference impedance ``z0`` as
        ``[real, imag]`` in ohm.
    """
    network = load(path)
    names = list(getattr(network, 'port_names', None) or [])
    if len(network):
        z0 = network.z0[0]
    else:
        z0 = np.full(network.nports, 50.0)
    ports = []
    for i in range(network.nports):
        if i < len(names) and names[i]:
            name = names[i]
        else:
            name = f'Port {i + 1}'
        ports.append({'index': i + 1, 'name': name, 'z0': [float(np.real(z0[i])), float(np.imag(z0[i]))]})
    return {'path': str(Path(path).expanduser()), 'name': Path(path).stem, 'nports': network.nports,
            'points': len(network), 'f_start_ghz': float(network.f[0] / 1e9), 'f_stop_ghz': float(network.f[-1] / 1e9),
            'ports': ports}


def _load_impedance(port: dict) -> complex:
    """The impedance a load port ends in, in ohm (50 ohm when no real part is given)."""
    z_re = port.get('z_re')
    if z_re in (None, ''):
        z_re = _DEFAULT_LOAD_OHM
    return complex(float(z_re), float(port.get('z_im') or 0))


def _roles(ports: list[dict], nports: int) -> list[dict]:
    """Validate the port roles from the request and convert them to SI.

    Each entry becomes ``{'role': ...}``, plus ``lj`` and ``cj`` (H, F) for a junction or ``y`` (S) for a load.
    """
    if len(ports) != nports:
        raise AdmittanceError(f'give a role for each of the {nports} ports')
    roles = []
    for i, port in enumerate(ports):
        role = port.get('role') or 'load'
        if role not in ROLES:
            raise AdmittanceError(f'port {i + 1}: role must be one of {", ".join(ROLES)}')
        entry = {'role': role}
        if role == 'junction':
            lj = float(port.get('lj_nh') or 0) * 1e-9
            if not lj > 0:
                raise AdmittanceError(f'port {i + 1}: a junction needs Lj > 0')
            entry.update(lj=lj, cj=float(port.get('cj_ff') or 0) * 1e-15)
        elif role == 'load':
            z = _load_impedance(port)
            if z == 0:
                raise AdmittanceError(f'port {i + 1}: a 0 ohm load is a short - pick "short"')
            entry['y'] = 1 / z
        roles.append(entry)
    if not any(entry['role'] == 'junction' for entry in roles):
        raise AdmittanceError('mark at least one port as a junction')
    return roles


def _junction_y(r: dict, w):
    """Admittance of a junction's linear Lj in parallel with its Cj at angular frequency ``w``."""
    return 1 / (1j * w * r['lj']) + 1j * w * r['cj']


def reduce(y: np.ndarray, keep: list[int], loads: dict[int, np.ndarray], shorts: list[int]) -> np.ndarray:
    """Eliminate every port but ``keep`` from an admittance matrix.

    Parameters
    ----------
    y : ndarray, shape (F, N, N)
        Admittance matrix per frequency, in S.
    keep : list of int
        Ports kept, in this order.
    loads : dict
        ``{port: admittance per frequency}`` put across those ports before they are eliminated.
    shorts : list of int
        Ports held at 0 V. Ports in none of ``keep``, ``loads`` and ``shorts`` are left open.

    Returns
    -------
    ndarray, shape (F, K, K)
        The admittance matrix at the kept ports. Frequencies where the eliminated block is singular are NaN.
    """
    nports = y.shape[1]
    rest = [i for i in range(nports) if i not in keep and i not in shorts]
    kept_block = np.ix_(keep, keep)
    if not rest:
        return y[(slice(None),) + kept_block]
    y_rest = y[(slice(None),) + np.ix_(rest, rest)].copy()
    for idx, i in enumerate(rest):
        if i in loads:
            y_rest[:, idx, idx] += loads[i]
    y_keep_rest = y[(slice(None),) + np.ix_(keep, rest)]
    y_rest_keep = y[(slice(None),) + np.ix_(rest, keep)]
    reduced = np.full((y.shape[0], len(keep), len(keep)), np.nan, dtype=complex)
    for f in range(y.shape[0]):
        try:
            reduced[f] = y[f][kept_block] - y_keep_rest[f] @ np.linalg.solve(y_rest[f], y_rest_keep[f])
        except np.linalg.LinAlgError:
            pass
    return reduced


def _sym(m):
    """Symmetric part of a (stack of) square matrices."""
    return (m + np.swapaxes(m, -1, -2)) / 2


class _Model:
    """The network at any frequency, with the loads on and the junction ports kept.

    The S-parameters are splined rather than Y because S is bounded and smooth, while Y has poles. The splined S is
    turned into Y with the file's reference impedances.
    """

    def __init__(self, nw: rf.Network, sel, roles: list[dict]):
        f = nw.f[sel]
        self.wmin, self.wmax = 2 * math.pi * f[0], 2 * math.pi * f[-1]
        w = 2 * math.pi * f
        self.s_re = CubicSpline(w, nw.s[sel].real, axis=0)
        self.s_im = CubicSpline(w, nw.s[sel].imag, axis=0)
        self.z0_re = CubicSpline(w, nw.z0[sel].real, axis=0)
        self.z0_im = CubicSpline(w, nw.z0[sel].imag, axis=0)
        self.roles = roles
        self.jidx = [i for i, r in enumerate(roles) if r['role'] == 'junction']
        self.shorts = [i for i, r in enumerate(roles) if r['role'] == 'short']

    def y(self, w) -> np.ndarray:
        """Full admittance matrix (F, N, N) at angular frequencies ``w``."""
        w = np.atleast_1d(np.asarray(w, float))
        s = self.s_re(w) + 1j * self.s_im(w)
        z0 = self.z0_re(w) + 1j * self.z0_im(w)
        with np.errstate(all='ignore'), warnings.catch_warnings():
            warnings.simplefilter('ignore')
            return rf.network.s2y(s, z0)

    def loads(self, w, keep: list[int]) -> dict:
        """Admittance of every eliminated port's termination: loads, and the junctions not kept as their Lj || Cj."""
        terminations = {i: np.full(len(w), r['y']) for i, r in enumerate(self.roles) if r['role'] == 'load'}
        for i in self.jidx:
            if i not in keep:
                terminations[i] = _junction_y(self.roles[i], w)
        return terminations

    def ytot(self, w, keep: list[int] | None = None) -> np.ndarray:
        """Y_red plus the kept junctions' own admittance, at the ``keep`` ports (default: every junction)."""
        keep = self.jidx if keep is None else keep
        w = np.atleast_1d(np.asarray(w, float))
        y_reduced = reduce(self.y(w), keep, self.loads(w, keep), self.shorts)
        return y_reduced + np.stack([np.diag([_junction_y(self.roles[i], wk) for i in keep]) for wk in w])

    def db(self, w0: float, keep: list[int] | None = None) -> np.ndarray:
        """d Im Y_tot / dω at ``w0``, by central difference on the splined network."""
        h = 1e-7 * w0
        b = _sym(self.ytot([w0 - h, w0 + h], keep).imag)
        return (b[1] - b[0]) / (2 * h)


def _fit_pole(model: _Model, wc: float, half: float, n: int = FIT_POINTS):
    """Fit the complex pole p of Z_tot on ω in ``wc ± half`` and its residue matrix R.

    Levy's linearized fit of the largest diagonal entry gives p. With p fixed, a linear fit of every entry gives R.
    Both fits carry a quadratic background.
    """
    ws = np.linspace(wc - half, wc + half, n)
    z = np.linalg.inv(model.ytot(ws))
    x = (ws - wc) / half
    k = int(np.argmax(np.abs(z).max(axis=0).diagonal()))
    zk = z[:, k, k]
    solution = np.linalg.lstsq(np.column_stack([zk, np.ones_like(x), x, x * x]), zk * x, rcond=None)[0]
    q = solution[0]
    basis = np.column_stack([1 / (x - q), np.ones_like(x), x, x * x])
    nj = z.shape[1]
    coef = np.linalg.lstsq(basis, z.reshape(n, nj * nj), rcond=None)[0]
    # The fit is in the scaled variable x, so the residue in ω is R = half * (residue in x).
    return wc + q * half, coef[0].reshape(nj, nj) * half


def _refine(model: _Model, w0: float, kappa0: float, cap: float):
    """Iterate the pole fit with its window following the line.

    Returns ``(p, R)``, or None when a fit fails or the pole runs further than ``cap`` from ``w0``.
    """
    wc, half = w0, min(max(5 * abs(kappa0), 1e-7 * w0), cap)
    p = r = None
    for _ in range(FIT_ITERATIONS):
        try:
            p, r = _fit_pole(model, wc, half)
        except np.linalg.LinAlgError:
            return None
        if not np.isfinite(p) or abs(p.real - w0) > cap:
            return None
        wc, half = p.real, min(max(6 * abs(p.imag), 1e-6 * p.real), cap)
    return p, r


def _mode_seeds(model: _Model, w: np.ndarray) -> list[tuple[float, float]]:
    """First guesses ``(ω, κ)`` for the modes: where an eigenvalue of Im Y_tot rises through zero on the samples."""
    b = _sym(model.ytot(w).imag)
    finite = np.all(np.isfinite(b), axis=(1, 2))
    # number of negative eigenvalues per sample, -1 where Y_tot is not finite
    negative = np.array([int((np.linalg.eigvalsh(bk) < 0).sum()) if good else -1 for bk, good in zip(b, finite)])
    seeds = []
    for i in range(len(w) - 1):
        if negative[i] < 0 or negative[i + 1] < 0 or negative[i + 1] >= negative[i]:
            continue
        k = negative[i] - 1  # the largest negative eigenvalue at the left end turns positive

        def eigenvalue(x, k=k):
            return float(np.linalg.eigvalsh(_sym(model.ytot([x])[0].imag))[k])

        try:
            w0 = brentq(eigenvalue, w[i], w[i + 1], xtol=1e-13 * w[i])
        except ValueError:  # a pole and a zero in one interval: no sign change for this eigenvalue
            continue
        yt = model.ytot([w0])[0]
        vals, vecs = np.linalg.eigh(_sym(yt.imag))
        v = vecs[:, int(np.argmin(np.abs(vals)))]
        slope = float(v @ _sym(model.db(w0)) @ v)
        if slope > 0:
            # first-order linewidth κ = vᵀGv / C, with C = slope / 2
            seeds.append((w0, float(v @ _sym(yt.real) @ v) / (slope / 2)))
        if len(seeds) >= MAX_MODES:
            break
    return seeds


def find_modes(model: _Model, w: np.ndarray) -> list[dict]:
    """Find the modes in the band.

    A mode is seeded where an eigenvalue of Im Y_tot rises through zero on the samples, then fitted as a complex pole
    of Z_tot.

    Returns
    -------
    list of dict
        Per mode: ``w`` (rad/s), ``kappa`` (1/s), ``phi`` (reduced zero-point flux per junction), ``p`` (inductive
        energy participation per junction) and ``kappa_first_order`` (1/s).
    """
    junctions = [model.roles[i] for i in model.jidx]
    seeds = _mode_seeds(model, w)
    modes = []
    for n, (w0, kappa0) in enumerate(seeds):
        gaps = [abs(w0 - other[0]) for k, other in enumerate(seeds) if k != n] + [w0 - model.wmin, model.wmax - w0]
        fit = _refine(model, w0, kappa0, max(min(gaps) / 4, 1e-9 * w0))
        if fit is None:
            continue
        p, residue = fit
        r_outer = np.real(2j * (residue + residue.T) / 2)  # r rᵀ
        vals, vecs = np.linalg.eigh(r_outer)
        if vals[-1] <= 0:
            continue
        r = vecs[:, -1] * math.sqrt(vals[-1])
        if not r[int(np.argmax(np.abs(r)))] > 0:
            r = -r
        wm, kappa = float(p.real), float(2 * abs(p.imag))
        flux = r * math.sqrt(HBAR / (2 * wm))
        participation = [flux[j] ** 2 / (2 * junction['lj']) / (HBAR * wm / 4) for j, junction in enumerate(junctions)]
        modes.append({'w': wm, 'kappa': kappa, 'phi': flux / PHI0_RED, 'p': participation,
                      'kappa_first_order': kappa0})
    return modes


def _band_selection(f: np.ndarray, f_min_ghz, f_max_ghz) -> np.ndarray:
    """Boolean mask of the samples inside the requested band (either bound may be None or '')."""
    sel = np.ones(len(f), bool)
    if f_min_ghz not in (None, ''):
        sel &= f >= float(f_min_ghz) * 1e9
    if f_max_ghz not in (None, ''):
        sel &= f <= float(f_max_ghz) * 1e9
    return sel


def _mode_row(mode: dict, ej: list[float], names: list[str]) -> dict:
    """One mode as the API reports it, with its first-order anharmonicity from the cosine expansion."""
    pmax = max(mode['p'])
    best_junction = int(np.argmax(mode['p']))
    is_qubit = pmax > _QUBIT_PARTICIPATION
    if mode['kappa'] > 0:
        q = mode['w'] / mode['kappa']
        t1_us = 1e6 / mode['kappa']
    else:
        q = t1_us = None
    return {
        'f_ghz': mode['w'] / (2 * math.pi) / 1e9,
        'kind': 'qubit' if is_qubit else 'resonator',
        'junction': names[best_junction] if is_qubit else None,
        'q': q,
        'kappa_mhz': mode['kappa'] / (2 * math.pi) / 1e6,  # κ/2π
        't1_us': t1_us,
        'participation': [float(p) for p in mode['p']],
        'phi_zpf': [float(x) for x in mode['phi']],
        'alpha1_mhz': -sum(ej[j] * mode['phi'][j] ** 4 / 2 for j in range(len(ej))) * 1e3,
    }


def _first_order_chi(found: list[dict], ej: list[float]) -> list[list[float]]:
    """First-order Kerr matrix in MHz.

    Off the diagonal chi_mn = -sum_j E_J φ_mj² φ_nj². On the diagonal it is the anharmonicity -sum_j E_J φ_mj⁴ / 2.
    """
    chi1 = []
    for a in found:
        row = []
        for b in found:
            factor = 0.5 if a is b else 1
            row.append(-sum(ej[j] * a['phi'][j] ** 2 * b['phi'][j] ** 2 for j in range(len(ej))) * 1e3 * factor)
        chi1.append(row)
    return chi1


def _quantize(found: list[dict], quant: list[int], ej: list[float], modes: list[dict], fock: dict | None,
              warn: list[str]):
    """Diagonalize the full-cosine Hamiltonian of the ``quant`` modes and write the dressed results into ``modes``.

    Returns the full Kerr matrix in MHz (None where not computed), or None when ``lom.quantize`` fails, in which case
    its message is added to ``warn``.
    """
    fock = fock or {}
    njunctions = len(ej)
    try:
        q = lom.quantize([found[k]['w'] / (2 * math.pi) / 1e9 for k in quant],
                         np.array([[found[k]['phi'][j] for k in quant] for j in range(njunctions)]),
                         ej, [max(found[k]['p']) for k in quant],
                         int(fock.get('nonlinear') or 8), int(fock.get('linear') or 4))
        dressed = q['dressed']
        e0 = dressed[()]
        chi = [[None] * len(found) for _ in found]
        for a, ka in enumerate(quant):
            if (a,) in dressed:
                modes[ka]['f_dressed_ghz'] = dressed[(a,)] - e0
            if (a, a) in dressed:
                modes[ka]['alpha_mhz'] = (dressed[(a, a)] - e0 - 2 * (dressed[(a,)] - e0)) * 1e3
                chi[ka][ka] = modes[ka]['alpha_mhz']
            modes[ka]['fock'] = q['cut'][a]
            for b, kb in enumerate(quant):
                if b > a and (a, b) in dressed:
                    chi[ka][kb] = chi[kb][ka] = (dressed[(a, b)] - dressed[(a,)] - dressed[(b,)] + e0) * 1e3
        return chi
    except lom.LomError as exc:
        warn.append(str(exc))
        return None


@blas.one_thread  # many small dense solves: one BLAS thread (services/blas.py)
def analyze(path: str, ports: list[dict], f_min_ghz: float | None = None, f_max_ghz: float | None = None,
            fock: dict | None = None) -> dict:
    """Quantize the network in a Touchstone file with the junctions as ports.

    Parameters
    ----------
    path : str
        The Touchstone file.
    ports : list of dict
        One role per port: ``role`` (one of ``ROLES``), with ``lj_nh`` and ``cj_ff`` for a junction and ``z_re``,
        ``z_im`` (ohm) for a load.
    f_min_ghz, f_max_ghz : float, optional
        The band to analyze, in GHz. The whole file by default.
    fock : dict, optional
        Fock-space cutoffs ``nonlinear`` (default 8) and ``linear`` (default 4) for ``lom.quantize``.

    Returns
    -------
    dict
        ``path``, ``range_ghz``, ``points``, ``junctions``, ``modes``, the full and first-order Kerr matrices
        ``chi_mhz`` and ``chi1_mhz``, the Purcell ``curves`` and ``warnings``.

    Raises
    ------
    AdmittanceError
        For an unreadable file, bad port roles or fewer than 4 samples in the band.
    """
    nw = load(path)
    roles = _roles(ports, nw.nports)
    sel = _band_selection(nw.f, f_min_ghz, f_max_ghz)
    if sel.sum() < 4:
        raise AdmittanceError('fewer than 4 frequency points in the range')
    f = nw.f[sel]
    w = 2 * math.pi * f
    model = _Model(nw, sel, roles)
    jidx = model.jidx
    junctions = [roles[i] for i in jidx]
    found = find_modes(model, w)
    warn = []
    if not found:
        warn.append('No mode in the range: no eigenvalue of Im Y_tot rises through zero. Check the junction ports '
                    'and Lj, and that the sweep covers the modes.')

    ej = [PHI0_RED ** 2 / r['lj'] / H_PLANCK / 1e9 for r in junctions]  # GHz
    names = [f"J{n + 1} (port {i + 1})" for n, i in enumerate(jidx)]
    modes = [_mode_row(m, ej, names) for m in found]

    # Only the modes with the most junction participation go into the Fock-space diagonalization.
    quant = sorted(range(len(found)), key=lambda k: -max(found[k]['p']))[:MAX_QUANTIZED]
    quant.sort()
    if len(found) > MAX_QUANTIZED:
        warn.append(f'{len(found)} modes: only the {MAX_QUANTIZED} with the most junction participation are '
                    'quantized (narrow the frequency range to choose).')
    chi1 = _first_order_chi(found, ej)
    chi = None
    if quant:
        chi = _quantize(found, quant, ej, modes, fock, warn)

    curves = purcell_curves(model, w, found, names)
    junction_rows = [{'name': names[n], 'port': i + 1, 'lj_nh': roles[i]['lj'] * 1e9, 'cj_ff': roles[i]['cj'] * 1e15,
                      'ej_ghz': ej[n]} for n, i in enumerate(jidx)]
    return {'path': str(path), 'range_ghz': [float(f[0] / 1e9), float(f[-1] / 1e9)], 'points': int(len(f)),
            'junctions': junction_rows, 'modes': modes, 'chi_mhz': chi, 'chi1_mhz': chi1, 'curves': curves,
            'warnings': warn}


def purcell_curves(model: _Model, w: np.ndarray, found: list[dict], names: list[str]) -> list[dict]:
    """Each junction's environment admittance and Purcell T1 against frequency.

    T1(f) = C_Σ / Re Y_env(f), where C_Σ = Im Y_tot'/2 of that one port at the junction's qubit mode (the mode it
    participates in most).

    Returns
    -------
    list of dict
        Per junction: ``junction``, ``freq_ghz``, ``re_y_env_s`` (S) and, when there are modes, ``c_sigma_ff``,
        ``mode_ghz`` and ``t1_us``. Non-finite values are None.
    """
    step = max(1, len(w) // CURVE_POINTS)
    ws = w[::step]
    curves = []
    for n, i in enumerate(model.jidx):
        y_env = reduce(model.y(ws), [i], model.loads(ws, [i]), model.shorts)[:, 0, 0]
        row = {'junction': names[n], 'freq_ghz': (ws / (2 * math.pi) / 1e9).tolist(),
               're_y_env_s': [float(v) if np.isfinite(v) else None for v in y_env.real]}
        if found:
            qubit_mode = max(found, key=lambda md: md['p'][n])
            c_sigma = float(model.db(qubit_mode['w'], [i])[0, 0]) / 2
            row['c_sigma_ff'] = c_sigma * 1e15
            row['mode_ghz'] = qubit_mode['w'] / (2 * math.pi) / 1e9
            with np.errstate(all='ignore'):
                t1 = c_sigma / y_env.real * 1e6
            row['t1_us'] = [float(v) if np.isfinite(v) and v > 0 else None for v in t1]
        curves.append(row)
    return curves
