"""Target qubit parameters to the circuit to draw.

The input is any two of f01, α, EJ, EC and EJ/EC (at the operating flux for a SQUID, with its asymmetry d), optionally
resonators to couple to (a target g or χ each) and a flux line (a target M or current per Φ0). The output is:

- the junction(s): EJ1 (EJ2), Lj, Ic, Rn (Ambegaokar-Baratoff), the area for a critical-current density and the
  junction capacitance, and the SQUID's top and bottom sweet spots;
- CΣ, and the shunt capacitance to draw (CΣ less the junctions' own);
- per resonator: the share β of the resonator's voltage that reaches across the junction and, for a grounded qubit,
  the coupling capacitance Cg = β CΣ; g, χ (from the dressed transmon and resonator levels), and Purcell T1 for a κ;
- the flux line: M, the current per Φ0 and the T1 the line's 50 Ω allows.

Notes
-----
g = β 2e n01 V_rms / h, with V_rms = sqrt(ħ ω_r / 2 C_r) the resonator's zero-point voltage where the qubit couples
and C_r its effective capacitance there, at an open end: π / (4 ω_r Z0) for λ/4 and π / (2 ω_r Z0) for λ/2.
"""
from __future__ import annotations

import math

import numpy as np
from scipy.optimize import brentq

from backend.services import blas
from backend.services.transmon import hamiltonian as hm
from backend.services.transmon.hamiltonian import E, H, HBAR, PHI0, TransmonError

JC_DEFAULT = 0.5  # µA / µm² (a typical Al/AlOx Manhattan junction is 0.1 - 2)
CJ_DEFAULT = 50.0  # fF / µm² (Al/AlOx, 45 - 60)
Z0_DEFAULT = 50.0
FOCK_Q = 6  # transmon levels and resonator photons in the dressed-level diagonalization
FOCK_R = 4

_G_SCAN_MHZ = (0.1, 800.0)  # range scanned for the g that gives a χ
_G_SCAN_POINTS = 200
_FLUX_LINE_T1_US = 1000.0  # the T1 for which the largest allowed M is reported (1 ms)


def _num(d: dict, key: str, default=None):
    """Read d[key] as a float; `default` when absent or empty."""
    v = d.get(key)
    if v in (None, ''):
        return default
    try:
        return float(v)
    except (TypeError, ValueError):
        raise TransmonError(f'{key}: not a number') from None


def resonator_c(f_ghz: float, z0: float = Z0_DEFAULT, kind: str = 'quarter') -> float:
    """The resonator's effective capacitance at an open end (F)."""
    w = 2 * math.pi * f_ghz * 1e9
    return math.pi / ((4 if kind == 'quarter' else 2) * w * z0)


def v_rms(f_ghz: float, z0: float = Z0_DEFAULT, kind: str = 'quarter') -> float:
    """The resonator's zero-point voltage at an open end (V)."""
    return math.sqrt(HBAR * 2 * math.pi * f_ghz * 1e9 / (2 * resonator_c(f_ghz, z0, kind)))


def g_from_beta(beta: float, n01: float, f_r_ghz: float, z0: float = Z0_DEFAULT, kind: str = 'quarter') -> float:
    """g / 2π in MHz for a voltage share β and the charge matrix element n01."""
    return beta * 2 * E * n01 * v_rms(f_r_ghz, z0, kind) / H / 1e6


def beta_from_g(g_mhz: float, n01: float, f_r_ghz: float, z0: float = Z0_DEFAULT, kind: str = 'quarter') -> float:
    """The voltage share β that gives g / 2π = g_mhz (the inverse of `g_from_beta`)."""
    return g_mhz * 1e6 * H / (2 * E * n01 * v_rms(f_r_ghz, z0, kind))


def dressed(q: hm.Qubit, f_r_ghz: float, g_mhz: float, n_q: int = FOCK_Q, n_r: int = FOCK_R) -> dict:
    """Diagonalize the transmon's levels coupled to one resonator mode, without the rotating-wave approximation.

    H = Σ ε_i ``|i><i|`` + ω_r a†a + g Σ (n_ij / n01) ``|i><j|`` (a + a†), in GHz. The counter-rotating terms shift χ by a few
    % at Δ ~ ω.

    Returns
    -------
    dict
        {chi_mhz: χ (the resonator shifts by 2χ between ``|0>`` and ``|1>``), lamb_mhz: the qubit's shift, f01_dressed_ghz,
        f_r_dressed_ghz}.
    """
    hmat, nop, _ = hm.hamiltonian(q.ec, q.ej1, q.ej2, q.flux)
    w, v = np.linalg.eigh(hmat)
    w = w[:n_q] - w[0]
    nij = (v[:, :n_q].conj().T @ nop @ v[:, :n_q])
    n01 = abs(nij[0, 1])
    g = g_mhz * 1e-3 / n01
    a = np.diag(np.sqrt(np.arange(1, n_r)), 1)
    x = a + a.T
    ham = np.kron(np.diag(w), np.eye(n_r)) + np.kron(np.eye(n_q), np.diag(f_r_ghz * np.arange(n_r)))
    ham = ham + g * np.kron(nij, x)
    ev, vec = np.linalg.eigh(ham)

    def level(i, k):
        """The energy of the dressed state most like ``|i, k>``."""
        idx = i * n_r + k
        return float(ev[int(np.argmax(np.abs(vec[idx, :]) ** 2))] - ev[0])

    e00, e10, e01, e11 = level(0, 0), level(1, 0), level(0, 1), level(1, 1)
    return {'chi_mhz': ((e11 - e10) - (e01 - e00)) / 2 * 1e3, 'f01_dressed_ghz': e10, 'f_r_dressed_ghz': e01,
            'lamb_mhz': (e10 - w[1]) * 1e3}


def g_for_chi(q: hm.Qubit, f_r_ghz: float, chi_mhz: float) -> float:
    """Find g / 2π (MHz) that gives χ (MHz, signed as `dressed` gives it).

    Raises
    ------
    TransmonError
        When no coupling up to 800 MHz gives that χ.
    """
    if chi_mhz == 0:
        return 0.0
    couplings = np.geomspace(*_G_SCAN_MHZ, _G_SCAN_POINTS)
    residuals = [dressed(q, f_r_ghz, g)['chi_mhz'] - chi_mhz for g in couplings]
    for i in range(len(couplings) - 1):
        if residuals[i] * residuals[i + 1] < 0:
            return float(brentq(lambda g: dressed(q, f_r_ghz, g)['chi_mhz'] - chi_mhz, couplings[i], couplings[i + 1],
                                xtol=1e-6))
    raise TransmonError(f'No coupling up to 800 MHz gives χ/2π = {chi_mhz:g} MHz at this detuning (check its sign: '
                        'χ < 0 for a resonator above the qubit, between f01 and f12 it is positive)')


def junction(ej_ghz: float, jc: float, cj: float, delta_uev: float) -> dict:
    """One junction for EJ (GHz): Lj (nH), Ic (nA), Rn (Ω), area (µm²) for Jc (µA/µm²) and Cj (fF) for cj (fF/µm²)."""
    ic = hm.ic_from_ej(ej_ghz)
    area = ic * 1e-3 / jc  # nA -> µA
    return {'ej_ghz': ej_ghz, 'lj_nh': hm.lj_from_ej(ej_ghz), 'ic_na': ic, 'rn_ohm': hm.rn_from_ic(ic, delta_uev),
            'area_um2': area, 'cj_ff': area * cj}


def qubit_from(spec: dict) -> tuple[hm.Qubit, dict]:
    """Return the qubit of a target spec and its junction(s)."""
    given = {k: spec.get(k) for k in hm.GIVEN}
    ej, ec = hm.solve_ej_ec(**given)
    squid = bool(spec.get('squid'))
    flux = _num(spec, 'flux', 0.0) if squid else 0.0
    if squid:
        d = _num(spec, 'd', 0.0)
        ej1, ej2 = hm.squid_junctions(ej, d, flux)
    else:
        ej1, ej2 = ej, 0.0
    jc = _num(spec, 'jc_ua_um2', JC_DEFAULT)
    cj = _num(spec, 'cj_ff_um2', CJ_DEFAULT)
    delta = _num(spec, 'delta_uev', hm.DELTA_AL_UEV)
    if not (jc > 0 and cj >= 0 and delta > 0):
        raise TransmonError('Jc and Δ must be positive, the junction capacitance not negative')
    junctions = [junction(ej1, jc, cj, delta)]
    if squid:
        junctions.append(junction(ej2, jc, cj, delta))
    return hm.Qubit(ec, ej1, ej2, flux), {'junctions': junctions, 'jc_ua_um2': jc, 'cj_ff_um2': cj, 'delta_uev': delta}


def _resonator_row(q: hm.Qubit, rep: dict, c_sum: float, index: int, r: dict) -> dict | None:
    """The circuit row of one target resonator, or None when it has no frequency or coupling."""
    from backend.services.transmon import coherence

    f_r = _num(r, 'f_ghz')
    if not f_r:
        return None
    kind = 'half' if r.get('kind') == 'half' else 'quarter'
    z0 = _num(r, 'z0', Z0_DEFAULT)
    if _num(r, 'chi_mhz') is not None:
        g = g_for_chi(q, f_r, _num(r, 'chi_mhz'))
    else:
        g = _num(r, 'g_mhz')
    if g is None:
        return None
    beta = beta_from_g(g, rep['n01'], f_r, z0, kind)
    levels = dressed(q, f_r, g)
    row = {'name': r.get('name') or f'resonator {index + 1}', 'f_ghz': f_r, 'kind': kind, 'z0': z0, 'g_mhz': g,
           'beta': beta, 'cg_ff': beta * c_sum, 'c_r_ff': resonator_c(f_r, z0, kind) * 1e15,
           'delta_ghz': rep['f01_ghz'] - f_r, **levels}
    kappa = _num(r, 'kappa_mhz')
    if kappa:
        row['kappa_mhz'] = kappa
        row['t1_purcell_us'] = coherence.purcell_t1_us(rep['f01_ghz'], f_r, g, kappa, kind)
    return row


@blas.one_thread  # many small dense solves: one BLAS thread (services/blas.py)
def synthesize(spec: dict) -> dict:
    """Turn target parameters into the circuit to draw.

    Parameters
    ----------
    spec : dict
        Two of f01_ghz / alpha_ghz / ej_ghz / ec_ghz / ej_ec; squid, d, flux (Φ0, the operating point); jc_ua_um2,
        cj_ff_um2, delta_uev; resonators [{name, f_ghz, kind 'quarter'|'half', z0, g_mhz | chi_mhz, kappa_mhz}];
        flux_line {m_ph | i_phi0_ma, r_ohm}.

    Returns
    -------
    dict
        The circuit, as described in the module docstring.
    """
    from backend.services.transmon import coherence

    q, junction_info = qubit_from(spec)
    rep = q.report()
    c_sum = hm.c_from_ec(q.ec)
    cj_total = sum(j['cj_ff'] for j in junction_info['junctions'])
    circuit = {'qubit': rep, **junction_info, 'c_sum_ff': c_sum, 'c_shunt_ff': c_sum - cj_total, 'notes': []}
    if c_sum - cj_total <= 0:
        circuit['notes'].append('The junctions alone have more capacitance than CΣ: raise Jc or lower EC')
    if q.squid:
        top, bottom = q.at(0.0), q.at(0.5)
        circuit['squid'] = {'f_max_ghz': top.f01(), 'f_min_ghz': bottom.f01(), 'ej_sum_ghz': q.ej_sum, 'd': q.d,
                            'flux': q.flux, 'ej_max_ghz': q.ej_sum, 'ej_min_ghz': q.ej_sum * q.d}
    circuit['resonators'] = []
    for i, r in enumerate(spec.get('resonators') or []):
        row = _resonator_row(q, rep, c_sum, i, r)
        if row is not None:
            circuit['resonators'].append(row)
    flux_line = spec.get('flux_line') or {}
    m = _num(flux_line, 'm_ph')
    if m is None and _num(flux_line, 'i_phi0_ma'):
        m = PHI0 / (_num(flux_line, 'i_phi0_ma') * 1e-3) * 1e12
    if m and q.squid:
        r_ohm = _num(flux_line, 'r_ohm', Z0_DEFAULT)
        circuit['flux_line'] = {'m_ph': m, 'i_phi0_ma': PHI0 / (m * 1e-12) * 1e3, 'r_ohm': r_ohm,
                                't1_us': coherence.flux_line_t1_us(rep, m, r_ohm),
                                'm_max_ph_for_1ms': coherence.flux_line_m_for_t1(rep, _FLUX_LINE_T1_US, r_ohm)}
    return circuit
